"""Unit tests for operator-test funding trace rules and monthly v2 aggregation."""
from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path

from src.funding import (
    DEFAULT_LOG_CHUNK_BLOCKS,
    HIGH_NONCE_FUNDER_CUTOFF,
    TOPIC_TRANSFER,
    _chunk_range,
    _merge_ranges,
    _missing_ranges,
    _pad_addr,
    evaluate_operator_test,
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

    def test_failed_rpc_chunk_not_cached_and_marks_timed_out(self):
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
            )
            self.assertTrue(res["timed_out"])
            saved = json.loads(cache_path.read_text(encoding="utf-8"))
            self.assertEqual(saved["pay_to_outgoing"], {})
            self.assertEqual(saved["payer_incoming"], {})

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
            self.assertLess(elapsed, 1.0)
            saved = json.loads(cache_path.read_text(encoding="utf-8"))
            self.assertNotEqual(saved["payer_incoming"], {})
            self.assertEqual(saved["funder_to_payto"], {})


if __name__ == "__main__":
    unittest.main()
