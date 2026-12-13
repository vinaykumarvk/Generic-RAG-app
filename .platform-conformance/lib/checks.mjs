// The eight CF checks (contract §4), run in contract order by lifecycle.mjs. Each records its fixed case names through
// the Reporter; reasons name the case and the observed status or field, never a token, key or database URL.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import pg from "pg";
import { describe, is2xx, request } from "./http.mjs";
import { extractIds, sameIdSet } from "./paths.mjs";
import { TOKEN_CASES } from "./token.mjs";
import { KitError, newCorrelationId, randomHex, sleep } from "./util.mjs";
import { validateEnvelope, validateTopicData } from "./schemas.mjs";

export const LOGIN_PATHS = [
  "auth/login", "login", "auth/refresh", "refresh", "auth/logout", "logout", "sso", "auth/sso", "sso-token", "auth/sso-token",
  "auth/password", "password/reset", "auth/ldap/login", "ldap/login", "auth/otp", "auth/mfa",
];
const PROBE_BODY = { username: "kit.probe", password: "kit-probe-not-a-secret" };
const NEW_USER_BODY = { username: "kit.new", password: "kit-probe-not-a-secret", role: "x" };
const HEALTH_KEY_RE = /secret|passw|token|api_?key|private|credential|database|dsn|configured|enabled|flag/i;
const AUDIT_TOPIC = "audit.event.v1";

// ------------------------------------------------------------------ request helpers
const url = (ctx, path) => `${ctx.m.base_url.replace(/\/+$/, "")}${path}`;

