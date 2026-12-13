"""Worker audit.event.v1 (ADR-006 D-P6-8): ingestion and deletions write an audit_log row and its event_outbox row in
one statement on the worker's own cursor (same transaction as the change); the envelope is producer knowledge, event
key knowledge:audit:<audit_id>, actor the service, correlation id from the enqueuing request."""

import json
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import audit_events, job_poller  # noqa: E402
from src.audit_events import (  # noqa: E402
    AUDIT_EVENT_TOPIC,
    EventContractError,
    build_audit_envelope,
    correlation_id_for,
    record_audit,
    validate_audit_envelope,
)

AUDIT_ID = "6b1d0000-0000-4000-8000-0000000000e1"
DOC_ID = "6b1d0000-0000-4000-8000-0000000000b1"
WS_ID = "6b1d0000-0000-4000-8000-000000000001"


class RecordingCursor:
    def __init__(self, fetchone_results=None, rowcount=0):
        self.executed = []
        self._fetchone = list(fetchone_results or [])
        self.rowcount = rowcount

    def execute(self, sql, params=None):
        self.executed.append((" ".join(sql.split()), params))

    def fetchone(self):
        return self._fetchone.pop(0) if self._fetchone else None


class FakeConnection:
    def __init__(self):
        self.commit_count = 0

    def commit(self):
        self.commit_count += 1


def _ctx(value):
    @contextmanager
    def _c():
        yield value

    return _c()


def _audit_calls(cursor):
    return [(sql, p) for sql, p in cursor.executed if "INSERT INTO event_outbox" in sql]


class EnvelopeTests(unittest.TestCase):
    def test_envelope_is_producer_knowledge_with_audit_event_key(self):
        env = build_audit_envelope(
            audit_id=AUDIT_ID, action="document.ingest", outcome="success", resource_type="document",
            resource_id=DOC_ID, correlation_id="kitcorr-0123456789abcdef",
        )
        self.assertEqual(env["schema"], AUDIT_EVENT_TOPIC)
        self.assertEqual(env["producer"], "knowledge")
        self.assertEqual(env["event_key"], f"knowledge:audit:{AUDIT_ID}")
        self.assertEqual(env["actor"], {"sub": "knowledge", "kind": "service"})
        self.assertEqual(env["scope"], {"tenant": "ap", "nodes": ["ap"]})
        self.assertEqual(env["data"], {"audit_id": AUDIT_ID, "action": "document.ingest", "outcome": "success",
                                       "resource": {"type": "document", "id": DOC_ID}})
        self.assertEqual(sorted(env), ["actor", "correlation_id", "data", "event_id", "event_key", "occurred_at",
                                       "producer", "schema", "scope"])

    def test_correlation_id_from_job_metadata_then_traceparent(self):
        self.assertEqual(correlation_id_for({"correlation_id": "kitcorr-0123456789abcdef"}), "kitcorr-0123456789abcdef")
        trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
        self.assertEqual(correlation_id_for({"correlation_id": "x", "traceparent": f"00-{trace_id}-00f067aa0ba902b7-01"}), trace_id)
        self.assertRegex(correlation_id_for(None), r"^[0-9a-f]{32}$")

    def test_invalid_envelopes_are_refused(self):
        env = build_audit_envelope(audit_id=AUDIT_ID, action="chunk.delete", outcome="success", resource_type="document",
                                   resource_id=DOC_ID, correlation_id="kitcorr-0123456789abcdef")
        with self.assertRaises(EventContractError):
            validate_audit_envelope({**env, "producer": "iqw"})
        with self.assertRaises(EventContractError):
            build_audit_envelope(audit_id=AUDIT_ID, action="Ingest", outcome="success", resource_type="document",
                                 resource_id=DOC_ID, correlation_id="kitcorr-0123456789abcdef")
        with self.assertRaises(EventContractError):
            build_audit_envelope(audit_id=AUDIT_ID, action="chunk.delete", outcome="maybe", resource_type="document",
                                 resource_id=DOC_ID, correlation_id="kitcorr-0123456789abcdef")


class RecordAuditTests(unittest.TestCase):
    def test_one_statement_writes_audit_log_and_event_outbox(self):
        cur = RecordingCursor()
        env = record_audit(cur, action="chunk.delete", resource_type="document", resource_id=DOC_ID,
                           workspace_id=WS_ID, document_id=DOC_ID, details={"deleted": 3}, subtype="DELETE")
        self.assertEqual(len(cur.executed), 1)
        sql, params = cur.executed[0]
        self.assertRegex(sql, r"^WITH audit AS \( INSERT INTO audit_log .* RETURNING audit_id \) INSERT INTO event_outbox")
        self.assertIn("d.corpus_class = 'case'", sql)  # a case document's node becomes the event scope
        self.assertEqual(params["audit_id"], env["data"]["audit_id"])
        self.assertEqual(params["event_key"], f"knowledge:audit:{params['audit_id']}")
        self.assertEqual(params["ordering_key"], params["audit_id"])
        self.assertEqual(params["topic"], AUDIT_EVENT_TOPIC)
        self.assertEqual(json.loads(params["envelope"]), env)
        self.assertEqual(json.loads(params["details"]), {"deleted": 3})
        self.assertEqual(params["document_id"], DOC_ID)


