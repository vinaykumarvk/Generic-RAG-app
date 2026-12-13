"""OpenTelemetry for the ingestion worker (ADR-006 D-P6-7, CF-TRACE).

The API writes the W3C ``traceparent`` (and ``tracestate``) of the request that enqueued an ingestion_job into the
job's metadata. When the poller claims the job it continues that trace: the step runs inside a CONSUMER span whose
parent is the API span, and the job it enqueues next carries the step span's ``traceparent``, so one upload is one
trace from the HTTP request through every pipeline step.

Export: OTLP/HTTP to ``<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/traces`` (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) only when
configured and OTEL_TRACES_EXPORTER is not ``none``. The tracer is module-local (not the global provider), so tests and
code paths that never call ``init_tracing`` run untraced and unchanged.
"""

from __future__ import annotations

import logging
import os
from contextlib import contextmanager
from typing import Any, Iterator, Mapping

from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanProcessor
from opentelemetry.trace import SpanKind, Status, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

logger = logging.getLogger(__name__)

SERVICE_NAME = "knowledge-worker"
TRACE_KEYS = ("traceparent", "tracestate")

_propagator = TraceContextTextMapPropagator()
_tracer: trace.Tracer | None = None
_provider: TracerProvider | None = None


def otlp_traces_url(env: Mapping[str, str] = os.environ) -> str | None:
    if (env.get("OTEL_TRACES_EXPORTER") or "").strip().lower() == "none":
        return None
    specific = (env.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") or "").strip()
    if specific:
        return specific
    base = (env.get("OTEL_EXPORTER_OTLP_ENDPOINT") or "").strip()
    return f"{base.rstrip('/')}/v1/traces" if base else None


def init_tracing(env: Mapping[str, str] = os.environ, extra_processors: tuple[SpanProcessor, ...] = ()) -> TracerProvider:
    """Create the worker's tracer provider once (exporter only when an OTLP endpoint is configured)."""
    global _tracer, _provider
    if _provider is not None:
        return _provider
    provider = TracerProvider(resource=Resource.create({"service.name": env.get("OTEL_SERVICE_NAME") or SERVICE_NAME}))
    for processor in extra_processors:
        provider.add_span_processor(processor)
    url = otlp_traces_url(env)
    if url:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

        try:
            delay = int(env.get("OTEL_BSP_SCHEDULE_DELAY") or "5000")
        except ValueError:
            delay = 5000
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=url), schedule_delay_millis=delay))
        logger.info("OpenTelemetry OTLP trace export enabled")
    _provider = provider
    _tracer = provider.get_tracer(SERVICE_NAME)
    return provider


def set_tracer(tracer: trace.Tracer | None) -> None:
    """Install (or, with None, remove) the tracer used for job spans. Tests use this with an in-memory provider."""
    global _tracer
    _tracer = tracer


def shutdown_tracing() -> None:
    global _tracer, _provider
    if _provider is not None:
        _provider.shutdown()
    _provider = None
    _tracer = None


def _carrier(metadata: Mapping[str, Any] | None) -> dict[str, str]:
    if not isinstance(metadata, Mapping):
        return {}
    return {k: metadata[k] for k in TRACE_KEYS if isinstance(metadata.get(k), str)}


@contextmanager
def job_span(metadata: Mapping[str, Any] | None, step: str, job_id: Any, document_id: Any) -> Iterator[Any]:
    """Run one job step inside a span continuing the trace recorded in the job's metadata."""
    if _tracer is None:
        yield None
        return
    parent = _propagator.extract(carrier=_carrier(metadata))
    attributes = {
        "messaging.system": "postgresql",
        "messaging.destination.name": "ingestion_job",
        "ingestion.step": str(step),
        "ingestion.job_id": str(job_id),
        "ingestion.document_id": str(document_id),
    }
    correlation_id = metadata.get("correlation_id") if isinstance(metadata, Mapping) else None
    if isinstance(correlation_id, str):
        attributes["correlation.id"] = correlation_id
    with _tracer.start_as_current_span(
        f"ingestion_job {step}", context=parent, kind=SpanKind.CONSUMER, attributes=attributes,
        record_exception=True, set_status_on_exception=True,
    ) as span:
        try:
            yield span
        except Exception as exc:  # recorded by the context manager; mark and re-raise
            span.set_status(Status(StatusCode.ERROR, str(exc)[:200]))
            raise


def continue_trace(metadata: Mapping[str, Any] | None) -> dict[str, Any]:
    """Metadata for the next job: the current step span's trace context replaces the one it continued."""
    out: dict[str, Any] = dict(metadata or {})
    carrier: dict[str, str] = {}
    _propagator.inject(carrier)
    if carrier.get("traceparent"):
        out["traceparent"] = carrier["traceparent"]
        if carrier.get("tracestate"):
            out["tracestate"] = carrier["tracestate"]
        else:
            out.pop("tracestate", None)
    return out


def record_job_error(exc: BaseException) -> None:
    """Mark the current job span failed (the poller handles the exception itself, so the span never sees it)."""
    span = trace.get_current_span()
    if span.is_recording():
        span.record_exception(exc)
        span.set_status(Status(StatusCode.ERROR, str(exc)[:200]))
