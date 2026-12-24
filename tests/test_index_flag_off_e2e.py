"""End-to-end: with CADENCE_FLEET_RULE off, run_index writes the same bytes as main did for the same input.

tests/fixtures/index_flag_off_golden.json holds the sha256 of every file run_index writes, produced by
tests/index_fixture.py against main 25a55ae (before the preview code existed), re-hashed for method 2.1.0
(upto scheme): that diff is meta only (heuristic_version, method_version_note, upto counters, sellers.json
disclaimer wording), classes unchanged. weekly_source.json re-hashed again for item 831: the only diff
is window.is_complete on an ended week that does not have all 14 windows.
dashboard.json and payers.json re-hashed for item 1047: the only diff is wallet_type and non_x402_tx_count
null instead of "eoa" and 0 on the 15 rows that were never read. The fixture contains a
same-funder hourly fleet that the preview rule would move, so the flag-on run must differ.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from src import cadence_fleet as cf
from tests.index_fixture import OUTPUT_FILES, digests, run_fixture

GOLDEN = Path(__file__).resolve().parent / "fixtures" / "index_flag_off_golden.json"


def _run(env_value: str | None) -> dict[str, bytes]:
    env = {k: v for k, v in os.environ.items() if k != cf.FLAG_ENV}
    if env_value is not None:
        env[cf.FLAG_ENV] = env_value
    with mock.patch.dict(os.environ, env, clear=True), tempfile.TemporaryDirectory() as td:
        return run_fixture(Path(td))


class TestIndexFlagOffE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.golden = json.loads(GOLDEN.read_text(encoding="utf-8"))

    def test_flag_unset_matches_main_bytes(self):
        out = _run(None)
        self.assertEqual(sorted(out), sorted(OUTPUT_FILES))
        self.assertEqual(digests(out), self.golden["sha256"])

    def test_flag_explicitly_off_matches_main_bytes(self):
        for val in ("0", "false", ""):
            with self.subTest(val=val):
                self.assertEqual(digests(_run(val)), self.golden["sha256"])

    def test_flag_on_changes_output(self):
        on = _run("1")
        self.assertNotEqual(digests(on)["payers.json"], self.golden["sha256"]["payers.json"])
        classes = {}
        for p in json.loads(on["payers.json"])["payers"]:
            classes[p["class"]] = classes.get(p["class"], 0) + 1
        self.assertLess(classes.get("agent", 0), self.golden["classes"]["agent"])

    def test_flag_on_keeps_monthly_bars_on_one_method_and_records_the_rule(self):
        off = json.loads(_run(None)["dashboard.json"])
        on_out = _run("1")
        on = json.loads(on_out["dashboard.json"])
        self.assertEqual(on["monthly_trend"], off["monthly_trend"])  # bars stay on the earlier method
        self.assertEqual(on["meta"]["rules"], ["fleet_rule"])
        self.assertNotIn("rules", off["meta"])
        weeks = json.loads(on_out["weekly_source.json"])["weeks"]
        self.assertTrue(all(w["meta"].get("rules") == ["fleet_rule"] for w in weeks.values()))


if __name__ == "__main__":
    unittest.main()
