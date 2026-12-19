"""Internal daily check: does the lookup / paid-report block lookback still span 30 days?

The lookup and the paid report scan a fixed number of blocks (public/lookup/settlements.js).
This compares the real header timestamps of the first and latest block of that window and prints
a warning when the span is off 30 days by more than one hour. It always exits 0.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.indexer import RpcClient

EXPECTED_SECONDS = 30 * 86400
TOLERANCE_SECONDS = 3600


def lookback_blocks(source: str) -> int:
    values = {
        name: int(re.search(rf"export const {name} = (\d+);", source).group(1))
        for name in ("LOOKBACK_DAYS", "BLOCKS_PER_DAY")
    }
    return values["LOOKBACK_DAYS"] * values["BLOCKS_PER_DAY"]


def span_message(span_seconds: int) -> str:
    off = span_seconds - EXPECTED_SECONDS
    text = f"Lookup/report block window spans {span_seconds / 86400:.3f} days ({off / 3600:+.2f} h against 30 days)."
    return f"::warning::{text}" if abs(off) > TOLERANCE_SECONDS else text


def block_header(rpc: RpcClient, tag: str) -> tuple[int, int]:
    res = rpc.call(
        {"jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByNumber", "params": [tag, False]},
        retries=3,
    )["result"]
    return int(res["number"], 16), int(res["timestamp"], 16)


def main() -> int:
    try:
        blocks = lookback_blocks((ROOT / "public" / "lookup" / "settlements.js").read_text(encoding="utf-8"))
        rpc = RpcClient()
        latest, latest_ts = block_header(rpc, "latest")
        _, first_ts = block_header(rpc, hex(latest - blocks + 1))
        print(span_message(latest_ts - first_ts), flush=True)
    except Exception as exc:  # never block the publish
        print(f"::warning::Lookback span check could not run: {exc}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
