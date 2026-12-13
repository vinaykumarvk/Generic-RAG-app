// The run lifecycle (contract §3): issuer + JWKS + OTLP -> emulator subscriptions -> setup -> start (+ /ready) -> seed ->
// checks in contract order -> stop -> teardown. Case lines are buffered and printed at the end, so an error at any step
// prints only `# error: <reason>` (exit 101).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECKS, produceEvents } from "./checks.mjs";
import { request } from "./http.mjs";
import { loadManifestFile, ManifestError, resolveManifest } from "./manifest.mjs";
import { CF_IDS, ERROR_EXIT, errorLine, parseOnly, Reporter } from "./output.mjs";
import { runCommand, spawnService, stopServiceGroup } from "./proc.mjs";
import { PubSubEmulator, Subscriber } from "./pubsub.mjs";
import { loadDatabaseEnv } from "./schemas.mjs";
import { startJwksServer, startOtlpReceiver } from "./servers.mjs";
import { substitute } from "./substitute.mjs";
import { Issuer } from "./token.mjs";
import { freePort, KitError, randomHex, redact, sleep } from "./util.mjs";

const KIT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const EVENT_CHECKS = ["CF-AUDIT", "CF-EVENT-ENVELOPE"];
const SECRETISH_NAME = /URL|DSN|SECRET|PASS|TOKEN|KEY|CREDENTIAL/i;

export function kitVersion() {
  try {
    return readFileSync(join(KIT_DIR, "VERSION"), "utf8").trim();
  } catch {
    return "unknown";
  }
}

export function parseArgs(argv) {
  const out = { manifest: undefined, only: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--manifest") out.manifest = argv[++i];
    else if (a.startsWith("--manifest=")) out.manifest = a.slice("--manifest=".length);
    else if (a === "--only") out.only = argv[++i];
    else if (a.startsWith("--only=")) out.only = a.slice("--only=".length);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.manifest) throw new Error("usage: node run.mjs --manifest <platform-conformance.yaml> [--only CF-A,CF-B]");
  return { manifest: out.manifest, only: parseOnly(out.only) };
}

/** Host part of host:port (PUBSUB_EMULATOR_HOST) -> port. */
function hostPort(hostport) {
  const m = /^(.*):(\d+)$/.exec(String(hostport || "").trim());
  return m ? m[2] : null;
}

/**
 * The injected service environment of contract §3.4 (without the kit's own environment).
 */
export function injectedEnv(m, vars, pubsubProject, pubsubAvailable) {
  const env = {
    PLATFORM_TOKEN_JWKS_URL: vars.KIT_JWKS_URL,
    PLATFORM_TOKEN_ISSUER: "platform-api",
    PLATFORM_TOKEN_AUDIENCE: m.audience,
    PUBSUB_PROJECT_ID: pubsubProject,
    EVENT_TRANSPORT: "pubsub",
    OTEL_EXPORTER_OTLP_ENDPOINT: vars.KIT_OTLP_ENDPOINT,
    OTEL_TRACES_EXPORTER: "otlp",
    OTEL_BSP_SCHEDULE_DELAY: "200",
  };
  if (pubsubAvailable) env.PUBSUB_EMULATOR_HOST = vars.KIT_PUBSUB_HOST;
  const own = m.start.env[m.database.url_env];
  return { ...env, ...m.start.env, ...(own !== undefined ? { [m.database.url_env]: own } : {}) };
}

/** The environment handed to start.command: kit env minus every *DATABASE_URL, plus kit variables, plus injected. */
export function serviceEnvironment(kitEnv, vars, injected) {
  const base = Object.fromEntries(Object.entries(kitEnv).filter(([k]) => !/DATABASE_URL$/.test(k)));
  return { ...base, ...vars, ...injected };
}

