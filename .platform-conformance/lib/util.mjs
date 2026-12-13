// Small shared helpers: randomness, sleeping, free ports, and the redaction every printed reason goes through
// (contract §1: never print a token, key, password or database URL).
import crypto from "node:crypto";
import net from "node:net";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const randomHex = (bytes) => crypto.randomBytes(bytes).toString("hex");
export const newCorrelationId = () => `kitcorr-${randomHex(12)}`;

/** A TCP port that was free on 127.0.0.1 a moment ago. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Thrown for a condition that ends the run with `# error` (contract §1: exit 101, no ok/FAIL lines). */
export class KitError extends Error {
  constructor(message) {
    super(message);
    this.name = "KitError";
  }
}

const TOKEN_RE = /eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){0,2}/g;
const URL_CREDS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*@/gi;

/**
 * Makes a text safe to print: one line, no JWS, no URL credentials, none of the registered secret values, bounded length.
 * `secrets` holds literal values (database URLs, env values) to blank out wherever they occur.
 */
export function redact(text, secrets = []) {
  let s = String(text ?? "");
  for (const v of secrets) if (typeof v === "string" && v.length >= 4) s = s.split(v).join("<redacted>");
  s = s.replace(TOKEN_RE, "<token>").replace(URL_CREDS_RE, "$1<redacted>@");
  s = s.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return s.length > 300 ? `${s.slice(0, 297)}...` : s;
}
