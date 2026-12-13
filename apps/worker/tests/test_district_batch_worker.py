import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.district.batch_worker import dispatch_batch_job  # noqa: E402


class DispatchBatchJobTests(unittest.TestCase):
    def test_dispatch_seed_wraps_count(self):
        calls = {}

        def fake_seed(workspace_id, cfg, *, limit, state_code=None, year=None):
            calls["args"] = (workspace_id, limit, state_code, year)
            return 7

        row = {"job_type": "seed", "workspace_id": "ws-1", "params": {"limit": 50, "state_code": 9, "year": 2019}}
        result = dispatch_batch_job(row, {"seed": fake_seed})

        self.assertEqual(result, {"queued": 7})
        self.assertEqual(calls["args"], ("ws-1", 50, 9, 2019))

    def test_dispatch_pending_party_passes_params(self):
        # Restored 2026-12-13 with src/district/pending_cases.py (production ran it from 2026-06-25).
        captured = {}

        def fake_pending(workspace_id, **kwargs):
            captured["args"] = (workspace_id, kwargs)
            return {"cases_found": 3}

        row = {
            "job_type": "pending_party",
            "workspace_id": "ws-1",
            "params": {"party_names": ["Ramesh", "Suresh Kumar"], "year": 2024, "state_code": 2, "district_code": 13},
        }
        self.assertEqual(dispatch_batch_job(row, {"pending_party": fake_pending}), {"cases_found": 3})
        self.assertEqual(
            captured["args"],
            (
                "ws-1",
                {
                    "party_names": ["Ramesh", "Suresh Kumar"],
                    "year": 2024,
                    "state_code": 2,
                    "district_code": 13,
                    "court_complex_code": "",
                    "est_code": "",
                    "limit_per_party": 50,
                },
            ),
        )

    def test_dispatch_pending_party_accepts_a_comma_separated_string(self):
        captured = {}
        row = {
            "job_type": "pending_party",
            "workspace_id": "ws-1",
            "params": {"party_names": " Ramesh , ,Suresh", "year": "2024", "state_code": "2", "district_code": "13", "est_code": "5", "limit_per_party": 7},
        }
        dispatch_batch_job(row, {"pending_party": lambda wid, **kw: captured.setdefault("kw", kw)})
        self.assertEqual(captured["kw"]["party_names"], ["Ramesh", "Suresh"])
        self.assertEqual((captured["kw"]["est_code"], captured["kw"]["limit_per_party"]), ("5", 7))

    def test_dispatch_discover_passes_params(self):
        captured = {}

        def fake_discover(workspace_id, **kwargs):
            captured["workspace_id"] = workspace_id
            captured["kwargs"] = kwargs
            return {"probed": 3, "found": 1, "inserted": 1}

        row = {
            "job_type": "discover",
            "workspace_id": "ws-1",
            "params": {"state": "UP", "establishment": "LU", "court_code": "1", "year": "2018", "count": "5"},
        }
        result = dispatch_batch_job(row, {"discover": fake_discover})

        self.assertEqual(result["found"], 1)
        self.assertEqual(captured["workspace_id"], "ws-1")
        self.assertEqual(captured["kwargs"]["state"], "UP")
        self.assertEqual(captured["kwargs"]["court_code"], 1)
        self.assertEqual(captured["kwargs"]["year"], 2018)
        self.assertEqual(captured["kwargs"]["count"], 5)
        self.assertEqual(captured["kwargs"]["start"], 1)

    def test_dispatch_process_passes_limit(self):
        calls = {}

        def fake_process(workspace_id, *, limit):
            calls["args"] = (workspace_id, limit)
            return {"selected": 5, "processed": 5, "errors": 0}

        row = {"job_type": "process", "workspace_id": "ws-1", "params": {"limit": 25}}
        result = dispatch_batch_job(row, {"process": fake_process})

        self.assertEqual(result["processed"], 5)
        self.assertEqual(calls["args"], ("ws-1", 25))

    def test_dispatch_unsupported_type_raises(self):
        with self.assertRaises(ValueError):
            dispatch_batch_job({"job_type": "nuke", "workspace_id": "ws-1", "params": {}}, {})


if __name__ == "__main__":
    unittest.main()
