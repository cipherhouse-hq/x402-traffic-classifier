"""Unit tests verifying timing correctness under Base's 200 ms (5 blocks/s) Denim blocks.

Covers:
  - Block header / log blockTimestamp resolution (zero fixed-2s block-delta assumptions)
  - Stratified time-defined sampling windows at 2 s, 200 ms, and across a 2 s -> 200 ms upgrade
  - Dependent-call 10s/12s burst detection, cadence/CV, hour-of-day concentration,
    sub-second same-timestamp ordering, and daily/monthly bucketing under synthetic 200 ms blocks
  - Operator-test funding timebox enforcement across all phases
"""
from __future__ import annotations

import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from src.classifier import classify_payer, count_dependent_call_bursts, extract_payer_features
from src.funding import resolve_operator_test_links
from src.indexer import (
    BlockTimeIndex,
    SECONDS_PER_DAY,
    build_time_sampling_windows,
    compute_covered_utc_hours,
    resolve_event_timestamps,
)
from src.log_parser import TOPIC_AUTHORIZATION_USED, parse_authorization_used_log


class SyntheticUpgradeRpc:
    """Mock Base RPC simulating 2 s blocks before upgrade_block and 200 ms blocks from upgrade_block onward."""

    def __init__(
        self,
        genesis_ts: int,
        upgrade_block: int,
        latest_block: int,
        pre_block_time: float = 2.0,
        post_block_time: float = 0.2,
    ):
        self.genesis_ts = int(genesis_ts)
        self.upgrade_block = int(upgrade_block)
        self.latest_block = int(latest_block)
        self.pre_block_time = float(pre_block_time)
        self.post_block_time = float(post_block_time)
        self.upgrade_ts = self.genesis_ts + int((self.upgrade_block - 1) * self.pre_block_time)
        self.calls: list[tuple[str, list[Any]]] = []

    def ts_for_block(self, bn: int) -> int:
        if bn <= self.upgrade_block:
            return self.genesis_ts + int((bn - 1) * self.pre_block_time)
        return self.upgrade_ts + int((bn - self.upgrade_block) * self.post_block_time)

    def single(self, method: str, params: list[Any]) -> Any:
        self.calls.append((method, params))
        if method == "eth_getBlockByNumber":
            tag = params[0]
            bn = self.latest_block if tag == "latest" else int(tag, 16)
            bn = max(1, min(self.latest_block, bn))
            return {"number": hex(bn), "timestamp": hex(self.ts_for_block(bn))}
        raise NotImplementedError(method)

    def batch(self, calls: list[tuple[str, list[Any]]], chunk_size: int = 40, workers: int = 2) -> list[Any]:
        return [self.single(m, p) for m, p in calls]


