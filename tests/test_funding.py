"""Unit tests for operator-test funding trace rules and monthly v2 aggregation."""
from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from src.funding import (
    DEFAULT_LOG_CHUNK_BLOCKS,
    HIGH_NONCE_FUNDER_CUTOFF,
    TOPIC_TRANSFER,
    _chunk_range,
    _merge_ranges,
    _missing_ranges,
    _pad_addr,
    evaluate_operator_test,
    funding_partial_reason,
    resolve_operator_test_links,
)
from src.log_parser import Settlement, USDC_BASE
from src.monthly import aggregate_month_from_settlements


class TestFundingOperatorTest(unittest.TestCase):
    PAY_TO_A = "0x1111111111111111111111111111111111111111"
    PAY_TO_B = "0x2222222222222222222222222222222222222222"
    PAYER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    FUNDER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    INTERMEDIARY = "0xcccccccccccccccccccccccccccccccccccccccc"
    CEX = "0xdddddddddddddddddddddddddddddddddddddddd"

    def test_direct_funding_from_payto(self):
        m = evaluate_operator_test(
            payer=self.PAYER,
            paid_pay_tos={self.PAY_TO_A},
            payer_funders={self.PAY_TO_A},
            pay_to_funders_map={},
            pay_to_funded_map={self.PAY_TO_A: {self.PAYER}},
        )
        self.assertIsNotNone(m)
        self.assertEqual(m.rule, "direct_payto_funder")
        self.assertEqual(m.pay_to, self.PAY_TO_A)

    def test_shared_funder_with_payto(self):
        m = evaluate_operator_test(
            payer=self.PAYER,
            paid_pay_tos={self.PAY_TO_A, self.PAY_TO_B},
            payer_funders={self.FUNDER},
            pay_to_funders_map={self.PAY_TO_A: {self.FUNDER}},
            pay_to_funded_map={},
        )
        self.assertIsNotNone(m)
        self.assertEqual(m.rule, "shared_funder")
        self.assertEqual(m.funder, self.FUNDER)

    def test_single_seller_first_hop_intermediary(self):
        # payTo -> intermediary -> payer, and payer only ever paid payTo
        m = evaluate_operator_test(
            payer=self.PAYER,
            paid_pay_tos={self.PAY_TO_A},
            payer_funders={self.INTERMEDIARY},
            pay_to_funders_map={},
            pay_to_funded_map={self.PAY_TO_A: {self.INTERMEDIARY}},
        )
        self.assertIsNotNone(m)
        self.assertEqual(m.rule, "single_seller_first_hop")
        self.assertEqual(m.funder, self.INTERMEDIARY)

    def test_multi_seller_payer_does_not_trigger_single_seller_rule(self):
        m = evaluate_operator_test(
            payer=self.PAYER,
            paid_pay_tos={self.PAY_TO_A, self.PAY_TO_B},
            payer_funders={self.INTERMEDIARY},
            pay_to_funders_map={},
            pay_to_funded_map={self.PAY_TO_A: {self.INTERMEDIARY}},
        )
        self.assertIsNone(m)

    def test_excluded_cex_funder_does_not_trigger(self):
        m = evaluate_operator_test(
            payer=self.PAYER,
            paid_pay_tos={self.PAY_TO_A},
            payer_funders={self.CEX},
            pay_to_funders_map={self.PAY_TO_A: {self.CEX}},
            pay_to_funded_map={},
            excluded_funders={self.CEX},
        )
        self.assertIsNone(m)

    def test_excluded_high_fanout_payto_does_not_trigger_direct_rule(self):
        # E.g. high-fan-out rewards/faucet distributor payTo excluded via excluded_funders
        m = evaluate_operator_test(
            payer=self.PAYER,
            paid_pay_tos={self.PAY_TO_A},
            payer_funders={self.PAY_TO_A},
            pay_to_funders_map={},
            pay_to_funded_map={self.PAY_TO_A: {self.PAYER}},
            excluded_funders={self.PAY_TO_A},
        )
        self.assertIsNone(m)

    def test_range_merging_and_missing_ranges(self):
        merged = _merge_ranges([[100, 200], [201, 300], [400, 500]])
        self.assertEqual(merged, [[100, 300], [400, 500]])
        missing = _missing_ranges(merged, 50, 550)
        self.assertEqual(missing, [(50, 99), (301, 399), (501, 550)])

    def test_monthly_aggregation_includes_operator_test(self):
        settlements = [
            Settlement(
                tx_hash="0x1", block_number=10, timestamp=1795176000, payer="0xp1",
                pay_to=self.PAY_TO_A, amount_usdc=0.01, facilitator="Coinbase CDP",
                facilitator_address="0xfac", method="transferWithAuthorization",
            ),
            Settlement(
                tx_hash="0x2", block_number=11, timestamp=1795176060, payer="0xp1",
                pay_to=self.PAY_TO_A, amount_usdc=0.01, facilitator="Coinbase CDP",
                facilitator_address="0xfac", method="transferWithAuthorization",
            ),
            Settlement(
                tx_hash="0x3", block_number=12, timestamp=1795176120, payer="0xp2",
                pay_to=self.PAY_TO_A, amount_usdc=0.02, facilitator="Coinbase CDP",
                facilitator_address="0xfac", method="transferWithAuthorization",
            ),
            Settlement(
                tx_hash="0x4", block_number=13, timestamp=1795176180, payer="0xp3",
                pay_to=self.PAY_TO_A, amount_usdc=0.05, facilitator="Coinbase CDP",
                facilitator_address="0xfac", method="transferWithAuthorization",
            ),
        ]
        cls = {"0xp1": "operator_test", "0xp2": "script", "0xp3": "insufficient_data"}
        row = aggregate_month_from_settlements("2026-11", settlements, cls, 3750, 100000, False, "test v2")
        self.assertEqual(row["payer_counts"]["operator_test"], 1)
        self.assertEqual(row["settlement_counts"]["operator_test"], 2)
        self.assertEqual(row["classified_payers"], 2)
        self.assertEqual(row["classified_payments"], 3)
        self.assertAlmostEqual(row["settlement_shares_all"]["operator_test"], 0.5)
        self.assertAlmostEqual(row["settlement_shares_classified"]["operator_test"], 0.6667)

    def test_chunk_window_computation_and_high_nonce_payer_exclusion(self):
        # 14 days at 200ms Base blocks = 6,048,000 blocks -> 126 deterministic 48k-block chunks
        start_b = 62_542_268
        end_b = start_b + 6_048_000 - 1
        chunks = _chunk_range(start_b, end_b)
        self.assertEqual(len(chunks), 126)
        self.assertEqual(chunks[0], (start_b, start_b + DEFAULT_LOG_CHUNK_BLOCKS - 1))
        self.assertEqual(chunks[-1][1], end_b)
        self.assertEqual(_missing_ranges([[start_b, end_b - 60_000]], start_b + 48_000, end_b), [(end_b - 59_999, end_b)])

        router_payer = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
        normal_payers = [f"0x{i:040x}" for i in range(1, 6)]
        settlements = [
            {"pay_to": self.PAY_TO_A, "payer": p, "tx_hash": f"0x{i:064x}"}
            for i, p in enumerate(normal_payers + [router_payer], 1)
        ]

        class RecordingRpc:
            def __init__(self):
                self.get_logs_topics = []

            def single(self, method, params):
                if method == "eth_getLogs":
                    self.get_logs_topics.append(params[0]["topics"])
                return []

            def batch(self, calls, chunk_size=40, workers=2):
                return ["0x0" for _ in calls]

        rpc = RecordingRpc()
        with tempfile.TemporaryDirectory() as td:
            res = resolve_operator_test_links(
                rpc=rpc,
                settlements=settlements,
                fac_map={},
                scan_from_block=68_000_000,
                scan_to_block=68_010_000,
                min_seller_payers=5,
                cache_path=Path(td) / "funder_cache.json",
                max_seconds=30.0,
                payer_nonces={router_payer: HIGH_NONCE_FUNDER_CUTOFF + 100, **{p: 5 for p in normal_payers}},
            )
            self.assertFalse(res["timed_out"])
            # Incoming scan (topics[2] list) must exclude the high-nonce router payer
            incoming_calls = [t[2] for t in rpc.get_logs_topics if isinstance(t[2], list)]
            self.assertEqual(len(incoming_calls), 1)
            self.assertNotIn(_pad_addr(router_payer), incoming_calls[0])
            self.assertEqual(len(incoming_calls[0]), len(normal_payers))

    def test_failed_rpc_chunk_not_cached_and_marks_partial_not_timed_out(self):
        class FailingLogsRpc:
            def single(self, method, params):
                if method == "eth_getLogs":
                    raise RuntimeError("RPC unavailable")
                return []

            def batch(self, calls, chunk_size=40, workers=2):
                return ["0x0" for _ in calls]

        settlements = [
            {"pay_to": self.PAY_TO_A, "payer": f"0x{i:040x}", "tx_hash": f"0x{i:064x}"}
            for i in range(1, 6)
        ]
        with tempfile.TemporaryDirectory() as td:
            cache_path = Path(td) / "funder_cache.json"
            res = resolve_operator_test_links(
                rpc=FailingLogsRpc(),
                settlements=settlements,
                fac_map={},
                scan_from_block=68_000_000,
                scan_to_block=68_001_000,
                min_seller_payers=5,
                cache_path=cache_path,
                max_seconds=30.0,
                retry_backoff=(0.0, 0.0),
            )
            # Persistent RPC failures with time to spare: partial, but NOT a timeout
            self.assertTrue(res["partial"])
            self.assertFalse(res["timed_out"])
            self.assertGreater(res["failed_chunks"], 0)
            self.assertGreater(res["retried_jobs"], 0)
            reason = funding_partial_reason(res, 30.0)
            self.assertIn("failed after retries", reason)
            self.assertNotIn("timed out", reason)
            saved = json.loads(cache_path.read_text(encoding="utf-8"))
            self.assertEqual(saved["pay_to_outgoing"], {})
            self.assertEqual(saved["payer_incoming"], {})

    def test_transient_failed_chunks_are_retried_and_trace_completes(self):
        funder_pad = _pad_addr(self.FUNDER)
        payers = [f"0x{i:040x}" for i in range(1, 6)]
        settlements = [
            {"pay_to": self.PAY_TO_A, "payer": p, "tx_hash": f"0x{i:064x}"}
            for i, p in enumerate(payers, 1)
        ]

        class FlakyRpc:
            """Each distinct eth_getLogs query fails twice (after any internal splitting) then succeeds."""

            def __init__(self):
                self.fail_counts: dict[str, int] = {}

            def single(self, method, params):
                if method != "eth_getLogs":
                    return []
                key = json.dumps(params, sort_keys=True)
                n = self.fail_counts.get(key, 0)
                if n < 2:
                    self.fail_counts[key] = n + 1
                    raise RuntimeError("HTTP 429")
                topics = params[0]["topics"]
                # Incoming payer scan: FUNDER -> each payer
                if topics[1] is None and isinstance(topics[2], list):
                    return [{"topics": [TOPIC_TRANSFER, funder_pad, _pad_addr(p)]} for p in payers]
                return []

            def batch(self, calls, chunk_size=40, workers=2):
                return ["0x0" for _ in calls]

        with tempfile.TemporaryDirectory() as td:
            cache_path = Path(td) / "funder_cache.json"
            res = resolve_operator_test_links(
                rpc=FlakyRpc(),
                settlements=settlements,
                fac_map={},
                scan_from_block=68_000_000,
                scan_to_block=68_001_000,
                min_seller_payers=5,
                cache_path=cache_path,
                max_seconds=30.0,
                payer_nonces={p: 5 for p in payers},
                retry_backoff=(0.0, 0.0, 0.0),
            )
            self.assertFalse(res["partial"])
            self.assertFalse(res["timed_out"])
            self.assertEqual(res["failed_chunks"], 0)
            self.assertGreater(res["retried_jobs"], 0)
            self.assertIsNone(funding_partial_reason(res, 30.0))
            saved = json.loads(cache_path.read_text(encoding="utf-8"))
            for p in payers:
                self.assertIn(self.FUNDER, saved["payer_incoming"][p]["funders"])

    def test_partial_reason_distinguishes_timeout_from_failed_chunks(self):
        self.assertIsNone(funding_partial_reason({"timed_out": False, "failed_chunks": 0}))
        self.assertEqual(
            funding_partial_reason({"timed_out": True, "failed_chunks": 0}, 1800),
            "timed out (FUNDING_MAX_SECONDS=1800)",
        )
        self.assertEqual(
            funding_partial_reason({"timed_out": False, "failed_chunks": 2}, 1800),
            "left 2 RPC chunk(s) failed after retries",
        )

    def test_candidate_check_timeout_does_not_hang_and_fails_closed(self):
        funder_pad = _pad_addr(self.FUNDER)
        payers = [f"0x{i:040x}" for i in range(1, 6)]
        settlements = [
            {"pay_to": self.PAY_TO_A, "payer": p, "tx_hash": f"0x{i:064x}"}
            for i, p in enumerate(payers, 1)
        ]

        class HangingF2pRpc:
            def single(self, method, params):
                if method == "eth_getLogs":
                    topics = params[0]["topics"]
                    # Candidate funder check has both topics[1] and topics[2] as lists
                    if isinstance(topics[1], list) and isinstance(topics[2], list):
                        time.sleep(1.5)
                        return []
                    # Incoming payer scan returns FUNDER -> each payer
                    if topics[1] is None and isinstance(topics[2], list):
                        return [
                            {"topics": [TOPIC_TRANSFER, funder_pad, _pad_addr(p)]}
                            for p in payers
                        ]
                return []

            def batch(self, calls, chunk_size=40, workers=2):
                return ["0x0" for _ in calls]

        with tempfile.TemporaryDirectory() as td:
            cache_path = Path(td) / "funder_cache.json"
            t0 = time.monotonic()
            res = resolve_operator_test_links(
                rpc=HangingF2pRpc(),
                settlements=settlements,
                fac_map={},
                scan_from_block=68_000_000,
                scan_to_block=68_001_000,
                min_seller_payers=5,
                cache_path=cache_path,
                max_seconds=0.25,
                payer_nonces={p: 5 for p in payers},
            )
            elapsed = time.monotonic() - t0
            self.assertTrue(res["timed_out"])
            self.assertTrue(res["partial"])
            self.assertLess(elapsed, 1.0)
            saved = json.loads(cache_path.read_text(encoding="utf-8"))
            self.assertNotEqual(saved["payer_incoming"], {})
            self.assertEqual(saved["funder_to_payto"], {})

    def test_batched_vs_unbatched_topic_equality(self):
        import src.funding as funding_mod

        payers_a = [f"0x100000000000000000000000000000000000000{i}" for i in range(1, 6)]
        payers_b = [f"0x200000000000000000000000000000000000000{i}" for i in range(1, 6)]
        fac_addr = "0x9999999999999999999999999999999999999999"
        settlements = (
            [{"pay_to": self.PAY_TO_A, "payer": p, "tx_hash": f"0xa{i:063x}"} for i, p in enumerate(payers_a, 1)]
            + [{"pay_to": self.PAY_TO_B, "payer": p, "tx_hash": f"0xb{i:063x}"} for i, p in enumerate(payers_b, 1)]
        )
        all_transfers = [
            # Direct funding: PAY_TO_A -> payers_a[0]
            (self.PAY_TO_A, payers_a[0], "0x" + "1" * 64, "0xaaaa"),
            # Shared funder: FUNDER -> PAY_TO_A and FUNDER -> payers_a[1]
            (self.FUNDER, self.PAY_TO_A, "0x" + "2" * 64, "0xbbbb"),
            (self.FUNDER, payers_a[1], "0x" + "3" * 64, "0xbbbb"),
            # First-hop: PAY_TO_B -> INTERMEDIARY -> payers_b[0]
            (self.PAY_TO_B, self.INTERMEDIARY, "0x" + "4" * 64, "0xcccc"),
            (self.INTERMEDIARY, payers_b[0], "0x" + "5" * 64, "0xcccc"),
            # Facilitator tx (must NOT count as funding): FUNDER -> PAY_TO_B via fac_addr
            (self.FUNDER, self.PAY_TO_B, "0x" + "6" * 64, fac_addr),
            (self.FUNDER, payers_b[1], "0x" + "7" * 64, "0xdddd"),
        ]

        class FilterExactRpc:
            def single(self, method, params):
                if method == "eth_getLogs":
                    t1 = params[0]["topics"][1]
                    t2 = params[0]["topics"][2]
                    t1_set = {t1} if isinstance(t1, str) else (set(t1) if isinstance(t1, list) else None)
                    t2_set = {t2} if isinstance(t2, str) else (set(t2) if isinstance(t2, list) else None)
                    out = []
                    for frm, to, txh, _ in all_transfers:
                        pf, pt = _pad_addr(frm), _pad_addr(to)
                        if (t1_set is None or pf in t1_set) and (t2_set is None or pt in t2_set):
                            out.append({"topics": [TOPIC_TRANSFER, pf, pt], "transactionHash": txh})
                    return out
                return []

            def batch(self, calls, chunk_size=40, workers=2):
                out = []
                for m, p in calls:
                    if m == "eth_getTransactionReceipt":
                        txh = p[0]
                        tx_from = next((txf for _, _, h, txf in all_transfers if h == txh), "0x0")
                        out.append({"from": tx_from, "logs": []})
                    else:
                        out.append("0x5")
                return out

        results_by_batch = {}
        for batch_sz in (1, 2, 1000):
            with tempfile.TemporaryDirectory() as td, patch.object(
                funding_mod, "DEFAULT_TOPIC_BATCH_SIZE", batch_sz
            ):
                res = resolve_operator_test_links(
                    rpc=FilterExactRpc(),
                    settlements=settlements,
                    fac_map={fac_addr: "TestFac"},
                    scan_from_block=68_000_000,
                    scan_to_block=68_001_000,
                    min_seller_payers=5,
                    cache_path=Path(td) / "funder_cache.json",
                    max_seconds=30.0,
                    payer_nonces={p: 5 for p in payers_a + payers_b},
                )
                self.assertFalse(res["timed_out"])
                results_by_batch[batch_sz] = {
                    k: (v.rule, v.pay_to, v.funder, v.reason) for k, v in res["matches"].items()
                }

        self.assertEqual(results_by_batch[1], results_by_batch[2])
        self.assertEqual(results_by_batch[1], results_by_batch[1000])
        self.assertEqual(set(results_by_batch[1].keys()), {payers_a[0], payers_a[1], payers_b[0]})

    def test_funding_lookback_start_covers_classification_window_with_margin(self):
        from src.indexer import BlockTimeIndex, SECONDS_PER_DAY, compute_funding_scan_start_block

        latest_ts = 1_785_000_000
        latest_block = 70_000_000

        class Synthetic200msRpc:
            def single(self, method, params):
                bn = int(params[0], 16)
                return {"timestamp": hex(latest_ts - (latest_block - bn) // 5)}

        block_index = BlockTimeIndex(rpc=Synthetic200msRpc(), latest_block=latest_block, latest_ts=latest_ts)
        class_start_ts = latest_ts - 30 * SECONDS_PER_DAY
        window_time_bounds = [(class_start_ts, class_start_ts + 500), (latest_ts - 500, latest_ts)]
        payers = [f"0x300000000000000000000000000000000000000{i}" for i in range(1, 6)]
        settlements = [
            Settlement(f"0xc{i:063x}", latest_block - 100, class_start_ts + 100, p, self.PAY_TO_A, 1.0, "Fac", "0xfac", "transferWithAuthorization")
            for i, p in enumerate(payers, 1)
        ]

        scan_from_block, lookback_ts, win_start_ts = compute_funding_scan_start_block(
            block_index=block_index,
            latest_ts=latest_ts,
            days=30,
            window_time_bounds=window_time_bounds,
            settlements=settlements,
            min_seller_payers=5,
            margin_days=2,
            max_lookback_days=32,
        )
        class_start_block = block_index.find_block_at_timestamp(win_start_ts, round_up=True)
        min_32d_block = block_index.find_block_at_timestamp(latest_ts - 32 * SECONDS_PER_DAY, round_up=True)
        self.assertEqual(win_start_ts, class_start_ts)
        self.assertLessEqual(lookback_ts, win_start_ts)
        self.assertGreaterEqual(lookback_ts, latest_ts - 32 * SECONDS_PER_DAY)
        self.assertLessEqual(scan_from_block, class_start_block)
        self.assertGreaterEqual(scan_from_block, min_32d_block)

        # Even if a payer timestamp is >32d old, hard cap keeps lookback >= now - 32d
        old_settlements = settlements + [
            Settlement("0xd" + "0" * 63, latest_block - 35 * SECONDS_PER_DAY * 5, latest_ts - 35 * SECONDS_PER_DAY, payers[0], self.PAY_TO_A, 1.0, "Fac", "0xfac", "transferWithAuthorization")
        ]
        capped_block, capped_ts, _ = compute_funding_scan_start_block(
            block_index=block_index,
            latest_ts=latest_ts,
            days=30,
            window_time_bounds=window_time_bounds,
            settlements=old_settlements,
            min_seller_payers=5,
            margin_days=2,
            max_lookback_days=32,
        )
        self.assertGreaterEqual(capped_ts, latest_ts - 32 * SECONDS_PER_DAY)
        self.assertGreaterEqual(capped_block, min_32d_block)

        # Default cap stays inside publicnode's ~31.1d non-archive horizon (403 beyond it)
        from src.indexer import FUNDING_MAX_LOOKBACK_DAYS
        self.assertLess(FUNDING_MAX_LOOKBACK_DAYS, 31.1)
        default_block, default_ts, default_win_ts = compute_funding_scan_start_block(
            block_index=block_index,
            latest_ts=latest_ts,
            days=30,
            window_time_bounds=window_time_bounds,
            settlements=old_settlements,
            min_seller_payers=5,
            margin_days=2,
        )
        self.assertGreaterEqual(default_ts, latest_ts - int(FUNDING_MAX_LOOKBACK_DAYS * SECONDS_PER_DAY))
        self.assertLessEqual(default_ts, default_win_ts)


if __name__ == "__main__":
    unittest.main()
