/**
 * Trace context for ingestion jobs (ADR-006 D-P6-7): when the API enqueues an ingestion_job it writes the active W3C
 * `traceparent` (and `tracestate`, and the request's correlation id) into the job's metadata; the worker
 * (apps/worker/src/telemetry.py) continues that trace when it picks the job up.
 */
import { context, propagation } from "@opentelemetry/api";
import { CORRELATION_KEY } from "./otel";

export interface JobTraceFields {
  traceparent?: string;
  tracestate?: string;
  correlation_id?: string;
}

/** `metadata` plus the active trace context (unchanged when no span is active). */
export function withJobTrace<T extends object>(metadata: T): T & JobTraceFields {
  const active = context.active();
  const carrier: Record<string, string> = {};
  propagation.inject(active, carrier);
  const out: T & JobTraceFields = { ...metadata };
  if (carrier.traceparent) out.traceparent = carrier.traceparent;
  if (carrier.tracestate) out.tracestate = carrier.tracestate;
  const correlationId = active.getValue(CORRELATION_KEY);
  if (typeof correlationId === "string") out.correlation_id = correlationId;
  return out;
}
