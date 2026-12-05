"""Unit tests for operator-test funding trace rules and monthly v2 aggregation."""
from __future__ import annotations

import unittest

from src.funding import _merge_ranges, _missing_ranges, evaluate_operator_test
from src.log_parser import Settlement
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


if __name__ == "__main__":
    unittest.main()
