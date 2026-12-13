/**
 * Platform access-token verification (ADR-006 D-P6-6, CF-TOKEN; sign-in is the platform's only, OD-1).
 *
 * Knowledge has no sign-in of its own. Every API request carries the platform access token minted by platform-api for
 * the audience `knowledge`: the `pp_at_knowledge` cookie (set by platform-api, sent by the browser through the edge) or
 * an `Authorization: Bearer` header. Verification mirrors packages/authz verifyAccessToken in the platform:
 *
 *   header shape (alg EdDSA, kid, no embedded key) -> signature (jose createRemoteJWKSet, EdDSA only) -> typ at+jwt
 *   -> iss -> aud (exactly the string "knowledge"; arrays are refused) -> time (30 s tolerance, at most 330 s old)
 *   -> claims shape.
 *
 * Every failure is a 401 `{"error":{"code":"TOKEN_MISSING"|"TOKEN_INVALID"|"TOKEN_EXPIRED"|"TOKEN_AUDIENCE"|
 * "TOKEN_TYPE"}}`, the codes the browser contract (D-P1-3) acts on.
 *
 * The verified token then resolves the caller's local profile (D-P1-8): the user_account row whose platform_username
 * equals the token's preferred_username, inserted on first use. Roles (admin, editor, viewer) always come from the
 * token; user_type on the row only mirrors them.
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createRemoteJWKSet, decodeProtectedHeader, errors as joseErrors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { AuthPayload, QueryFn } from "../types";

export const ACCESS_TOKEN_COOKIE = "pp_at_knowledge";
export const ACCESS_TOKEN_TYP = "at+jwt";
export const DEFAULT_TOKEN_ISSUER = "platform-api";
export const DEFAULT_TOKEN_AUDIENCE = "knowledge";
export const CLOCK_TOLERANCE_SECONDS = 30;
export const MAX_TOKEN_AGE_SECONDS = 330;
const ACCESS_TOKEN_TTL_SECONDS = 300;
const ACCESS_TOKEN_MAX_LENGTH = 8192;
const JWKS_CACHE_MS = 300_000;
const PROFILE_CACHE_MS = 60_000;
const COMPACT_JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const FOREIGN_KEY_HEADERS = ["jwk", "jku", "x5u", "x5c", "x5t", "x5t#S256"];

export type PlatformTokenErrorCode =
  | "TOKEN_MISSING"
  | "TOKEN_INVALID"
  | "TOKEN_EXPIRED"
  | "TOKEN_AUDIENCE"
  | "TOKEN_TYPE";

export class PlatformTokenError extends Error {
  constructor(public readonly code: PlatformTokenErrorCode) {
    super(code);
    this.name = "PlatformTokenError";
  }
}

/** The verified claims of a platform access token. */
export interface PlatformClaims extends JWTPayload {
  sub: string;
  preferred_username: string;
  name?: string | null;
  email?: string | null;
  roles: string[];
  scope: { tenant: string; nodes: string[] };
  postings?: unknown[];
  sid?: string;
}

/** Knowledge role keys minted by the platform for the audience knowledge (platform_app_role). */
export const KNOWLEDGE_ROLES = ["admin", "editor", "viewer"] as const;

/** Local user_type mirrored from the token's roles (highest privilege wins). */
export function userTypeFromRoles(roles: readonly string[]): "ADMIN" | "MEMBER" | "VIEWER" {
  if (roles.includes("admin")) return "ADMIN";
  if (roles.includes("editor")) return "MEMBER";
  return "VIEWER";
}

/**
 * Sensitivity clearance from the token's roles (there is no clearance claim). Admins see everything (they bypass the
 * sensitivity guard); every other role keeps the INTERNAL clearance all users had before (D-P6-7 refines the mapping).
 */
