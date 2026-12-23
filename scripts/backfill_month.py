"""Sample one missing closed month, a bit per run, and write it only when it is complete.

Every reply is kept in .cache/monthly_rpc_YYYY-MM.jsonl. A later run replays the month from that
file and asks the provider only for what is still missing, so a run that ends on its time budget or
on a refusal loses nothing and publishes nothing.
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src import monthly
from src.indexer import BlockTimeIndex, RpcClient
from src.netpolicy import RpcError

MAX_BATCH = 10  # each batch item counts against the provider's per-second limit
BACKFILL_MONTHS = monthly.DEFAULT_BACKFILL_MONTHS


class BudgetSpent(RpcError):
    """This run's time is used up; the next run continues from the saved replies."""


class SavedRpcClient(RpcClient):
    def __init__(self, path: Path, budget_seconds: float, urls: list[str] | None = None):
        super().__init__(urls or monthly.ARCHIVE_RPCS, timeout=20)
        self.path = path
        self.stop_at = time.monotonic() + budget_seconds
        self.saved: dict[str, Any] = {}
        self.sent = 0
        self._file_lock = threading.Lock()
        if path.exists():
            for line in path.read_text(encoding="utf-8").splitlines():
                try:
                    key, value = json.loads(line)
                except ValueError:
                    continue  # a line cut off when a run was killed
                self.saved[key] = value
        path.parent.mkdir(parents=True, exist_ok=True)

    def batch(self, calls, chunk_size=MAX_BATCH, workers=2, **kwargs):
        return super().batch(calls, chunk_size=min(chunk_size, MAX_BATCH), workers=workers, **kwargs)

    def call(self, payload: Any, timeout: float | None = None, deadline: float | None = None) -> Any:
        items = payload if isinstance(payload, list) else [payload]
        keys = [json.dumps([i["method"], i["params"]], sort_keys=True) for i in items]
        missing = [n for n, key in enumerate(keys) if key not in self.saved]
        results = {n: self.saved[key] for n, key in enumerate(keys) if key in self.saved}
        if missing:
            if time.monotonic() >= self.stop_at:
                raise BudgetSpent("time budget for this run is used up")
            ask = [items[n] for n in missing]
            reply = super().call(ask if isinstance(payload, list) else ask[0], timeout=timeout, deadline=deadline)
            by_id = {r.get("id"): r.get("result") for r in (reply if isinstance(reply, list) else [reply])}
            lines = []
            for n in missing:
                results[n] = by_id.get(items[n]["id"])
                if results[n] is not None:
                    self.saved[keys[n]] = results[n]
                    lines.append(json.dumps([keys[n], results[n]]) + "\n")
            with self._file_lock:
                self.sent += len(missing)
                with self.path.open("a", encoding="utf-8") as fh:
                    fh.writelines(lines)
        out = [{"jsonrpc": "2.0", "id": item["id"], "result": results[n]} for n, item in enumerate(items)]
        return out if isinstance(payload, list) else out[0]


def missing_month(months: dict[str, Any], now: datetime) -> tuple[int, int] | None:
    """The newest closed month that still needs sampling."""
    for delta in range(-1, -BACKFILL_MONTHS - 1, -1):
        year, month = monthly.shift_month(now.year, now.month, delta)
        if monthly.needs_backfill(months.get(f"{year:04d}-{month:02d}")):
            return year, month
    return None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--budget-seconds", type=float, default=3600)
    ap.add_argument("--history-file", default=str(monthly.DEFAULT_HISTORY_PATH))
    ap.add_argument("--cache-dir", default=str(ROOT / ".cache"))
    args = ap.parse_args(argv)

    history = Path(args.history_file)
    months = monthly.load_monthly_history(history)
    target = missing_month(months, datetime.now(timezone.utc))
    if target is None:
        print("[backfill] No closed month is missing.", flush=True)
        return 0
    key = f"{target[0]:04d}-{target[1]:02d}"
    rpc = SavedRpcClient(Path(args.cache_dir) / f"monthly_rpc_{key}.jsonl", args.budget_seconds)
    print(f"[backfill] {key}: continuing with {len(rpc.saved):,} saved replies.", flush=True)
    facilitators = json.loads((ROOT / "data" / "facilitators.json").read_text(encoding="utf-8"))
    fac_map = {k.lower(): v for k, v in facilitators["address_map"].items()}
    try:
        # "latest" is saved too, so every run of this month resolves the same block windows.
        latest = rpc.single("eth_getBlockByNumber", ["latest", False])
        latest_block, latest_ts = int(latest["number"], 16), int(latest["timestamp"], 16)
        entry = monthly.sample_historical_month(
            rpc, fac_map, latest_block, latest_ts, *target,
            block_time_index=BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts),
            client=rpc,
        )
    except BudgetSpent:
        print(f"[backfill] {key}: not finished, {rpc.sent:,} calls this run, {len(rpc.saved):,} saved. "
              "Nothing published; the next run continues.", flush=True)
        return 0
    except RuntimeError as exc:
        print(f"::warning title=Monthly backfill stopped::{key}: {exc}. Nothing published; "
              "the daily data is not affected.", flush=True)
        return 1
    months[key] = entry
    monthly.save_monthly_history(months, history)
    rpc.path.unlink(missing_ok=True)
    print(f"[backfill] {key}: complete, {entry['total_payments']:,} payments.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
