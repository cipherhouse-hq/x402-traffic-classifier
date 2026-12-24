"""Unit and verification tests for src/weekly.py and generated weekly snapshots."""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from PIL import Image

from src.log_parser import Settlement
from src.weekly import (
    STANDING_CAVEAT,
    build_weekly_payload,
    fmt_pct,
    generate_weekly_assets,
    iso_week_bounds_utc,
    iso_week_key,
)

ROOT = Path(__file__).resolve().parent.parent


def recompute_three_metrics(data: dict) -> dict[str, tuple[float, float, float]]:
    """Independently recompute the 3 weekly numbers solely from data.json rows."""
    daily = data["daily_breakdown"]
    top_sellers = data["top_sellers"]

    script_p = sum(int(r["script_payments"]) for r in daily)
    classified_p = sum(int(r["classified_payments"]) for r in daily)
    total_p = sum(int(r["total_payments"]) for r in daily)

    top3_p = sum(int(s["settlements"]) for s in top_sellers[:3])

    script_v = round(sum(float(r["script_volume"]) for r in daily), 4)
    total_v = round(sum(float(r["total_volume"]) for r in daily), 4)
    classified_v = round(total_v - sum(float(r["insufficient_data_volume"]) for r in daily), 4)

    return {
        "script_payment_share": (round(script_p / classified_p, 4) if classified_p else 0.0, script_p, classified_p),
        "top3_seller_settlement_share": (round(top3_p / total_p, 4) if total_p else 0.0, top3_p, total_p),
        "script_usdc_share": (round(script_v / classified_v, 4) if classified_v else 0.0, script_v, classified_v),
    }


def full_week(week: str, count: int = 14) -> list[dict]:
    start_ts = iso_week_bounds_utc(week)[0]
    out = []
    for i in range(count):
        ts = start_ts + i * 43200 + 3600
        block = 1000 + i * 10000
        out.append(
            {
                "start_block": block,
                "end_block": block + 2499,
                "blocks": 2500,
                "start_ts": ts,
                "end_ts": ts + 500,
                "seconds": 500,
                "start_utc": datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(),
                "end_utc": datetime.fromtimestamp(ts + 500, tz=timezone.utc).isoformat(),
            }
        )
    return out


