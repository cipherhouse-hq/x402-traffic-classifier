"""Unit tests for the human / agent / script / insufficient_data payer heuristic classifier."""
from __future__ import annotations

import unittest

from src.classifier import (
    classify_payer,
    classify_wallet_bytecode,
    count_dependent_call_bursts,
    extract_payer_features,
    hour_spread_threshold,
)
from src.indexer import build_time_sampling_windows, compute_covered_utc_hours


def _make_settlements(
    timestamps: list[int],
    amounts: list[float],
    pay_tos: list[str],
    facilitator: str = "Coinbase CDP",
) -> list[dict]:
    out = []
    for i, (ts, amt, pt) in enumerate(zip(timestamps, amounts, pay_tos)):
        out.append(
            {
                "tx_hash": f"0x{i:064x}",
                "block_number": 65_000_000 + i * 10,
                "timestamp": ts,
                "payer": "0x1111111111111111111111111111111111111111",
                "pay_to": pt,
                "amount_usdc": amt,
                "facilitator": facilitator,
            }
        )
    return out


class TestClassifier(unittest.TestCase):
    def test_wallet_bytecode_classification(self):
        self.assertEqual(classify_wallet_bytecode("0x"), "eoa")
        self.assertEqual(classify_wallet_bytecode(""), "eoa")
        self.assertEqual(classify_wallet_bytecode("0xef01001234567890"), "eip7702")
        self.assertEqual(classify_wallet_bytecode("0x6080604052"), "smart_wallet")
        self.assertIsNone(classify_wallet_bytecode(None))

    def test_unread_payer_keeps_wallet_type_and_nonce_null(self):
        feats = extract_payer_features(
            "0x4" * 20, _make_settlements([1_764_000_000], [0.01], ["0x" + "a" * 40]), None, non_x402_tx_count=None
        )
        for row in (classify_payer(feats), classify_payer(feats, operator_test_reason="funded by payTo")):
            d = row.to_dict()
            self.assertIn(d["class"] if "class" in d else d["payer_class"], ("insufficient_data", "operator_test"))
            self.assertIsNone(d["wallet_type"])
            self.assertIsNone(d["non_x402_tx_count"])

    def test_script_classification(self):
        # 20 uniform $0.005 micropayments every 60s to a single payTo, EOA with 0 non-x402 nonce
        base_ts = 1764000000
        ts = [base_ts + i * 60 for i in range(20)]
        amts = [0.005] * 20
        pts = ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] * 20
        feats = extract_payer_features("0x1" * 20, _make_settlements(ts, amts, pts), "0x", non_x402_tx_count=0)
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "script")
        self.assertGreaterEqual(res.confidence, 0.55)
        self.assertTrue(len(res.reasons) >= 2)

    def test_agent_classification(self):
        # Dedicated x402 wallet (nonce 0), 8 varied-amount payments across 4 distinct API payTo endpoints
        base_ts = 1764000000
        ts = [base_ts, base_ts + 240, base_ts + 500, base_ts + 4200, base_ts + 4600, base_ts + 12000, base_ts + 12300, base_ts + 25000]
        amts = [0.01, 0.05, 0.02, 0.15, 0.03, 0.08, 0.01, 0.12]
        pts = [
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "0xcccccccccccccccccccccccccccccccccccccccc",
            "0xdddddddddddddddddddddddddddddddddddddddd",
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "0xcccccccccccccccccccccccccccccccccccccccc",
            "0xdddddddddddddddddddddddddddddddddddddddd",
        ]
        feats = extract_payer_features("0x2" * 20, _make_settlements(ts, amts, pts), "0xef0100abcdef", non_x402_tx_count=0)
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "agent")
        self.assertGreaterEqual(res.confidence, 0.45)

    def test_human_classification(self):
        # Smart wallet with high non-x402 Base nonce (85), 3 larger payments hours apart
        base_ts = 1764000000
        ts = [base_ts, base_ts + 14400, base_ts + 86400]
        amts = [2.50, 5.00, 3.25]
        pts = [
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ]
        feats = extract_payer_features("0x3" * 20, _make_settlements(ts, amts, pts), "0x6080604052", non_x402_tx_count=85)
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "human")
        self.assertGreaterEqual(res.confidence, 0.5)

    def test_insufficient_data_classification(self):
        # 1 or 2 payments in the sample must be classified as insufficient_data
        base_ts = 1764000000
        for count in (1, 2):
            ts = [base_ts + i * 3600 for i in range(count)]
            amts = [1.50] * count
            pts = ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] * count
            feats = extract_payer_features("0x5" * 20, _make_settlements(ts, amts, pts), "0x6080604052", non_x402_tx_count=100)
            res = classify_payer(feats, covered_utc_hours=8)
            self.assertEqual(res.payer_class, "insufficient_data")
            self.assertEqual(res.confidence, 0.0)
            self.assertTrue(any("Insufficient sample" in r for r in res.reasons))

    def test_hour_spread_threshold_scaling(self):
        self.assertEqual(hour_spread_threshold(24), 15)
        self.assertEqual(hour_spread_threshold(8), 5)
        self.assertEqual(hour_spread_threshold(6), 4)
        self.assertEqual(hour_spread_threshold(3), 3)

    def test_hour_spread_fires_on_synthetic_24_7_wallet_under_current_sampling(self):
        # Current sampling: 30 days, 2 windows/day, 500s/window (60 windows total)
        latest_ts = 1764720000  # 2025-12-03T00:00:00Z (clean hour boundary -> 8 distinct UTC hours covered)
        time_windows = build_time_sampling_windows(latest_ts, days=30, windows_per_day=2, window_seconds=500)
        covered_hours = compute_covered_utc_hours([], window_time_bounds=time_windows)
        self.assertEqual(covered_hours, 8)

        # Synthetic 24/7 wallet pays once inside every sampled window (across all 8 covered UTC hours)
        ts = [s + 200 for s, _ in time_windows]
        amts = [0.005] * len(ts)
        pts = ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] * len(ts)
        feats = extract_payer_features("0x6" * 20, _make_settlements(ts, amts, pts), "0x", non_x402_tx_count=0)
        self.assertEqual(feats.distinct_utc_hours, covered_hours)

        res = classify_payer(feats, covered_utc_hours=covered_hours)
        self.assertEqual(res.payer_class, "script")
        self.assertTrue(
            any(r.startswith("24/7 operation") for r in res.reasons),
            f"Expected 24/7 operation heuristic to fire, got reasons: {res.reasons}",
        )

    def test_hour_spread_does_not_fire_on_low_activity_wallet(self):
        # Low-activity wallet with 4 payments across 2 UTC hours under the same 8-hour sample coverage
        base_ts = 1764720000
        ts = [base_ts + 60, base_ts + 120, base_ts + 3660, base_ts + 3720]
        amts = [0.50, 1.20, 0.75, 2.00]
        pts = [
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        ]
        feats = extract_payer_features("0x7" * 20, _make_settlements(ts, amts, pts), "0x6080604052", non_x402_tx_count=40)
        res = classify_payer(feats, covered_utc_hours=8)
        self.assertFalse(
            any(r.startswith("24/7 operation") for r in res.reasons),
            f"24/7 operation should NOT fire on low-activity wallet, got reasons: {res.reasons}",
        )

    def test_to_dict_schema(self):
        base_ts = 1764000000
        feats = extract_payer_features(
            "0x4444444444444444444444444444444444444444",
            _make_settlements([base_ts], [1.0], ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
            "0x",
            non_x402_tx_count=40,
        )
        d = classify_payer(feats).to_dict()
        for key in ("address", "class", "confidence", "payments", "usdc_volume", "first_seen", "last_seen", "facilitator"):
            self.assertIn(key, d)
        self.assertEqual(d["class"], "insufficient_data")

    def test_operator_test_checked_before_script_and_insufficient_data(self):
        # Even a mechanical 20-tx script lands in operator_test when operator_test_reason is set
        base_ts = 1764000000
        ts = [base_ts + i * 60 for i in range(20)]
        amts = [0.005] * 20
        pts = ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] * 20
        reason = "Operator test: funded directly by seller payTo 0xaaaaaa…aaaa"
        feats = extract_payer_features(
            "0x8" * 20, _make_settlements(ts, amts, pts), "0x", non_x402_tx_count=0, operator_test_reason=reason
        )
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "operator_test")
        self.assertEqual(res.reasons, [reason])

        # Even a 1-tx wallet lands in operator_test (before insufficient_data)
        feats1 = extract_payer_features(
            "0x9" * 20, _make_settlements([base_ts], [0.01], [pts[0]]), "0x", non_x402_tx_count=0, operator_test_reason=reason
        )
        res1 = classify_payer(feats1)
        self.assertEqual(res1.payer_class, "operator_test")

    def test_dependent_call_proxy_burst_detection_and_scoring(self):
        # 2 search-then-detail bursts to the same payTo: ($0.01 then $0.05 within 6s), then 10-min pause
        base_ts = 1764000000
        pt = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ts = [base_ts, base_ts + 6, base_ts + 600, base_ts + 608]
        amts = [0.01, 0.05, 0.01, 0.08]
        pts = [pt, pt, pt, pt]
        settlements = _make_settlements(ts, amts, pts)
        self.assertEqual(count_dependent_call_bursts(settlements), 2)

        feats = extract_payer_features("0xa" * 20, settlements, "0x", non_x402_tx_count=0)
        self.assertEqual(feats.dependent_call_bursts, 2)
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "agent")
        self.assertTrue(any(r.startswith("Dependent-call proxy") for r in res.reasons))

    def test_dependent_call_proxy_negative_cases(self):
        base_ts = 1764000000
        pt_a = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        pt_b = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

        # Same amount within 5s -> NOT a dependent-call burst
        same_amt = _make_settlements([base_ts, base_ts + 5], [0.01, 0.01], [pt_a, pt_a])
        self.assertEqual(count_dependent_call_bursts(same_amt), 0)

        # Different payTo within 5s -> NOT a dependent-call burst
        diff_pt = _make_settlements([base_ts, base_ts + 5], [0.01, 0.05], [pt_a, pt_b])
        self.assertEqual(count_dependent_call_bursts(diff_pt), 0)

        # Gap > 12s -> NOT a dependent-call burst
        too_slow = _make_settlements([base_ts, base_ts + 25], [0.01, 0.05], [pt_a, pt_a])
        self.assertEqual(count_dependent_call_bursts(too_slow), 0)

        # No pause after burst (another tx 15s later to another payTo) -> NOT a dependent-call burst
        no_pause = _make_settlements([base_ts, base_ts + 5, base_ts + 20], [0.01, 0.05, 0.02], [pt_a, pt_a, pt_b])
        self.assertEqual(count_dependent_call_bursts(no_pause), 0)

    def test_cron_hour_concentration_and_fixed_amount_leans_script(self):
        # Pays exact same $0.05 to same payTo at 09:00 UTC on 4 consecutive days
        # 2026-11-20 09:00:00 UTC = 1795165200
        base_ts = 1795165200
        pt = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ts = [base_ts + d * 86400 for d in range(4)]
        amts = [0.05, 0.05, 0.05, 0.05]
        pts = [pt] * 4
        feats = extract_payer_features("0xb" * 20, _make_settlements(ts, amts, pts), "0x", non_x402_tx_count=0)
        self.assertEqual(feats.hour_concentration, 1.0)
        self.assertEqual(feats.distinct_utc_days, 4)
        self.assertEqual(feats.amount_cv, 0.0)
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "script")
        self.assertTrue(any("Cron-like hour concentration" in r for r in res.reasons))

    def test_varied_amount_and_payto_variance_leans_agent(self):
        # Varied amounts (high amount_cv) across 2 payTos with irregular gaps -> leans agent
        base_ts = 1795165200
        pt_a = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        pt_b = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        ts = [base_ts, base_ts + 420, base_ts + 5100, base_ts + 19000]
        amts = [0.01, 0.12, 0.03, 0.25]
        pts = [pt_a, pt_b, pt_a, pt_b]
        feats = extract_payer_features("0xc" * 20, _make_settlements(ts, amts, pts), "0x", non_x402_tx_count=1)
        self.assertGreaterEqual(feats.amount_cv, 0.25)
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "agent")
        self.assertTrue(any("Varied amounts & endpoint/dependent calls" in r for r in res.reasons))

    def test_shared_payto_list_loads_payapi_house(self):
        from src.classifier import load_shared_payto

        shared = load_shared_payto()
        addr = "0xffc458db291b4abce020fe3de4f91f2770e537b1"
        self.assertIn(addr, shared)
        self.assertEqual(shared[addr]["agent_count"], 60)
        self.assertEqual(shared[addr]["label"], "Multi-agent house address (60 agents share it)")
        self.assertGreaterEqual(len(shared[addr]["evidence_urls"]), 4)

    def test_shared_payto_neutralizes_low_diversity_script_penalty(self):
        # 8 varied-amount task-paced payments to a single payTo:
        # - For a normal single-API address, unique_pay_to==1 adds +2.1 to script (Single-endpoint loop).
        # - For a known shared address (>50% spend), that single-payTo penalty is neutralized.
        base_ts = 1795165200
        shared_pt = "0xffc458db291b4abce020fe3de4f91f2770e537b1"
        normal_pt = "0x9999999999999999999999999999999999999999"
        ts = [base_ts, base_ts + 250, base_ts + 900, base_ts + 1200, base_ts + 3100, base_ts + 3500, base_ts + 7200, base_ts + 7500]
        amts = [0.001, 0.002, 0.02, 0.005, 0.01, 0.002, 0.03, 0.001]

        feats_normal = extract_payer_features(
            "0xd" * 20, _make_settlements(ts, amts, [normal_pt] * len(ts)), "0x", non_x402_tx_count=0
        )
        res_normal = classify_payer(feats_normal)

        feats_shared = extract_payer_features(
            "0xd" * 20, _make_settlements(ts, amts, [shared_pt] * len(ts)), "0x", non_x402_tx_count=0
        )
        res_shared = classify_payer(feats_shared)

        self.assertEqual(feats_normal.shared_payto_spend_share, 0.0)
        self.assertEqual(feats_shared.shared_payto_spend_share, 1.0)
        self.assertTrue(any("Single-endpoint loop" in r for r in res_normal.reasons))
        self.assertFalse(any("Single-endpoint loop" in r for r in res_shared.reasons))
        self.assertTrue(any("Shared multi-agent payTo" in r for r in res_shared.reasons))
        self.assertAlmostEqual(res_normal.scores["script"] - res_shared.scores["script"], 2.1, places=2)
        self.assertEqual(res_shared.payer_class, "agent")

    def test_shared_payto_threshold_requires_over_50_percent_spend(self):
        # 50% spend to shared address, 50% to normal -> <=50% is NOT neutralized
        base_ts = 1795165200
        shared_pt = "0xffc458db291b4abce020fe3de4f91f2770e537b1"
        normal_pt = "0x8888888888888888888888888888888888888888"
        ts = [base_ts + i * 86400 for i in range(4)]
        amts = [0.05, 0.05, 0.05, 0.05]

        # 100% shared -> cron single-payTo +1.6 penalty neutralized
        feats_shared = extract_payer_features(
            "0xe" * 20, _make_settlements(ts, amts, [shared_pt] * 4), "0x", non_x402_tx_count=0
        )
        res_shared = classify_payer(feats_shared)
        self.assertFalse(any("Cron-like hour concentration" in r for r in res_shared.reasons))

        # 50% shared / 50% normal -> shared_payto_spend_share == 0.50 (not > 0.50)
        feats_half = extract_payer_features(
            "0xe" * 20,
            _make_settlements(ts, amts, [shared_pt, shared_pt, normal_pt, normal_pt]),
            "0x",
            non_x402_tx_count=0,
        )
        self.assertEqual(feats_half.shared_payto_spend_share, 0.5)


if __name__ == "__main__":
    unittest.main()
