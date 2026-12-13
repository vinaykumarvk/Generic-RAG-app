/**
 * W3C trace context through the API (ADR-006 D-P6-7, CF-TRACE): an inbound traceparent continues in the request's
 * server span, the request's context is active in handlers, ingestion jobs record its traceparent for the worker, and
 * X-Correlation-Id comes back on every response.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { correlationIdFrom, initTelemetry, otlpTracesUrl, registerRequestTracing, shutdownTelemetry } from "../../telemetry/otel";
import { withJobTrace } from "../../telemetry/job-trace";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN_ID = "00f067aa0ba902b7";
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;

describe("API request tracing", () => {
  const exporter = new InMemorySpanExporter();
  let app: FastifyInstance;
  let jobMetadata: { traceparent?: string } | null = null;

  beforeAll(async () => {
    initTelemetry({}, [new SimpleSpanProcessor(exporter)]);
    app = Fastify({ logger: false });
    registerRequestTracing(app);
    // An auth-like hook that refuses some requests before the handler (the real token check runs here).
    app.addHook("onRequest", async (request, reply) => {
      if (request.headers["x-deny"]) return reply.code(401).send({ error: { code: "TOKEN_MISSING" } });
    });
    app.post("/api/v1/workspaces/:wid/documents", async () => {
      jobMetadata = withJobTrace({ chunking_strategy: "semantic" });
      return { ok: true, activeTrace: trace.getActiveSpan()?.spanContext().traceId };
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await shutdownTelemetry();
  });

  beforeEach(() => {
    exporter.reset();
    jobMetadata = null;
  });

  it("continues an inbound traceparent in an exported server span", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/workspaces/w1/documents", headers: { traceparent: TRACEPARENT } });
    expect(res.statusCode).toBe(200);
    expect(res.json().activeTrace).toBe(TRACE_ID);
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].spanContext().traceId).toBe(TRACE_ID);
    expect(spans[0].parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
    expect(spans[0].name).toBe("POST /api/v1/workspaces/:wid/documents");
    expect(spans[0].attributes["http.response.status_code"]).toBe(200);
  });

  it("writes the request's traceparent and correlation id into the ingestion job metadata", async () => {
    await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/w1/documents",
      headers: { traceparent: TRACEPARENT, "x-correlation-id": "kitcorr-0123456789abcdef01234567" },
    });
    const span = exporter.getFinishedSpans()[0];
    expect(jobMetadata).toEqual({
      chunking_strategy: "semantic",
      traceparent: `00-${TRACE_ID}-${span.spanContext().spanId}-01`,
      correlation_id: "kitcorr-0123456789abcdef01234567",
    });
  });

  it("starts a new trace when the request carries none", async () => {
    await app.inject({ method: "POST", url: "/api/v1/workspaces/w1/documents" });
    const span = exporter.getFinishedSpans()[0];
    expect(span.parentSpanContext).toBeUndefined();
    expect(jobMetadata?.traceparent).toBe(`00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`);
  });

  it("echoes X-Correlation-Id, also on a request refused before the handler", async () => {
    const ok = await app.inject({ method: "POST", url: "/api/v1/workspaces/w1/documents", headers: { "x-correlation-id": "kitcorr-aaaaaaaaaaaaaaaaaaaaaaaa" } });
    expect(ok.headers["x-correlation-id"]).toBe("kitcorr-aaaaaaaaaaaaaaaaaaaaaaaa");
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/w1/documents",
      headers: { "x-correlation-id": "kitcorr-bbbbbbbbbbbbbbbbbbbbbbbb", "x-deny": "1", traceparent: TRACEPARENT },
    });
    expect(denied.statusCode).toBe(401);
    expect(denied.headers["x-correlation-id"]).toBe("kitcorr-bbbbbbbbbbbbbbbbbbbbbbbb");
    expect(exporter.getFinishedSpans().some((s) => s.spanContext().traceId === TRACE_ID)).toBe(true);
  });

  it("generates a correlation id when none (or a malformed one) is sent", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/workspaces/w1/documents", headers: { "x-correlation-id": "bad id\r\nx" } });
    expect(res.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(correlationIdFrom(undefined)).toMatch(/^[0-9a-f-]{36}$/);
    expect(correlationIdFrom(["kitcorr-1"])).toBe("kitcorr-1");
  });

  it("outside a request withJobTrace leaves metadata unchanged", () => {
    expect(withJobTrace({ a: 1 })).toEqual({ a: 1 });
  });
});

describe("OTLP exporter configuration", () => {
  it("exports only when an endpoint is configured", () => {
    expect(otlpTracesUrl({})).toBeNull();
    expect(otlpTracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://kit:4318/" })).toBe("http://kit:4318/v1/traces");
    expect(otlpTracesUrl({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector/v1/traces" })).toBe("http://collector/v1/traces");
    expect(otlpTracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://kit:4318", OTEL_TRACES_EXPORTER: "none" })).toBeNull();
  });
});
