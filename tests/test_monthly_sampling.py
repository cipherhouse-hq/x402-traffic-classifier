"""Unit tests for monthly sampling design, Wilson 95% CI, and closed-month caching."""
from __future__ import annotations

import tempfile
import os
import unittest
from unittest import mock
from pathlib import Path
from typing import Any

from src.log_parser import Settlement
from src.monthly import (
    DEFAULT_MONTHLY_WINDOW_SECONDS,
    DEFAULT_MONTHLY_WINDOWS,
    MONTHLY_SAMPLE_SPEC,
    MONTHLY_TIMESTAMP_SOURCE,
    aggregate_month_from_settlements,
    build_top_pay_to_by_class,
    load_monthly_history,
    payer_cluster_bootstrap_ci_95,
    sample_historical_month,
    save_monthly_history,
    update_monthly_history,
    wilson_ci_95,
)
from src.classifier import HEURISTIC_VERSION


class TestMonthlySampling(unittest.TestCase):
    def test_defaults_are_uniform_30x200s(self):
        self.assertEqual(DEFAULT_MONTHLY_WINDOWS, 30)
        self.assertEqual(DEFAULT_MONTHLY_WINDOW_SECONDS, 200)
        self.assertEqual(MONTHLY_SAMPLE_SPEC, "30x200s")

    def test_wilson_ci_95_bounds_and_width(self):
        # Zero total -> zeros
        self.assertEqual(wilson_ci_95(0, 0), {"low": 0.0, "high": 0.0, "half_width": 0.0, "method": "wilson"})
        # 100 / 1000 = 10% -> ~[8.29%, 12.02%]
        ci = wilson_ci_95(100, 1000)
        self.assertEqual(ci["method"], "wilson")
        self.assertGreater(ci["low"], 0.08)
        self.assertLess(ci["low"], 0.10)
        self.assertGreater(ci["high"], 0.10)
        self.assertLess(ci["high"], 0.125)
        self.assertAlmostEqual(ci["half_width"], (ci["high"] - ci["low"]) / 2.0, places=3)
        # Never exceeds [0, 1]
        ci_full = wilson_ci_95(50, 50)
        self.assertLessEqual(ci_full["high"], 1.0)
        self.assertGreater(ci_full["low"], 0.9)

    def test_payer_cluster_bootstrap_is_seeded_and_wider_than_naive_settlement_wilson(self):
        # 10 payers total: 2 heavy-hitter agent payers with 500 txs each, 8 script payers with 500 txs each (5,000 txs total, 20% agent)
        clusters = [("agent", 500)] * 2 + [("script", 500)] * 8
        b1 = payer_cluster_bootstrap_ci_95(clusters, "agent", reps=1500, seed=202606)
        b2 = payer_cluster_bootstrap_ci_95(clusters, "agent", reps=1500, seed=202606)
        self.assertEqual(b1, b2)  # deterministic given seed
        self.assertEqual(b1["method"], "payer_cluster_bootstrap")
        self.assertEqual(b1["reps"], 1500)
        naive = wilson_ci_95(1000, 5000)
        # Cluster bootstrap over 10 payers must be far wider than naive Wilson over 5,000 txs
        self.assertGreater(b1["half_width"], naive["half_width"] * 5)

    def test_aggregate_month_includes_ci_95_and_sample_metadata(self):
        settlements = [
            Settlement(
                tx_hash=f"0x{i:064x}",
                block_number=50_000_000 + i,
                timestamp=1780300000 + i * 10,
                payer="0x" + ("1" if i < 20 else "2") * 40,
                pay_to="0x" + "a" * 40,
                amount_usdc=0.01,
                facilitator="Coinbase CDP",
                facilitator_address="0x" + "f" * 40,
                method="transferWithAuthorization",
            )
            for i in range(30)
        ]
        cls_map = {"0x" + "1" * 40: "script", "0x" + "2" * 40: "agent"}
        entry = aggregate_month_from_settlements(
            month_key="2026-06",
            settlements=settlements,
            class_by_payer=cls_map,
            blocks_sampled=3030,
            total_month_blocks=1_296_000,
            is_partial=False,
            method_label="30×200s stratified windows, heuristic v2.0.0",
            seconds_sampled=6000,
            total_month_seconds=2_592_000,
            windows_sampled=30,
            window_seconds=200,
            sample_spec=MONTHLY_SAMPLE_SPEC,
        )
        self.assertEqual(entry["seconds_sampled"], 6000)
        self.assertEqual(entry["windows_sampled"], 30)
        self.assertEqual(entry["window_seconds"], 200)
        self.assertEqual(entry["sample_spec"], "30x200s")
        self.assertAlmostEqual(entry["coverage_pct"], 0.23, places=2)
        self.assertIn("ci_95", entry)
        self.assertIn("agent", entry["ci_95"])
        self.assertIn("settlement_shares_all", entry["ci_95"]["agent"])
        ci_agent = entry["ci_95"]["agent"]["settlement_shares_all"]
        self.assertEqual(ci_agent["method"], "payer_cluster_bootstrap")
        self.assertLessEqual(ci_agent["low"], entry["settlement_shares_all"]["agent"])
        self.assertGreaterEqual(ci_agent["high"], entry["settlement_shares_all"]["agent"])
        self.assertEqual(entry["ci_95"]["agent"]["payer_shares_classified"]["method"], "wilson")

    def test_closed_months_with_matching_sample_spec_are_cached_without_rpc(self):
        class FailIfCalledRpc:
            def single(self, method: str, params: list[Any]) -> Any:
                raise AssertionError(f"Unexpected RPC call {method} for cached closed month")

            def batch(self, calls: list[tuple[str, list[Any]]], **kwargs: Any) -> list[Any]:
                raise AssertionError("Unexpected RPC batch for cached closed month")

        with tempfile.TemporaryDirectory() as td:
            hpath = Path(td) / "monthly_history.json"
            cached = {}
            for m in ("2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"):
                cached[m] = {
                    "month": m,
                    "is_partial": False,
                    "blocks_sampled": 3030,
                    "seconds_sampled": 6000,
                    "coverage_pct": 0.23,
                    "windows_sampled": 30,
                    "window_seconds": 200,
                    "sample_spec": MONTHLY_SAMPLE_SPEC,
                    "unique_payers": 500,
                    "classified_payers": 250,
                    "total_payments": 5000,
                    "classified_payments": 4500,
                    "total_usdc_volume": 100.0,
                    "payer_counts": {"operator_test": 0, "human": 5, "agent": 50, "script": 195, "insufficient_data": 250},
                    "payer_shares_all": {"operator_test": 0.0, "human": 0.01, "agent": 0.1, "script": 0.39, "insufficient_data": 0.5},
                    "payer_shares_classified": {"operator_test": 0.0, "human": 0.02, "agent": 0.2, "script": 0.78},
                    "settlement_counts": {"operator_test": 0, "human": 20, "agent": 500, "script": 3980, "insufficient_data": 500},
                    "settlement_shares_all": {"operator_test": 0.0, "human": 0.004, "agent": 0.1, "script": 0.796, "insufficient_data": 0.1},
                    "settlement_shares_classified": {"operator_test": 0.0, "human": 0.0044, "agent": 0.1111, "script": 0.8844},
                    "ci_95": {
                        "agent": {
                            "settlement_shares_all": payer_cluster_bootstrap_ci_95([("agent", 10), ("script", 90)], "agent", reps=200, seed=1),
                            "payer_shares_classified": wilson_ci_95(50, 250),
                        }
                    },
                    "method": "30×200s stratified windows, heuristic v2.0.0",
                    "heuristic_version": HEURISTIC_VERSION,
                    "timestamp_source": MONTHLY_TIMESTAMP_SOURCE,
                }
            save_monthly_history(cached, hpath)
            # 2026-12-07 UTC
            latest_ts = 1796619215
            res = update_monthly_history(
                rpc=None,  # no RPC needed when closed months are cached
                fac_map={},
                latest_block=67_144_201,
                latest_ts=latest_ts,
                rolling_settlements=[],
                rolling_class_by_payer={},
                rolling_windows=[],
                rolling_window_time_bounds=[],
                history_path=hpath,
                backfill_months=6,
                allow_backfill=True,
            )
            self.assertEqual(len(res), 7)
            self.assertEqual([r["month"] for r in res], ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"])
            self.assertTrue(res[-1]["is_partial"])
            reloaded = load_monthly_history(hpath)
            self.assertEqual(reloaded["2026-06"]["sample_spec"], "30x200s")

    def _run_backfill_trace(self, op_result: dict[str, Any]) -> dict[str, Any]:
        class FakeBlockIndex:
            def find_block_at_timestamp(self, ts: int, round_up: bool = False) -> int:
                return 60_000_000 + (int(ts) - 1_790_000_000) // 2

            def resolve_time_windows(self, wins: list[tuple[int, int]]) -> list[tuple[int, int, int, int]]:
                return []

        class FakeRpc:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                pass

            def single(self, method: str, params: list[Any]) -> Any:
                return []

            def batch(self, calls: list[Any], **kwargs: Any) -> list[Any]:
                return [None] * len(calls)

        with mock.patch("src.monthly.RpcClient", FakeRpc), mock.patch(
            "src.monthly.resolve_operator_test_links", return_value=op_result
        ):
            return sample_historical_month(
                FakeRpc(),
                {},
                latest_block=67_144_201,
                latest_ts=1796619215,
                year=2026,
                month=11,
                block_time_index=FakeBlockIndex(),
            )

    def test_backfill_funding_trace_fails_closed_on_partial_result(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ALLOW_PARTIAL_FUNDING", None)
            for op_result in (
                {"matches": {}, "partial": True, "timed_out": True, "failed_chunks": 0},
                {"matches": {}, "partial": True, "timed_out": False, "failed_chunks": 2},
            ):
                with self.assertRaisesRegex(RuntimeError, "2026-11 operator-test funding trace"):
                    self._run_backfill_trace(op_result)
            entry = self._run_backfill_trace({"matches": {}, "partial": False, "timed_out": False, "failed_chunks": 0})
            self.assertEqual(entry["month"], "2026-11")
            self.assertFalse(entry["is_partial"])

    def test_top_pay_to_by_class_breakdown(self):
        seller_a = "0x7284d41b5b852f2bd4c99bdf95043d84452d299c"
        seller_b = "0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d"
        seller_c = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        seller_d = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        settlements = []
        cls_map = {}

        # 4 script payers paying seller_a: 3 at $0.02, 1 at $0.05 -> modal_amount=0.02, share=0.75
        for idx, amt in enumerate([0.02, 0.02, 0.02, 0.05], start=1):
            payer = f"0x{idx:040x}"
            cls_map[payer] = "script"
            for j in range(3):
                settlements.append(
                    Settlement(
                        tx_hash=f"0x{idx:02x}{j:062x}",
                        block_number=50_000_000 + idx * 10 + j,
                        timestamp=1780300000 + idx * 10 + j,
                        payer=payer,
                        pay_to=seller_a,
                        amount_usdc=amt,
                        facilitator="Coinbase CDP",
                        facilitator_address="0x" + "f" * 40,
                        method="transferWithAuthorization",
                    )
                )

        # 2 script payers paying seller_b at $0.01, 1 paying seller_c, 1 paying seller_d
        for idx, (pt, amt) in enumerate([(seller_b, 0.01), (seller_b, 0.01), (seller_c, 0.03), (seller_d, 0.04)], start=10):
            payer = f"0x{idx:040x}"
            cls_map[payer] = "script"
            settlements.append(
                Settlement(
                    tx_hash=f"0x{idx:064x}",
                    block_number=50_001_000 + idx,
                    timestamp=1780301000 + idx,
                    payer=payer,
                    pay_to=pt,
                    amount_usdc=amt,
                    facilitator="Coinbase CDP",
                    facilitator_address="0x" + "f" * 40,
                    method="transferWithAuthorization",
                )
            )

        # 2 agent payers paying seller_b at $0.10
        for idx in (20, 21):
            payer = f"0x{idx:040x}"
            cls_map[payer] = "agent"
            settlements.append(
                Settlement(
                    tx_hash=f"0x{idx:064x}",
                    block_number=50_002_000 + idx,
                    timestamp=1780302000 + idx,
                    payer=payer,
                    pay_to=seller_b,
                    amount_usdc=0.10,
                    facilitator="Coinbase CDP",
                    facilitator_address="0x" + "f" * 40,
                    method="transferWithAuthorization",
                )
            )

        names = {seller_a: "AX1 Console (Q Verdict)", seller_b: "Clash of Coins"}
        breakdown = build_top_pay_to_by_class(settlements, cls_map, seller_names=names, top_n=3)
        self.assertEqual(len(breakdown["script"]), 3)  # capped at top 3
        self.assertEqual(breakdown["script"][0]["pay_to"], seller_a)
        self.assertEqual(breakdown["script"][0]["name"], "AX1 Console (Q Verdict)")
        self.assertEqual(breakdown["script"][0]["payer_count"], 4)
        self.assertEqual(breakdown["script"][0]["modal_amount"], 0.02)
        self.assertEqual(breakdown["script"][0]["modal_amount_payers"], 3)
        self.assertAlmostEqual(breakdown["script"][0]["modal_amount_share"], 0.75, places=4)
        self.assertEqual(breakdown["script"][2]["name"], None)

        self.assertEqual(len(breakdown["agent"]), 1)
        self.assertEqual(breakdown["agent"][0]["pay_to"], seller_b)
        self.assertEqual(breakdown["agent"][0]["payer_count"], 2)
        self.assertEqual(breakdown["agent"][0]["modal_amount"], 0.1)
        self.assertAlmostEqual(breakdown["agent"][0]["modal_amount_share"], 1.0, places=4)

        entry = aggregate_month_from_settlements(
            month_key="2026-10",
            settlements=settlements,
            class_by_payer=cls_map,
            blocks_sampled=3031,
            total_month_blocks=1_339_200,
            is_partial=False,
            method_label="30×200s stratified windows, heuristic v2.0.0",
            seller_names=names,
        )
        self.assertIn("top_pay_to_by_class", entry)
        self.assertEqual(entry["top_pay_to_by_class"]["script"][0]["pay_to"], seller_a)


if __name__ == "__main__":
    unittest.main()
