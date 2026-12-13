// platform-conformance.yaml, kit_manifest: 1 (contract §2). loadManifestFile parses; resolveManifest substitutes and
// validates against the selected checks. Every problem is reported by location, never by value.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import YAML from "yaml";
import { parsePath } from "./paths.mjs";
import { substituteDeep } from "./substitute.mjs";

export class ManifestError extends Error {
  constructor(message) {
    super(message);
    this.name = "ManifestError";
  }
}

export const REQUIRED_SCOPE_CASES = ["station", "district", "state", "other"];
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

export function loadManifestFile(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new ManifestError(`cannot read manifest (${e.code || "read error"})`);
  }
  let doc;
  try {
    doc = YAML.parse(text);
  } catch (e) {
    throw new ManifestError(`manifest is not valid YAML (${String(e.message).split("\n")[0]})`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ManifestError("manifest is not a mapping");
  return { raw: doc, dir: dirname(resolve(path)) };
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.length > 0;
const isStrArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * Substitutes the raw manifest with vars and validates it; returns the normalised manifest.
 * `selected` (a Set of CF ids) decides which sections are required.
 */
export function resolveManifest(raw, dir, vars, selected) {
  if (raw.kit_manifest !== 1) throw new ManifestError("kit_manifest must be 1");
  let m;
  try {
    m = substituteDeep(raw, vars);
  } catch (e) {
    throw new ManifestError(e.message);
  }
  const errs = [];
  const need = (cond, msg) => {
    if (!cond) errs.push(msg);
  };
  const request = (r, at, { body = true, principal = false } = {}) => {
    if (!isObj(r)) return errs.push(`${at} must be a mapping`);
    need(isStr(r.method) && METHODS.includes(r.method.toUpperCase()), `${at}.method must be an HTTP method`);
    need(isStr(r.path) && r.path.startsWith("/"), `${at}.path must start with /`);
    if (!body) need(r.body === undefined, `${at}.body is not allowed`);
    if (principal) {
      need(r.roles === undefined || isStrArray(r.roles), `${at}.roles must be a list of strings`);
      need(r.nodes === undefined || isStrArray(r.nodes), `${at}.nodes must be a list of strings`);
    }
  };
  const command = (c, at) => {
    if (c === undefined || c === null) return;
    need(isObj(c) && isStr(c.command), `${at}.command must be a string`);
  };

  for (const k of ["service", "audience", "tenant", "kit_host", "base_url"]) need(isStr(m[k]), `${k} is required (string)`);
  if (isStr(m.base_url)) {
    try {
      const u = new URL(m.base_url);
      need(u.protocol === "http:" || u.protocol === "https:", "base_url must be http(s)");
    } catch {
      errs.push("base_url is not a URL");
    }
  }
  need(m.api_prefixes === undefined || (isStrArray(m.api_prefixes) && m.api_prefixes.length > 0), "api_prefixes must be a non-empty list of strings");
  for (const p of isStrArray(m.api_prefixes) ? m.api_prefixes : []) need(p === "" || (p.startsWith("/") && !p.endsWith("/")), `api_prefixes entry '${p}' must be "" or /path without a trailing /`);
  command(m.setup, "setup");
  command(m.seed, "seed");
  command(m.teardown, "teardown");
  if (!isObj(m.start)) errs.push("start is required");
  else {
    need(isStr(m.start.command), "start.command is required");
    need(m.start.stop_command === undefined || isStr(m.start.stop_command), "start.stop_command must be a string");
    need(m.start.env === undefined || (isObj(m.start.env) && Object.values(m.start.env).every((v) => ["string", "number", "boolean"].includes(typeof v))), "start.env must map names to scalar values");
    need(m.start.timeout_seconds === undefined || (Number.isFinite(m.start.timeout_seconds) && m.start.timeout_seconds > 0), "start.timeout_seconds must be a positive number");
  }
  if (!isObj(m.database)) errs.push("database is required");
  else {
    need(isStr(m.database.url_env) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(m.database.url_env), "database.url_env must be an env name");
    need(isStr(m.database.url), "database.url is required");
    if (selected.has("CF-HEALTH")) {
      need(isStr(m.database.stop_command), "database.stop_command is required");
      need(isStr(m.database.start_command), "database.start_command is required");
    }
  }
  if (!isObj(m.token)) errs.push("token is required");
  else {
    need(isStrArray(m.token.roles), "token.roles must be a list of strings");
    need(isStrArray(m.token.nodes) && m.token.nodes.length > 0, "token.nodes must be a non-empty list of strings");
  }
  need(m.admin_roles === undefined || isStrArray(m.admin_roles), "admin_roles must be a list of strings");
  if (m.probe !== undefined) request(m.probe, "probe");
  if (!isObj(m.scope)) errs.push("scope is required");
  else {
    request(m.scope.request, "scope.request");
    for (const k of ["ids", "node_field"]) {
      if (k === "node_field" && m.scope[k] === undefined) continue;
      try {
        parsePath(m.scope[k]);
      } catch {
        errs.push(`scope.${k} must be a path expression`);
      }
    }
    if (!Array.isArray(m.scope.cases)) errs.push("scope.cases must be a list");
    else {
      const names = new Set();
      m.scope.cases.forEach((c, i) => {
        const at = `scope.cases[${i}]`;
        if (!isObj(c)) return errs.push(`${at} must be a mapping`);
        need(isStr(c.name) && /^[A-Za-z0-9_.-]+$/.test(c.name), `${at}.name must be a word`);
        if (names.has(c.name)) errs.push(`${at}.name '${c.name}' is duplicated`);
        names.add(c.name);
        need(isStrArray(c.roles), `${at}.roles must be a list of strings`);
        need(isStrArray(c.nodes), `${at}.nodes must be a list of strings`);
        need(Array.isArray(c.expect_ids) && c.expect_ids.every((x) => ["string", "number"].includes(typeof x)), `${at}.expect_ids must be a list`);
      });
      for (const n of REQUIRED_SCOPE_CASES) need(names.has(n), `scope.cases must include '${n}'`);
    }
  }
  if (selected.has("CF-AUDIT") || selected.has("CF-EVENT-ENVELOPE")) {
    if (!isObj(m.audit)) errs.push("audit is required");
    else {
      request(m.audit.action, "audit.action", { principal: true });
      request(m.audit.denied, "audit.denied", { principal: true });
    }
  }
  if (selected.has("CF-AUDIT") || selected.has("CF-EVENT-ENVELOPE")) {
    if (!isObj(m.events)) errs.push("events is required");
    else {
      need(isStrArray(m.events.topics) && m.events.topics.length > 0 && m.events.topics.every((t) => /^[a-z][a-z0-9_.-]*$/.test(t)), "events.topics must be a non-empty list of topic names");
      need(m.events.wait_seconds === undefined || (Number.isFinite(m.events.wait_seconds) && m.events.wait_seconds > 0 && m.events.wait_seconds <= 60), "events.wait_seconds must be 1..60");
    }
  }
  if (m.static_scan !== undefined) {
    need(isObj(m.static_scan), "static_scan must be a mapping");
    if (isObj(m.static_scan)) {
      need(m.static_scan.root === undefined || isStr(m.static_scan.root), "static_scan.root must be a path");
      need(m.static_scan.exclude === undefined || isStrArray(m.static_scan.exclude), "static_scan.exclude must be a list of globs");
    }
  }
  if (errs.length) throw new ManifestError(`manifest invalid: ${errs.slice(0, 6).join("; ")}${errs.length > 6 ? ` (+${errs.length - 6} more)` : ""}`);

  return {
    ...m,
    dir,
    api_prefixes: m.api_prefixes ?? [""],
    admin_roles: m.admin_roles ?? m.token.roles,
    probe: m.probe ?? m.scope.request,
    start: { ...m.start, env: Object.fromEntries(Object.entries(m.start.env ?? {}).map(([k, v]) => [k, String(v)])), timeout_seconds: m.start.timeout_seconds ?? 120 },
    events: m.events ? { ...m.events, wait_seconds: m.events.wait_seconds ?? 30 } : { topics: [], wait_seconds: 30 },
    static_scan: { root: resolve(dir, m.static_scan?.root ?? "."), exclude: m.static_scan?.exclude ?? [] },
  };
}
