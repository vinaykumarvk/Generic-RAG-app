/**
 * The request side of an audit.event.v1: who acted (token sub), in which scope (token tenant + nodes) and under which
 * correlation id (X-Correlation-Id, else the request's trace id). Used by the generic audit logger (audit_event) and
 * by every route that writes an audit_log row (recordAuditLog).
 */
import type { FastifyRequest } from "fastify";
import type { AuditLoggerEvents, AuditRowEvent } from "@puda/api-core";
import { correlationIdOf, traceIdOf } from "../telemetry/otel";
import { buildAuditEnvelope, outcomeOfStatus, principalFields } from "./audit-event";
import { enqueueAuditEvent, kickRelay, type AuditEventContext, type Queryable } from "./outbox";

export function auditContextOf(request: FastifyRequest | null | undefined, extra: Partial<AuditEventContext> = {}): AuditEventContext {
  if (!request) return { ...extra };
  return {
    ...principalFields(request.authUser),
    correlationId: correlationIdOf(request) ?? null,
    traceId: traceIdOf(request) ?? null,
    ...extra,
  };
}

/** The generic audit logger's hook: one audit.event.v1 per audit_event row, in the row's transaction. */
export function auditLoggerEvents(getClient: AuditLoggerEvents["getClient"]): AuditLoggerEvents {
  return {
    getClient,
    enqueue: async (client, row: AuditRowEvent) => {
      const ctx = auditContextOf(row.request);
      await enqueueAuditEvent(client as Queryable, buildAuditEnvelope({
        auditId: row.auditId,
        action: row.eventType,
        outcome: outcomeOfStatus(row.statusCode),
        resourceType: row.entityType,
        resourceId: row.entityId,
        ...ctx,
      }));
    },
    afterCommit: kickRelay,
  };
}
