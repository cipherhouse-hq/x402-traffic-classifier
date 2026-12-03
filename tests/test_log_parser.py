"""Unit tests for EIP-3009 log parsing and facilitator matching."""
from __future__ import annotations

import unittest

from src.log_parser import (
    TOPIC_AUTHORIZATION_USED,
    TOPIC_TRANSFER,
    USDC_BASE,
    build_settlement_from_tx,
    decode_eip3009_calldata,
    deduplicate_settlements,
    extract_usdc_transfer_from_receipt,
    match_facilitator,
    normalize_address,
    parse_authorization_used_log,
)


def _pad32(hex_no_prefix: str) -> str:
    return hex_no_prefix.lower().rjust(64, "0")


class TestLogParser(unittest.TestCase):
    def test_normalize_address(self):
        addr = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"
        self.assertEqual(normalize_address(addr), addr.lower())
        padded = "0x" + "0" * 24 + addr[2:]
        self.assertEqual(normalize_address(padded), addr.lower())
        self.assertEqual(normalize_address("0x1234"), "")
        self.assertEqual(normalize_address(None), "")

    def test_parse_authorization_used_log(self):
        payer = "0x1111111111111111111111111111111111111111"
        nonce = "0x" + "ab" * 32
        log = {
            "topics": [TOPIC_AUTHORIZATION_USED, "0x" + _pad32(payer[2:]), nonce],
            "blockNumber": "0x100",
            "transactionHash": "0x" + "ff" * 32,
        }
        parsed = parse_authorization_used_log(log)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["authorizer"], payer)
        self.assertEqual(parsed["block_number"], 256)
        self.assertEqual(parsed["tx_hash"], "0x" + "ff" * 32)

        # Wrong topic0 returns None
        bad = dict(log, topics=[TOPIC_TRANSFER, "0x" + _pad32(payer[2:]), nonce])
        self.assertIsNone(parse_authorization_used_log(bad))

    def test_decode_eip3009_calldata(self):
        payer = "0x2222222222222222222222222222222222222222"
        pay_to = "0x3333333333333333333333333333333333333333"
        val_raw = 250_000  # 0.25 USDC
        calldata = "0xe3ee160e" + _pad32(payer[2:]) + _pad32(pay_to[2:]) + _pad32(hex(val_raw)[2:])
        decoded = decode_eip3009_calldata(calldata)
        self.assertEqual(decoded, ("transferWithAuthorization", payer, pay_to, 0.25))

        # Unknown selector returns None
        self.assertIsNone(decode_eip3009_calldata("0xdeadbeef" + "0" * 192))
        # Short calldata returns None
        self.assertIsNone(decode_eip3009_calldata("0xe3ee160e" + "0" * 64))

    def test_match_facilitator(self):
        fmap = {
            "0xdbdf3d8ed80f84c35d01c6c9f9271761bad90ba6": "Coinbase CDP",
            "0xc6699d2aada6c36dfea5c248dd70f9cb0235cb63": "PayAI",
        }
        self.assertEqual(
            match_facilitator("0xDbDf3D8ED80f84c35d01c6C9F9271761BAd90Ba6", USDC_BASE, fmap),
            ("Coinbase CDP", "0xdbdf3d8ed80f84c35d01c6c9f9271761bad90ba6"),
        )
        self.assertIsNone(match_facilitator("0x9999999999999999999999999999999999999999", USDC_BASE, fmap))

    def test_build_settlement_direct_and_proxy(self):
        payer = "0x4444444444444444444444444444444444444444"
        pay_to = "0x5555555555555555555555555555555555555555"
        fac = "0xc6699d2aada6c36dfea5c248dd70f9cb0235cb63"
        fmap = {fac: "PayAI"}
        auth_event = {
            "tx_hash": "0x" + "11" * 32,
            "block_number": 65_000_000,
            "authorizer": payer,
            "nonce": "0x" + "01" * 32,
        }

        # Direct USDC call
        calldata = "0xcf092995" + _pad32(payer[2:]) + _pad32(pay_to[2:]) + _pad32(hex(10_000)[2:])
        tx = {"from": fac, "to": USDC_BASE, "input": calldata}
        s = build_settlement_from_tx(auth_event, tx, 1764000000, fmap)
        self.assertIsNotNone(s)
        self.assertEqual(s.amount_usdc, 0.01)
        self.assertEqual(s.facilitator, "PayAI")
        self.assertEqual(s.method, "transferWithAuthorization_bytes")

        # Proxy call using receipt fallback
        proxy_tx = {"from": fac, "to": "0x6d27486790ce5918f1bc68be3fccc25304d09d31", "input": "0x12345678"}
        receipt = {
            "logs": [
                {
                    "address": USDC_BASE,
                    "topics": [TOPIC_TRANSFER, "0x" + _pad32(payer[2:]), "0x" + _pad32(pay_to[2:])],
                    "data": "0x" + _pad32(hex(50_000)[2:]),
                }
            ]
        }
        s2 = build_settlement_from_tx(auth_event, proxy_tx, 1764000000, fmap, receipt=receipt)
        self.assertIsNotNone(s2)
        self.assertEqual(s2.amount_usdc, 0.05)
        self.assertEqual(s2.method, "proxy_eip3009")

        # Deduplication
        deduped = deduplicate_settlements([s, s, s2])
        self.assertEqual(len(deduped), 2)

    def test_extract_usdc_transfer_from_receipt_no_match(self):
        self.assertIsNone(extract_usdc_transfer_from_receipt({"logs": []}, "0x" + "1" * 40))


if __name__ == "__main__":
    unittest.main()
