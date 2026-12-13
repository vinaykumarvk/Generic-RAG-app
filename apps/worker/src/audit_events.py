"""audit.event.v1 from the Knowledge worker (ADR-006 D-P6-8).

The worker audits ingestion (a document becomes searchable / KG-extracted, or its ingestion is dead-lettered) and
deletions (derived rows it removes before re-deriving them). Each audit is ONE statement on the caller's cursor: a
data-modifying CTE inserts the local audit_log row (which stays local) and its platform envelope into event_outbox, so
both commit or roll back with the worker's own change. The worker publishes nothing itself: the API's outbox relay
(EVENT_TRANSPORT=pubsub) sends every committed row to Pub/Sub.

Envelope: platform.event-envelope.v1, producer ``knowledge``, event_key ``knowledge:audit:<audit_id>``, actor = the
service, scope = tenant ``ap`` and the document's node (case documents) or ``ap`` (reference documents), correlation_id =
the correlation id of the request that enqueued the job (job metadata), else its W3C trace id. ``data`` carries ids
and classification only.
"""

from __future__ import annotations

import json
import re
import secrets
import uuid
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

PRODUCER = "knowledge"
AUDIT_EVENT_TOPIC = "audit.event.v1"
DEFAULT_TENANT = "ap"
DEFAULT_NODES = ("ap",)

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
CORRELATION_RE = re.compile(r"^[A-Za-z0-9-]{16,64}$")
TRACEPARENT_RE = re.compile(r"^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$")
ACTION_RE = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$")
RESOURCE_TYPE_RE = re.compile(r"^[a-z][a-z0-9]*(_[a-z0-9]+)*$")
RESOURCE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]+$")
REASON_RE = re.compile(r"^[A-Z][A-Z0-9_]{1,63}$")
NODE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]*$")
OUTCOMES = ("success", "denied", "error")


class EventContractError(ValueError):
    """An envelope that would not validate against platform.event-envelope.v1 / audit.event.v1."""


def correlation_id_for(metadata: Optional[Mapping[str, Any]]) -> str:
    """The enqueuing request's correlation id when it fits the envelope pattern, else its trace id, else fresh."""
    md = metadata if isinstance(metadata, Mapping) else {}
    corr = md.get("correlation_id")
    if isinstance(corr, str) and CORRELATION_RE.match(corr.strip()):
        return corr.strip()
    tp = md.get("traceparent")
    if isinstance(tp, str):
        m = TRACEPARENT_RE.match(tp.strip().lower())
        if m and m.group(1) != "0" * 32:
            return m.group(1)
    return _current_trace_id() or secrets.token_hex(16)


def _current_trace_id() -> Optional[str]:
    """The active span's trace id (a pipeline step runs inside the job span that continues the API's trace)."""
    try:
        from opentelemetry import trace

        ctx = trace.get_current_span().get_span_context()
        if ctx is not None and ctx.is_valid:
            return format(ctx.trace_id, "032x")
    except Exception:  # tracing never breaks auditing
        pass
    return None


def _iso(ts: Optional[datetime] = None) -> str:
    ts = ts or datetime.now(timezone.utc)
    return ts.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def build_audit_envelope(
    *,
    audit_id: str,
    action: str,
    outcome: str,
    resource_type: str,
    resource_id: Optional[str],
    correlation_id: str,
    reason_code: Optional[str] = None,
    scope_nodes: Optional[list[str]] = None,
) -> dict[str, Any]:
    """The audit.event.v1 envelope for one worker audit row (actor = the service)."""
    data: dict[str, Any] = {
        "audit_id": str(audit_id).lower(),
        "action": action,
        "outcome": outcome,
        "resource": {"type": resource_type, "id": re.sub(r"[^A-Za-z0-9._:-]+", "_", str(resource_id or "none"))[:128] or "none"},
    }
    if reason_code:
        reason = re.sub(r"[^A-Z0-9_]+", "_", str(reason_code).upper())[:64]
        if REASON_RE.match(reason):
            data["reason_code"] = reason
    envelope = {
        "event_id": str(uuid.uuid4()),
        "event_key": f"{PRODUCER}:audit:{data['audit_id']}",
        "schema": AUDIT_EVENT_TOPIC,
        "occurred_at": _iso(),
        "producer": PRODUCER,
        "correlation_id": correlation_id if CORRELATION_RE.match(correlation_id or "") else secrets.token_hex(16),
        "actor": {"sub": PRODUCER, "kind": "service"},
        "scope": {"tenant": DEFAULT_TENANT, "nodes": list(scope_nodes or DEFAULT_NODES)},
        "data": data,
    }
    validate_audit_envelope(envelope)
    return envelope


