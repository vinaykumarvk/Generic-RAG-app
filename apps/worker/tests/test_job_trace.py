"""The worker continues the trace the API wrote into ingestion_job.metadata.traceparent (ADR-006 D-P6-7, CF-TRACE)."""

import json
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import job_poller, telemetry  # noqa: E402

API_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
API_SPAN_ID = "00f067aa0ba902b7"
TRACEPARENT = f"00-{API_TRACE_ID}-{API_SPAN_ID}-01"


class FakeConnection:
    def commit(self):
        pass


class FakeCursor:
    def __init__(self, fetchone_results=None):
        self.executed = []
        self._fetchone_results = list(fetchone_results or [])

    def execute(self, sql, params=None):
        self.executed.append((" ".join(sql.split()), params))

    def fetchone(self):
        return self._fetchone_results.pop(0) if self._fetchone_results else None


def _ctx(value):
    @contextmanager
    def _c():
        yield value

    return _c()


def _job(step, metadata):
    return {
        "job_id": "job-1",
        "document_id": "doc-1",
        "workspace_id": "ws-1",
        "step": step,
        "attempt": 0,
        "max_attempts": 3,
        "metadata": metadata,
    }


class JobTraceTests(unittest.TestCase):
    def setUp(self):
        self.exporter = InMemorySpanExporter()
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(self.exporter))
        telemetry.set_tracer(provider.get_tracer("test"))

    def tearDown(self):
        telemetry.set_tracer(None)

    def _poll(self, job, handler=lambda document_id, workspace_id: None):
        claim_cursor = FakeCursor([job])
        complete_cursor = FakeCursor()
        with patch.object(
            job_poller, "get_connection", side_effect=[_ctx(FakeConnection()), _ctx(FakeConnection())]
        ), patch.object(
            job_poller, "get_cursor", side_effect=[_ctx(claim_cursor), _ctx(complete_cursor)]
        ), patch.dict(job_poller.STEP_HANDLERS, {job["step"]: handler}, clear=False):
            self.assertTrue(job_poller.poll_once())
        return complete_cursor

    def test_step_span_continues_the_api_traceparent(self):
        self._poll(_job("METADATA_EXTRACT", {"traceparent": TRACEPARENT, "correlation_id": "kitcorr-0123"}))

        spans = self.exporter.get_finished_spans()
        self.assertEqual(len(spans), 1)
        span = spans[0]
        self.assertEqual(format(span.context.trace_id, "032x"), API_TRACE_ID)
        self.assertEqual(format(span.parent.span_id, "016x"), API_SPAN_ID)
        self.assertTrue(span.parent.is_remote)
        self.assertEqual(span.kind, SpanKind.CONSUMER)
        self.assertEqual(span.name, "ingestion_job METADATA_EXTRACT")
        self.assertEqual(span.attributes["ingestion.document_id"], "doc-1")
        self.assertEqual(span.attributes["correlation.id"], "kitcorr-0123")

    def test_metadata_given_as_json_text_is_continued_too(self):
        self._poll(_job("METADATA_EXTRACT", json.dumps({"traceparent": TRACEPARENT})))
        span = self.exporter.get_finished_spans()[0]
        self.assertEqual(format(span.context.trace_id, "032x"), API_TRACE_ID)

    def test_next_job_carries_the_step_span_as_its_traceparent(self):
        cursor = self._poll(_job("METADATA_EXTRACT", {"traceparent": TRACEPARENT, "chunking_strategy": "semantic"}))
        span = self.exporter.get_finished_spans()[0]
        inserts = [params for sql, params in cursor.executed if sql.startswith("INSERT INTO ingestion_job")]
        self.assertEqual(len(inserts), 1)
        next_metadata = json.loads(inserts[0][3])
        self.assertEqual(next_metadata["chunking_strategy"], "semantic")
        expected = f"00-{API_TRACE_ID}-{format(span.context.span_id, '016x')}-01"
        self.assertEqual(next_metadata["traceparent"], expected)

    def test_failed_step_marks_the_span_as_error(self):
        def boom(document_id, workspace_id):
            raise RuntimeError("converter exploded")

        self._poll(_job("METADATA_EXTRACT", {"traceparent": TRACEPARENT}), handler=boom)
        span = self.exporter.get_finished_spans()[0]
        self.assertEqual(span.status.status_code, StatusCode.ERROR)
        self.assertEqual(format(span.context.trace_id, "032x"), API_TRACE_ID)

    def test_job_without_trace_context_starts_a_new_trace(self):
        self._poll(_job("METADATA_EXTRACT", {}))
        span = self.exporter.get_finished_spans()[0]
        self.assertIsNone(span.parent)


class UntracedWorkerTests(unittest.TestCase):
    def test_without_a_tracer_metadata_passes_through_unchanged(self):
        telemetry.set_tracer(None)
        self.assertEqual(telemetry.continue_trace({"traceparent": TRACEPARENT}), {"traceparent": TRACEPARENT})
        with telemetry.job_span({"traceparent": TRACEPARENT}, "CHUNK", "j", "d") as span:
            self.assertIsNone(span)

    def test_otlp_url_only_when_configured(self):
        self.assertIsNone(telemetry.otlp_traces_url({}))
        self.assertEqual(telemetry.otlp_traces_url({"OTEL_EXPORTER_OTLP_ENDPOINT": "http://kit:4318/"}), "http://kit:4318/v1/traces")
        self.assertIsNone(telemetry.otlp_traces_url({"OTEL_EXPORTER_OTLP_ENDPOINT": "http://kit:4318", "OTEL_TRACES_EXPORTER": "none"}))


if __name__ == "__main__":
    unittest.main()