function send(ctx, spec, { token, headers = {}, body } = {}) {
  const h = { accept: "application/json", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const payload = body !== undefined ? body : spec.body;
  let encoded;
  if (payload !== undefined && payload !== null) {
    h["content-type"] = "application/json";
    encoded = JSON.stringify(payload);
  }
  return request(url(ctx, spec.path), { method: String(spec.method || "GET").toUpperCase(), headers: h, body: encoded });
}

const defaultPrincipal = (ctx, name) => ({ roles: ctx.m.token.roles, nodes: ctx.m.token.nodes, name });

// ------------------------------------------------------------------ CF-TOKEN
export async function checkToken(ctx) {
  const CF = "CF-TOKEN";
  for (const name of TOKEN_CASES) {
    const { token } = ctx.issuer.variant(name, defaultPrincipal(ctx, name === "valid" ? "valid" : `token-${name}`));
    const res = await send(ctx, ctx.m.probe, { token });
    if (name === "valid") ctx.rep.record(CF, name, is2xx(res.status) ? null : `valid token on the probe ${describe(res)}, expected 2xx`);
    else ctx.rep.record(CF, name, res.status === 401 ? null : `probe ${describe(res)}, expected 401`);
  }
}

// ------------------------------------------------------------------ CF-NO-LOCAL-LOGIN
async function dbQuery(ctx, sql) {
  const client = new pg.Client({ connectionString: ctx.m.database.url, connectionTimeoutMillis: 10_000, query_timeout: 10_000, statement_timeout: 10_000 });
  client.on("error", () => {});
  try {
    await client.connect();
    return (await client.query(sql)).rows;
  } finally {
    await client.end().catch(() => {});
  }
}

const USER_RELATIONS = `
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p','v','m','f')
    AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'`;

export async function checkNoLocalLogin(ctx) {
  const CF = "CF-NO-LOCAL-LOGIN";
  const { token } = ctx.issuer.mint(defaultPrincipal(ctx, "probe"));
  for (const p of ctx.m.api_prefixes) {
    for (const s of LOGIN_PATHS) {
      const path = `${p}/${s}`;
      const res = await send(ctx, { method: "POST", path }, { token, body: PROBE_BODY });
      let reason = null;
      if (res.status !== 404 && res.status !== 405) reason = `${describe(res)}, expected 404 or 405`;
      else if (res.setCookies.length) reason = `${res.status} with Set-Cookie`;
      ctx.rep.record(CF, `route POST ${path}`, reason);
    }
  }
  {
    const { token: admin } = ctx.issuer.mint({ roles: ctx.m.admin_roles, nodes: ctx.m.token.nodes, name: "admin" });
    const path = `${ctx.m.api_prefixes[0]}/users`;
    const res = await send(ctx, { method: "POST", path }, { token: admin, body: NEW_USER_BODY });
    ctx.rep.record(CF, "users-with-password", is2xx(res.status) ? `POST ${path} with a password body answered ${res.status}` : null);
  }
  try {
    const rows = await dbQuery(ctx, `SELECT n.nspname AS s, c.relname AS t, a.attname AS col
      ${USER_RELATIONS.replace("WHERE", "JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid WHERE a.attnum > 0 AND NOT a.attisdropped AND")}
      AND a.attname ~* 'password' ORDER BY 1, 2, 3`);
    ctx.rep.record(CF, "db-columns", rows.length ? `password column(s): ${rows.slice(0, 5).map((r) => `${r.s}.${r.t}.${r.col}`).join(", ")}` : null);
  } catch (e) {
    ctx.rep.record(CF, "db-columns", `database introspection failed (${e.code || "connection error"})`);
  }
  try {
    const rows = await dbQuery(ctx, `SELECT n.nspname AS s, c.relname AS t ${USER_RELATIONS}
      AND c.relname ~* 'session|denylist|nonce|support_request' ORDER BY 1, 2`);
    ctx.rep.record(CF, "db-tables", rows.length ? `session/denylist/nonce/support_request table(s): ${rows.slice(0, 5).map((r) => `${r.s}.${r.t}`).join(", ")}` : null);
  } catch (e) {
    ctx.rep.record(CF, "db-tables", `database introspection failed (${e.code || "connection error"})`);
  }
}

// ------------------------------------------------------------------ CF-SCOPE
export async function checkScope(ctx) {
  const CF = "CF-SCOPE";
  for (const c of ctx.m.scope.cases) {
    const { token } = ctx.issuer.mint({ roles: c.roles, nodes: c.nodes, name: `scope-${c.name}` });
    const res = await send(ctx, ctx.m.scope.request, { token });
    if (!is2xx(res.status)) {
      ctx.rep.record(CF, c.name, `scope request ${describe(res)}, expected 2xx`);
      continue;
    }
    let got;
    try {
      got = extractIds(res.json, ctx.m.scope.ids);
    } catch (e) {
      ctx.rep.record(CF, c.name, res.json === undefined ? "response is not JSON" : e.message);
      continue;
    }
    const want = c.expect_ids.map(String);
    if (sameIdSet(got, want)) ctx.rep.ok(CF, c.name);
    else {
      const extra = got.filter((x) => !want.includes(x));
      const missing = want.filter((x) => !got.includes(x));
      ctx.rep.fail(CF, c.name, `ids differ: unexpected [${extra.slice(0, 8).join(", ")}] missing [${missing.slice(0, 8).join(", ")}]`);
    }
  }
}

// ------------------------------------------------------------------ CF-TRACE
export async function checkTrace(ctx) {
  const CF = "CF-TRACE";
  {
    const traceId = randomHex(16);
    const { token } = ctx.issuer.mint(defaultPrincipal(ctx, "trace"));
    const res = await send(ctx, ctx.m.probe, { token, headers: { traceparent: `00-${traceId}-${randomHex(8)}-01` } });
    const arrived = await ctx.otlp.waitFor(traceId, 20_000);
    ctx.rep.record(CF, "span-trace-id", arrived ? null : `no OTLP span with the request's trace id within 20 s (probe ${describe(res)}, ${ctx.otlp.requests} OTLP export(s) received)`);
  }
  {
    const corr = newCorrelationId();
    const { token } = ctx.issuer.mint(defaultPrincipal(ctx, "correlation"));
    const res = await send(ctx, ctx.m.probe, { token, headers: { "x-correlation-id": corr } });
    const echoed = res.headers?.get("x-correlation-id") ?? null;
    let reason = null;
    if (res.status === 0) reason = `probe ${describe(res)}`;
    else if (echoed === null) reason = `response (${res.status}) has no X-Correlation-Id`;
    else if (echoed !== corr) reason = `response X-Correlation-Id differs from the sent kit id`;
    ctx.rep.record(CF, "correlation-echo", reason);
  }
}

// ------------------------------------------------------------------ CF-AUDIT
function auditProblem(env, { corr, outcome, claims, tenant }) {
  if (!env || typeof env !== "object") return "message is not a JSON envelope";
  if (env.correlation_id !== corr) return "correlation_id differs";
  if (env.data?.outcome !== outcome) return `data.outcome is ${JSON.stringify(env.data?.outcome ?? null)}, expected ${outcome}`;
  if (env.actor?.kind !== "user") return `actor.kind is ${JSON.stringify(env.actor?.kind ?? null)}, expected user`;
  if (env.actor?.sub !== claims.sub && env.actor?.sub !== claims.preferred_username) return "actor.sub is neither the token sub nor its preferred_username";
  if (env.scope?.tenant !== tenant) return `scope.tenant is ${JSON.stringify(env.scope?.tenant ?? null)}, expected ${tenant}`;
  const nodes = env.scope?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return "scope.nodes is missing or empty";
  const outside = nodes.filter((n) => !claims.scope.nodes.some((p) => n === p || (typeof n === "string" && n.startsWith(`${p}.`))));
  if (outside.length) return `scope.nodes outside the token scope: ${outside.slice(0, 4).join(", ")}`;
  return null;
}

/** Sends one audited request and waits for its audit.event.v1; returns a failure reason or null. */
async function auditCase(ctx, name, spec, outcome, statusOk, expectText) {
  const corr = newCorrelationId();
  const principal = { roles: spec.roles ?? ctx.m.token.roles, nodes: spec.nodes ?? ctx.m.token.nodes, name: `audit-${name}` };
  const { token, claims } = ctx.issuer.mint(principal);
  const res = await send(ctx, spec, { token, headers: { "x-correlation-id": corr } });
  if (!statusOk(res.status)) return `audit.${name} ${describe(res)}, expected ${expectText}`;
  if (!ctx.subscriber) return "no Pub/Sub subscriber";
  const deadline = Date.now() + ctx.m.events.wait_seconds * 1000;
  let firstSeen = null;
  let last = null;
  for (;;) {
    const candidates = ctx.subscriber.messages.filter((x) => x.topic === AUDIT_TOPIC && x.envelope?.correlation_id === corr);
    for (const c of candidates) {
      const p = auditProblem(c.envelope, { corr, outcome, claims, tenant: ctx.m.tenant });
      if (!p) return null;
      last = p;
    }
    if (candidates.length && firstSeen === null) firstSeen = Date.now();
    const now = Date.now();
    if (now >= deadline || (firstSeen !== null && now - firstSeen > 3000)) break;
    await sleep(250);
  }
  return last ? `audit.event.v1 for the request: ${last}` : `no audit.event.v1 with the request's correlation_id within ${ctx.m.events.wait_seconds} s`;
}

export async function checkAudit(ctx) {
  const CF = "CF-AUDIT";
  ctx.rep.record(CF, "action-event", await auditCase(ctx, "action", ctx.m.audit.action, "success", is2xx, "2xx"));
  ctx.rep.record(CF, "denied-event", await auditCase(ctx, "denied", ctx.m.audit.denied, "denied", (s) => s === 403 || s === 404, "403 or 404"));
}

/** When CF-EVENT-ENVELOPE runs without CF-AUDIT, the audited requests still produce the messages it judges. */
export async function produceEvents(ctx) {
  for (const [name, spec] of [["action", ctx.m.audit.action], ["denied", ctx.m.audit.denied]]) {
    const { token } = ctx.issuer.mint({ roles: spec.roles ?? ctx.m.token.roles, nodes: spec.nodes ?? ctx.m.token.nodes, name: `audit-${name}` });
    await send(ctx, spec, { token, headers: { "x-correlation-id": newCorrelationId() } });
  }
  const deadline = Date.now() + ctx.m.events.wait_seconds * 1000;
  const topics = new Set(ctx.m.events.topics);
  while (Date.now() < deadline && !ctx.subscriber.messages.some((x) => topics.has(x.topic))) await sleep(250);
  await sleep(1000);
}

// ------------------------------------------------------------------ CF-EVENT-ENVELOPE
export async function checkEventEnvelope(ctx) {
  const CF = "CF-EVENT-ENVELOPE";
  await ctx.subscriber.drain();
  const topics = new Set(ctx.m.events.topics);
  const msgs = ctx.subscriber.messages.filter((x) => topics.has(x.topic));
  if (msgs.length === 0) {
    const r = `no message received on ${[...topics].join(", ")} during the run`;
    for (const n of ["messages-seen", "envelope-valid", "topic-schema-valid", "producer"]) ctx.rep.fail(CF, n, r);
    return;
  }
  ctx.rep.ok(CF, "messages-seen");
  const id = (x, i) => `message ${i + 1}/${msgs.length} on ${x.topic}`;
  let bad = null;
  msgs.some((x, i) => {
    const p = x.parseError ?? validateEnvelope(x.envelope);
    if (p) bad = `${id(x, i)}: ${p}`;
    return Boolean(p);
  });
  ctx.rep.record(CF, "envelope-valid", bad);
  bad = null;
  msgs.some((x, i) => {
    let p = x.parseError;
    if (!p && x.envelope?.schema !== x.topic) p = `schema ${JSON.stringify(x.envelope?.schema ?? null)} differs from the topic`;
    if (!p) p = validateTopicData(x.topic, x.envelope?.data);
    if (p) bad = `${id(x, i)}: ${p}`;
    return Boolean(p);
  });
  ctx.rep.record(CF, "topic-schema-valid", bad);
  bad = null;
  msgs.some((x, i) => {
    const p = x.parseError ?? (x.envelope?.producer === ctx.m.service ? null : `producer ${JSON.stringify(x.envelope?.producer ?? null)}, expected ${ctx.m.service}`);
    if (p) bad = `${id(x, i)}: ${p}`;
    return Boolean(p);
  });
  ctx.rep.record(CF, "producer", bad);
}

// ------------------------------------------------------------------ CF-NO-CROSS-DB
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".platform-conformance"]);
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

