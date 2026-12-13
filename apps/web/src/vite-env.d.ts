/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string;
  /** platform-web origin for the sign-in redirect; empty = same origin (behind the platform edge). */
  readonly VITE_PLATFORM_WEB_URL?: string;
  /** platform-api origin for POST /api/v1/platform/auth/token; empty = same origin. */
  readonly VITE_PLATFORM_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
