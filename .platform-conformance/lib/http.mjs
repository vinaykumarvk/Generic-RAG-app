// Every HTTP request the kit makes goes through here: 10 s timeout (contract §1), no redirects followed, never throws.
export const HTTP_TIMEOUT_MS = 10_000;

/**
 * @returns {Promise<{status:number, headers:Headers|null, setCookies:string[], text:string, json:any, error?:string}>}
 * status 0 = no response (timeout, connection refused, ...); `error` names the cause without any request data.
 */
export async function request(url, { method = "GET", headers = {}, body, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  try {
    const res = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    return { status: res.status, headers: res.headers, setCookies, text, json };
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { status: 0, headers: null, setCookies: [], text: "", json: undefined, error: timeout ? "timeout after 10 s" : e?.cause?.code || e?.code || "request failed" };
  }
}

/** "answered 503" / "no response (timeout after 10 s)". */
export function describe(res) {
  return res.status === 0 ? `no response (${res.error})` : `answered ${res.status}`;
}

export const is2xx = (s) => s >= 200 && s < 300;