class TestWeekFreeze(unittest.TestCase):
    def run_daily(self, pub: Path, generated_at: str, weeks: dict[str, int], tag: str = "") -> dict:
        """One daily run: weeks maps ISO week -> number of windows in the rolling sample."""
        meta = {"generated_at": generated_at}
        payloads = {}
        for week, count in weeks.items():
            windows = full_week(week, count)
            settlement = Settlement("0x1", 1001, windows[0]["start_ts"] + 1, "0xp1", "0xs1", 0.1, "Coinbase CDP", "0xfac", "transferWithAuthorization")
            payloads[week] = build_weekly_payload(week, windows, [settlement], {"0xp1": "script"}, {}, meta)
            payloads[week]["finding"] = tag
        return generate_weekly_assets({"generated_at": generated_at, "weeks": payloads}, pub)

    def saved(self, pub: Path, week: str) -> dict:
        return json.loads((pub / "weekly" / week / "data.json").read_text(encoding="utf-8"))

    def test_last_run_before_week_end_then_next_run_completes_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pub = Path(tmp)
            self.run_daily(pub, "2026-12-20T22:47:00+00:00", {"2026-51": 14})
            self.assertFalse(self.saved(pub, "2026-51")["window"]["is_complete"])  # week not over yet
            res = self.run_daily(pub, "2026-12-21T22:47:00+00:00", {"2026-51": 14, "2026-52": 2})
            self.assertEqual(res["written"], ["2026-51", "2026-52"])
            self.assertTrue(self.saved(pub, "2026-51")["window"]["is_complete"])

    def test_missed_run_on_closing_day(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pub = Path(tmp)
            self.run_daily(pub, "2026-12-13T08:08:00+00:00", {"2026-50": 13})
            self.run_daily(pub, "2026-12-16T09:00:00+00:00", {"2026-50": 14, "2026-51": 5})
            window = self.saved(pub, "2026-50")["window"]
            self.assertEqual((window["windows_sampled"], window["is_complete"]), (14, True))

    def test_incomplete_week_never_freezes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pub = Path(tmp)
            self.run_daily(pub, "2026-12-14T22:47:00+00:00", {"2026-50": 13})
            res = self.run_daily(pub, "2027-01-08T22:47:00+00:00", {"2026-50": 13}, tag="later")
            self.assertEqual(res["skipped_frozen"], [])
            self.assertFalse(self.saved(pub, "2026-50")["window"]["is_complete"])
            # Once the week starts leaving the rolling sample, the fuller figures are kept.
            res = self.run_daily(pub, "2027-01-09T22:47:00+00:00", {"2026-50": 9})
            self.assertEqual(res["written"], [])
            self.assertEqual(self.saved(pub, "2026-50")["window"]["windows_sampled"], 13)

    def test_frozen_week_is_not_recomputed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pub = Path(tmp)
            self.run_daily(pub, "2026-12-14T22:47:00+00:00", {"2026-50": 14}, tag="first")
            res = self.run_daily(pub, "2026-12-15T22:47:00+00:00", {"2026-50": 14, "2026-51": 3}, tag="second")
            self.assertEqual(res["skipped_frozen"], ["2026-50"])
            self.assertEqual(self.saved(pub, "2026-50")["finding"], "first")


    def test_section_wording_follows_the_method_version_of_the_week(self) -> None:
        for version, word in (("2.0.0", "EIP-3009"), ("2.1.0", "x402")):
            with self.subTest(version=version), tempfile.TemporaryDirectory() as tmp:
                pub = Path(tmp)
                meta = {"generated_at": "2026-12-14T22:47:00+00:00", "heuristic_version": version}
                windows = full_week("2026-50")
                settlement = Settlement("0x1", 1001, windows[0]["start_ts"] + 1, "0xp1", "0xs1", 0.1, "Coinbase CDP", "0xfac", "transferWithAuthorization")
                payload = build_weekly_payload("2026-50", windows, [settlement], {}, {}, meta)
                generate_weekly_assets({"generated_at": meta["generated_at"], "weeks": {"2026-50": payload}}, pub)
                page = (pub / "weekly" / "2026-50" / "index.html").read_text(encoding="utf-8")
                self.assertIn(f"Base mainnet {word} USDC settlements across the 14 sampled", page)


class TestWeeklyGenerator(unittest.TestCase):
    def test_iso_week_helpers(self) -> None:
        self.assertEqual(iso_week_key(datetime(2026, 11, 30, 9, 0, tzinfo=timezone.utc)), "2026-49")
        self.assertEqual(iso_week_key(datetime(2026, 12, 6, 15, 0, tzinfo=timezone.utc)), "2026-49")
        self.assertEqual(iso_week_key(datetime(2026, 12, 7, 1, 0, tzinfo=timezone.utc)), "2026-50")
        s_ts, e_ts, mon, sun = iso_week_bounds_utc("2026-49")
        self.assertEqual(mon.isoformat(), "2026-11-30")
        self.assertEqual(sun.isoformat(), "2026-12-06")
        self.assertEqual(e_ts - s_ts + 1, 7 * 86400)

    def test_build_and_frozen_week_protection(self) -> None:
        windows = [
            {
                "start_block": 64194126,
                "end_block": 64196626,
                "blocks": 2501,
                "start_ts": int(datetime(2026, 11, 30, 9, 0, 0, tzinfo=timezone.utc).timestamp()),
                "end_ts": int(datetime(2026, 11, 30, 9, 8, 20, tzinfo=timezone.utc).timestamp()),
                "seconds": 500,
                "start_utc": "2026-11-30T09:00:00+00:00",
                "end_utc": "2026-11-30T09:08:20+00:00",
            },
            {
                "start_block": 66894123,
                "end_block": 66896623,
                "blocks": 2501,
                "start_ts": int(datetime(2026, 12, 6, 15, 0, 0, tzinfo=timezone.utc).timestamp()),
                "end_ts": int(datetime(2026, 12, 6, 15, 8, 20, tzinfo=timezone.utc).timestamp()),
                "seconds": 500,
                "start_utc": "2026-12-06T15:00:00+00:00",
                "end_utc": "2026-12-06T15:08:20+00:00",
            },
        ]
        settlements = [
            Settlement("0x1", 64194200, windows[0]["start_ts"] + 10, "0xp1", "0xs1", 0.10, "Coinbase CDP", "0xfac", "transferWithAuthorization"),
            Settlement("0x2", 64194300, windows[0]["start_ts"] + 20, "0xp1", "0xs1", 0.10, "Coinbase CDP", "0xfac", "transferWithAuthorization"),
            Settlement("0x3", 64194400, windows[0]["start_ts"] + 30, "0xp2", "0xs2", 1.00, "Coinbase CDP", "0xfac", "transferWithAuthorization"),
            Settlement("0x4", 66894200, windows[1]["start_ts"] + 10, "0xp3", "0xs3", 0.50, "Coinbase CDP", "0xfac", "transferWithAuthorization"),
            Settlement("0x5", 66894300, windows[1]["start_ts"] + 20, "0xp4", "0xs4", 0.30, "Coinbase CDP", "0xfac", "transferWithAuthorization"),
        ]
        class_by_payer = {"0xp1": "script", "0xp2": "agent", "0xp3": "human", "0xp4": "insufficient_data"}
        meta = {"generated_at": "2026-12-07T01:32:32+00:00", "heuristic_version": "2.0.0"}

        payload = build_weekly_payload("2026-49", windows, settlements, class_by_payer, {}, meta)
        self.assertEqual(sum(payload["totals"]["payers_by_class"].values()), payload["totals"]["unique_payers"])
        self.assertEqual(len(payload["metrics"]), 3)
        self.assertFalse(payload["window"]["is_complete"])  # ended, but only 2 of 14 windows
        payload = build_weekly_payload("2026-49", full_week("2026-49"), settlements, class_by_payer, {}, meta)
        self.assertTrue(payload["window"]["is_complete"])

        recomputed = recompute_three_metrics(payload)
        for m in payload["metrics"]:
            val, num, den = recomputed[m["id"]]
            self.assertAlmostEqual(m["value"], val, places=4)
            self.assertAlmostEqual(m["numerator"], num, places=4)
            self.assertAlmostEqual(m["denominator"], den, places=4)

        with tempfile.TemporaryDirectory() as tmp:
            pub = Path(tmp)
            source = {"generated_at": meta["generated_at"], "weeks": {"2026-49": payload}}
            res1 = generate_weekly_assets(source, pub, target_weeks=["2026-49"])
            self.assertEqual(res1["written"], ["2026-49"])
            self.assertEqual(res1["skipped_frozen"], [])

            # Mutate payload and re-run without --force: completed week must stay frozen
            mutated = json.loads(json.dumps(payload))
            mutated["finding"] = "SHOULD_NOT_OVERWRITE"
            source2 = {"generated_at": "2026-12-08T01:32:32+00:00", "weeks": {"2026-49": mutated}}
            res2 = generate_weekly_assets(source2, pub, target_weeks=["2026-49"])
            self.assertEqual(res2["written"], [])
            self.assertEqual(res2["skipped_frozen"], ["2026-49"])

            saved = json.loads((pub / "weekly" / "2026-49" / "data.json").read_text(encoding="utf-8"))
            self.assertNotEqual(saved["finding"], "SHOULD_NOT_OVERWRITE")

            # Verify PNG dimensions
            with Image.open(pub / "weekly" / "2026-49" / "chart.png") as img:
                self.assertEqual(img.size, (1200, 675))

    def test_generated_2026_49_snapshot_matches_data_json_and_brand_rules(self) -> None:
        wk_dir = ROOT / "public" / "weekly" / "2026-49"
        if not (wk_dir / "data.json").exists():
            self.skipTest("public/weekly/2026-49/data.json not generated yet")

        data = json.loads((wk_dir / "data.json").read_text(encoding="utf-8"))
        html_text = (wk_dir / "index.html").read_text(encoding="utf-8")
        index_html = (ROOT / "public" / "weekly" / "index.html").read_text(encoding="utf-8")

        # 3 checkable metrics match independent recomputation from data.json rows
        self.assertEqual(len(data["metrics"]), 3)
        recomputed = recompute_three_metrics(data)
        for m in data["metrics"]:
            val, num, den = recomputed[m["id"]]
            self.assertAlmostEqual(m["value"], val, places=4, msg=m["id"])
            self.assertAlmostEqual(m["numerator"], num, places=4, msg=m["id"])
            self.assertAlmostEqual(m["denominator"], den, places=4, msg=m["id"])
            self.assertIn(fmt_pct(val, 1), html_text)

        # Block-timestamp window evidence + both explicit block-header sample ratios
        win = data["window"]
        self.assertEqual(data["meta"]["timestamp_source"], "block_header")
        self.assertGreater(win["first_block"], 0)
        self.assertGreater(win["last_block"], win["first_block"])
        self.assertGreater(win["last_block_timestamp"], win["first_block_timestamp"])

        # Recompute (a) sampled span coverage and (b) ISO week block share from data.json
        recomputed_blocks_sampled = sum(int(w["blocks"]) for w in data["sampled_windows"])
        self.assertEqual(win["blocks_sampled"], recomputed_blocks_sampled)

        recomputed_span_blocks = int(win["last_block"]) - int(win["first_block"]) + 1
        recomputed_span_pct = round((recomputed_blocks_sampled / recomputed_span_blocks) * 100.0, 2)
        self.assertEqual(win["sampled_span_blocks"], recomputed_span_blocks)
        self.assertAlmostEqual(win["sampled_span_coverage_pct"], recomputed_span_pct, places=2)

        recomputed_week_blocks = int(win["week_last_block"]) - int(win["week_first_block"]) + 1
        recomputed_week_pct = round((recomputed_blocks_sampled / recomputed_week_blocks) * 100.0, 2)
        self.assertEqual(win["week_total_blocks"], recomputed_week_blocks)
        self.assertAlmostEqual(win["week_block_share_pct"], recomputed_week_pct, places=2)
        self.assertAlmostEqual(win["coverage_pct"], recomputed_week_pct, places=2)

        # Verify both labelled values match across HTML and growth post.txt
        self.assertIn(win["sampled_span_label"], html_text)
        self.assertIn(win["week_block_share_label"], html_text)
        post_path = Path("C:/Users/albor/.orca/bots/cipherhouse-growth/deliverables/cipherhouse-x402/weekly/2026-49/post.txt")
        if post_path.exists():
            post_txt = post_path.read_text(encoding="utf-8")
            self.assertIn(win["sampled_span_label"], post_txt)
            self.assertIn(win["week_block_share_label"], post_txt)

        self.assertIn(STANDING_CAVEAT, html_text)

        # Brand separation: CipherHouse only
        # The owner's cookieless analytics host and custom domain are host URLs, not visible brand copy.
        analytics_src = "https://analytics.ratingplay.cc/script.js"
        custom_host = "x402.ratingplay.cc"
        for forbidden in ("ratingplay", "quietstack", "albor"):
            self.assertNotIn(forbidden, html_text.lower().replace(analytics_src, "").replace(custom_host, ""))
            self.assertNotIn(forbidden, index_html.lower().replace(analytics_src, "").replace(custom_host, ""))

        # Chart dimensions
        with Image.open(wk_dir / "chart.png") as img:
            self.assertEqual(img.size, (1200, 675))


if __name__ == "__main__":
    unittest.main()


class WeeklyShareCardTest(unittest.TestCase):
    def test_card_is_drawn_from_a_complete_week(self):
        import json
        import tempfile
        from pathlib import Path

        from PIL import Image

        from src.weekly import render_weekly_share_png

        payload = json.loads(Path("public/weekly/2026-51/data.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "og.png"
            render_weekly_share_png(payload, out)
            with Image.open(out) as img:
                self.assertEqual(img.size, (1200, 630))