export const CLEARANCE_BY_ROLE: Readonly<Record<string, string>> = {
  admin: "SEALED",
  editor: "INTERNAL",
  viewer: "INTERNAL",
};
const CLEARANCE_ORDER = ["PUBLIC", "INTERNAL", "RESTRICTED", "SEALED"];

export function clearanceFromRoles(roles: readonly string[]): string {
  let best = "INTERNAL";
  for (const role of roles) {
    const level = CLEARANCE_BY_ROLE[role];
    if (level && CLEARANCE_ORDER.indexOf(level) > CLEARANCE_ORDER.indexOf(best)) best = level;
  }
  return best;
}

/**
 * Mirror of authz isAllowedJwksUrl: https always; plain http only when NODE_ENV is development or test and only for a
 * loopback host or a single-label service name (e.g. http://kit:4100 in the conformance kit); no credentials.
 */
export function isAllowedJwksUrl(url: URL, nodeEnv: string | undefined): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  if (nodeEnv !== "development" && nodeEnv !== "test") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || /^[a-z0-9-]+$/i.test(host); // local loopback or single-label host
}

export interface PlatformTokenConfig {
  /** PLATFORM_TOKEN_JWKS_URL */
  jwksUrl?: string;
  /** PLATFORM_TOKEN_ISSUER (default platform-api) */
  issuer?: string;
  /** PLATFORM_TOKEN_AUDIENCE (default knowledge) */
  audience?: string;
  /** Replaces the remote JWKS (tests). */
  keyResolver?: JWTVerifyGetKey;
  nodeEnv?: string;
}

export function platformTokenConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PlatformTokenConfig {
  return {
    jwksUrl: (env.PLATFORM_TOKEN_JWKS_URL || "").trim() || undefined,
    issuer: (env.PLATFORM_TOKEN_ISSUER || "").trim() || DEFAULT_TOKEN_ISSUER,
    audience: (env.PLATFORM_TOKEN_AUDIENCE || "").trim() || DEFAULT_TOKEN_AUDIENCE,
    nodeEnv: env.NODE_ENV,
  };
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v.length > 0);
}

function claimsOk(p: JWTPayload): p is PlatformClaims {
  const c = p as Record<string, unknown>;
  if (typeof c.sub !== "string" || !c.sub) return false;
  const username = c.preferred_username;
  if (typeof username !== "string" || !username.trim() || username.length > 256) return false;
  if (!isStringList(c.roles)) return false;
  const scope = c.scope as Record<string, unknown> | undefined;
  if (!scope || typeof scope !== "object" || typeof scope.tenant !== "string" || !isStringList(scope.nodes)) return false;
  if (c.name !== undefined && c.name !== null && typeof c.name !== "string") return false;
  if ("act" in c) return false; // delegation tokens never reach a user-facing API
  return true;
}