export async function runKit(argv, { env = process.env, stdout = process.stdout } = {}) {
  const print = (l) => stdout.write(`${l}\n`);
  const log = (l) => process.stderr.write(`# ${l}\n`);
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    print(errorLine(e.message));
    return ERROR_EXIT;
  }
  const selected = new Set(args.only);
  const secrets = [];
  const rep = new Reporter(args.only, secrets);
  const st = { jwks: null, otlp: null, subscriber: null, service: null, m: null, cmdEnv: null };
  let error = null;
  print(`# platform-conformance-kit ${kitVersion()} checks ${args.only.join(",")}`);

  const run = (command, label) => runCommand(command, { cwd: st.m.dir, env: st.cmdEnv, label, secrets });

  try {
    // 1. manifest, issuer, JWKS server, OTLP receiver
    const { raw, dir } = loadManifestFile(args.manifest);
    const bind = env.KIT_BIND || "127.0.0.1";
    const runId = randomHex(4);
    const base = { ...env, KIT_RUN_ID: runId, KIT_SERVICE_PORT: String(await freePort()), KIT_DB_PORT: String(await freePort()) };
    if (typeof raw.kit_host !== "string" || !raw.kit_host) throw new ManifestError("kit_host is required (string)");
    let kitHost;
    try {
      kitHost = substitute(raw.kit_host, base, "kit_host");
    } catch (e) {
      throw new ManifestError(e.message);
    }
    if (typeof raw.audience !== "string" || typeof raw.tenant !== "string") throw new ManifestError("audience and tenant are required (strings)");
    const issuer = new Issuer({ audience: substitute(raw.audience, base, "audience"), tenant: substitute(raw.tenant, base, "tenant") });
    st.jwks = await startJwksServer(issuer.jwks(), bind);
    st.otlp = await startOtlpReceiver(bind, log);
    const pubsubHost = env.PUBSUB_EMULATOR_HOST || "";
    const pubsubPort = hostPort(pubsubHost);
    const vars = {
      KIT_RUN_ID: runId,
      KIT_SERVICE_PORT: base.KIT_SERVICE_PORT,
      KIT_DB_PORT: base.KIT_DB_PORT,
      KIT_JWKS_URL: `http://${kitHost}:${st.jwks.port}/jwks.json`,
      KIT_OTLP_ENDPOINT: `http://${kitHost}:${st.otlp.port}`,
      KIT_PUBSUB_HOST: pubsubPort ? `${kitHost}:${pubsubPort}` : "",
    };
    const m = resolveManifest(raw, dir, { ...env, ...vars }, selected);
    st.m = m;
    secrets.push(m.database.url);
    for (const [k, v] of Object.entries(m.start.env)) if (SECRETISH_NAME.test(k) || /:\/\/[^/\s]*@/.test(v)) secrets.push(v);
    const pubsubProject = env.PUBSUB_PROJECT_ID || "platform-conformance";
    const injected = injectedEnv(m, vars, pubsubProject, Boolean(pubsubPort));
    const serviceEnv = serviceEnvironment(env, vars, injected);
    st.cmdEnv = { ...env, ...vars, ...injected };
    log(`run ${runId}: service ${m.service}, audience ${m.audience}, kit listeners on ${bind}`);

    // 2. emulator subscriptions
    const eventsNeeded = EVENT_CHECKS.some((c) => selected.has(c));
    if (eventsNeeded) {
      if (!pubsubPort) throw new KitError("PUBSUB_EMULATOR_HOST (host:port) is required for CF-AUDIT and CF-EVENT-ENVELOPE");
      const topics = [...new Set([...m.events.topics, ...(selected.has("CF-AUDIT") ? ["audit.event.v1"] : [])])];
      st.subscriber = new Subscriber(new PubSubEmulator(pubsubHost, pubsubProject), runId);
      try {
        await st.subscriber.subscribe(topics);
      } catch (e) {
        throw new KitError(e.message);
      }
      st.subscriber.start();
    }

    // 3. setup
    if (m.setup) {
      const code = await run(m.setup.command, "setup");
      if (code !== 0) throw new KitError(`setup.command exited with code ${code}`);
    }

    // 4. start + /ready
    st.service = spawnService(m.start.command, { cwd: m.dir, env: serviceEnv, secrets });
    const readyUrl = `${m.base_url.replace(/\/+$/, "")}/ready`;
    const until = Date.now() + m.start.timeout_seconds * 1000;
    let readyOk = false;
    let last = null;
    while (Date.now() < until) {
      if (st.service.exit && st.service.exit.code !== 0) throw new KitError(`start.command exited with code ${st.service.exit.code} before /ready answered 200`);
      last = await request(readyUrl);
      if (last.status === 200) {
        readyOk = true;
        break;
      }
      await sleep(1000);
    }
    if (!readyOk) throw new KitError(`service never became ready: /ready ${last ? (last.status ? `answered ${last.status}` : `gave no response (${last.error})`) : "not polled"} within ${m.start.timeout_seconds} s`);
    log("service ready");

    // 5. seed, then the checks
    if (m.seed) {
      const code = await run(m.seed.command, "seed");
      if (code !== 0) throw new KitError(`seed.command exited with code ${code}`);
    }
    const secretEnv = { ...injected };
    delete secretEnv.PLATFORM_TOKEN_ISSUER;
    delete secretEnv.PLATFORM_TOKEN_AUDIENCE;
    const ctx = { m, issuer, rep, otlp: st.otlp, subscriber: st.subscriber, serviceEnv, secretEnv, readyOk, dbEnv: loadDatabaseEnv(), run, log };
    for (const [cf, fn] of CHECKS) {
      if (!selected.has(cf)) {
        if (cf === "CF-AUDIT" && selected.has("CF-EVENT-ENVELOPE")) await produceEvents(ctx);
        continue;
      }
      log(`${cf} ...`);
      try {
        await fn(ctx);
      } catch (e) {
        if (e instanceof KitError) throw e;
        throw new KitError(`internal error in ${cf}: ${e?.message ?? e}`);
      }
    }
  } catch (e) {
    error = e instanceof KitError || e instanceof ManifestError ? e.message : `internal error: ${e?.message ?? e}`;
  } finally {
    // 6. stop, teardown (also after an error)
    if (st.service) {
      if (st.m?.start.stop_command) {
        const code = await run(st.m.start.stop_command, "stop").catch(() => 1);
        if (code !== 0) log(`start.stop_command exited with code ${code}`);
      }
      await stopServiceGroup(st.service);
    }
    if (st.m?.teardown) {
      const code = await run(st.m.teardown.command, "teardown").catch(() => 1);
      if (code !== 0) log(`teardown.command exited with code ${code} (reported only)`);
    }
    await st.subscriber?.stop().catch(() => {});
    await st.otlp?.close();
    await st.jwks?.close();
  }

  if (error !== null) {
    print(errorLine(error, secrets));
    return ERROR_EXIT;
  }
  for (const l of rep.lines()) print(l);
  return rep.exitCode();
}

export { CF_IDS, redact };
