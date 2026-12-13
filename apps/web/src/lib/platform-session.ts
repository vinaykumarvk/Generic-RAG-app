// Platform sign-in client for the domain UIs (ADR-006 Phase 1, decisions D-P1-2 and D-P1-3).
// Reproduced from policing-apps packages/shared/src/platform-session.ts for Knowledge (ADR-006 Phase 6, D-P6-6):
// audience "knowledge", API under /api/knowledge/. Same 401 contract; the global-fetch installer is not needed (every
// call goes through lib/api.ts) and sign-out happens on the platform (leaveToPlatform). Keep it in step with that file.
//
// A domain UI never signs anyone in. Its API accepts only the platform access token (cookie pp_at_<audience>, set by
// platform-api). On a 401 from the domain API:
//   TOKEN_EXPIRED                               -> POST <platform-api>/api/v1/platform/auth/token {audience} once
//                                                  (credentials 'include'), then retry the request once; a second 401
//                                                  sends the browser to platform sign-in.
//   TOKEN_MISSING | TOKEN_INVALID | TOKEN_AUDIENCE | TOKEN_TYPE
//                                               -> <platform-web>/login?return_to=<current url>&audience=<audience>
// Framework-free: no React, no i18n. The token itself never reaches JavaScript (HttpOnly cookie).

export const PLATFORM_TOKEN_PATH = "/api/v1/platform/auth/token";
export const PLATFORM_LOGIN_PATH = "/login";
export const RETURN_TO_PARAM = "return_to";
export const AUDIENCE_PARAM = "audience";

/** 401 codes of the shared domain verifier that mean "sign in again" (TOKEN_EXPIRED is refreshed first). */
export const SIGN_IN_AGAIN_CODES: readonly string[] = ["TOKEN_MISSING", "TOKEN_INVALID", "TOKEN_AUDIENCE", "TOKEN_TYPE"];

export interface PlatformSessionConfig {
  /** Service id of this app (dopams | forensic | social-media | kavach). */
  audience: string;
  /** platform-web origin (no trailing slash needed); "" when same-origin. */
  platformWebUrl: string;
  /** platform-api base URL; "" when same-origin. */
  platformApiUrl: string;
  fetchImpl?: typeof fetch;
  navigate?: (url: string) => void;
  currentUrl?: () => string;
}

/** ok: a fresh cookie was set; unauthenticated: no platform session (401); refused: 403/400/5xx; network: no answer. */
export type RefreshOutcome = "ok" | "unauthenticated" | "refused" | "network";

const trimSlash = (value: string): string => value.replace(/\/+$/, "");

function fetchOf(cfg: PlatformSessionConfig): typeof fetch {
  return cfg.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
}

function currentUrlOf(cfg: PlatformSessionConfig): string {
  if (cfg.currentUrl) return cfg.currentUrl();
  try {
    return window.location.href;
  } catch {
    return "";
  }
}

function navigateTo(cfg: PlatformSessionConfig, url: string): void {
  if (cfg.navigate) {
    cfg.navigate(url);
    return;
  }
  try {
    window.location.assign(url);
  } catch {
    // no window (non-browser): nothing to navigate
  }
}

/** `<platform-web>/login?return_to=<current url>&audience=<audience>`. */
export function loginRedirectUrl(cfg: PlatformSessionConfig): string {
  const params = new URLSearchParams();
  params.set(RETURN_TO_PARAM, currentUrlOf(cfg));
  params.set(AUDIENCE_PARAM, cfg.audience);
  return `${trimSlash(cfg.platformWebUrl)}${PLATFORM_LOGIN_PATH}?${params.toString()}`;
}

/** Sends the browser to platform sign-in, coming back to the current URL. */
export function redirectToPlatformLogin(cfg: PlatformSessionConfig): void {
  navigateTo(cfg, loginRedirectUrl(cfg));
}

/** The error code of a JSON error body: {error:{code}} (shared verifier) or {error:"CODE"}; null otherwise. */
export async function readErrorCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.clone().json()) as { error?: unknown; code?: unknown };
    const err = body?.error;
    if (typeof err === "string") return err;
    if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
      return (err as { code: string }).code;
    }
    return typeof body?.code === "string" ? body.code : null;
  } catch {
    return null;
  }
}

const inflightRefresh = new Map<string, Promise<RefreshOutcome>>();

/**
 * POST <platform-api>/api/v1/platform/auth/token {audience} with the platform session cookie. Concurrent callers
 * for the same audience share one request.
 */
export function refreshAccessToken(cfg: PlatformSessionConfig): Promise<RefreshOutcome> {
  const key = `${trimSlash(cfg.platformApiUrl)}|${cfg.audience}`;
  const pending = inflightRefresh.get(key);
  if (pending) return pending;
  const run = (async (): Promise<RefreshOutcome> => {
    let res: Response;
    try {
      res = await fetchOf(cfg)(`${trimSlash(cfg.platformApiUrl)}${PLATFORM_TOKEN_PATH}`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ audience: cfg.audience }),
      });
    } catch {
      return "network";
    }
    if (res.ok) return "ok";
    return res.status === 401 ? "unauthenticated" : "refused";
  })().finally(() => inflightRefresh.delete(key));
  inflightRefresh.set(key, run);
  return run;
}

/**
 * fetch with the D-P1-3 behaviour: TOKEN_EXPIRED -> one refresh, one retry; a second 401 or any sign-in-again code
 * -> platform sign-in. The original (or retried) response is always returned to the caller.
 */
export function createPlatformFetch(cfg: PlatformSessionConfig): typeof fetch {
  const doFetch = fetchOf(cfg);
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const replay = typeof Request !== "undefined" && input instanceof Request ? input.clone() : input;
    const res = await doFetch(input, init);
    if (res.status !== 401) return res;
    const code = await readErrorCode(res);
    if (code === "TOKEN_EXPIRED") {
      const outcome = await refreshAccessToken(cfg);
      if (outcome === "ok") {
        const retried = await doFetch(replay, init);
        if (retried.status === 401) redirectToPlatformLogin(cfg);
        return retried;
      }
      if (outcome === "unauthenticated") redirectToPlatformLogin(cfg);
      return res;
    }
    if (code !== null && SIGN_IN_AGAIN_CODES.includes(code)) redirectToPlatformLogin(cfg);
    return res;
  };
}

/**
 * Leaves Knowledge for the platform home, where the platform session is managed (sign-out included). Knowledge calls
 * no platform API other than the token refresh above; the access cookie expires within 300 s.
 */
export function leaveToPlatform(cfg: PlatformSessionConfig): void {
  navigateTo(cfg, `${trimSlash(cfg.platformWebUrl)}/`);
}
