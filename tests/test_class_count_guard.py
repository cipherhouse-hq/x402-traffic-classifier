from __future__ import annotations

import copy
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from scripts.class_count_guard import compare, summary_markdown  # noqa: E402

CLASSES = ["operator_test", "human", "agent", "script", "insufficient_data"]


def build(days: list[str], per_day: dict[str, int], version: str = "2.0.0") -> dict:
    trend = [{"date": d, **{f"{k}_payments": v for k, v in per_day.items()},
              "total_payments": sum(per_day.values())} for d in days]
    total = sum(r["total_payments"] for r in trend)
    return {
        "meta": {"heuristic_version": version, "upto_settlements": 0},
        "daily_trend": trend,
        "totals": {"total_payments": total, "unique_payers": 100, "classified_payers": 60, "classified_payments": total,
                   "classes": {k: {"payers": 10} for k in CLASSES}},
    }


DAYS = [f"2026-12-{d:02d}" for d in range(1, 11)]
MIX = {"operator_test": 300, "human": 10, "agent": 40, "script": 600, "insufficient_data": 50}


class ClassCountGuardTests(unittest.TestCase):
    def test_window_moving_forward_alone_passes(self) -> None:
        base = build(DAYS, MIX)
        new = build(DAYS[1:] + ["2026-12-11"], {**MIX, "script": 900}, "2.1.0")
        for r in new["daily_trend"][:-1]:  # overlap days unchanged; only the new last day differs
            r.update({f"{k}_payments": v for k, v in MIX.items()}, total_payments=sum(MIX.values()))
        res = compare(base, new)
        self.assertTrue(res["ok"], res["failures"])
        self.assertEqual(res["overlap"]["days"], 7)  # 9 common days minus first and last
        self.assertEqual(res["payments"]["move"], 0.0)

    def test_small_upto_addition_passes(self) -> None:
        base = build(DAYS, MIX)
        new = build(DAYS, {**MIX, "script": MIX["script"] + 1}, "2.1.0")  # +0.1% payments
        res = compare(base, new)
        self.assertTrue(res["ok"])
        self.assertAlmostEqual(res["payments"]["move"], 1 / 1000)
        self.assertIn("PASS", summary_markdown(res))

    def test_payments_moving_more_than_2pct_fails(self) -> None:
        res = compare(build(DAYS, MIX), build(DAYS, {**MIX, "script": MIX["script"] + 25}))
        self.assertFalse(res["ok"])
        self.assertIn("overlap-day payments moved +2.50%", res["failures"][0])

    def test_class_reshuffle_more_than_2pct_fails_even_with_equal_totals(self) -> None:
        res = compare(build(DAYS, MIX), build(DAYS, {**MIX, "agent": 70, "script": 570}))
        self.assertEqual(res["payments"]["move"], 0.0)
        self.assertFalse(res["ok"])
        self.assertAlmostEqual(res["class_move"], 30 / 1000)

    def test_one_payment_changing_class_passes(self) -> None:
        # Day-to-day class noise (one payment changes class) stays well under the limit.
        base = build(DAYS, MIX)
        new = copy.deepcopy(base)
        new["daily_trend"][4]["agent_payments"] += 1
        new["daily_trend"][4]["script_payments"] -= 1
        self.assertTrue(compare(base, new)["ok"])

    def test_no_overlap_is_an_error(self) -> None:
        with self.assertRaises(ValueError):
            compare(build(DAYS[:2], MIX), build(["2027-01-01", "2027-01-02"], MIX))


if __name__ == "__main__":
    unittest.main()