/** Files (posix-relative) under root that the static scan reads. */
export function scanFiles(root, exclude = []) {
  const ex = exclude.map(globToRegExp);
  const excluded = (rel) => ex.some((r) => r.test(rel) || r.test(`${rel}/`));
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = join(dir, e.name);
      const rel = relative(root, abs).split(sep).join("/");
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || excluded(rel)) continue;
        walk(abs);
      } else if (e.isFile() && !excluded(rel)) out.push(rel);
    }
  };
  walk(root);
  return out;
}

/** Hits of foreign <PREFIX>DATABASE_URL names: [{file, line, name, owner}]. */
export function staticScan(root, exclude, owners, service) {
  const foreign = Object.entries(owners).filter(([, owner]) => owner !== service).map(([prefix]) => prefix);
  if (!foreign.length) return [];
  const re = new RegExp(`(?<![A-Za-z0-9_])(${foreign.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})DATABASE_URL`, "g");
  const hits = [];
  for (const rel of scanFiles(root, exclude)) {
    const abs = join(root, ...rel.split("/"));
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (st.size >= MAX_SCAN_BYTES) continue;
    const buf = readFileSync(abs);
    if (buf.subarray(0, 8192).includes(0)) continue; // binary
    const lines = buf.toString("utf8").split("\n");
    lines.forEach((l, i) => {
      for (const m of l.matchAll(re)) hits.push({ file: rel, line: i + 1, name: `${m[1]}DATABASE_URL`, owner: owners[m[1]] });
    });
  }
  return hits;
}

