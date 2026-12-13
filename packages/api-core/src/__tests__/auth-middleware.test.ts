/**
 * Platform access-token verifier (ADR-006 D-P6-6, CF-TOKEN). Tokens are minted here with jose and a throwaway Ed25519
 * key, the way platform-api mints them; the remote JWKS is served from a local HTTP server.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import Fastify, { FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from "jose";
import type { JWK } from "jose";
import {
  ACCESS_TOKEN_COOKIE,
  PlatformTokenError,
  clearanceFromRoles,
  createAuthMiddleware,
  createPlatformTokenVerifier,
  isAllowedJwksUrl,
  userTypeFromRoles,
} from "../middleware/auth-middleware";
import type { QueryFn } from "../types";

type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

let signingKey: Key;
let otherKey: Key;
let publicJwk: JWK;
const KID = "test-kid-1";
let jwksServer: http.Server;
let jwksUrl: string;

beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: "EdDSA", use: "sig" };
  otherKey = (await generateKeyPair("EdDSA", { crv: "Ed25519" })).privateKey;
  jwksServer = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  jwksUrl = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}/jwks.json`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
});

interface MintOptions {
  key?: Key;
  kid?: string;
  typ?: string;
  claims?: Record<string, unknown>;
  iat?: number;
  exp?: number;
}

const now = () => Math.floor(Date.now() / 1000);

function baseClaims(): Record<string, unknown> {
  return {
    iss: "platform-api",
    aud: "knowledge",
    sub: randomUUID(),
    preferred_username: "officer.one",
    name: "Officer One",
    roles: ["viewer"],
    scope: { tenant: "ap", nodes: ["ap.d01.s011"] },
    postings: [{ path: "ap.d01.s011", rank: null, rank_level: null, designation: null }],
    sid: randomUUID(),
    jti: randomUUID(),
  };
}

async function mint(opts: MintOptions = {}): Promise<string> {
  const iat = opts.iat ?? now();
  const claims = { ...baseClaims(), iat, exp: opts.exp ?? iat + 300, ...(opts.claims ?? {}) };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "EdDSA", kid: opts.kid ?? KID, typ: opts.typ ?? "at+jwt" })
    .sign(opts.key ?? signingKey);
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "accepted";
  } catch (err) {
    return err instanceof PlatformTokenError ? err.code : `unexpected: ${String(err)}`;
  }
}

describe("createPlatformTokenVerifier (CF-TOKEN)", () => {
  const verifier = () => createPlatformTokenVerifier({ jwksUrl, nodeEnv: "test" });

  it("accepts a valid at+jwt from the remote JWKS (createRemoteJWKSet)", async () => {
    const v = verifier();
    expect(v.configured).toBe(true);
    const claims = await v.verify(await mint());
    expect(claims.preferred_username).toBe("officer.one");
    expect(claims.roles).toEqual(["viewer"]);
    expect(claims.scope.nodes).toEqual(["ap.d01.s011"]);
  });

  it("rejects alg none", async () => {
    const payload = { ...baseClaims(), iat: now(), exp: now() + 300 };
    const token = `${b64url(JSON.stringify({ alg: "none", kid: KID, typ: "at+jwt" }))}.${b64url(JSON.stringify(payload))}.`;
    expect(await codeOf(verifier().verify(token))).toBe("TOKEN_INVALID");
  });

  it("rejects HS256 signed with the published public key bytes", async () => {
    const hmacKey = Buffer.from(publicJwk.x as string, "base64url");
    const token = await new SignJWT({ ...baseClaims() })
      .setProtectedHeader({ alg: "HS256", kid: KID, typ: "at+jwt" })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(hmacKey);
    expect(await codeOf(verifier().verify(token))).toBe("TOKEN_INVALID");
  });

  it("rejects a token whose typ is not at+jwt (JWT, dlg+jwt)", async () => {
    expect(await codeOf(verifier().verify(await mint({ typ: "JWT" })))).toBe("TOKEN_TYPE");
    expect(
      await codeOf(verifier().verify(await mint({ typ: "dlg+jwt", claims: { act: { sub: "unlisted-service" } } }))),
    ).toBe("TOKEN_TYPE");
  });

  it("rejects an act claim even on an at+jwt", async () => {
    expect(await codeOf(verifier().verify(await mint({ claims: { act: { sub: "svc" } } })))).toBe("TOKEN_INVALID");
  });

  it("rejects the wrong issuer", async () => {
    expect(await codeOf(verifier().verify(await mint({ claims: { iss: "someone-else" } })))).toBe("TOKEN_INVALID");
  });

  it("rejects another audience and an audience array", async () => {
    expect(await codeOf(verifier().verify(await mint({ claims: { aud: "iqw" } })))).toBe("TOKEN_AUDIENCE");
    expect(await codeOf(verifier().verify(await mint({ claims: { aud: ["knowledge"] } })))).toBe("TOKEN_AUDIENCE");
  });

  it("rejects an expired token as TOKEN_EXPIRED (the browser refreshes once)", async () => {
    expect(await codeOf(verifier().verify(await mint({ iat: now() - 900, exp: now() - 600 })))).toBe("TOKEN_EXPIRED");
  });

  it("accepts within the 30 s clock tolerance and rejects a token older than 330 s", async () => {
    expect(await codeOf(verifier().verify(await mint({ iat: now() - 320, exp: now() - 20 })))).toBe("accepted");
    expect(await codeOf(verifier().verify(await mint({ iat: now() - 340, exp: now() + 10 })))).not.toBe("accepted");
  });

  it("rejects nbf in the future", async () => {
    expect(await codeOf(verifier().verify(await mint({ claims: { nbf: now() + 600 } })))).toBe("TOKEN_INVALID");
  });

  it("rejects an unknown kid and a bad signature under the published kid", async () => {
    expect(await codeOf(verifier().verify(await mint({ key: otherKey, kid: "unlisted" })))).toBe("TOKEN_INVALID");
    expect(await codeOf(verifier().verify(await mint({ key: otherKey })))).toBe("TOKEN_INVALID");
  });

  it("rejects a payload edited after signing", async () => {
    const [h, , s] = (await mint()).split(".");
    const edited = b64url(JSON.stringify({ ...baseClaims(), roles: ["admin"], iat: now(), exp: now() + 300 }));
    expect(await codeOf(verifier().verify(`${h}.${edited}.${s}`))).toBe("TOKEN_INVALID");
  });

  it("rejects missing claims (roles, scope, preferred_username) and a lifetime over 300 s", async () => {
    expect(await codeOf(verifier().verify(await mint({ claims: { roles: "viewer" } })))).toBe("TOKEN_INVALID");
    expect(await codeOf(verifier().verify(await mint({ claims: { scope: { tenant: "ap" } } })))).toBe("TOKEN_INVALID");
    expect(await codeOf(verifier().verify(await mint({ claims: { preferred_username: "" } })))).toBe("TOKEN_INVALID");
    expect(await codeOf(verifier().verify(await mint({ exp: now() + 3600 })))).toBe("TOKEN_INVALID");
  });

  it("rejects an embedded jwk header and garbage", async () => {
    const token = await new SignJWT({ ...baseClaims(), iat: now(), exp: now() + 300 })
      .setProtectedHeader({ alg: "EdDSA", kid: KID, typ: "at+jwt", jwk: publicJwk as JWK })
      .sign(signingKey);
    expect(await codeOf(verifier().verify(token))).toBe("TOKEN_INVALID");
    expect(await codeOf(verifier().verify("not-a-token"))).toBe("TOKEN_INVALID");
  });

  it("fails closed without a JWKS URL or with plain http outside development/test", async () => {
    const none = createPlatformTokenVerifier({ nodeEnv: "test" });
    expect(none.configured).toBe(false);
    expect(await codeOf(none.verify(await mint()))).toBe("TOKEN_INVALID");
    const prod = createPlatformTokenVerifier({ jwksUrl, nodeEnv: "production" });
    expect(prod.configured).toBe(false);
    expect(await codeOf(prod.verify(await mint()))).toBe("TOKEN_INVALID");
  });
});

describe("isAllowedJwksUrl (mirror of authz)", () => {
  it("allows https anywhere and plain http only on loopback or a single-label host in development/test", () => {
    expect(isAllowedJwksUrl(new URL("https://platform.example.com/jwks.json"), "production")).toBe(true);
    expect(isAllowedJwksUrl(new URL("http://kit:4100/jwks.json"), "test")).toBe(true);
    expect(isAllowedJwksUrl(new URL("http://127.0.0.1:4100/jwks.json"), "development")).toBe(true);
    expect(isAllowedJwksUrl(new URL("http://kit:4100/jwks.json"), "production")).toBe(false);
    expect(isAllowedJwksUrl(new URL("http://kit:4100/jwks.json"), undefined)).toBe(false);
    expect(isAllowedJwksUrl(new URL("http://platform.example.com/jwks.json"), "test")).toBe(false);
    expect(isAllowedJwksUrl(new URL("https://user:pw@platform.example.com/jwks.json"), "test")).toBe(false);
  });
});

describe("roles → user_type and clearance", () => {
  it("maps the knowledge role keys", () => {
    expect(userTypeFromRoles(["admin", "viewer"])).toBe("ADMIN");
    expect(userTypeFromRoles(["editor"])).toBe("MEMBER");
    expect(userTypeFromRoles(["viewer"])).toBe("VIEWER");
    expect(userTypeFromRoles(["SHO"])).toBe("VIEWER");
    expect(clearanceFromRoles(["admin"])).toBe("SEALED");
    expect(clearanceFromRoles(["viewer"])).toBe("INTERNAL");
    expect(clearanceFromRoles([])).toBe("INTERNAL");
  });
});

describe("auth middleware on a Fastify app", () => {
  let app: FastifyInstance;
  const profiles = new Map<string, { user_id: string; status: string; user_type: string; full_name: string }>();

  const queryFn = vi.fn(async (text: string, params: unknown[] = []) => {
    if (text.startsWith("UPDATE user_account")) {
      const row = profiles.get(params[0] as string);
      if (!row) return { rows: [], rowCount: 0 };
      row.full_name = params[1] as string;
      row.user_type = params[2] as string;
      return { rows: [{ user_id: row.user_id, status: row.status }], rowCount: 1 };
    }
    if (text.startsWith("SELECT 1 FROM user_account")) return { rows: [], rowCount: 0 };
    if (text.startsWith("INSERT INTO user_account")) {
      const row = { user_id: randomUUID(), status: "ACTIVE", full_name: params[3] as string, user_type: params[4] as string };
      profiles.set(params[1] as string, row);
      return { rows: [{ user_id: row.user_id, status: row.status }], rowCount: 1 };
    }
    throw new Error(`unexpected query: ${text}`);
  }) as unknown as QueryFn;

  beforeAll(async () => {
    const keys = createLocalJWKSet({ keys: [publicJwk] });
    const auth = createAuthMiddleware({
      queryFn,
      profileCacheMs: 0,
      verifier: createPlatformTokenVerifier({ keyResolver: keys }),
    });
    app = Fastify({ logger: false });
    await app.register(cookie);
    auth.register(app);
    app.get("/health", async () => ({ status: "ok" }));
    app.get("/api/v1/whoami", async (request) => request.authUser);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("leaves /health public", async () => {
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });

  it("answers 401 TOKEN_MISSING without a token, with no-store", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/whoami" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: "TOKEN_MISSING" } });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("accepts the token from the pp_at_knowledge cookie and from Bearer", async () => {
    const token = await mint();
    const viaCookie = await app.inject({ method: "GET", url: "/api/v1/whoami", cookies: { [ACCESS_TOKEN_COOKIE]: token } });
    expect(viaCookie.statusCode).toBe(200);
    const viaBearer = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: { authorization: `Bearer ${token}` } });
    expect(viaBearer.statusCode).toBe(200);
  });

  it("answers 401 with the error code for a bad token and a non-Bearer header", async () => {
    const expired = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { authorization: `Bearer ${await mint({ iat: now() - 900, exp: now() - 600 })}` },
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toEqual({ error: { code: "TOKEN_EXPIRED" } });
    const basic = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: { authorization: "Basic a2l0OmtpdA==" } });
    expect(basic.statusCode).toBe(401);
    expect(basic.json()).toEqual({ error: { code: "TOKEN_INVALID" } });
  });

  it("upserts the profile by platform_username and takes roles from the token, never from the row", async () => {
    const first = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { authorization: `Bearer ${await mint({ claims: { preferred_username: "kb.editor", roles: ["editor"] } })}` },
    });
    expect(first.statusCode).toBe(200);
    const created = profiles.get("kb.editor");
    expect(created?.user_type).toBe("MEMBER");
    expect(first.json()).toMatchObject({
      userId: created?.user_id,
      userType: "MEMBER",
      roles: ["editor"],
      username: "kb.editor",
      clearance: "INTERNAL",
      scope: { tenant: "ap", nodes: ["ap.d01.s011"] },
    });

    const second = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { authorization: `Bearer ${await mint({ claims: { preferred_username: "kb.editor", roles: ["admin"] } })}` },
    });
    expect(second.json()).toMatchObject({ userId: created?.user_id, userType: "ADMIN", roles: ["admin"], clearance: "SEALED" });
    expect(profiles.get("kb.editor")?.user_type).toBe("ADMIN");
  });

  it("refuses an archived profile with 403", async () => {
    profiles.set("kb.archived", { user_id: randomUUID(), status: "ARCHIVED", user_type: "VIEWER", full_name: "x" });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { authorization: `Bearer ${await mint({ claims: { preferred_username: "kb.archived" } })}` },
    });
    expect(res.statusCode).toBe(403);
  });
});
