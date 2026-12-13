import { FastifyInstance } from "fastify";

export interface TestHelperConfig {
  buildApp: (logger?: boolean) => Promise<FastifyInstance>;
  dbUrlEnvVar: string;
  defaultDbUrl: string;
}

export function createTestHelpers(config: TestHelperConfig) {
  const { buildApp, dbUrlEnvVar, defaultDbUrl } = config;

  async function buildTestApp(): Promise<FastifyInstance> {
    process.env.VITEST = "true";
    process.env[dbUrlEnvVar] = process.env[dbUrlEnvVar] || defaultDbUrl;
    process.env.RATE_LIMIT_MAX = "10000";
    const app = await buildApp(false);
    await app.ready();
    return app;
  }

  async function authInject(
    app: FastifyInstance,
    token: string,
    opts: {
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      url: string;
      payload?: Record<string, unknown> | string;
    },
  ) {
    return app.inject({
      method: opts.method,
      url: opts.url,
      headers: { authorization: `Bearer ${token}` },
      ...(opts.payload !== undefined ? { payload: opts.payload } : {}),
    });
  }

  async function isDatabaseReady(app: FastifyInstance): Promise<boolean> {
    try {
      const res = await app.inject({ method: "GET", url: "/ready" });
      return res.statusCode === 200;
    } catch {
      return false;
    }
  }

  // Tokens are platform access tokens minted by the caller (sign-in is the platform's only, ADR-006 D-P6-6).
  return { buildTestApp, authInject, isDatabaseReady };
}