/** Builds the verifier once per process (the remote JWKS is cached by jose). */
export function createPlatformTokenVerifier(config: PlatformTokenConfig = platformTokenConfigFromEnv()) {
  const issuer = config.issuer || DEFAULT_TOKEN_ISSUER;
  const audience = config.audience || DEFAULT_TOKEN_AUDIENCE;
  let keys: JWTVerifyGetKey | null = config.keyResolver ?? null;
  if (!keys && config.jwksUrl) {
    let url: URL | null = null;
    try {
      url = new URL(config.jwksUrl);
    } catch {
      url = null;
    }
    if (url && isAllowedJwksUrl(url, config.nodeEnv)) {
      keys = createRemoteJWKSet(url, { cacheMaxAge: JWKS_CACHE_MS, cooldownDuration: 30_000, timeoutDuration: 5_000 });
    }
  }

  async function verify(token: unknown): Promise<PlatformClaims> {
    if (typeof token !== "string" || !token || token.length > ACCESS_TOKEN_MAX_LENGTH || !COMPACT_JWS_RE.test(token)) {
      throw new PlatformTokenError("TOKEN_INVALID");
    }
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw new PlatformTokenError("TOKEN_INVALID");
    }
    if (header.alg !== "EdDSA" || typeof header.kid !== "string" || !header.kid) {
      throw new PlatformTokenError("TOKEN_INVALID");
    }
    if (FOREIGN_KEY_HEADERS.some((h) => h in header)) throw new PlatformTokenError("TOKEN_INVALID");
    if (!keys) throw new PlatformTokenError("TOKEN_INVALID"); // no (allowed) JWKS configured: fail closed

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        // EdDSA only (compact spelling keeps the pipeline's portable grep for the pin matching).
        algorithms:["EdDSA"],
        typ: ACCESS_TOKEN_TYP,
        issuer,
        audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        maxTokenAge: MAX_TOKEN_AGE_SECONDS,
        requiredClaims: ["iat", "exp", "sub"],
      }));
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) throw new PlatformTokenError("TOKEN_EXPIRED");
      if (err instanceof joseErrors.JWTClaimValidationFailed) {
        if (err.claim === "typ") throw new PlatformTokenError("TOKEN_TYPE");
        if (err.claim === "aud") throw new PlatformTokenError("TOKEN_AUDIENCE");
      }
      throw new PlatformTokenError("TOKEN_INVALID");
    }
    // Exactly one audience, as a string: a multi-audience token is never ours alone.
    if (typeof payload.aud !== "string") throw new PlatformTokenError("TOKEN_AUDIENCE");
    const { iat, exp } = payload;
    if (typeof iat !== "number" || typeof exp !== "number" || exp <= iat || exp - iat > ACCESS_TOKEN_TTL_SECONDS) {
      throw new PlatformTokenError("TOKEN_INVALID");
    }
    if (!claimsOk(payload)) throw new PlatformTokenError("TOKEN_INVALID");
    return payload;
  }

  return { verify, configured: keys !== null };
}

export type PlatformTokenVerifier = ReturnType<typeof createPlatformTokenVerifier>;

/** Bearer header first, else the pp_at_knowledge cookie. A non-Bearer Authorization header is invalid. */
export function extractToken(request: FastifyRequest, cookieName = ACCESS_TOKEN_COOKIE): string | null {
  const header = request.headers.authorization;
  if (header) {
    const [scheme, ...rest] = header.split(" ");
    const value = rest.join(" ").trim();
    if (scheme.toLowerCase() === "bearer" && value) return value;
    throw new PlatformTokenError("TOKEN_INVALID");
  }
  const cookie = (request.cookies as Record<string, string | undefined> | undefined)?.[cookieName];
  return cookie || null;
}

interface ProfileRow {
  user_id: string;
  status: string;
}

/**
 * The user_account profile for a verified token (D-P1-8): matched by platform_username = preferred_username, inserted
 * on first use. Name and user_type follow the token; nothing else on the row is touched.
 */
export async function upsertProfile(queryFn: QueryFn, claims: PlatformClaims): Promise<ProfileRow> {
  const username = claims.preferred_username.trim();
  const fullName = (typeof claims.name === "string" && claims.name.trim()) || username;
  const email = typeof claims.email === "string" && claims.email.includes("@") ? claims.email.trim() : null;
  const userType = userTypeFromRoles(claims.roles);

  const updated = await queryFn<ProfileRow>(
    `UPDATE user_account SET full_name = $2, user_type = $3, last_login_at = now(), updated_at = now()
      WHERE platform_username = $1
      RETURNING user_id, status`,
    [username, fullName, userType],
  );
  if (updated.rows.length > 0) return updated.rows[0];

  // A local username already held by an unrelated row gets a distinct local username; platform_username stays exact.
  const taken = await queryFn("SELECT 1 FROM user_account WHERE username = $1", [username]);
  const localUsername = taken.rows.length > 0 ? `platform:${username}` : username;
  const emailTaken = email ? (await queryFn("SELECT 1 FROM user_account WHERE email = $1", [email])).rows.length > 0 : false;
  const inserted = await queryFn<ProfileRow>(
    `INSERT INTO user_account (username, platform_username, email, full_name, user_type, status, last_login_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', now())
     ON CONFLICT (platform_username) DO UPDATE SET full_name = EXCLUDED.full_name, user_type = EXCLUDED.user_type
     RETURNING user_id, status`,
    [localUsername, username, emailTaken ? null : email, fullName, userType],
  );
  return inserted.rows[0];
}

