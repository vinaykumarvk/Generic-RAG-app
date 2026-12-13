/**
 * OpenTelemetry for the Knowledge API (ADR-006 D-P6-7, CF-TRACE).
 *
 *   - NodeTracerProvider with the W3C trace-context propagator and an AsyncLocalStorage context manager, so a span
 *     started for a request is the active context for everything the request does (queries, ingestion_job inserts).
 *   - Exporter only when OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) is set and
 *     OTEL_TRACES_EXPORTER is not "none": OTLP/HTTP to <endpoint>/v1/traces, batched (OTEL_BSP_SCHEDULE_DELAY ms).
 *     Without it spans are still created (their ids flow into job metadata and responses) but go nowhere.
 *   - A Fastify server span per request, continuing an inbound `traceparent`; `X-Correlation-Id` is taken from the
 *     request (or generated) and returned on every response, including 401s.
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  context,
  createContextKey,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

export const SERVICE_NAME = "knowledge-api";
export const CORRELATION_HEADER = "x-correlation-id";
const CORRELATION_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Context key holding the request's correlation id (read by withJobTrace). */
export const CORRELATION_KEY = createContextKey("knowledge.correlation_id");

/** The OTLP/HTTP traces URL from the standard environment, or null when no exporter is configured. */
export function otlpTracesUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if ((env.OTEL_TRACES_EXPORTER || "").trim().toLowerCase() === "none") return null;
  const specific = (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || "").trim();
  if (specific) return specific;
  const base = (env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim();
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/v1/traces`;
}

let provider: NodeTracerProvider | null = null;

/** Registers the global tracer provider and propagator once per process. Extra processors are for tests. */
export function initTelemetry(env: NodeJS.ProcessEnv = process.env, extraProcessors: SpanProcessor[] = []): NodeTracerProvider {
  if (provider) return provider;
  const spanProcessors: SpanProcessor[] = [...extraProcessors];
  const url = otlpTracesUrl(env);
  if (url) {
    const delay = Number.parseInt(env.OTEL_BSP_SCHEDULE_DELAY || "", 10);
    spanProcessors.push(
      new BatchSpanProcessor(new OTLPTraceExporter({ url }), {
        scheduledDelayMillis: Number.isFinite(delay) && delay > 0 ? delay : 5000,
      }),
    );
  }
  provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": (env.OTEL_SERVICE_NAME || "").trim() || SERVICE_NAME }),
    spanProcessors,
  });
  provider.register({ propagator: new W3CTraceContextPropagator() });
  return provider;
}

export async function shutdownTelemetry(): Promise<void> {
  if (!provider) return;
  const p = provider;
  provider = null;
  await p.shutdown().catch(() => undefined);
}

/** A caller-supplied correlation id when it is a sane token; otherwise a fresh one. */
export function correlationIdFrom(header: unknown): string {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value === "string" && CORRELATION_RE.test(value.trim())) return value.trim();
  return crypto.randomUUID();
}

const requestSpans = new WeakMap<FastifyRequest, { span: Span; correlationId: string }>();
// Kept after the span ends (onResponse hooks registered later, e.g. the audit logger, still need them).
const requestIds = new WeakMap<FastifyRequest, { correlationId: string; traceId: string }>();

/** The correlation id of a request (set by the tracing hook). */
export function correlationIdOf(request: FastifyRequest): string | undefined {
  return requestIds.get(request)?.correlationId;
}

/** The W3C trace id of a request's server span. */
export function traceIdOf(request: FastifyRequest): string | undefined {
  return requestIds.get(request)?.traceId;
}

/**
 * Server span + correlation id for every request. Call before any other onRequest hook (createApp's `instrument`),
 * so the span also covers token verification and the active context reaches every later hook and the handler.
 */
export function registerRequestTracing(app: FastifyInstance): void {
  const tracer = trace.getTracer(SERVICE_NAME);

  app.addHook("onRequest", (request: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => {
    const correlationId = correlationIdFrom(request.headers[CORRELATION_HEADER]);
    const parent: Context = propagation.extract(ROOT_CONTEXT, request.headers);
    const span = tracer.startSpan(
      `${request.method} ${request.url.split("?")[0]}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          "http.request.method": request.method,
          "url.path": request.url.split("?")[0],
          "correlation.id": correlationId,
        },
      },
      parent,
    );
    requestSpans.set(request, { span, correlationId });
    requestIds.set(request, { correlationId, traceId: span.spanContext().traceId });
    reply.header("X-Correlation-Id", correlationId);
    const active = trace.setSpan(parent, span).setValue(CORRELATION_KEY, correlationId);
    context.with(active, () => done());
  });

  // Every reply (also errors sent before the handler) carries the correlation id.
  app.addHook("onSend", async (request, reply, payload) => {
    const entry = requestSpans.get(request);
    if (entry && !reply.hasHeader("X-Correlation-Id")) reply.header("X-Correlation-Id", entry.correlationId);
    return payload;
  });

  const finish = (request: FastifyRequest, statusCode?: number) => {
    const entry = requestSpans.get(request);
    if (!entry) return;
    requestSpans.delete(request);
    const route = request.routeOptions?.url;
    if (route) entry.span.updateName(`${request.method} ${route}`);
    if (route) entry.span.setAttribute("http.route", route);
    if (statusCode !== undefined) {
      entry.span.setAttribute("http.response.status_code", statusCode);
      if (statusCode >= 500) entry.span.setStatus({ code: SpanStatusCode.ERROR });
    }
    entry.span.end();
  };

  app.addHook("onResponse", async (request, reply) => finish(request, reply.statusCode));
  app.addHook("onRequestAbort", async (request) => finish(request));
}
