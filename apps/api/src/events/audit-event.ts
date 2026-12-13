/**
 * audit.event.v1 for Knowledge (ADR-006 D-P6-8), on the platform envelope platform.event-envelope.v1, producer
 * `knowledge`. Twin of policing-apps packages/api-core/src/events/{envelope,audit}.ts and IQW's event_outbox.py.
 *
 * Every local audit row (audit_log, audit_event — both stay local) gets one envelope in event_outbox, written in the
 * same transaction as the row. `data` carries ids and classification only (no PII beyond the ids already in the audit
 * row); actor = the platform principal (token sub) or the service; scope = the token's tenant and nodes, else the
 * service default; correlation_id = the request's X-Correlation-Id (or its trace id). event_key is
 * `knowledge:audit:<audit_id>`; the ordering key is data.audit_id (catalogue key path of audit.event.v1).
 */
// Web Crypto (Node 20 global): ids stay real uuids even where a test replaces the node:crypto module.
export function newUuid(): string {
  return globalThis.crypto.randomUUID();
}

function randomHex(bytes: number): string {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
}

export const PRODUCER = "knowledge" as const;
export const AUDIT_EVENT_TOPIC = "audit.event.v1" as const;
export const DEFAULT_TENANT = "ap";
export const DEFAULT_NODES: readonly string[] = ["ap"];

export type AuditOutcome = "success" | "denied" | "error";

export interface AuditEventData {
  audit_id: string;
  action: string;
  outcome: AuditOutcome;
  resource: { type: string; id: string };
  reason_code?: string;
}

export interface AuditEnvelope {
  event_id: string;
  event_key: string;
  schema: typeof AUDIT_EVENT_TOPIC;
  occurred_at: string;
  producer: typeof PRODUCER;
  correlation_id: string;
  actor: { sub: string; kind: "user" | "service" };
  scope: { tenant: string; nodes: string[] };
  data: AuditEventData;
}