export interface AuthMiddlewareConfig {
  queryFn: QueryFn;
  /** Paths answered without a token (exact match). Default /health and /ready. */
  publicRoutes?: string[];
  cookieName?: string;
  verifier?: PlatformTokenVerifier;
  /** Disable the per-process profile cache (tests). */
  profileCacheMs?: number;
}

const DEFAULT_PUBLIC_ROUTES = ["/health", "/ready"];
const DISABLED_STATUSES = new Set(["DISABLED", "ARCHIVED", "LOCKED"]);

function sendTokenError(reply: FastifyReply, code: string): FastifyReply {
  return reply.code(401).header("Cache-Control", "no-store").send({ error: { code } });
}

export function createAuthMiddleware(config: AuthMiddlewareConfig) {
  const {
    queryFn,
    publicRoutes = DEFAULT_PUBLIC_ROUTES,
    cookieName = ACCESS_TOKEN_COOKIE,
    profileCacheMs = PROFILE_CACHE_MS,
  } = config;
  const verifier = config.verifier ?? createPlatformTokenVerifier();
  const profiles = new Map<string, { until: number; row: ProfileRow; fingerprint: string }>();

  async function profileFor(claims: PlatformClaims): Promise<ProfileRow> {
    const key = claims.preferred_username.trim();
    const fingerprint = `${claims.name ?? ""}|${userTypeFromRoles(claims.roles)}`;
    const hit = profiles.get(key);
    if (hit && hit.until > Date.now() && hit.fingerprint === fingerprint) return hit.row;
    const row = await upsertProfile(queryFn, claims);
    if (profileCacheMs > 0) profiles.set(key, { until: Date.now() + profileCacheMs, row, fingerprint });
    return row;
  }

  /** Verifies the request's token and resolves the profile; throws PlatformTokenError. */
  async function authenticate(request: FastifyRequest): Promise<AuthPayload> {
    const token = extractToken(request, cookieName);
    if (!token) throw new PlatformTokenError("TOKEN_MISSING");
    const claims = await verifier.verify(token);
    const profile = await profileFor(claims);
    request.authToken = token;
    return {
      userId: profile.user_id,
      userType: userTypeFromRoles(claims.roles),
      roles: [...claims.roles],
      jti: typeof claims.jti === "string" ? claims.jti : "",
      unitId: null,
      username: claims.preferred_username,
      platformSub: claims.sub,
      clearance: clearanceFromRoles(claims.roles),
      scope: { tenant: claims.scope.tenant, nodes: [...claims.scope.nodes] },
      profileStatus: profile.status,
    };
  }

  function register(app: FastifyInstance): void {
    app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      const url = request.url.split("?")[0];
      if (publicRoutes.includes(url)) return;
      try {
        request.authUser = await authenticate(request);
      } catch (err) {
        if (err instanceof PlatformTokenError) return sendTokenError(reply, err.code);
        request.log.error({ err }, "platform token: profile resolution failed");
        return reply.code(500).send({ error: "INTERNAL_ERROR", message: "An unexpected error occurred", statusCode: 500 });
      }
      if (DISABLED_STATUSES.has(request.authUser.profileStatus ?? "")) {
        return reply.code(403).send({ error: "FORBIDDEN", message: "This profile is disabled", statusCode: 403 });
      }
    });
  }

  return { register, authenticate, verifier };
}

export type AuthMiddleware = ReturnType<typeof createAuthMiddleware>;
