// Output format (contract §1): one line per case, `ok CF-<ID> <case>` or `FAIL CF-<ID> <case>: <reason>`; every other
// line starts with `#`; the last line is `# summary: <n> ok, <m> FAIL`; exit code = min(m, 100); `# error: <reason>`
// with exit 101 and no ok/FAIL lines on a manifest error or a service that never became ready.
import { redact } from "./util.mjs";

export const CF_IDS = [
  "CF-TOKEN",
  "CF-NO-LOCAL-LOGIN",
  "CF-SCOPE",
  "CF-TRACE",
  "CF-AUDIT",
  "CF-EVENT-ENVELOPE",
  "CF-NO-CROSS-DB",
  "CF-HEALTH",
];
export const ERROR_EXIT = 101;

/** Parses `--only CF-A,CF-B`; undefined/empty means every check. Throws on an unknown id. */
export function parseOnly(value) {
  if (value === undefined || value === null || String(value).trim() === "") return [...CF_IDS];
  const ids = String(value).split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !CF_IDS.includes(id));
  if (unknown.length) throw new Error(`--only names unknown check ids: ${unknown.join(", ")}`);
  return CF_IDS.filter((id) => ids.includes(id));
}

export function formatCase(c) {
  return c.ok ? `ok ${c.cf} ${c.name}` : `FAIL ${c.cf} ${c.name}: ${c.reason}`;
}

/** Collects case results for the selected checks; nothing is printed until the run ends. */
export class Reporter {
  constructor(only, secrets = []) {
    this.only = new Set(only);
    this.secrets = secrets;
    this.cases = [];
  }

  selected(cf) {
    return this.only.has(cf);
  }

  ok(cf, name) {
    this.record(cf, name, null);
  }

  fail(cf, name, reason) {
    this.record(cf, name, reason || "failed");
  }

  /** reason null/undefined = ok. Unselected checks are never recorded (--only). */
  record(cf, name, reason) {
    if (!this.selected(cf)) return;
    const safeName = redact(name, this.secrets).replace(/: /g, " ");
    if (reason === null || reason === undefined) this.cases.push({ cf, name: safeName, ok: true });
    else this.cases.push({ cf, name: safeName, ok: false, reason: redact(reason, this.secrets) || "failed" });
  }

  counts() {
    const fail = this.cases.filter((c) => !c.ok).length;
    return { ok: this.cases.length - fail, fail };
  }

  lines() {
    const { ok, fail } = this.counts();
    return [...this.cases.map(formatCase), `# summary: ${ok} ok, ${fail} FAIL`];
  }

  exitCode() {
    return Math.min(this.counts().fail, 100);
  }
}

export function errorLine(reason, secrets = []) {
  return `# error: ${redact(reason, secrets) || "unknown error"}`;
}