class TestTiming200ms(unittest.TestCase):
    def test_parse_log_extracts_block_timestamp(self):
        payer = "0x1111111111111111111111111111111111111111"
        nonce = "0x" + "ab" * 32
        ts = 1796530336
        log = {
            "topics": [TOPIC_AUTHORIZATION_USED, "0x" + "0" * 24 + payer[2:], nonce],
            "blockNumber": hex(66_700_000),
            "blockTimestamp": hex(ts),
            "transactionHash": "0x" + "cc" * 32,
        }
        parsed = parse_authorization_used_log(log)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["block_timestamp"], ts)

        # Absent blockTimestamp -> None (triggers eth_getBlockByNumber fallback)
        log_no_ts = dict(log)
        del log_no_ts["blockTimestamp"]
        parsed_no_ts = parse_authorization_used_log(log_no_ts)
        self.assertIsNotNone(parsed_no_ts)
        self.assertIsNone(parsed_no_ts["block_timestamp"])

    def test_resolve_event_timestamps_uses_log_ts_and_header_fallback_at_200ms(self):
        # Pure 200 ms chain: 5 blocks/s
        rpc = SyntheticUpgradeRpc(genesis_ts=1783000000, upgrade_block=1, latest_block=66_700_000)
        latest_ts = rpc.ts_for_block(66_700_000)
        bidx = BlockTimeIndex(rpc, latest_block=66_700_000, latest_ts=latest_ts)

        bn_with_ts = 66_699_500  # 500 blocks before tip -> 100s ago (NOT 1000s!)
        bn_no_ts = 66_699_000    # 1000 blocks before tip -> 200s ago (NOT 2000s!)
        events = [
            {"block_number": bn_with_ts, "block_timestamp": rpc.ts_for_block(bn_with_ts)},
            {"block_number": bn_no_ts, "block_timestamp": None},
        ]
        resolved = resolve_event_timestamps(rpc, events, block_time_index=bidx)
        self.assertEqual(resolved[bn_with_ts], latest_ts - 100)
        self.assertEqual(resolved[bn_no_ts], latest_ts - 200)
        # Only the block lacking blockTimestamp should have triggered an RPC header lookup
        header_calls = [p[0] for m, p in rpc.calls if m == "eth_getBlockByNumber"]
        self.assertEqual(header_calls, [hex(bn_no_ts)])

    def test_dependent_call_and_cadence_signals_with_synthetic_200ms_blocks(self):
        # 200 ms blocks: 30 blocks = 6 seconds (old *2 math would have computed 60 seconds and missed the 12s burst!)
        rpc = SyntheticUpgradeRpc(genesis_ts=1783000000, upgrade_block=1, latest_block=66_700_000)
        b0 = 66_600_000
        pt = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

        # Two search-then-detail bursts: 30 blocks apart (6s), separated by 3,000 blocks (600s pause)
        burst_blocks = [b0, b0 + 30, b0 + 3030, b0 + 3060]
        burst_settlements = [
            {
                "tx_hash": f"0x{i:064x}",
                "block_number": bn,
                "timestamp": rpc.ts_for_block(bn),
                "payer": "0x2222222222222222222222222222222222222222",
                "pay_to": pt,
                "amount_usdc": amt,
                "facilitator": "Coinbase CDP",
            }
            for i, (bn, amt) in enumerate(zip(burst_blocks, [0.01, 0.05, 0.01, 0.08]))
        ]
        self.assertEqual(count_dependent_call_bursts(burst_settlements), 2)
        feats_agent = extract_payer_features("0x2" * 20, burst_settlements, "0x", non_x402_tx_count=0)
        self.assertEqual(feats_agent.dependent_call_bursts, 2)
        self.assertEqual(classify_payer(feats_agent).payer_class, "agent")

        # Mechanical 60s script cadence at 200 ms blocks: 300 blocks per tx (old *2 math would say 600s!)
        script_blocks = [b0 + i * 300 for i in range(12)]
        script_settlements = [
            {
                "tx_hash": f"0x{i:064x}",
                "block_number": bn,
                "timestamp": rpc.ts_for_block(bn),
                "payer": "0x3333333333333333333333333333333333333333",
                "pay_to": pt,
                "amount_usdc": 0.005,
                "facilitator": "Coinbase CDP",
            }
            for i, bn in enumerate(script_blocks)
        ]
        feats_script = extract_payer_features("0x3" * 20, script_settlements, "0x", non_x402_tx_count=0)
        self.assertEqual(feats_script.median_gap_sec, 60.0)
        self.assertEqual(feats_script.gap_cv, 0.0)
        self.assertEqual(classify_payer(feats_script).payer_class, "script")

    def test_subsecond_same_second_blocks_and_daily_hour_concentration_at_200ms(self):
        # 5 consecutive 200 ms blocks share the same integer Unix second
        rpc = SyntheticUpgradeRpc(genesis_ts=1795165200, upgrade_block=1, latest_block=5_000_000)
        pt = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        same_sec_blocks = [1001, 1002, 1003, 1004]
        same_sec_settlements = [
            {
                "tx_hash": f"0x{i:064x}",
                "block_number": bn,
                "timestamp": rpc.ts_for_block(bn),
                "payer": "0x4444444444444444444444444444444444444444",
                "pay_to": pt,
                "amount_usdc": 0.01 if i % 2 == 0 else 0.05,
                "facilitator": "Coinbase CDP",
            }
            for i, bn in enumerate(reversed(same_sec_blocks))  # intentionally out of order
        ]
        feats_sub = extract_payer_features("0x4" * 20, same_sec_settlements, "0x", non_x402_tx_count=0)
        self.assertEqual(feats_sub.median_gap_sec, 0.0)
        self.assertEqual(feats_sub.dependent_call_bursts, 1)

        # Daily cron at 200 ms blocks: 432,000 blocks per day (86,400 s) -> 4 distinct UTC days, same UTC hour
        cron_blocks = [1 + d * 432_000 for d in range(4)]
        cron_settlements = [
            {
                "tx_hash": f"0x{d:064x}",
                "block_number": bn,
                "timestamp": rpc.ts_for_block(bn),
                "payer": "0x5555555555555555555555555555555555555555",
                "pay_to": pt,
                "amount_usdc": 0.05,
                "facilitator": "Coinbase CDP",
            }
            for d, bn in enumerate(cron_blocks)
        ]
        feats_cron = extract_payer_features("0x5" * 20, cron_settlements, "0x", non_x402_tx_count=0)
        self.assertEqual(feats_cron.distinct_utc_days, 4)
        self.assertEqual(feats_cron.hour_concentration, 1.0)
        self.assertEqual(classify_payer(feats_cron).payer_class, "script")

    def test_stratified_sampling_adapts_across_2s_to_200ms_denim_upgrade(self):
        # Simulate a 30-day window where Base upgrades from 2 s/block to 200 ms/block on day 15
        # Pre-upgrade: 1,000,000 blocks at 2 s/block -> ~23.15 days
        # Post-upgrade: 6,480,000 blocks at 0.2 s/block -> 15.0 days
        upgrade_block = 1_000_000
        latest_block = upgrade_block + 15 * 432_000
        rpc = SyntheticUpgradeRpc(
            genesis_ts=1790000000,
            upgrade_block=upgrade_block,
            latest_block=latest_block,
            pre_block_time=2.0,
            post_block_time=0.2,
        )
        latest_ts = rpc.ts_for_block(latest_block)
        bidx = BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts)
        self.assertAlmostEqual(bidx.estimate_local_block_time(), 0.2, places=2)

        time_windows = build_time_sampling_windows(latest_ts, days=30, windows_per_day=2, window_seconds=500)
        resolved = bidx.resolve_time_windows(time_windows)
        self.assertEqual(len(resolved), len(time_windows))

        pre_windows = [w for w in resolved if w[1] < upgrade_block]
        post_windows = [w for w in resolved if w[0] > upgrade_block]
        self.assertGreater(len(pre_windows), 10)
        self.assertGreater(len(post_windows), 10)

        # Every pre-upgrade 500s window spans ~250 blocks; every post-upgrade 500s window spans ~2,500 blocks
        for s_b, e_b, s_t, e_t in pre_windows:
            self.assertGreaterEqual(e_b - s_b, 240)
            self.assertLessEqual(e_b - s_b, 260)
            self.assertAlmostEqual(e_t - s_t, 500, delta=10)
        for s_b, e_b, s_t, e_t in post_windows:
            self.assertGreaterEqual(e_b - s_b, 2450)
            self.assertLessEqual(e_b - s_b, 2550)
            self.assertAlmostEqual(e_t - s_t, 500, delta=10)

        # Time coverage stays comparable (~1.16%) across the upgrade boundary
        total_seconds = sum(e_t - s_t for _, _, s_t, e_t in resolved)
        coverage_pct = (total_seconds / (30 * SECONDS_PER_DAY)) * 100
        self.assertGreater(coverage_pct, 1.0)
        self.assertLess(coverage_pct, 1.3)

        # Covered UTC hours computed purely from window timestamps
        covered_hours = compute_covered_utc_hours([], window_time_bounds=[(s_t, e_t) for _, _, s_t, e_t in resolved])
        self.assertGreaterEqual(covered_hours, 8)

    def test_funding_timebox_stops_cleanly_on_tight_deadline(self):
        class SlowRpc:
            def __init__(self):
                self.calls = 0

            def single(self, method: str, params: list[Any]) -> Any:
                self.calls += 1
                time.sleep(0.05)
                return []

            def batch(self, calls: list[tuple[str, list[Any]]], chunk_size: int = 40, workers: int = 2) -> list[Any]:
                return ["0x0" for _ in calls]

        seller = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        settlements = [
            {"pay_to": seller, "payer": f"0x{i:040x}", "tx_hash": f"0x{i:064x}"}
            for i in range(1, 7)
        ]
        rpc = SlowRpc()
        with tempfile.TemporaryDirectory() as td:
            cache_path = Path(td) / "funder_cache.json"
            # 15M block span (35 days at 200ms = 313 chunks) with a tiny 0.08s deadline
            res = resolve_operator_test_links(
                rpc=rpc,
                settlements=settlements,
                fac_map={},
                scan_from_block=50_000_000,
                scan_to_block=65_000_000,
                min_seller_payers=5,
                cache_path=cache_path,
                workers=2,
                max_seconds=0.08,
            )
            self.assertTrue(res["timed_out"])
            self.assertLess(res["elapsed_sec"], 2.0)
            self.assertTrue(cache_path.exists())


if __name__ == "__main__":
    unittest.main()
