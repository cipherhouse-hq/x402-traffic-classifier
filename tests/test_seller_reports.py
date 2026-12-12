import json
import unittest
from datetime import datetime, timezone
from pathlib import Path
from src.seller_reports import build_reports, source_type, SOURCES
from src.sellers import ALL_CLASSES


class ReportTests(unittest.TestCase):
    def test_utc_zero_fill_and_private_projection(self):
        t = datetime(2026, 12, 1, tzinfo=timezone.utc)
        s = dict(pay_to="seller", first_seen=t.isoformat(), last_seen=t.replace(day=7).isoformat(),
                 distinct_payers=1, settlement_counts={"agent": 2}, settlements=2)
        dataset = dict(sellers=[s], meta=dict(generated_at=t.isoformat(), coverage_pct=1, heuristic_version="2"))
        events = [dict(timestamp=t.timestamp()+offset, payer="private", pay_to="seller")
                  for offset in (-1, 0, 6*86400)]
        report = build_reports(dataset, events, {"private":"agent"}, {"private":["seller"]})
        self.assertNotIn("private", json.dumps(report))
        r = report["reports"]["seller"]
        self.assertEqual(len(r["daily"]), 7)
        self.assertEqual(r["daily"]["2026-12-07"]["agent"], 1)
        self.assertEqual(sum(r["daily"]["2026-12-02"].values()), 0)
        self.assertEqual(r["funding"]["seller"], 2)
        with self.assertRaises(ValueError):
            build_reports(dataset, events[:-1], {}, {})

    def test_funding(self):
        for addr, kind in SOURCES.items():
            self.assertEqual(source_type("seller", [addr]), kind)
            self.assertEqual(source_type("seller", [addr, "seller"]), "other")
        self.assertEqual(source_type("seller", []), "other")

    def test_snapshot_reconciles_and_contains_only_aggregates(self):
        reports = json.loads(Path("data/seller_reports.json").read_text())
        sellers = json.loads(Path("public/data/sellers.json").read_text())
        self.assertEqual(reports["meta"]["generated_at"], sellers["meta"]["generated_at"])
        self.assertTrue(reports["reports"])
        for address, r in reports["reports"].items():
            s = next(x for x in sellers["sellers"] if x["pay_to"] == address)
            self.assertEqual(set(r), {"daily", "funding"})
            self.assertEqual(set(r["funding"]), {"exchange", "bridge", "seller", "other"})
            self.assertEqual(sum(r["funding"].values()), s["settlements"])
            for counts in r["daily"].values():
                self.assertEqual(set(counts), set(ALL_CLASSES))
            for k in ALL_CLASSES:
                self.assertEqual(sum(d[k] for d in r["daily"].values()), s["settlement_counts"][k])