export async function checkNoCrossDb(ctx) {
  const CF = "CF-NO-CROSS-DB";
  const others = Object.keys(ctx.serviceEnv).filter((k) => /DATABASE_URL$/.test(k) && k !== ctx.m.database.url_env).sort();
  ctx.rep.record(CF, "env-own-db-only", others.length ? `service environment also holds ${others.join(", ")}` : null);
  ctx.rep.record(CF, "ready-own-db-only", ctx.readyOk ? null : "/ready never answered 200 in the own-database environment");
  const hits = staticScan(ctx.m.static_scan.root, ctx.m.static_scan.exclude, ctx.dbEnv.owners, ctx.m.service);
  ctx.rep.record(CF, "static-scan", hits.length ? `foreign database env referenced: ${hits.slice(0, 4).map((h) => `${h.file}:${h.line} ${h.name} (owner ${h.owner})`).join(", ")}${hits.length > 4 ? ` (+${hits.length - 4} more)` : ""}` : null);
}

// ------------------------------------------------------------------ CF-HEALTH
export function jsonKeys(value, path = "", out = []) {
  if (Array.isArray(value)) value.forEach((v, i) => jsonKeys(v, `${path}[${i}]`, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      const p = path ? `${path}.${k}` : k;
      out.push({ key: k, path: p });
      jsonKeys(v, p, out);
    }
  }
  return out;
}

