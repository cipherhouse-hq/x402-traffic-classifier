"""x402 upto settlements (x402UptoPermit2Proxy) are read as payments, method 2.1.0.

Fixtures: five real Base upto txs with hand-decoded payer / payTo / amount (tests/fixtures/upto_settlements.json).
"""
from __future__ import annotations

import copy
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.indexer import fetch_window_authorization_logs  # noqa: E402
from src.log_parser import (  # noqa: E402
    SCHEME_EIP3009,
    SCHEME_UPTO,
    TOPIC_AUTHORIZATION_USED,
    TOPIC_TRANSFER,
    TOPIC_UPTO_SETTLED,
    UPTO_PERMIT2_PROXY,
    USDC_BASE,
    Settlement,
    build_settlement_from_tx,
    deduplicate_settlements,
    parse_settlement_log,
    settlement_log_filter,
    settlement_scope_label,
)

FIXTURES = json.loads((ROOT / "tests" / "fixtures" / "upto_settlements.json").read_text(encoding="utf-8"))["cases"]
FAC_MAP = {
    k.lower(): v
    for k, v in json.loads((ROOT / "data" / "facilitators.json").read_text(encoding="utf-8"))["address_map"].items()
}
EXACT_PERMIT2_PROXY = "0x402085c248eea27d92e8b30b2c58ed07f9e20001"


def _settled_log(case: dict) -> dict:
    logs = [lg for lg in case["receipt"]["logs"] if lg["address"].lower() == UPTO_PERMIT2_PROXY]
    assert len(logs) == 1
    return logs[0]


def _pad(addr: str) -> str:
    return "0x" + "0" * 24 + addr[2:].lower()


class UptoFixtureTests(unittest.TestCase):
    def test_five_real_upto_settlements_decode_to_hand_checked_values(self) -> None:
        self.assertEqual(len(FIXTURES), 5)
        for case in FIXTURES:
            with self.subTest(tx=case["tx"]["hash"][:12]):
                ev = parse_settlement_log(_settled_log(case))
                self.assertIsNotNone(ev)
                self.assertEqual(ev["scheme"], SCHEME_UPTO)
                # Without a receipt an upto event cannot be decoded; callers fetch it via the proxy path.
                self.assertIsNone(build_settlement_from_tx(ev, case["tx"], 1_766_000_000, FAC_MAP, receipt=None))
                s = build_settlement_from_tx(ev, case["tx"], 1_766_000_000, FAC_MAP, receipt=case["receipt"])
                exp = case["expected"]
                self.assertIsNotNone(s)
                self.assertEqual(s.payer, exp["payer"])
                self.assertEqual(s.pay_to, exp["pay_to"])
                self.assertAlmostEqual(s.amount_usdc, exp["amount_usdc"], places=6)
                self.assertEqual(s.facilitator, exp["facilitator"])
                self.assertEqual(s.facilitator_address, case["tx"]["from"].lower())
                self.assertEqual(s.tx_hash, case["tx"]["hash"].lower())
                self.assertEqual(s.block_number, int(case["receipt"]["blockNumber"], 16))
                self.assertEqual((s.scheme, s.method), (SCHEME_UPTO, "upto_permit2"))

    def test_unlisted_submitter_is_not_counted(self) -> None:
        case = FIXTURES[0]
        tx = dict(case["tx"], **{"from": "0x" + "1" * 40})
        ev = parse_settlement_log(_settled_log(case))
        self.assertIsNone(build_settlement_from_tx(ev, tx, 1, FAC_MAP, receipt=case["receipt"]))

    def test_settled_log_from_another_contract_is_ignored(self) -> None:
        for addr in (EXACT_PERMIT2_PROXY, USDC_BASE, "0x" + "2" * 40):
            lg = dict(_settled_log(FIXTURES[0]), address=addr)
            self.assertIsNone(parse_settlement_log(lg), addr)

    def test_failed_receipt_or_missing_transfer_is_not_counted(self) -> None:
        case = FIXTURES[0]
        ev = parse_settlement_log(_settled_log(case))
        failed = dict(case["receipt"], status="0x0")
        self.assertIsNone(build_settlement_from_tx(ev, case["tx"], 1, FAC_MAP, receipt=failed))
        no_transfer = dict(case["receipt"], logs=[_settled_log(case)])
        self.assertIsNone(build_settlement_from_tx(ev, case["tx"], 1, FAC_MAP, receipt=no_transfer))

    def test_approval_log_before_transfer_is_skipped(self) -> None:
        # SettledWithPermit fixtures carry a USDC Approval(owner, Permit2) before the Transfer.
        with_permit = [c for c in FIXTURES if c["expected"]["proxy_event"] == "SettledWithPermit()"]
        self.assertTrue(with_permit)
        for case in with_permit:
            self.assertGreater(len([lg for lg in case["receipt"]["logs"] if lg["address"].lower() == USDC_BASE]), 1)
            ev = parse_settlement_log(_settled_log(case))
            s = build_settlement_from_tx(ev, case["tx"], 1, FAC_MAP, receipt=case["receipt"])
            self.assertEqual(s.pay_to, case["expected"]["pay_to"])


