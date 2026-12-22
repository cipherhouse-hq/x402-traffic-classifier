"""Internal check: was any payment's seller the x402 upto refund proxy?

That contract (0x4020ddd3...0006) receives the buyer's signed maximum, pays the seller the actual
amount and returns the rest, so a payment into it would be counted with the proxy as its seller.
This reads every Base USDC Transfer into it over the build's 30-day window (full chain, not the
time sample). It changes no published number, count or method version.

A hit is flagged three ways: a "::warning title=REFUND PROXY HIT::" run annotation, a line in the
run's step summary, and "hit": true in data/internal/refund_proxy.json (run artifact). Nothing here
sends mail. A check that could not run says so ("hit": null), so it is never read as zero.
Exit code is always 0.

Usage: python -u scripts/refund_proxy_check.py [--dashboard public/data/dashboard.json]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable

REPO = Path(__file__).resolve().parents[1]
for _p in (str(REPO), str(REPO / "scripts")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from scheme_coverage import CHUNK_BLOCKS, PUBLIC_RPC, _get_logs_range
from src.log_parser import TOPIC_TRANSFER, USDC_BASE

REFUND_PROXY = "0x4020ddd34da855d0f7c1ab62f92c304015840006"
TOPICS = [TOPIC_TRANSFER, None, "0x" + REFUND_PROXY[2:].rjust(64, "0")]
MAX_TXS_LISTED = 20


def find_proxy_payments(rpc: Any, start_block: int, end_block: int, deadline: float,
                        workers: int = 6, get_range: Callable[..., list] = _get_logs_range) -> dict[str, Any]:
    """USDC transfers into the refund proxy in [start_block, end_block]. Raises if any part is unread."""
    chunks = [(a, min(end_block, a + CHUNK_BLOCKS - 1)) for a in range(start_block, end_block + 1, CHUNK_BLOCKS)]
    with ThreadPoolExecutor(workers) as ex:
        parts = ex.map(lambda c: get_range(rpc, [USDC_BASE], c[0], c[1], deadline, TOPICS), chunks)
        logs = [lg for part in parts for lg in part]
    txs = sorted({str(lg["transactionHash"]).lower() for lg in logs})
    return {"hit": bool(logs), "payments": len(logs), "txs": len(txs), "tx_hashes": txs[:MAX_TXS_LISTED],
            "start_block": start_block, "end_block": end_block}


def report_line(result: dict[str, Any]) -> str:
    if result["hit"] is None:
        return f"::warning title=REFUND PROXY CHECK FAILED::not checked, do not read as zero: {result['error']}"
    text = (f"{result['payments']:,} USDC payments ({result['txs']:,} txs) with seller = x402 refund proxy "
            f"{REFUND_PROXY}, Base blocks {result['start_block']}..{result['end_block']}")
    if not result["hit"]:
        return "refund proxy check: " + text
    return f"::warning title=REFUND PROXY HIT::{text}; first txs: {', '.join(result['tx_hashes'][:5])}"


def check_window(rpc: Any, meta: dict[str, Any], deadline: float) -> dict[str, Any]:
    """find_proxy_payments over a build's window; an unreadable window comes back as hit=None."""
    try:
        return find_proxy_payments(rpc, int(meta["window_start_block"]), int(meta["latest_block"]), deadline)
    except Exception as exc:  # an internal check never fails the run
        return {"hit": None, "error": f"{type(exc).__name__}: {exc}"}


def publish(result: dict[str, Any]) -> None:
    line = report_line(result)
    print(line, flush=True)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary and result["hit"] is not False:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write("**" + line.split("title=", 1)[1].replace("::", "** ", 1) + "\n")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dashboard", default=str(REPO / "public/data/dashboard.json"))
    ap.add_argument("--out", default=str(REPO / "data/internal/refund_proxy.json"))
    ap.add_argument("--max-seconds", type=float, default=420)
    args = ap.parse_args(argv)

    from src.indexer import RpcClient

    try:
        meta = json.loads(Path(args.dashboard).read_text(encoding="utf-8"))["meta"]
        result = check_window(RpcClient([PUBLIC_RPC], timeout=90), meta, time.monotonic() + args.max_seconds)
    except Exception as exc:
        result = {"hit": None, "error": f"{type(exc).__name__}: {exc}"}
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    publish(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
