"""Unit tests proving legacy USDbC and spoof token logs are ignored by every ingestion path:
log_parser, indexer, monthly, weekly, and funding.
"""
from __future__ import annotations

import unittest
from unittest.mock import patch

from src.funding import TOPIC_TRANSFER as FUNDING_TOPIC_TRANSFER
from src.funding import _rpc_get_transfer_logs, resolve_operator_test_links
from src.indexer import fetch_window_authorization_logs
from src.log_parser import (
    TOPIC_AUTHORIZATION_USED,
    TOPIC_TRANSFER,
    USDC_BASE,
    build_settlement_from_tx,
    extract_usdc_transfer_from_receipt,
    parse_authorization_used_log,
)
from src.monthly import sample_historical_month
from src.weekly import fetch_week_window_logs

LEGACY_USDBC = "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca"
SPOOF_TOKEN = "0xdeadbeef0000000000000000000000000000cafe"

PAYER = "0x1111111111111111111111111111111111111111"
PAY_TO = "0x2222222222222222222222222222222222222222"
FACILITATOR = "0xc6699d2aada6c36dfea5c248dd70f9cb0235cb63"
FUNDER = "0x3333333333333333333333333333333333333333"
FAC_MAP = {FACILITATOR: "PayAI"}


def _pad32(hex_no_prefix: str) -> str:
    return hex_no_prefix.lower().rjust(64, "0")


def _auth_log(token_address: str, tx_hash: str, block_num: int = 65_000_100, ts: int = 1762000000) -> dict:
    return {
        "address": token_address,
        "topics": [
            TOPIC_AUTHORIZATION_USED,
            "0x" + _pad32(PAYER[2:]),
            "0x" + _pad32("ab" * 16),
        ],
        "blockNumber": hex(block_num),
        "blockTimestamp": hex(ts),
        "transactionHash": tx_hash,
    }


def _transfer_log(token_address: str, frm: str, to: str, raw_amount: int, tx_hash: str) -> dict:
    return {
        "address": token_address,
        "topics": [
            TOPIC_TRANSFER,
            "0x" + _pad32(frm[2:]),
            "0x" + _pad32(to[2:]),
        ],
        "data": "0x" + _pad32(hex(raw_amount)[2:]),
        "transactionHash": tx_hash,
    }


def _settlement_filter_ok(flt: dict) -> bool:
    """Settlement log filters may name native USDC and the x402 upto proxy only (never USDbC or spoofs)."""
    from src.log_parser import UPTO_PERMIT2_PROXY

    addrs = flt["address"] if isinstance(flt["address"], list) else [flt["address"]]
    return {a.lower() for a in addrs} == {USDC_BASE, UPTO_PERMIT2_PROXY}


class _SpoofingRpc:
    """Stub RPC that records eth_getLogs filter addresses and deliberately returns mixed
    native USDC, legacy USDbC, and spoof-token logs to verify client-side defense-in-depth."""

    def __init__(self, logs_to_return: list[dict], txs: dict | None = None, receipts: dict | None = None):
        self.get_logs_calls: list[dict] = []
        self.logs_to_return = logs_to_return
        self.txs = txs or {}
        self.receipts = receipts or {}

    def single(self, method: str, params: list):
        if method == "eth_getLogs":
            self.get_logs_calls.append(params[0])
            return list(self.logs_to_return)
        if method == "eth_getBlockByNumber":
            num = int(params[0], 16) if isinstance(params[0], str) and params[0].startswith("0x") else 65_000_000
            return {"number": hex(num), "timestamp": hex(1760000000 + (num - 65_000_000) * 2), "transactions": []}
        return None

    def batch(self, calls: list[tuple[str, list]], chunk_size: int = 10, workers: int = 2):
        out = []
        for method, params in calls:
            if method == "eth_getTransactionByHash":
                out.append(self.txs.get(params[0]))
            elif method == "eth_getTransactionReceipt":
                out.append(self.receipts.get(params[0]))
            elif method == "eth_getCode":
                out.append("0x")
            elif method == "eth_getTransactionCount":
                out.append("0x1")
            elif method == "eth_getBlockByNumber":
                num = int(params[0], 16) if isinstance(params[0], str) and params[0].startswith("0x") else 65_000_000
                out.append({"number": hex(num), "timestamp": hex(1760000000 + (num - 65_000_000) * 2), "transactions": []})
            else:
                out.append(None)
        return out