class UptoPairingTests(unittest.TestCase):
    """A wrapper tx can settle twice: each Settled log takes the USDC Transfer just before it."""

    def _receipt(self) -> tuple[dict, list[dict]]:
        a, b, c, d = ("0x" + ch * 40 for ch in "abcd")

        def transfer(i: int, frm: str, to: str, raw: int) -> dict:
            return {"address": USDC_BASE, "topics": [TOPIC_TRANSFER, _pad(frm), _pad(to)], "data": hex(raw), "logIndex": hex(i)}

        def settled(i: int) -> dict:
            return {"address": UPTO_PERMIT2_PROXY, "topics": [TOPIC_UPTO_SETTLED], "data": "0x", "logIndex": hex(i),
                    "transactionHash": "0x" + "e" * 64, "blockNumber": "0x10"}

        logs = [transfer(1, a, b, 1_000), settled(2), transfer(3, c, d, 250_000), settled(4)]
        return {"status": "0x1", "logs": list(reversed(logs))}, [logs[1], logs[3]]

    def test_each_settled_log_pairs_with_its_own_transfer(self) -> None:
        receipt, settled = self._receipt()
        tx = {"from": FIXTURES[0]["tx"]["from"], "to": UPTO_PERMIT2_PROXY}
        got = [build_settlement_from_tx(parse_settlement_log(lg), tx, 1, FAC_MAP, receipt=receipt) for lg in settled]
        self.assertEqual([(s.payer[:4], s.pay_to[:4], s.amount_usdc) for s in got],
                         [("0xaa", "0xbb", 0.001), ("0xcc", "0xdd", 0.25)])
        self.assertEqual(len(deduplicate_settlements(got)), 2)

    def test_settled_without_its_own_transfer_is_not_paired_with_an_earlier_one(self) -> None:
        receipt, settled = self._receipt()
        receipt["logs"] = [lg for lg in receipt["logs"] if lg["logIndex"] != "0x3"]
        tx = {"from": FIXTURES[0]["tx"]["from"], "to": UPTO_PERMIT2_PROXY}
        self.assertIsNone(build_settlement_from_tx(parse_settlement_log(settled[1]), tx, 1, FAC_MAP, receipt=receipt))


class FetchAndShapeTests(unittest.TestCase):
    def test_one_filter_reads_both_schemes_and_not_exact_permit2(self) -> None:
        flt = settlement_log_filter(10, 20)
        self.assertEqual([a.lower() for a in flt["address"]], [USDC_BASE, UPTO_PERMIT2_PROXY])
        self.assertNotIn(EXACT_PERMIT2_PROXY, [a.lower() for a in flt["address"]])
        self.assertIn(TOPIC_AUTHORIZATION_USED, flt["topics"][0])

        payer = "0x" + "9" * 40
        auth = {"address": USDC_BASE, "topics": [TOPIC_AUTHORIZATION_USED, _pad(payer), "0x" + "1" * 64],
                "transactionHash": "0x" + "a" * 64, "blockNumber": "0x10"}
        upto = _settled_log(FIXTURES[1])

        class FakeRpc:
            def single(self, method, params):
                self.params = params
                return [copy.deepcopy(auth), copy.deepcopy(upto)]

        rpc = FakeRpc()
        evs = fetch_window_authorization_logs(rpc, 10, 20)
        self.assertEqual(rpc.params, [flt])
        self.assertEqual([e.get("scheme", SCHEME_EIP3009) for e in evs], [SCHEME_EIP3009, SCHEME_UPTO])

    def test_settlement_record_shape(self) -> None:
        legacy = Settlement("0x1", 1, 1, "0xp", "0xs", 1.0, "Fac", "0xfac", "transferWithAuthorization")
        self.assertEqual(legacy.scheme, SCHEME_EIP3009)
        cached = {**legacy.__dict__}
        cached.pop("scheme")  # v3 window-cache entries have no scheme field
        self.assertEqual(Settlement(**cached).scheme, SCHEME_EIP3009)

    def test_scope_label_follows_method_version(self) -> None:
        self.assertEqual(settlement_scope_label("2.0.0"), "USDC EIP-3009")
        self.assertEqual(settlement_scope_label("2.1.0"), "USDC EIP-3009 + upto")
        self.assertEqual(settlement_scope_label(None), "USDC EIP-3009")


if __name__ == "__main__":
    unittest.main()
