"""Unit tests for the human / agent / script payer heuristic classifier."""
from __future__ import annotations

import unittest

from src.classifier import (
    classify_payer,
    classify_wallet_bytecode,
    extract_payer_features,
)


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
        # Smart wallet with high non-x402 Base nonce (85), 2 larger payments hours apart
        base_ts = 1764000000
        ts = [base_ts, base_ts + 14400]
        amts = [2.50, 5.00]
        pts = [
            "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        ]
        feats = extract_payer_features("0x3" * 20, _make_settlements(ts, amts, pts), "0x6080604052", non_x402_tx_count=85)
        res = classify_payer(feats)
        self.assertEqual(res.payer_class, "human")
        self.assertGreaterEqual(res.confidence, 0.5)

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


if __name__ == "__main__":
    unittest.main()
