/**
 * FR-023/AC-04: a settings change writes its audit_log row (real columns) and its audit.event.v1 outbox row in the same
 * transaction as the change, and rolls all of it back when the audit write fails.
 */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { createAdminRoutes } from "../../routes/admin-routes";

type Call = { text: string; params?: unknown[] };

function fakeClient(failOn?: RegExp) {
  const calls: Call[] = [];
  let released = 0;
  const client = {
    calls,
    get released() {
      return released;
    },
    async query(text: string, params?: unknown[]) {
      const t = text.replace(/\s+/g, " ").trim();
      calls.push({ text: t, params });
      if (failOn && failOn.test(t)) throw new Error("boom");
      if (t.startsWith("UPDATE system_setting")) return { rows: [{ key: params?.[1], value: params?.[0] }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release() {
      released++;
    },
  };
  return client;
}

async function appWith(client: ReturnType<typeof fakeClient>) {
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    (request as any).authUser = { userId: "11111111-2222-4333-8444-555555555555", userType: "ADMIN", username: "admin" };
  });
  const queryFn = (async (text: string) =>
    /SELECT value_type/.test(text) ? { rows: [{ value_type: "number" }], rowCount: 1 } : { rows: [], rowCount: 0 }) as any;
  createAdminRoutes(app, { queryFn, getClient: (async () => client) as any, llmProvider: {} as any });
  await app.ready();
  return app;
}

const verbs = (c: ReturnType<typeof fakeClient>) => c.calls.map((x) => x.text.split(" ").slice(0, 3).join(" "));

describe("admin settings audit (FR-023/AC-04)", () => {
  it("PUT writes the update, audit_log and event_outbox in one transaction", async () => {
    const client = fakeClient();
    const app = await appWith(client);
    const res = await app.inject({ method: "PUT", url: "/api/v1/admin/settings/max_references", payload: { value: "12" } });
    expect(res.statusCode).toBe(200);
    expect(verbs(client)).toEqual(["BEGIN", "UPDATE system_setting SET", "WITH audit AS", "COMMIT"]);
    const audit = client.calls[2];
    expect(audit.text).toContain("INSERT INTO audit_log (audit_id, user_id, action, resource_type, resource_id, workspace_id, details, event_subtype)");
    expect(audit.text).toContain("INSERT INTO event_outbox");
    expect(audit.params?.slice(1, 8)).toEqual([
      "11111111-2222-4333-8444-555555555555", "UPDATE_SETTING", "system_setting", "max_references", null, JSON.stringify({ value: "12" }), "CONFIG_CHANGE",
    ]);
    expect(client.released).toBe(1);
  });

  it("reset deletes, re-seeds and audits in one transaction", async () => {
    const client = fakeClient();
    const app = await appWith(client);
    const res = await app.inject({ method: "POST", url: "/api/v1/admin/settings/reset", payload: { confirm: true } });
    expect(res.statusCode).toBe(200);
    expect(verbs(client)).toEqual(["BEGIN", "DELETE FROM system_setting", "INSERT INTO system_setting", "WITH audit AS", "COMMIT"]);
    expect(client.calls[3].params?.slice(2, 5)).toEqual(["RESET_SETTINGS", "system_setting", "all"]);
    expect(client.released).toBe(1);
  });

  it("rolls the change back when the audit write fails", async () => {
    const client = fakeClient(/^WITH audit AS/);
    const app = await appWith(client);
    const res = await app.inject({ method: "PUT", url: "/api/v1/admin/settings/max_references", payload: { value: "12" } });
    expect(res.statusCode).toBe(500);
    expect(verbs(client)).toEqual(["BEGIN", "UPDATE system_setting SET", "WITH audit AS", "ROLLBACK"]);
    expect(client.released).toBe(1);
  });
});