def validate_audit_envelope(envelope: dict[str, Any]) -> None:
    """Structural check against platform.event-envelope.v1 + audit.event.v1 (the tests apply the catalogue JSON
    Schemas). Raises EventContractError."""
    errors: list[str] = []
    if not UUID_RE.match(str(envelope.get("event_id", ""))):
        errors.append("event_id")
    if envelope.get("schema") != AUDIT_EVENT_TOPIC:
        errors.append("schema")
    if envelope.get("producer") != PRODUCER:
        errors.append("producer")
    if not CORRELATION_RE.match(str(envelope.get("correlation_id", ""))):
        errors.append("correlation_id")
    nodes = (envelope.get("scope") or {}).get("nodes")
    if not isinstance(nodes, list) or not nodes or not all(isinstance(n, str) and 0 < len(n) <= 64 and NODE_RE.match(n) for n in nodes):
        errors.append("scope")
    data = envelope.get("data") or {}
    if not UUID_RE.match(str(data.get("audit_id", ""))):
        errors.append("data.audit_id")
    action = str(data.get("action", ""))
    if not (ACTION_RE.match(action) and len(action) <= 96):
        errors.append("data.action")
    if data.get("outcome") not in OUTCOMES:
        errors.append("data.outcome")
    res = data.get("resource") or {}
    if not RESOURCE_TYPE_RE.match(str(res.get("type", ""))) or not RESOURCE_ID_RE.match(str(res.get("id", ""))):
        errors.append("data.resource")
    if errors:
        raise EventContractError("audit.event.v1 envelope invalid: " + ", ".join(errors))


# One statement: the audit_log row and its outbox row. A case document's scope node replaces the default ("ap") in the
# envelope inside the same statement (node_path is format-checked by migration 037).
RECORD_AUDIT_SQL = """
WITH audit AS (
  INSERT INTO audit_log (audit_id, user_id, action, resource_type, resource_id, workspace_id, details, event_subtype)
  VALUES (%(audit_id)s, NULL, %(action)s, %(resource_type)s, %(resource_id)s, %(workspace_id)s, %(details)s::jsonb, %(subtype)s)
  RETURNING audit_id
)
INSERT INTO event_outbox (event_id, topic, event_key, ordering_key, envelope)
SELECT %(event_id)s, %(topic)s, %(event_key)s, %(ordering_key)s,
       jsonb_set(%(envelope)s::jsonb, '{scope,nodes}',
                 COALESCE((SELECT jsonb_build_array(d.node_path) FROM document d
                            WHERE d.document_id = %(document_id)s AND d.corpus_class = 'case' AND d.node_path IS NOT NULL),
                          %(default_nodes)s::jsonb))
FROM audit
ON CONFLICT (topic, event_key) DO NOTHING
"""


def record_audit(
    cur: Any,
    *,
    action: str,
    resource_type: str,
    resource_id: Optional[str],
    workspace_id: Optional[str],
    document_id: Optional[str],
    job_metadata: Optional[Mapping[str, Any]] = None,
    outcome: str = "success",
    reason_code: Optional[str] = None,
    details: Optional[Mapping[str, Any]] = None,
    subtype: Optional[str] = None,
) -> dict[str, Any]:
    """Write one audit_log row and its audit.event.v1 on ``cur`` (the caller's transaction). Returns the envelope
    (scope nodes as defaulted; the stored envelope carries the document's node for case documents)."""
    audit_id = str(uuid.uuid4())
    envelope = build_audit_envelope(
        audit_id=audit_id,
        action=action,
        outcome=outcome,
        resource_type=resource_type,
        resource_id=resource_id,
        correlation_id=correlation_id_for(job_metadata),
        reason_code=reason_code,
    )
    cur.execute(
        RECORD_AUDIT_SQL,
        {
            "audit_id": audit_id,
            "action": action,
            "resource_type": resource_type,
            "resource_id": None if resource_id is None else str(resource_id),
            "workspace_id": None if workspace_id is None else str(workspace_id),
            "details": json.dumps(dict(details or {}), default=str),
            "subtype": subtype,
            "event_id": envelope["event_id"],
            "topic": AUDIT_EVENT_TOPIC,
            "event_key": envelope["event_key"],
            "ordering_key": envelope["data"]["audit_id"],
            "envelope": json.dumps(envelope, separators=(",", ":")),
            "document_id": None if document_id is None else str(document_id),
            "default_nodes": json.dumps(list(DEFAULT_NODES)),
        },
    )
    return envelope


def deleted_rows(cur: Any) -> int:
    """rowcount of the cursor's last statement (0 when unknown)."""
    n = getattr(cur, "rowcount", 0)
    return n if isinstance(n, int) and n > 0 else 0
