"""Lesson-9 demand signals: near-constant cadence, top-N payer concentration, funder confound."""
import unittest

from src.classifier import classify_payer, extract_payer_features, is_near_constant_cadence
from src.funding import KNOWN_FUNDER_TAGS, compute_funder_confounds, evaluate_operator_test
from src.seller_reports import SOURCES
from src.sellers import (
    aggregate_sellers,
    compute_top_n_payer_shares,
    compute_top_payer_stats,
    overall_payer_concentration,
)

PAY_TO = "0x" + "a" * 40
BASE_TS = 1_790_000_000


def _settlements(payer, gaps, pay_to=PAY_TO, amount=0.01):
    ts = BASE_TS
    out = []
    for i, g in enumerate([0] + list(gaps)):
        ts += g
        out.append({
            "tx_hash": f"0x{payer[-4:]}{i:060d}", "block_number": 1000 + i, "timestamp": ts,
            "payer": payer, "pay_to": pay_to, "amount_usdc": amount,
            "facilitator": "Coinbase CDP", "method": "transferWithAuthorization",
        })
    return out


class NearConstantCadenceTests(unittest.TestCase):
    def test_wash_like_wallet_has_cv_below_one_percent(self):
        # ~fixed 300 s cadence with a 1 s jitter every 10th payment, CV under 1%.
        gaps = [301 if i % 10 == 0 else 300 for i in range(40)]
        f = extract_payer_features("0x" + "1" * 40, _settlements("0x" + "1" * 40, gaps),
                                   shared_payto_addresses=set())
        self.assertIsNotNone(f.gap_cv)
        self.assertLess(f.gap_cv, 0.01)
        cp = classify_payer(f).to_dict()
        self.assertEqual(cp["gap_cv"], f.gap_cv)
        self.assertTrue(is_near_constant_cadence(cp))
        self.assertTrue(any(r.startswith("Mechanical cadence") for r in cp["reasons"]))

    def test_bursty_wallet_is_not_near_constant(self):
        gaps = [5, 400, 12, 3600, 60, 9, 2000, 30, 700, 15]
        f = extract_payer_features("0x" + "2" * 40, _settlements("0x" + "2" * 40, gaps),
                                   shared_payto_addresses=set())
        self.assertGreater(f.gap_cv, 0.5)
        self.assertFalse(is_near_constant_cadence(classify_payer(f).to_dict()))

    def test_too_few_payments_not_flagged(self):
        self.assertFalse(is_near_constant_cadence({"gap_cv": 0.0, "payments": 7}))
        self.assertFalse(is_near_constant_cadence({"gap_cv": None, "payments": 50}))
        self.assertTrue(is_near_constant_cadence({"gap_cv": 0.005, "payments": 8}))


class TopNConcentrationTests(unittest.TestCase):
    COUNTS = {"0xa": 50, "0xb": 20, "0xc": 10, "0xd": 5, "0xe": 5, "0xf": 4,
              "0x1": 2, "0x2": 1, "0x3": 1, "0x4": 1, "0x5": 1}

    def test_top_n_uses_same_denominator_as_top_payer_share(self):
        total = sum(self.COUNTS.values())  # 100
        _, _, top1 = compute_top_payer_stats(self.COUNTS, total)
        shares = compute_top_n_payer_shares(self.COUNTS, total)
        self.assertEqual(top1, 0.5)
        self.assertEqual(shares, {"top3_payer_share": 0.8, "top10_payer_share": 0.99})
        self.assertLessEqual(top1, shares["top3_payer_share"])

    def test_empty(self):
        self.assertEqual(compute_top_n_payer_shares({}, 0),
                         {"top3_payer_share": 0.0, "top10_payer_share": 0.0})

    def test_seller_rows_and_overall_carry_fields(self):
        settlements = []
        for payer, n in self.COUNTS.items():
            for i in range(n):
                settlements.append({"pay_to": PAY_TO, "payer": payer, "amount_usdc": 0.01,
                                    "timestamp": BASE_TS + i, "facilitator": "x"})
        row = aggregate_sellers(settlements, {}, min_payers=1, shared_payto={})["sellers"][0]
        self.assertEqual(row["top_payer_share"], 0.5)
        self.assertEqual(row["top3_payer_share"], 0.8)
        self.assertEqual(row["top10_payer_share"], 0.99)
        overall = overall_payer_concentration(settlements)
        self.assertEqual(overall["top_payer_share"], row["top_payer_share"])
        self.assertEqual(overall["top3_payer_share"], 0.8)
        self.assertEqual(overall["basis"], "settlements")


