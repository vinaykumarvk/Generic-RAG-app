import {
  createPlatformFetch,
  redirectToPlatformLogin,
  refreshAccessToken,
  type PlatformSessionConfig,
} from "@/lib/platform-session";

/**
 * Knowledge runs behind the platform edge (ADR-006 D-P6-6): the UI under /knowledge/, its API under /api/knowledge/
 * (the edge forwards /api/knowledge/v1/... to the API's /api/v1/...). Sign-in is the platform's only: the API accepts
 * the platform access token (HttpOnly cookie pp_at_knowledge), and a 401 follows the D-P1-3 contract — TOKEN_EXPIRED
 * refreshes once through POST /api/v1/platform/auth/token, anything else goes to the platform login.
 */
export const KNOWLEDGE_AUDIENCE = "knowledge";
export const KNOWLEDGE_API_PREFIX = "/api/knowledge/";

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/+$/, "");

export const platformSession: PlatformSessionConfig = {
  audience: KNOWLEDGE_AUDIENCE,
  platformWebUrl: import.meta.env.VITE_PLATFORM_WEB_URL || "",
  platformApiUrl: import.meta.env.VITE_PLATFORM_API_URL || "",
};

const platformFetch = createPlatformFetch(platformSession);

/** Every path passed here starts with /api/knowledge/ (the edge mount of this app's API). */
export function buildApiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

// --- Upload-in-progress flag: an upload reports SESSION_EXPIRED instead of leaving the page ---
let _uploadInProgress = false;

export function setUploadInProgress(flag: boolean): void {
  _uploadInProgress = flag;
}

/** Sends the browser to the platform login, returning to the current page (D-P1-3). */
export function signInAgain(): void {
  redirectToPlatformLogin(platformSession);
}

// --- Session keepalive: refreshes the platform access token (300 s) while a long upload runs ---
let _keepaliveTimer: ReturnType<typeof setInterval> | null = null;

/** POST /api/v1/platform/auth/token {audience: knowledge}: a fresh pp_at_knowledge cookie. */
export function refreshSession(): Promise<boolean> {
  return refreshAccessToken(platformSession).then((outcome) => outcome === "ok");
}

export function startSessionKeepalive(): void {
  stopSessionKeepalive();
  _keepaliveTimer = setInterval(() => {
    void refreshSession();
  }, 4 * 60 * 1000); // within the 300 s access-token lifetime
}

export function stopSessionKeepalive(): void {
  if (_keepaliveTimer) {
    clearInterval(_keepaliveTimer);
    _keepaliveTimer = null;
  }
}

export async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(options?.body && !(options.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
    ...(options?.headers as Record<string, string> || {}),
  };

  // D-P1-3: a 401 TOKEN_EXPIRED is refreshed once and retried; other 401s send the browser to the platform login.
  const res = await platformFetch(buildApiUrl(path), { ...options, headers, credentials: "include" });

  if (res.status === 401) {
    throw new Error(_uploadInProgress ? "SESSION_EXPIRED" : "Unauthorized");
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({ message: res.statusText })) as { message?: string; error?: string };
    throw new Error(body.message || body.error || `API error ${res.status}`);
  }

  return res.json();
}

export function apiPost<T>(path: string, body: unknown): Promise<T> {
  return apiFetch(path, { method: "POST", body: JSON.stringify(body) });
}

export function apiPatch<T>(path: string, body: unknown): Promise<T> {
  return apiFetch(path, { method: "PATCH", body: JSON.stringify(body) });
}

export function apiDelete<T>(path: string): Promise<T> {
  return apiFetch(path, { method: "DELETE" });
}

interface ApiUploadOptions {
  method?: "POST" | "PUT" | "PATCH";
  onProgress?: (percent: number) => void;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

export function apiUpload<T>(
  path: string,
  formData: FormData,
  options?: ApiUploadOptions,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(options?.method || "POST", buildApiUrl(path));
    xhr.withCredentials = true;

    // Timeout: use explicit value, or scale to file size (min 60s)
    const file = formData.get("file") as File | null;
    const fileSize = file?.size || 0;
    xhr.timeout = options?.timeoutMs ?? Math.max(60_000, (fileSize / (500 * 1024)) * 1000 * 2);

    // AbortSignal support
    if (options?.abortSignal) {
      if (options.abortSignal.aborted) {
        reject(new Error("Upload aborted"));
        return;
      }
      options.abortSignal.addEventListener("abort", () => xhr.abort(), { once: true });
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        options?.onProgress?.(Math.round((event.loaded / event.total) * 100));
      }
    };

    xhr.onload = () => {
      if (xhr.status === 401) {
        // Uploads refresh and retry themselves (refreshSession, then the caller retries); otherwise sign in again.
        if (_uploadInProgress) {
          reject(new Error("SESSION_EXPIRED"));
          return;
        }
        signInAgain();
        reject(new Error("Unauthorized"));
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T);
        } catch {
          resolve({} as T);
        }
        return;
      }

      try {
        const body = JSON.parse(xhr.responseText) as { message?: string; error?: string };
        reject(new Error(body.message || body.error || "Upload failed"));
      } catch {
        reject(new Error("Upload failed"));
      }
    };

    xhr.ontimeout = () => reject(new Error("Upload timed out"));
    xhr.onabort = () => reject(new Error("Upload aborted"));
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.send(formData);
  });
}
