import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "build_sample_report", Path(__file__).resolve().parents[1] / "scripts" / "build_sample_report.py"
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

A = "0xcc1984e79726e7a0ae2b9df2ac9e79fb4983930e"
META = {"generated_at": "2026-12-16T09:04:06+00:00", "heuristic_version": "2.0.0", "coverage_pct": 1.14}
COUNTS = {"operator_test": 0, "human": 0, "agent": 0, "script": 24, "insufficient_data": 96}
SELLERS = {"meta": META, "sellers": [{"pay_to": A, "rank": 7, "payer_counts": COUNTS,
    "first_seen": "2026-11-20T03:06:25+00:00", "last_seen": "2026-12-07T06:08:18+00:00"}]}
REPORTS = {"meta": {"generated_at": META["generated_at"]}, "reports": {A: {
    "daily": {"2026-11-20": dict(COUNTS, script=59, insufficient_data=0)},
    "funding": {"exchange": 90, "other": 354}, "funding_payers": {"exchange": 90, "other": 30}}}}


class BuildSampleReportTest(unittest.TestCase):
    def test_copies_published_row_and_report_for_one_refresh(self):
        out = mod.build(SELLERS, REPORTS, A.upper().replace("0X", "0x"))
        self.assertEqual(out["payer_counts"], COUNTS)
        self.assertEqual(out["rank"], 7)
        self.assertEqual((out["first"], out["last"]), (1795143985, 1796623698))
        self.assertEqual(out["generated"], 1797411846000)
        self.assertEqual((out["version"], out["coverage"]), ("2.0.0", 1.14))
        self.assertEqual(out["daily"], REPORTS["reports"][A]["daily"])

    def test_refuses_mixed_refreshes(self):
        stale = {"meta": {"generated_at": "2026-12-12T13:15:14+00:00"}, "reports": REPORTS["reports"]}
        with self.assertRaises(SystemExit):
            mod.build(SELLERS, stale, A)


if __name__ == "__main__":
    unittest.main()
