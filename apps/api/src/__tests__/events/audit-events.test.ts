/**
 * audit.event.v1 through the outbox (ADR-006 D-P6-8): the envelope (producer knowledge, event_key
 * knowledge:audit:<audit_id>, actor/scope from the platform token, correlation id from the request), the audit_log row
 * and its event_outbox row in one statement, the generic audit logger writing audit_event + event_outbox in one
 * transaction, and the relay publishing in order (a failed publish holds the later rows of its key).
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { createAuditLogger } from "@puda/api-core";
import {
  AUDIT_EVENT_TOPIC,
  auditAction,
  auditResourceId,
  auditResourceType,
  buildAuditEnvelope,
  envelopeCorrelationId,
  outcomeOfStatus,
  principalFields,
  validateAuditEnvelope,
} from "../../events/audit-event";
import { createOutboxRelay, enqueueAuditEvent, recordAuditLog, RELAY_LOCK_KEY, type EventTransport } from "../../events/outbox";
import { auditLoggerEvents } from "../../events/request-context";
import { registerRequestTracing } from "../../telemetry/otel";

const AUDIT_ID = "6b1d0000-0000-4000-8000-0000000000c1";
const CORR = "kitcorr-0123456789abcdef";
const SUB = "11111111-2222-4333-8444-555555555555";

type Call = { text: string; params?: unknown[] };
function fakeClient(handler: (text: string, params?: unknown[]) => { rows: any[]; rowCount?: number } | void = () => undefined) {
  const calls: Call[] = [];
  const client = {
    calls,
    released: 0,
    async query(text: string, params?: unknown[]) {
      calls.push({ text: text.replace(/\s+/g, " ").trim(), params });
      const r = handler(text, params);
      return { rows: r?.rows ?? [], rowCount: r?.rowCount ?? 1 };
    },
    release() {
      client.released++;
    },
  };
  return client;
}

describe("audit.event.v1 envelope", () => {
  it("carries producer knowledge, event_key knowledge:audit:<audit_id>, the token principal and the correlation id", () => {
    const env = buildAuditEnvelope({
      auditId: AUDIT_ID,
      action: "CREATE",
      outcome: "success",
      resourceType: "workspaces",
      resourceId: null,
      ...principalFields({ platformSub: SUB, username: "kit.audit-action", scope: { tenant: "ap", nodes: ["ap.d01.s011"] } }),
      correlationId: CORR,
    });
    expect(env).toMatchObject({
      schema: AUDIT_EVENT_TOPIC,
      producer: "knowledge",
      event_key: `knowledge:audit:${AUDIT_ID}`,
      correlation_id: CORR,
      actor: { sub: SUB, kind: "user" },
      scope: { tenant: "ap", nodes: ["ap.d01.s011"] },
      data: { audit_id: AUDIT_ID, action: "workspaces.create", outcome: "success", resource: { type: "workspaces", id: "none" } },
    });
    expect(Object.keys(env).sort()).toEqual(["actor", "correlation_id", "data", "event_id", "event_key", "occurred_at", "producer", "schema", "scope"]);
    expect(() => validateAuditEnvelope(env)).not.toThrow();
  });

  it("falls back to the service actor, the default scope and the trace id", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const env = buildAuditEnvelope({ auditId: AUDIT_ID, action: "document.upload", outcome: "success", resourceType: "document", correlationId: "a.b", traceId });
    expect(env.actor).toEqual({ sub: "knowledge", kind: "service" });
    expect(env.scope).toEqual({ tenant: "ap", nodes: ["ap"] });
    expect(env.correlation_id).toBe(traceId);
    expect(envelopeCorrelationId(null, null)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("normalises actions, resource types and ids into the catalogue patterns", () => {
    expect(auditAction("DELETE", "org-units")).toBe("org_units.delete");
    expect(auditAction("document.upload.retry_failed")).toBe("document.upload.retry_failed");
    expect(auditResourceType("9lives")).toBe("r_9lives");
    expect(auditResourceType("")).toBe("unknown");
    expect(auditResourceId("a b/c")).toBe("a_b_c");
    expect(outcomeOfStatus(201)).toBe("success");
    expect(outcomeOfStatus(403)).toBe("denied");
    expect(outcomeOfStatus(404)).toBe("error");
  });

  it("refuses an envelope that would not validate", () => {
    const env = buildAuditEnvelope({ auditId: AUDIT_ID, action: "x.y", outcome: "denied", resourceType: "r" });
    expect(() => validateAuditEnvelope({ ...env, producer: "iqw" })).toThrow(/producer/);
    expect(() => validateAuditEnvelope({ ...env, extra: 1 })).toThrow(/unknown keys/);
    expect(() => validateAuditEnvelope({ ...env, data: { ...env.data, actor_name: "x" } })).toThrow(/data keys/);
    expect(() => buildAuditEnvelope({ auditId: "42", action: "x.y", outcome: "success", resourceType: "r" })).toThrow(/uuid/);
  });
});

describe("event_outbox writes", () => {
  it("enqueueAuditEvent inserts the envelope keyed by data.audit_id", async () => {
    const c = fakeClient();
    const env = buildAuditEnvelope({ auditId: AUDIT_ID, action: "x.y", outcome: "success", resourceType: "r" });
    expect(await enqueueAuditEvent(c, env)).toBe(true);
    expect(c.calls[0].text).toMatch(/^INSERT INTO event_outbox/);
    expect(c.calls[0].params?.slice(0, 4)).toEqual([env.event_id, AUDIT_EVENT_TOPIC, `knowledge:audit:${AUDIT_ID}`, AUDIT_ID]);
  });

  it("recordAuditLog writes audit_log and its event_outbox row in one statement", async () => {
    const c = fakeClient();
    const { auditId, envelope } = await recordAuditLog(
      c,
      { userId: "u1", action: "document.upload", resourceType: "document", resourceId: "d1", workspaceId: "w1", details: { n: 1 } },
      { actorSub: SUB, tenant: "ap", scopeNodes: ["ap.d01"], correlationId: CORR },
    );
    expect(c.calls).toHaveLength(1);
    const { text, params } = c.calls[0];
    expect(text).toMatch(/WITH audit AS \( INSERT INTO audit_log .* RETURNING audit_id \) INSERT INTO event_outbox/);
    expect(params?.[0]).toBe(auditId);
    expect(envelope.data.audit_id).toBe(auditId);
    expect(envelope.correlation_id).toBe(CORR);
    expect(JSON.parse(String(params?.[12]))).toEqual(envelope);
  });
});

describe("generic audit logger (audit_event)", () => {
  async function run(status: number, failEnqueue = false) {
    const client = fakeClient((text) => {
      if (failEnqueue && text.includes("event_outbox")) throw new Error("boom");
    });
    const kicked = vi.fn();
    const events = auditLoggerEvents(async () => client);
    const logger = createAuditLogger({ queryFn: vi.fn() as any, events: { ...events, afterCommit: kicked } });
    const app = Fastify({ logger: false });
    registerRequestTracing(app);
    app.addHook("onRequest", async (request) => {
      (request as any).authUser = { userId: "local-1", platformSub: SUB, username: "kit.a", roles: ["viewer"], scope: { tenant: "ap", nodes: ["ap.d09"] } };
    });
    logger.register(app);
    app.post("/api/v1/workspaces/:wid/members", async (_req, reply) => reply.code(status).send({}));
    await app.ready();
    await app.inject({ method: "POST", url: "/api/v1/workspaces/6b1d0000-0000-4000-8000-000000000001/members", headers: { "x-correlation-id": CORR }, payload: {} });
    await app.close();
    return { client, kicked };
  }

  it("writes the audit_event row and its denied audit.event.v1 in one transaction", async () => {
    const { client, kicked } = await run(403);
    const texts = client.calls.map((c) => c.text.split(" ").slice(0, 3).join(" "));
    expect(texts).toEqual(["BEGIN", "INSERT INTO audit_event", "INSERT INTO event_outbox", "COMMIT"]);
    const auditId = client.calls[1].params?.[10];
    const env = JSON.parse(String(client.calls[2].params?.[4]));
    expect(env).toMatchObject({
      event_key: `knowledge:audit:${auditId}`,
      correlation_id: CORR,
      actor: { sub: SUB, kind: "user" },
      scope: { tenant: "ap", nodes: ["ap.d09"] },
      data: { outcome: "denied", action: "workspaces.create", resource: { type: "workspaces", id: "6b1d0000-0000-4000-8000-000000000001" } },
    });
    expect(client.released).toBe(1);
    expect(kicked).toHaveBeenCalledOnce();
  });

  it("rolls the audit row back when its event cannot be written", async () => {
    const { client, kicked } = await run(201, true);
    expect(client.calls.map((c) => c.text.split(" ")[0])).toEqual(["BEGIN", "INSERT", "INSERT", "ROLLBACK"]);
    expect(client.released).toBe(1);
    expect(kicked).not.toHaveBeenCalled();
  });
});

describe("outbox relay", () => {
  function row(id: number, key: string, attempts = 0) {
    const env = buildAuditEnvelope({ auditId: key, action: "x.y", outcome: "success", resourceType: "r", correlationId: CORR });
    return { id: String(id), topic: AUDIT_EVENT_TOPIC, event_key: env.event_key, ordering_key: key, envelope: env, attempts };
  }
  const K1 = "6b1d0000-0000-4000-8000-0000000000d1";
  const K2 = "6b1d0000-0000-4000-8000-0000000000d2";

  function pool(rows: ReturnType<typeof row>[], lock = true) {
    const client = fakeClient((text) => {
      if (text.includes("pg_try_advisory_xact_lock")) return { rows: [{ ok: lock }] };
      if (text.includes("FROM event_outbox o")) return { rows };
    });
    return { client, pool: { connect: async () => client } };
  }

  it("publishes pending rows in id order with the envelope attributes and marks them published", async () => {
    const published: Array<{ topic: string; body: any; attrs: Record<string, string>; key: string }> = [];
    const transport: EventTransport = { publish: async (topic, data, attrs, key) => (published.push({ topic, body: JSON.parse(data.toString()), attrs, key }), "m") };
    const { client, pool: p } = pool([row(1, K1), row(2, K2)]);
    const r = await createOutboxRelay({ pool: p, transport }).sweep();
    expect(r).toEqual({ published: 2, failed: 0 });
    expect(published.map((m) => m.key)).toEqual([K1, K2]);
    expect(published[0].attrs).toMatchObject({ schema: AUDIT_EVENT_TOPIC, producer: "knowledge", correlation_id: CORR });
    expect(published[0].body.producer).toBe("knowledge");
    expect(client.calls.filter((c) => c.text.startsWith("UPDATE event_outbox SET published_at")).map((c) => c.params?.[0])).toEqual(["1", "2"]);
    expect(client.calls[1].params).toEqual([RELAY_LOCK_KEY]);
    expect(client.calls.at(-1)?.text).toBe("COMMIT");
  });

  it("a failed publish counts an attempt and holds the later rows of the same key", async () => {
    const tried: string[] = [];
    const transport: EventTransport = {
      publish: async (_t, data) => {
        const id = JSON.parse(data.toString()).data.audit_id;
        tried.push(id);
        if (id === K1 && tried.length === 1) throw new Error("unavailable");
        return "m";
      },
    };
    const first = row(1, K1);
    const sameKey = { ...row(2, K1), envelope: first.envelope };
    const { client, pool: p } = pool([first, sameKey, row(3, K2)]);
    const r = await createOutboxRelay({ pool: p, transport }).sweep();
    expect(r).toEqual({ published: 1, failed: 1 });
    expect(tried).toEqual([K1, K2]);
    const failed = client.calls.find((c) => c.text.startsWith("UPDATE event_outbox SET attempts"));
    expect(failed?.params).toEqual(["1", "unavailable"]);
  });

  it("does nothing while another relay holds the lock", async () => {
    const transport: EventTransport = { publish: vi.fn() };
    const { client, pool: p } = pool([row(1, K1)], false);
    expect(await createOutboxRelay({ pool: p, transport }).sweep()).toEqual({ published: 0, failed: 0 });
    expect(transport.publish).not.toHaveBeenCalled();
    expect(client.calls.map((c) => c.text.split(" ")[0])).toEqual(["BEGIN", "SELECT", "COMMIT"]);
  });
});