class JobPollerAuditTests(unittest.TestCase):
    def _run(self, step, handler, max_attempts=3, attempt=0):
        job = {"job_id": "job-1", "document_id": DOC_ID, "workspace_id": WS_ID, "step": step, "attempt": attempt,
               "max_attempts": max_attempts, "metadata": {"correlation_id": "kitcorr-0123456789abcdef"}}
        claim_cur, done_cur = RecordingCursor([job]), RecordingCursor([None])
        with patch.object(job_poller, "get_connection", side_effect=[_ctx(FakeConnection()), _ctx(FakeConnection())]), \
             patch.object(job_poller, "get_cursor", side_effect=[_ctx(claim_cur), _ctx(done_cur)]), \
             patch.dict(job_poller.STEP_HANDLERS, {step: handler}):
            self.assertTrue(job_poller.poll_once())
        return done_cur

    def test_ingestion_success_is_audited_in_the_completion_transaction(self):
        cur = self._run("EMBED", lambda d, w: None)
        calls = _audit_calls(cur)
        self.assertEqual(len(calls), 1)
        params = calls[0][1]
        env = json.loads(params["envelope"])
        self.assertEqual(params["action"], "document.ingest")
        self.assertEqual(env["data"]["outcome"], "success")
        self.assertEqual(env["correlation_id"], "kitcorr-0123456789abcdef")
        # after the document status change, in the same cursor/transaction
        sqls = [s for s, _ in cur.executed]
        self.assertLess(next(i for i, s in enumerate(sqls) if s.startswith("UPDATE document SET status")),
                        next(i for i, s in enumerate(sqls) if "INSERT INTO event_outbox" in s))

    def test_dead_lettered_ingestion_is_audited_as_error(self):
        def boom(d, w):
            raise RuntimeError("converter exploded")

        cur = self._run("CONVERT", boom, max_attempts=1)
        calls = _audit_calls(cur)
        self.assertEqual(len(calls), 1)
        env = json.loads(calls[0][1]["envelope"])
        self.assertEqual(env["data"]["action"], "document.ingest")
        self.assertEqual(env["data"]["outcome"], "error")
        self.assertEqual(env["data"]["reason_code"], "MAX_ATTEMPTS_EXCEEDED")

    def test_intermediate_steps_and_retries_are_not_audited(self):
        self.assertEqual(_audit_calls(self._run("NORMALIZE", lambda d, w: None)), [])

        def boom(d, w):
            raise RuntimeError("transient")

        self.assertEqual(_audit_calls(self._run("CONVERT", boom, max_attempts=3)), [])


class DeletionAuditTests(unittest.TestCase):
    def test_deleted_rows_only_counts_positive_rowcounts(self):
        self.assertEqual(audit_events.deleted_rows(RecordingCursor(rowcount=4)), 4)
        self.assertEqual(audit_events.deleted_rows(RecordingCursor(rowcount=-1)), 0)
        self.assertEqual(audit_events.deleted_rows(object()), 0)

    def _chunk(self, rowcount):
        from src.pipeline import chunker

        class ReadCursor(RecordingCursor):
            def fetchall(self):
                return []

        read_cur = ReadCursor([{"extraction_id": "x1", "extraction_type": "TEXT", "content": "Section one. " * 40,
                                "metadata": {}}, None, None])
        write_cur = RecordingCursor(rowcount=rowcount)
        with patch.object(chunker, "get_connection", side_effect=[_ctx(FakeConnection()), _ctx(FakeConnection())]), \
             patch.object(chunker, "get_cursor", side_effect=[_ctx(read_cur), _ctx(write_cur)]), \
             patch.object(chunker, "execute_values"):
            chunker.chunk_document(DOC_ID, WS_ID)
        return write_cur

    def test_chunk_deletion_is_audited_in_the_same_transaction(self):
        cur = self._chunk(rowcount=5)
        sqls = [s for s, _ in cur.executed]
        self.assertEqual(sqls[0], "DELETE FROM chunk WHERE document_id = %s")
        calls = _audit_calls(cur)
        self.assertEqual(len(calls), 1)
        params = calls[0][1]
        self.assertEqual(params["action"], "chunk.delete")
        self.assertEqual(json.loads(params["details"]), {"deleted": 5, "reason": "rechunk"})
        self.assertEqual(json.loads(params["envelope"])["data"]["resource"], {"type": "document", "id": DOC_ID})

    def test_first_chunking_deletes_nothing_and_audits_nothing(self):
        self.assertEqual(_audit_calls(self._chunk(rowcount=0)), [])


if __name__ == "__main__":
    unittest.main()
