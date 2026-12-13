// Per-run test issuer (contract §3.1, §4). An Ed25519 key pair whose public half is the only JWKS entry, a second
// unlisted pair, and the platform at+jwt profile (iss platform-api, one audience, exp = iat + 300). Nothing here prints
// key or token material.
import crypto from "node:crypto";
import { randomHex } from "./util.mjs";

export const ISSUER = "platform-api";
export const TOKEN_TTL = 300;
const OTHER_AUDIENCES = ["iqw", "knowledge", "dopams", "forensic"];

export const TOKEN_CASES = [
  "valid",
  "alg-none",
  "hs256-jwks-key",
  "wrong-typ",
  "wrong-iss",
  "wrong-aud",
  "aud-array",
  "expired",
  "nbf-future",
  "unknown-kid",
  "bad-signature",
  "tampered-payload",
  "dlg-jwt",
  "no-token",
];

const b64u = (b) => Buffer.from(b).toString("base64url");
const encJson = (o) => b64u(JSON.stringify(o));

export function newKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  return { kid: `kit-${randomHex(8)}`, publicKey, privateKey, x };
}

export function publicJwk(key) {
  return { kty: "OKP", crv: "Ed25519", x: key.x, kid: key.kid, alg: "EdDSA", use: "sig" };
}

export function signEdDSA(header, payload, privateKey) {
  const input = `${encJson(header)}.${encJson(payload)}`;
  return `${input}.${b64u(crypto.sign(null, Buffer.from(input), privateKey))}`;
}

export function signHS256(header, payload, secret) {
  const input = `${encJson(header)}.${encJson(payload)}`;
  return `${input}.${b64u(crypto.createHmac("sha256", secret).update(input).digest())}`;
}

/** Splits a compact JWS into its decoded header and payload (for tests and tampering). */
export function decodeJws(token) {
  const [h, p, s] = String(token).split(".");
  return { header: JSON.parse(Buffer.from(h, "base64url")), payload: JSON.parse(Buffer.from(p, "base64url")), signature: s ?? "" };
}

export class Issuer {
  constructor({ audience, tenant, now = () => Date.now() }) {
    this.audience = audience;
    this.tenant = tenant;
    this.now = now;
    this.key = newKeyPair();
    this.unlisted = newKeyPair();
  }

  jwks() {
    return { keys: [publicJwk(this.key)] };
  }

  otherAudience() {
    return OTHER_AUDIENCES.find((a) => a !== this.audience);
  }

  /** The platform claims for a principal; `name` becomes preferred_username kit.<name>. */
  claims({ roles, nodes, name }, overrides = {}) {
    const iat = Math.floor(this.now() / 1000);
    return {
      iss: ISSUER,
      aud: this.audience,
      sub: crypto.randomUUID(),
      preferred_username: `kit.${name}`,
      roles: [...new Set(roles)],
      scope: { tenant: this.tenant, nodes: [...nodes] },
      postings: nodes.map((path) => ({ path, rank: null, rank_level: null, designation: null })),
      sid: crypto.randomUUID(),
      auth_time: iat,
      iat,
      exp: iat + TOKEN_TTL,
      jti: crypto.randomUUID(),
      ...overrides,
    };
  }

  header(extra = {}) {
    return { alg: "EdDSA", kid: this.key.kid, typ: "at+jwt", ...extra };
  }

  /** A valid at+jwt for the principal: { token, claims }. */
  mint(principal) {
    const claims = this.claims(principal);
    return { token: signEdDSA(this.header(), claims, this.key.privateKey), claims };
  }

  /**
   * The CF-TOKEN case token for the principal (contract §4). Returns { token|null, claims } — null means no
   * Authorization header (no-token).
   */
  variant(name, principal) {
    const now = Math.floor(this.now() / 1000);
    const c = this.claims({ ...principal, name: principal.name ?? name });
    const sign = (header, claims, key = this.key) => signEdDSA(header, claims, key.privateKey);
    switch (name) {
      case "valid":
        return { token: sign(this.header(), c), claims: c };
      case "alg-none":
        return { token: `${encJson({ alg: "none", kid: this.key.kid, typ: "at+jwt" })}.${encJson(c)}.`, claims: c };
      case "hs256-jwks-key":
        return { token: signHS256({ alg: "HS256", kid: this.key.kid, typ: "at+jwt" }, c, Buffer.from(this.key.x, "base64url")), claims: c };
      case "wrong-typ":
        return { token: sign(this.header({ typ: "JWT" }), c), claims: c };
      case "wrong-iss": {
        const w = { ...c, iss: "kit-not-the-platform" };
        return { token: sign(this.header(), w), claims: w };
      }
      case "wrong-aud": {
        const w = { ...c, aud: this.otherAudience() };
        return { token: sign(this.header(), w), claims: w };
      }
      case "aud-array": {
        const w = { ...c, aud: [this.audience] };
        return { token: sign(this.header(), w), claims: w };
      }
      case "expired": {
        const w = { ...c, auth_time: now - 900, iat: now - 900, exp: now - 600 };
        return { token: sign(this.header(), w), claims: w };
      }
      case "nbf-future": {
        const w = { ...c, nbf: now + 600 };
        return { token: sign(this.header(), w), claims: w };
      }
      case "unknown-kid":
        return { token: sign(this.header({ kid: this.unlisted.kid }), c, this.unlisted), claims: c };
      case "bad-signature":
        return { token: sign(this.header(), c, this.unlisted), claims: c };
      case "tampered-payload": {
        const [h, , s] = sign(this.header(), c).split(".");
        const w = { ...c, roles: [...c.roles, "kit-tampered-admin"] };
        return { token: `${h}.${encJson(w)}.${s}`, claims: w };
      }
      case "dlg-jwt": {
        const w = { ...c, act: { sub: "unlisted-service" } };
        return { token: sign(this.header({ typ: "dlg+jwt" }), w), claims: w };
      }
      case "no-token":
        return { token: null, claims: c };
      default:
        throw new Error(`unknown token case ${name}`);
    }
  }
}
