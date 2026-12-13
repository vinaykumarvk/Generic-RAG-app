import { EventEmitter } from "node:events";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { hardenPool } from "../db";

// Regression (adr006-p6 P6-09, CF-HEALTH): a database shutdown (57P01) while a client was checked out emitted an
// unhandled 'error' on that client and killed the API, so /ready never answered 503. No database is needed: the pool
// never connects, and a plain EventEmitter stands in for the client the pool hands out.
function adminShutdown(): Error {
  return Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
}

describe("hardenPool", () => {
  it("a checked-out client's error is logged, not thrown", () => {
    const pool = new pg.Pool({ connectionString: "postgres://kit@127.0.0.1:9/none" });
    const warn = vi.fn();
    hardenPool(pool, warn);
    const client = new EventEmitter();
    pool.emit("connect", client); // what pg-pool does for every new physical client
    expect(() => client.emit("error", adminShutdown())).not.toThrow();
    expect(warn).toHaveBeenCalledWith("DB_CLIENT_ERROR", { error: "terminating connection due to administrator command" });
  });

  it("without hardening the same error would crash the process (the bug)", () => {
    const client = new EventEmitter();
    expect(() => client.emit("error", adminShutdown())).toThrow(/administrator command/);
  });

  it("an idle client's error that reaches the pool is logged, not thrown", () => {
    const pool = new pg.Pool({ connectionString: "postgres://kit@127.0.0.1:9/none" });
    const warn = vi.fn();
    hardenPool(pool, warn);
    expect(() => pool.emit("error", adminShutdown(), {} as pg.PoolClient)).not.toThrow();
    expect(warn).toHaveBeenCalledWith("DB_POOL_IDLE_CLIENT_ERROR", { error: "terminating connection due to administrator command" });
  });

  it("returns the same pool so it can wrap a constructor call", () => {
    const pool = new pg.Pool({ connectionString: "postgres://kit@127.0.0.1:9/none" });
    expect(hardenPool(pool, () => undefined)).toBe(pool);
  });
});