class TestUsdcAddressFiltering(unittest.TestCase):
    def test_log_parser_rejects_usdbc_and_spoof_logs_and_transfers(self):
        usdc_log = _auth_log(USDC_BASE, "0x" + "11" * 32)
        usdbc_log = _auth_log(LEGACY_USDBC, "0x" + "22" * 32)
        spoof_log = _auth_log(SPOOF_TOKEN, "0x" + "33" * 32)

        self.assertIsNotNone(parse_authorization_used_log(usdc_log))
        self.assertIsNone(parse_authorization_used_log(usdbc_log))
        self.assertIsNone(parse_authorization_used_log(spoof_log))

        # Direct tx to USDbC or spoof contract must be rejected by build_settlement_from_tx
        calldata = "0xe3ee160e" + _pad32(PAYER[2:]) + _pad32(PAY_TO[2:]) + _pad32(hex(20_000)[2:])
        auth_ev = parse_authorization_used_log(usdc_log)
        for bad_to in (LEGACY_USDBC, SPOOF_TOKEN):
            tx_bad = {"from": FACILITATOR, "to": bad_to, "input": calldata}
            self.assertIsNone(build_settlement_from_tx(auth_ev, tx_bad, 1762000000, FAC_MAP))

        # Proxy receipt containing only USDbC and spoof Transfer logs must return None
        bad_receipt = {
            "logs": [
                _transfer_log(LEGACY_USDBC, PAYER, PAY_TO, 20_000, "0x" + "22" * 32),
                _transfer_log(SPOOF_TOKEN, PAYER, PAY_TO, 20_000, "0x" + "33" * 32),
            ]
        }
        self.assertIsNone(extract_usdc_transfer_from_receipt(bad_receipt, PAYER))
        proxy_tx = {"from": FACILITATOR, "to": "0x6d27486790ce5918f1bc68be3fccc25304d09d31", "input": "0x12345678"}
        self.assertIsNone(build_settlement_from_tx(auth_ev, proxy_tx, 1762000000, FAC_MAP, receipt=bad_receipt))

    def test_indexer_scan_window_filters_usdc_and_ignores_usdbc_spoof(self):
        logs = [
            _auth_log(USDC_BASE, "0x" + "11" * 32),
            _auth_log(LEGACY_USDBC, "0x" + "22" * 32),
            _auth_log(SPOOF_TOKEN, "0x" + "33" * 32),
        ]
        rpc = _SpoofingRpc(logs)
        parsed = fetch_window_authorization_logs(rpc, 65_000_000, 65_000_200)
        self.assertTrue(rpc.get_logs_calls and all(_settlement_filter_ok(c) for c in rpc.get_logs_calls))
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]["tx_hash"], "0x" + "11" * 32)

    def test_weekly_scan_window_filters_usdc_and_ignores_usdbc_spoof(self):
        logs = [
            _auth_log(USDC_BASE, "0x" + "11" * 32),
            _auth_log(LEGACY_USDBC, "0x" + "22" * 32),
            _auth_log(SPOOF_TOKEN, "0x" + "33" * 32),
        ]
        rpc = _SpoofingRpc(logs)
        parsed = fetch_week_window_logs(rpc, 65_000_000, 65_000_200)
        self.assertTrue(rpc.get_logs_calls and all(_settlement_filter_ok(c) for c in rpc.get_logs_calls))
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]["tx_hash"], "0x" + "11" * 32)

    def test_monthly_ingestion_filters_usdc_and_ignores_usdbc_spoof(self):
        good_txh = "0x" + "11" * 32
        usdbc_txh = "0x" + "22" * 32
        spoof_txh = "0x" + "33" * 32
        calldata = "0xe3ee160e" + _pad32(PAYER[2:]) + _pad32(PAY_TO[2:]) + _pad32(hex(20_000)[2:])
        logs = [
            _auth_log(USDC_BASE, good_txh, block_num=65_000_050, ts=1760000100),
            _auth_log(LEGACY_USDBC, usdbc_txh, block_num=65_000_051, ts=1760000102),
            _auth_log(SPOOF_TOKEN, spoof_txh, block_num=65_000_052, ts=1760000104),
        ]
        txs = {
            good_txh: {"hash": good_txh, "from": FACILITATOR, "to": USDC_BASE, "input": calldata},
            usdbc_txh: {"hash": usdbc_txh, "from": FACILITATOR, "to": LEGACY_USDBC, "input": calldata},
            spoof_txh: {"hash": spoof_txh, "from": FACILITATOR, "to": SPOOF_TOKEN, "input": calldata},
        }
        rpc = _SpoofingRpc(logs, txs=txs)

        class _StubBlockIndex:
            def find_block_at_timestamp(self, ts: int, round_up: bool = True) -> int:
                return 65_000_000 + max(0, (ts - 1759276800) // 1000)

            def resolve_time_windows(self, time_windows: list[tuple[int, int]]) -> list[tuple[int, int, int, int]]:
                return [(65_000_000, 65_000_100, s, e) for s, e in time_windows]

            def _record(self, bn: int, ts: int) -> None:
                pass

        with patch("src.monthly.RpcClient", return_value=rpc), patch(
            "src.monthly.resolve_operator_test_links",
            return_value={"matches": {}, "scope_sellers": 0, "scope_payers": 0, "excluded_high_nonce": 0},
        ):
            entry = sample_historical_month(
                rpc=rpc,
                fac_map=FAC_MAP,
                latest_block=66_000_000,
                latest_ts=1765000000,
                year=2026,
                month=10,
                num_windows=1,
                window_seconds=200,
                block_time_index=_StubBlockIndex(),
            )
        self.assertTrue(rpc.get_logs_calls and all(_settlement_filter_ok(c) for c in rpc.get_logs_calls))
        # Only the 1 native USDC settlement is ingested; USDbC and spoof logs are ignored
        self.assertEqual(entry["total_payments"], 1)
        self.assertEqual(entry["unique_payers"], 1)

    def test_funding_filters_usdc_transfers_and_ignores_usdbc_spoof(self):
        good_txh = "0x" + "aa" * 32
        usdbc_txh = "0x" + "bb" * 32
        spoof_txh = "0x" + "cc" * 32
        logs = [
            _transfer_log(USDC_BASE, PAY_TO, PAYER, 50_000, good_txh),
            _transfer_log(LEGACY_USDBC, PAY_TO, "0x9999999999999999999999999999999999999999", 50_000, usdbc_txh),
            _transfer_log(SPOOF_TOKEN, PAY_TO, "0x8888888888888888888888888888888888888888", 50_000, spoof_txh),
        ]
        rpc = _SpoofingRpc(logs)
        filtered = _rpc_get_transfer_logs(rpc, ["0x" + _pad32(PAY_TO[2:])], None, 65_000_000, 65_001_000)
        self.assertTrue(all(c["address"].lower() == USDC_BASE for c in rpc.get_logs_calls))
        self.assertEqual(len(filtered), 1)
        self.assertEqual(filtered[0]["address"].lower(), USDC_BASE)

        # Also verify resolve_operator_test_links ignores spoof/USDbC Transfer logs end-to-end
        settlements = [
            {"pay_to": PAY_TO, "payer": f"0x{i:040x}", "tx_hash": f"0x{i:064x}"}
            for i in range(1, 6)
        ]
        spoof_only_logs = [
            _transfer_log(LEGACY_USDBC, PAY_TO, f"0x{1:040x}", 100_000, usdbc_txh),
            _transfer_log(SPOOF_TOKEN, PAY_TO, f"0x{2:040x}", 100_000, spoof_txh),
        ]
        rpc_spoof = _SpoofingRpc(spoof_only_logs)
        res = resolve_operator_test_links(
            rpc=rpc_spoof,
            settlements=settlements,
            fac_map=FAC_MAP,
            scan_from_block=65_000_000,
            scan_to_block=65_001_000,
            min_seller_payers=5,
            cache_path=None,
        )
        self.assertEqual(res["matches"], {})
        self.assertTrue(all(c["address"].lower() == USDC_BASE for c in rpc_spoof.get_logs_calls))


if __name__ == "__main__":
    unittest.main()
