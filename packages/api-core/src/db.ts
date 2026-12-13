import pg from "pg";
import fs from "fs";
import type { QueryParams, QueryResult, QueryRow } from "./types";

export interface CreatePoolConfig {
  envPrefix: string;
  defaultTestUrl: string;
  logWarnFn: (message: string, fields?: Record<string, unknown>) => void;
}

/**
 * node-postgres only listens for errors on *idle* pooled clients. A client that is checked out between two queries
 * (a transaction awaiting other I/O, the outbox relay awaiting a publish) emits an unhandled 'error' when the database
 * goes away (e.g. 57P01 admin shutdown) and Node exits. Give the pool and every client it creates a listener, so an
 * outage only fails the in-flight work: the broken client is discarded on release, /ready reports 503 and the pool
 * reconnects when the database returns (CF-HEALTH).
 */
export function hardenPool(pool: pg.Pool, logWarnFn: (message: string, fields?: Record<string, unknown>) => void): pg.Pool {
  const describe = (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) });
  pool.on("error", (err) => logWarnFn("DB_POOL_IDLE_CLIENT_ERROR", describe(err)));
  pool.on("connect", (client) => {
    client.on("error", (err) => logWarnFn("DB_CLIENT_ERROR", describe(err)));
  });
  return pool;
}

export function createPool(config: CreatePoolConfig) {
  const { envPrefix, defaultTestUrl, logWarnFn } = config;
  const isTestRuntime = process.env.NODE_ENV === "test" || process.env.VITEST === "true";

  const connectionString = process.env[`${envPrefix}_DATABASE_URL`] || process.env.DATABASE_URL;
  const resolvedConnectionString =
    connectionString || (isTestRuntime ? defaultTestUrl : undefined);
  if (!resolvedConnectionString && !isTestRuntime) {
    throw new Error(`FATAL: ${envPrefix}_DATABASE_URL must be set in non-test runtime`);
  }

  function resolveSslConfig(): pg.PoolConfig["ssl"] | undefined {
    const sslEnv = process.env.DATABASE_SSL;
    if (sslEnv === "false") {
      const dbUrl = process.env[`${envPrefix}_DATABASE_URL`] || process.env.DATABASE_URL || "";
      const isUnixSocket = dbUrl.includes("/cloudsql/");
      if (process.env.NODE_ENV === "production" && !isUnixSocket) {
        throw new Error("FATAL: DATABASE_SSL=false is not allowed in production (except Cloud SQL Unix sockets)");
      }
      return undefined;
    }
    const ca = process.env.DATABASE_SSL_CA_BASE64
      ? Buffer.from(process.env.DATABASE_SSL_CA_BASE64, "base64").toString("utf-8")
      : process.env.DATABASE_SSL_CA_PATH
        ? fs.readFileSync(process.env.DATABASE_SSL_CA_PATH, "utf-8")
        : process.env.DATABASE_SSL_CA || undefined;
    return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
  }

  const pool = new pg.Pool({
    connectionString: resolvedConnectionString || defaultTestUrl,
    max: Number.parseInt(process.env.PG_POOL_MAX || "20", 10) || 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS) || 30000,
    ssl: resolveSslConfig(),
  });
  hardenPool(pool, logWarnFn);

  // Periodic pool metrics (every 30s)
  if (!isTestRuntime) {
    setInterval(() => {
      logWarnFn("DB_POOL_METRICS", {
        totalClients: pool.totalCount,
        idleClients: pool.idleCount,
        waitingClients: pool.waitingCount,
      });
    }, 30_000).unref();
  }

  async function query<T = any>(text: string, params?: QueryParams): Promise<QueryResult<T>> {
    const start = Date.now();
    const res = await pool.query(text, params as unknown[] | undefined) as unknown as QueryResult<T>;
    const duration = Date.now() - start;
    if (duration > 500) {
      logWarnFn("SLOW_QUERY", { text: text.slice(0, 120), durationMs: duration });
    }
    return res;
  }

  async function getClient() {
    return await pool.connect();
  }

  return { pool, query, getClient };
}