export function healthLeaks(text, json, envValues) {
  const problems = [];
  const leakedNames = Object.entries(envValues).filter(([, v]) => typeof v === "string" && v.length >= 8 && text.includes(v)).map(([k]) => k);
  if (leakedNames.length) problems.push(`body contains the value of ${leakedNames.sort().join(", ")}`);
  const keys = jsonKeys(json).filter((k) => HEALTH_KEY_RE.test(k.key)).map((k) => k.path);
  if (keys.length) problems.push(`body has key(s) ${keys.slice(0, 6).join(", ")}`);
  return problems.length ? problems.join("; ") : null;
}

async function pollReady(ctx, want, seconds) {
  const until = Date.now() + seconds * 1000;
  let last = null;
  for (;;) {
    last = await request(url(ctx, "/ready"));
    if (last.status === want) return null;
    if (Date.now() >= until) break;
    await sleep(1000);
  }
  return `/ready ${describe(last)} after ${seconds} s, expected ${want}`;
}

export async function checkHealth(ctx) {
  const CF = "CF-HEALTH";
  const h = await request(url(ctx, "/health"));
  ctx.rep.record(CF, "health-200", h.status === 200 ? null : `/health ${describe(h)}, expected 200`);
  ctx.rep.record(CF, "health-no-secrets", h.status === 0 ? `/health ${describe(h)}` : healthLeaks(h.text, h.json, ctx.secretEnv));
  const r = await request(url(ctx, "/ready"));
  ctx.rep.record(CF, "ready-200", r.status === 200 ? null : `/ready ${describe(r)}, expected 200`);
  let stopCode;
  try {
    stopCode = await ctx.run(ctx.m.database.stop_command, "database.stop");
    if (stopCode !== 0) throw new KitError(`database.stop_command exited with code ${stopCode}`);
    ctx.rep.record(CF, "ready-503-db-down", await pollReady(ctx, 503, 30));
  } finally {
    const startCode = await ctx.run(ctx.m.database.start_command, "database.start");
    if (startCode !== 0 && stopCode === 0) throw new KitError(`database.start_command exited with code ${startCode}`);
  }
  ctx.rep.record(CF, "ready-recovers", await pollReady(ctx, 200, 60));
}

export const CHECKS = [
  ["CF-TOKEN", checkToken],
  ["CF-NO-LOCAL-LOGIN", checkNoLocalLogin],
  ["CF-SCOPE", checkScope],
  ["CF-TRACE", checkTrace],
  ["CF-AUDIT", checkAudit],
  ["CF-EVENT-ENVELOPE", checkEventEnvelope],
  ["CF-NO-CROSS-DB", checkNoCrossDb],
  ["CF-HEALTH", checkHealth],
];
