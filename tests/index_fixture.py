"""Deterministic offline run of the full indexer pipeline (src.indexer.run_index) on a pinned fixture.

Used by tests/test_index_flag_off_e2e.py. Every network edge is replaced by an in-memory fake:
the RPC client, block-time index, operator-test funding trace, monthly history and the remote seller
directory (repo data files are pinned in a temp root). All sampled windows come from a pre-built window cache, so run_index classifies, aggregates
and writes every output file exactly as in production.

The golden hashes in tests/fixtures/index_flag_off_golden.json were produced by running this file
against main (25a55ae, before the cadence-fleet preview existed):

    python -m tests.index_fixture --write-golden tests/fixtures/index_flag_off_golden.json
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import io
import json
import random
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src import indexer  # noqa: E402
import src.monthly  # noqa: E402

OUTPUT_FILES = ("dashboard.json", "payers.json", "sellers.json", "seller_reports.json", "weekly_source.json")

LATEST_TS = 1_797_000_000  # 2026-12-13T15:20:00Z
LATEST_BLOCK = 50_000_000
BLOCK_TIME = 2
FAC_ADDR = "0xdbdf3d8ed80f84c35d01c6c9f9271761bad90ba6"
FAC_NAME = "Coinbase CDP"
FLEET_SELLER = "0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d"
SIDE_SELLER = "0x7284d41b5b852f2bd4c99bdf95043d84452d299c"
CUSTODIAL = "0x3dd6f35c88f3ae22feccbde524caf9874aab1af7"
FLEET_SIZE = 24


def _addr(tag: int, i: int) -> str:
    return "0x" + f"{tag:08x}{i:032x}"


def block_at(ts: int) -> int:
    return LATEST_BLOCK - (LATEST_TS - int(ts)) // BLOCK_TIME


def ts_at(block: int) -> int:
    return LATEST_TS - (LATEST_BLOCK - int(block)) * BLOCK_TIME


class FakeBlockIndex:
    def __init__(self, rpc: Any = None, latest_block: int = LATEST_BLOCK, latest_ts: int = LATEST_TS, **_: Any):
        self.rpc = rpc
        self.latest_block = latest_block
        self.latest_ts = latest_ts

    def estimate_local_block_time(self, *_: Any, **__: Any) -> float:
        return float(BLOCK_TIME)

    def get_block_timestamp(self, block_number: int) -> int:
        return ts_at(block_number)

    def resolve_block_timestamps(self, blocks: Any) -> dict[int, int]:
        return {int(b): ts_at(b) for b in blocks}

    def _bracket(self, target_ts: int):
        return (0, ts_at(0)), (self.latest_block, self.latest_ts)

    def find_block_at_timestamp(self, target_ts: int, round_up: bool = True, tolerance_sec: int = 5) -> int:
        delta = self.latest_ts - int(target_ts)
        back = delta // BLOCK_TIME if round_up else -(-delta // BLOCK_TIME)
        return max(0, self.latest_block - back)

    def resolve_time_windows(self, tws: list[tuple[int, int]]):
        return [(block_at(s), block_at(e), s, e) for s, e in tws]


class FakeRpc:
    """Header, code/nonce and USDC Transfer logs for the fleet (only read when the preview flag is on)."""

    def __init__(self, transfers: list[tuple[str, str, int, int, float]]):
        self.transfers = transfers

    def single(self, method: str, params: list[Any], **_: Any) -> Any:
        if method == "eth_getBlockByNumber":
            bn = LATEST_BLOCK if params[0] == "latest" else int(params[0], 16)
            return {"number": hex(bn), "timestamp": hex(ts_at(bn))}
        if method == "eth_getLogs":
            q = params[0]
            topics = q.get("topics", [])
            def _set(t: Any) -> set[str]:
                return {x[-40:] for x in (t if isinstance(t, list) else [t])} if t else set()
            frm = _set(topics[1] if len(topics) > 1 else None)
            to = _set(topics[2] if len(topics) > 2 else None)
            lo, hi = int(q["fromBlock"], 16), int(q["toBlock"], 16)
            return [{"address": indexer.USDC_BASE,
                     "topics": ["0x" + "0" * 64, "0x" + "0" * 24 + p[2:], "0x" + "0" * 24 + s[2:]],
                     "blockNumber": hex(b), "blockTimestamp": hex(ts), "data": hex(int(round(a * 1e6))),
                     "transactionHash": "0x" + f"{b:064x}", "logIndex": "0x0"}
                    for p, s, b, ts, a in self.transfers
                    if (not frm or p[2:] in frm) and (not to or s[2:] in to) and lo <= b <= hi]
        raise AssertionError(f"unexpected RPC call {method}")

    def batch(self, calls: list[tuple[str, list[Any]]], **_: Any) -> list[Any]:
        out = []
        for method, params in calls:
            if method == "eth_getCode":
                out.append("0x")
            elif method == "eth_getTransactionCount":
                out.append(hex(3 + int(params[0][-2:], 16) % 5))
            else:
                raise AssertionError(f"unexpected batch RPC call {method}")
        return out


def build_fixture() -> dict[str, Any]:
    """Window cache settlements, funders and full-chain fleet transfers (all seeded, no clock)."""
    rng = random.Random(755)
    tws = indexer.build_time_sampling_windows(latest_ts=LATEST_TS, days=30, windows_per_day=2, window_seconds=500)
    sellers = [FLEET_SELLER, SIDE_SELLER] + [_addr(0x5E11, i) for i in range(4)]
    fleet = [_addr(0xF1EE, i) for i in range(FLEET_SIZE)]
    scripts = [_addr(0x5C21, i) for i in range(12)]
    humans = [_addr(0x4A4A, i) for i in range(12)]
    agents = [_addr(0xA6E7, i) for i in range(10)]
    sparse = [_addr(0x0001, i) for i in range(15)]
    windows: dict[str, dict[str, Any]] = {}
    n = 0

    def settle(ts: int, payer: str, pay_to: str, amount: float) -> dict[str, Any]:
        nonlocal n
        n += 1
        return {"tx_hash": "0x" + f"{n:064x}", "block_number": block_at(ts), "timestamp": ts, "payer": payer,
                "pay_to": pay_to, "amount_usdc": amount, "facilitator": FAC_NAME, "facilitator_address": FAC_ADDR,
                "method": "transferWithAuthorization"}

    for wi, (s, e) in enumerate(tws):
        rows: list[dict[str, Any]] = []
        for k, p in enumerate(fleet):
            if (wi + k) % 3 == 0:
                t = s + 10 + k * 13 + rng.randint(0, 60)
                rows.append(settle(t, p, FLEET_SELLER, 0.02))
                rows.append(settle(t + rng.randint(1, 4), p, SIDE_SELLER, 0.01))
                rows.append(settle(t + rng.randint(5, 9), p, SIDE_SELLER, rng.choice([0.019, 0.0195, 0.01])))
        for k, p in enumerate(scripts):
            if wi % 3 == k % 3:
                for j in range(4):
                    rows.append(settle(s + 40 + j * 60 + k, p, sellers[2 + k % 4], 0.001))
        for k, p in enumerate(humans):
            if rng.random() < 0.18:
                rows.append(settle(s + rng.randint(30, 480), p, sellers[2 + (k + wi) % 4], round(rng.uniform(0.05, 3.0), 2)))
        for k, p in enumerate(agents):
            if rng.random() < 0.4:
                t = s + rng.randint(5, 200)
                for j in range(rng.randint(2, 5)):
                    rows.append(settle(t + j * rng.randint(1, 20), p, sellers[(k + j) % 6], round(rng.choice([0.01, 0.05, 0.1, 0.25]), 2)))
        if wi < len(sparse):
            rows.append(settle(s + 300, sparse[wi], sellers[wi % 6], 0.5))
        rows = [r for r in rows if r["timestamp"] < e]
        windows[f"{s}-{e}"] = {"start_block": block_at(s), "end_block": block_at(e), "start_ts": s, "end_ts": e,
                               "raw_logs": len(rows), "settlements": rows}

    transfers = []
    for k, p in enumerate(fleet):
        t = LATEST_TS - 29 * 86400 + k * 97
        while t < LATEST_TS:
            transfers.append((p, FLEET_SELLER, block_at(t), t, 0.02))
            t += 3600 + rng.randint(-30, 30)
    incoming = {p: {CUSTODIAL} for p in fleet}
    confounds = {p: {"funder": CUSTODIAL, "kind": "custodial_or_router", "payers_funded": FLEET_SIZE} for p in fleet}
    return {"windows": windows, "transfers": transfers, "incoming": incoming, "confounds": confounds}


class _FixedDatetime(datetime):
    @classmethod
    def now(cls, tz: Any = None) -> datetime:  # type: ignore[override]
        return datetime(2026, 12, 13, 15, 30, 0, tzinfo=timezone.utc)


def run_fixture(out_dir: Path) -> dict[str, bytes]:
    """Run run_index on the fixture into out_dir and return {file name: bytes}."""
    fx = build_fixture()
    cache = out_dir / "cache" / "window_cache.json"
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps({"version": indexer.WINDOW_CACHE_VERSION, "windows": fx["windows"]}), encoding="utf-8")
    rpc = FakeRpc(fx["transfers"])
    # Pinned repo data so later facilitator-registry or seller-directory updates cannot move the hashes.
    pinned_root = out_dir / "root"
    (pinned_root / "data").mkdir(parents=True, exist_ok=True)
    (pinned_root / "data" / "facilitators.json").write_text(json.dumps(
        {"facilitator_count": 1, "address_count": 1, "address_map": {FAC_ADDR: FAC_NAME}}), encoding="utf-8")
    real_dir = indexer.resolve_seller_directory

    def op_links(**kw: Any) -> dict[str, Any]:
        return {"matches": {}, "incoming": fx["incoming"], "exchange_candidates": set(),
                "funder_confounds": fx["confounds"], "scope_sellers": 6, "scope_payers": 80,
                "excluded_high_nonce": 0, "elapsed_sec": 0.0, "timed_out": False, "failed_chunks": 0,
                "retried_jobs": 0, "partial": False}

    def monthly(**kw: Any) -> list[dict[str, Any]]:
        counts: dict[str, int] = {}
        for c in kw["rolling_class_by_payer"].values():
            counts[c] = counts.get(c, 0) + 1
        return [{"month": "2026-12", "classes": dict(sorted(counts.items()))}]

    def directory(targets: Any, local_directory_path: Any = None, enable_remote: bool = True) -> Any:
        return real_dir(targets, local_directory_path=local_directory_path, enable_remote=False)

    with contextlib.ExitStack() as st:
        st.enter_context(mock.patch.object(indexer, "ROOT", pinned_root))
        st.enter_context(mock.patch.object(indexer, "RpcClient", lambda *a, **k: rpc))
        st.enter_context(mock.patch.object(indexer, "BlockTimeIndex", FakeBlockIndex))
        st.enter_context(mock.patch.object(indexer, "resolve_operator_test_links", op_links))
        st.enter_context(mock.patch.object(indexer, "resolve_seller_directory", directory))
        st.enter_context(mock.patch.object(indexer, "datetime", _FixedDatetime))
        st.enter_context(mock.patch.object(src.monthly, "update_monthly_history", monthly))
        st.enter_context(contextlib.redirect_stdout(io.StringIO()))
        indexer.run_index(days=30, windows_per_day=2, window_seconds=500, out_dir=out_dir / "out",
                          cache_file=cache, funder_cache_file=out_dir / "cache" / "funder_cache.json")
    return {name: (out_dir / "out" / name).read_bytes() for name in OUTPUT_FILES}


def digests(outputs: dict[str, bytes]) -> dict[str, str]:
    """sha256 per file; CRLF is folded to LF so Windows text-mode writes hash like Linux CI."""
    return {k: hashlib.sha256(v.replace(b"\r\n", b"\n")).hexdigest() for k, v in sorted(outputs.items())}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--write-golden", type=Path, required=True)
    args = ap.parse_args()
    with tempfile.TemporaryDirectory() as td:
        outs = run_fixture(Path(td))
    payers = json.loads(outs["payers.json"])["payers"]
    classes: dict[str, int] = {}
    for p in payers:
        classes[p["class"]] = classes.get(p["class"], 0) + 1
    args.write_golden.parent.mkdir(parents=True, exist_ok=True)
    args.write_golden.write_text(json.dumps({"sha256": digests(outs), "classes": dict(sorted(classes.items()))},
                                            indent=2) + "\n", encoding="utf-8")
    print(json.dumps(classes, sort_keys=True))


if __name__ == "__main__":
    main()