class FunderConfoundTests(unittest.TestCase):
    EXCHANGE = "0x05e3a758fdd29d28435019ac453297ea37b61b62"
    FACILITATOR = "0x8f5cb67b49555e614892b7233cfddebfb746e531"
    PRIVATE = "0x" + "9" * 40

    def test_custodial_common_funder_is_annotated_not_operator_test(self):
        payers = {f"0x{i:040x}": {self.EXCHANGE} for i in range(1, 6)}
        total = {self.EXCHANGE: set(payers)}
        confounds = compute_funder_confounds(payers, total, set(), set())
        self.assertEqual(len(confounds), 5)
        self.assertEqual(confounds["0x" + "0" * 39 + "1"],
                         {"funder": self.EXCHANGE, "kind": "exchange", "payers_funded": 5})
        # The same exchange also funded the seller: never operator evidence (excluded funder).
        for payer in payers:
            m = evaluate_operator_test(payer, {PAY_TO}, {self.EXCHANGE},
                                       {PAY_TO: {self.EXCHANGE}}, {PAY_TO: set()},
                                       excluded_funders=set(KNOWN_FUNDER_TAGS))
            self.assertIsNone(m)

    def test_confound_does_not_change_class(self):
        payer = "0x" + "3" * 40
        gaps = [22] * 20
        f = extract_payer_features(payer, _settlements(payer, gaps), shared_payto_addresses=set())
        before = classify_payer(f).to_dict()
        self.assertEqual(before["class"], "script")
        confounds = compute_funder_confounds({payer: {self.FACILITATOR}},
                                             {self.FACILITATOR: {payer, "0x" + "4" * 40}},
                                             {self.FACILITATOR}, set())
        self.assertEqual(confounds[payer]["kind"], "facilitator")
        self.assertEqual(classify_payer(f).to_dict()["class"], before["class"])

    def test_private_shared_funder_is_not_a_confound(self):
        payers = {"0x" + "5" * 40: {self.PRIVATE}, "0x" + "6" * 40: {self.PRIVATE}}
        total = {self.PRIVATE: set(payers)}
        self.assertEqual(compute_funder_confounds(payers, total, set(), set()), {})
        # Same private funder of payer and payTo is still operator evidence.
        m = evaluate_operator_test("0x" + "5" * 40, {PAY_TO}, {self.PRIVATE},
                                   {PAY_TO: {self.PRIVATE}}, {PAY_TO: set()},
                                   excluded_funders=set(KNOWN_FUNDER_TAGS))
        self.assertEqual(m.rule, "shared_funder")

    def test_single_payer_funder_is_not_common(self):
        payer = "0x" + "7" * 40
        self.assertEqual(compute_funder_confounds({payer: {self.EXCHANGE}},
                                                  {self.EXCHANGE: {payer}}, set(), set()), {})

    def test_high_fanout_router_kind_and_priority(self):
        router = "0x" + "8" * 40
        payer = "0x" + "c" * 40
        total = {router: {payer, "0x1", "0x2"}, self.FACILITATOR: {payer, "0x3"}}
        out = compute_funder_confounds({payer: {router, self.FACILITATOR}}, total,
                                       {self.FACILITATOR}, {router})
        self.assertEqual(out[payer], {"funder": router, "kind": "custodial_or_router", "payers_funded": 3})

    def test_seller_payto_is_never_a_confound(self):
        payer = "0x" + "d" * 40
        total = {PAY_TO: {payer, "0x1", "0x2"}}
        out = compute_funder_confounds({payer: {PAY_TO}}, total, set(), {PAY_TO},
                                       seller_addresses={PAY_TO})
        self.assertEqual(out, {})

    def test_seller_reports_shares_tags(self):
        self.assertIs(SOURCES, KNOWN_FUNDER_TAGS)


if __name__ == "__main__":
    unittest.main()