export class EventContractError extends Error {
  readonly code = "EVENT_CONTRACT_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "EventContractError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CORRELATION_RE = /^[A-Za-z0-9-]{16,64}$/;
const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const TENANT_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ACTOR_RE = /^[A-Za-z0-9._:@-]+$/;
const ACTION_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
const RESOURCE_TYPE_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const RESOURCE_ID_RE = /^[A-Za-z0-9._:-]+$/;
const REASON_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const EVENT_KEY_RE = /^[A-Za-z0-9._:-]+$/;
const OUTCOMES: readonly string[] = ["success", "denied", "error"];
const ENVELOPE_KEYS = new Set(["event_id", "event_key", "schema", "occurred_at", "producer", "correlation_id", "causation_id", "actor", "scope", "data_classification", "data"]);
const DATA_KEYS = new Set(["audit_id", "action", "outcome", "resource", "reason_code"]);

const slug = (v: string): string =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");

/** resource.type: ^[a-z][a-z0-9]*(_[a-z0-9]+)*$ ("org-units" → "org_units"; empty → "unknown"). */
export function auditResourceType(raw: string | null | undefined): string {
  const s = slug(String(raw ?? ""));
  if (!s) return "unknown";
  return (/^[a-z]/.test(s) ? s : `r_${s}`).slice(0, 64).replace(/_+$/, "");
}

/** resource.id: ^[A-Za-z0-9._:-]+$, at most 128 characters (empty → "none"). */
export function auditResourceId(raw: string | null | undefined): string {
  const s = String(raw ?? "")
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
  return s || "none";
}

/** action: lower.dot form, at most 96 characters; a single segment is qualified by the resource type. */
export function auditAction(raw: string, resourceType?: string | null): string {
  let parts = String(raw ?? "")
    .split(".")
    .map(slug)
    .filter(Boolean);
  if (parts.length === 0) parts = ["action"];
  if (parts.length === 1) parts.unshift(auditResourceType(resourceType ?? "audit"));
  if (!/^[a-z]/.test(parts[0])) parts[0] = `a_${parts[0]}`;
  let out = parts.join(".");
  if (out.length > 96) out = `${parts[0].slice(0, 40)}.${parts[parts.length - 1].slice(0, 40)}`;
  return out;
}

/** 2xx/3xx success; 401, 403, 429 denied; anything else error. */
export function outcomeOfStatus(statusCode: number | null | undefined): AuditOutcome {
  const s = Number(statusCode ?? 0);
  if (s >= 200 && s < 400) return "success";
  if (s === 401 || s === 403 || s === 429) return "denied";
  return "error";
}

/** The correlation id when it fits the envelope pattern, else the trace id, else a fresh 32-hex id. */
export function envelopeCorrelationId(correlationId?: string | null, traceId?: string | null): string {
  if (correlationId && CORRELATION_RE.test(correlationId)) return correlationId;
  if (traceId && /^[0-9a-f]{32}$/.test(traceId) && traceId !== "0".repeat(32)) return traceId;
  return randomHex(16);
}

function scopeOf(tenant: string | null | undefined, nodes: readonly string[] | null | undefined): { tenant: string; nodes: string[] } {
  const clean = [...new Set((nodes ?? []).map(String).filter((n) => n.length > 0 && n.length <= 64 && NODE_RE.test(n)))];
  const t = typeof tenant === "string" && TENANT_RE.test(tenant) ? tenant : DEFAULT_TENANT;
  return { tenant: t, nodes: clean.length > 0 ? clean : [...DEFAULT_NODES] };
}

function actorOf(sub: string | null | undefined): { sub: string; kind: "user" | "service" } {
  const s = String(sub ?? "")
    .replace(/[^A-Za-z0-9._:@-]+/g, "_")
    .slice(0, 128);
  return s && s !== "anonymous" && s !== "system" ? { sub: s, kind: "user" } : { sub: PRODUCER, kind: "service" };
}

export interface AuditEventInput {
  /** the local audit row's uuid */
  auditId: string;
  action: string;
  outcome: AuditOutcome;
  resourceType: string | null | undefined;
  resourceId?: string | null;
  reasonCode?: string | null;
  /** the platform principal's subject (token sub); empty → the service acts */
  actorSub?: string | null;
  tenant?: string | null;
  scopeNodes?: readonly string[] | null;
  correlationId?: string | null;
  traceId?: string | null;
  occurredAt?: Date;
}

/** The audit.event.v1 envelope for one local audit row, validated before it is returned. */
export function buildAuditEnvelope(input: AuditEventInput): AuditEnvelope {
  const auditId = String(input.auditId).toLowerCase();
  if (!UUID_RE.test(auditId)) throw new EventContractError(`audit_id must be a uuid, got ${JSON.stringify(input.auditId)}`);
  const resourceType = auditResourceType(input.resourceType);
  const data: AuditEventData = {
    audit_id: auditId,
    action: auditAction(input.action, resourceType),
    outcome: input.outcome,
    resource: { type: resourceType, id: auditResourceId(input.resourceId) },
  };
  const reason = input.reasonCode ? String(input.reasonCode).toUpperCase().replace(/[^A-Z0-9_]+/g, "_").slice(0, 64) : "";
  if (REASON_RE.test(reason)) data.reason_code = reason;
  const envelope: AuditEnvelope = {
    event_id: newUuid(),
    event_key: `${PRODUCER}:audit:${auditId}`,
    schema: AUDIT_EVENT_TOPIC,
    occurred_at: (input.occurredAt ?? new Date()).toISOString(),
    producer: PRODUCER,
    correlation_id: envelopeCorrelationId(input.correlationId, input.traceId),
    actor: actorOf(input.actorSub),
    scope: scopeOf(input.tenant, input.scopeNodes),
    data,
  };
  validateAuditEnvelope(envelope);
  return envelope;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sameKeys = (o: Record<string, unknown>, keys: string[]): boolean => {
  const k = Object.keys(o).sort();
  return k.length === keys.length && [...keys].sort().every((x, i) => x === k[i]);
};

/**
 * Structural check against platform.event-envelope.v1 + audit.event.v1 (the tests also apply the catalogue JSON
 * Schemas; the conformance kit validates every published message). Throws EventContractError.
 */
export function validateAuditEnvelope(envelope: unknown): asserts envelope is AuditEnvelope {
  const errors: string[] = [];
  if (!isObj(envelope)) throw new EventContractError("audit.event.v1 envelope is not an object");
  const unknown = Object.keys(envelope).filter((k) => !ENVELOPE_KEYS.has(k));
  if (unknown.length) errors.push(`unknown keys ${unknown.join(",")}`);
  if (!UUID_RE.test(String(envelope.event_id ?? ""))) errors.push("event_id");
  const key = String(envelope.event_key ?? "");
  if (!(key.length >= 1 && key.length <= 256 && EVENT_KEY_RE.test(key))) errors.push("event_key");
  if (envelope.schema !== AUDIT_EVENT_TOPIC) errors.push("schema");
  if (envelope.producer !== PRODUCER) errors.push("producer");
  if (typeof envelope.occurred_at !== "string" || Number.isNaN(Date.parse(envelope.occurred_at))) errors.push("occurred_at");
  if (!CORRELATION_RE.test(String(envelope.correlation_id ?? ""))) errors.push("correlation_id");
  const actor = envelope.actor;
  if (!isObj(actor) || !sameKeys(actor, ["sub", "kind"]) || (actor.kind !== "user" && actor.kind !== "service") || !ACTOR_RE.test(String(actor.sub ?? "")) || String(actor.sub).length > 128) errors.push("actor");
  const scope = envelope.scope;
  const nodes = isObj(scope) ? scope.nodes : undefined;
  if (
    !isObj(scope) || !sameKeys(scope, ["tenant", "nodes"]) || !TENANT_RE.test(String(scope.tenant ?? "")) || !Array.isArray(nodes) || nodes.length === 0 ||
    new Set(nodes).size !== nodes.length || !nodes.every((n) => typeof n === "string" && n.length > 0 && n.length <= 64 && NODE_RE.test(n))
  ) errors.push("scope");
  const data = envelope.data;
  if (!isObj(data)) errors.push("data");
  else {
    if (Object.keys(data).some((k) => !DATA_KEYS.has(k))) errors.push("data keys");
    if (!UUID_RE.test(String(data.audit_id ?? ""))) errors.push("data.audit_id");
    const action = String(data.action ?? "");
    if (!(ACTION_RE.test(action) && action.length <= 96)) errors.push("data.action");
    if (!OUTCOMES.includes(String(data.outcome))) errors.push("data.outcome");
    const res = data.resource;
    if (!isObj(res) || !sameKeys(res, ["type", "id"]) || !RESOURCE_TYPE_RE.test(String(res.type ?? "")) || String(res.type).length > 64 ||
      !(String(res.id ?? "").length >= 1 && String(res.id).length <= 128 && RESOURCE_ID_RE.test(String(res.id)))) errors.push("data.resource");
    if ("reason_code" in data && !REASON_RE.test(String(data.reason_code))) errors.push("data.reason_code");
  }
  if (errors.length) throw new EventContractError(`audit.event.v1 envelope invalid: ${errors.join(", ")}`);
}

/** audit.event.v1 is keyed by data.audit_id (catalogue events.json key path). */
export function orderingKeyOf(envelope: AuditEnvelope): string {
  return envelope.data.audit_id;
}

/** Pub/Sub attributes carried by every published envelope (as api-core envelopeHeaders). */
export function envelopeAttributes(envelope: Pick<AuditEnvelope, "schema" | "producer" | "event_id" | "correlation_id">): Record<string, string> {
  return {
    schema: String(envelope.schema),
    producer: String(envelope.producer),
    event_id: String(envelope.event_id),
    correlation_id: String(envelope.correlation_id),
  };
}

/** A request principal (api-core AuthPayload) as actor / tenant / scope nodes. */
export interface PrincipalLike {
  platformSub?: string | null;
  username?: string | null;
  scope?: { tenant?: string | null; nodes?: readonly string[] | null } | null;
}

export function principalFields(p: PrincipalLike | null | undefined): Pick<AuditEventInput, "actorSub" | "tenant" | "scopeNodes"> {
  if (!p) return { actorSub: null, tenant: null, scopeNodes: null };
  return { actorSub: p.platformSub || p.username || null, tenant: p.scope?.tenant ?? null, scopeNodes: p.scope?.nodes ?? null };
}
