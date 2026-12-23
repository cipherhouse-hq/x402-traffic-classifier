"""Rolling 30-day Base mainnet x402 settlement indexer & payer classifier.

Uses free, keyless public Base JSON-RPC endpoints (eth_getLogs + batched tx/code/nonce lookups)
and the documented Merit-Systems/x402scan facilitator registry to produce:
  - public/data/dashboard.json
  - public/data/payers.json
"""
from __future__ import annotations

import argparse
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import asdict
import http.client
import json
import os
import random
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.classifier import (
    HEURISTIC_RULES,
    HEURISTIC_VERSION,
    HOUR_SPREAD_FORMULA,
    METHOD_VERSION_NOTE,
    MIN_PAYMENTS_FOR_CLASSIFICATION,
    NEAR_CONSTANT_CADENCE_RULE,
    classify_payer,
    is_near_constant_cadence,
    extract_payer_features,
    hour_spread_threshold,
)
from src import cadence_fleet
from src.funding import KNOWN_FUNDER_TAGS, funding_partial_reason, resolve_operator_test_links
from src.log_parser import (
    BATCH_SETTLEMENT_ADDRESSES,
    TOPIC_AUTHORIZATION_USED,
    USDC_BASE,
    Settlement,
    build_settlement_from_tx,
    deduplicate_settlements,
    is_upto_event,
    parse_settlement_log,
    settlement_log_filter,
)
from src.sellers import (
    DEFAULT_MIN_PAYERS,
    DEFAULT_TOP_LIMIT,
    build_sellers_dataset,
    compute_top_n_payer_shares,
    compute_top_payer_stats,
    overall_payer_concentration,
    resolve_seller_directory,
)

DEFAULT_RPCS = [
    "https://base-rpc.publicnode.com",
    "https://mainnet.base.org",
    "https://base.drpc.org",
    "https://1rpc.io/base",
]
SECONDS_PER_HOUR = 3600
SECONDS_PER_DAY = 86400
DEFAULT_WINDOW_SECONDS = 500  # Equivalent to 250 pre-Denim 2s blocks; adapts automatically at 200ms (5 blocks/s)
FINALIZED_LAG_SECONDS = 180
# publicnode serves eth_getLogs without a token only for recent history: measured 2026-12-12 at
# ~31.1 days (head - ~13.44M blocks); older ranges return HTTP 403 "Archive requests require a
# personal token". 30.5 days leaves ~14h of headroom and still exceeds the 30-day window.
FUNDING_MAX_LOOKBACK_DAYS = 30.5
# v4 (method 2.1.0): windows also hold upto-scheme settlements, so v3 windows are refetched once.
WINDOW_CACHE_VERSION = 4


class RpcClient:
    supports_request_options = True

    def __init__(self, urls: list[str] | None = None, timeout: int = 25):
        self.urls = urls or list(DEFAULT_RPCS)
        self.idx = 0
        self._lock = threading.Lock()
        self._local = threading.local()
        self._parsed_urls = {
            u: self._parse_url(u) for u in self.urls
        }
        self.timeout = timeout
        self.retry_count = 0
        self.error_count = 0
        self.sleep_seconds = 0.0

    @staticmethod
    def _parse_url(url: str) -> tuple[str, str, int, str]:
        parts = urllib.parse.urlsplit(url)
        scheme = parts.scheme or "https"
        host = parts.hostname or ""
        port = parts.port or (443 if scheme == "https" else 80)
        path = parts.path or "/"
        if parts.query:
            path = f"{path}?{parts.query}"
        return scheme, host, port, path

    def _get_conn(self, url: str, timeout: float) -> tuple[http.client.HTTPConnection, str]:
        scheme, host, port, path = self._parsed_urls.get(url) or self._parse_url(url)
        conns = getattr(self._local, "conns", None)
        if conns is None:
            conns = {}
            self._local.conns = conns
        conn = conns.get(url)
        if conn is None:
            cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
            conn = cls(host, port, timeout=timeout)
            conns[url] = conn
        else:
            conn.timeout = timeout
            if conn.sock is not None:
                conn.sock.settimeout(timeout)
        return conn, path

    def _drop_conn(self, url: str) -> None:
        conns = getattr(self._local, "conns", None)
        if conns and url in conns:
            try:
                conns[url].close()
            except Exception:
                pass
            del conns[url]

    def get_stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "retries": self.retry_count,
                "errors": self.error_count,
                "sleep_seconds": round(self.sleep_seconds, 3),
            }

    def _record_sleep(self, sec: float) -> None:
        if sec <= 0:
            return
        time.sleep(sec)
        with self._lock:
            self.sleep_seconds += sec

    def _next_start_idx(self) -> int:
        with self._lock:
            return self.idx

    def _rotate_on_error(self, failed_idx: int) -> None:
        with self._lock:
            if self.idx == failed_idx:
                self.idx = (self.idx + 1) % len(self.urls)

    def _set_healthy_idx(self, ok_idx: int) -> None:
        with self._lock:
            self.idx = ok_idx

    def call(
        self,
        payload: Any,
        retries: int = 10,
        timeout: float | None = None,
        deadline: float | None = None,
        fail_on_archive: bool = False,
    ) -> Any:
        last_err: Exception | None = None
        base_timeout = float(self.timeout if timeout is None else timeout)
        body = json.dumps(payload).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "cipherhouse-x402-classifier/1.0",
            "Connection": "keep-alive",
        }
        start_idx = self._next_start_idx()
        for attempt in range(retries):
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError(f"RPC deadline exceeded: {last_err}")
                req_timeout = min(base_timeout, max(1.0, remaining))
            else:
                req_timeout = base_timeout
            url_idx = (start_idx + attempt) % len(self.urls)
            url = self.urls[url_idx]
            try:
                conn, path = self._get_conn(url, req_timeout)
                conn.request("POST", path, body=body, headers=headers)
                resp = conn.getresponse()
                raw_bytes = resp.read()
                if resp.status >= 400:
                    snippet = raw_bytes[:200].decode("utf-8", "replace")
                    raise RuntimeError(f"HTTP Error {resp.status} from {url}: {snippet}")
                data = json.loads(raw_bytes)
                if isinstance(data, dict) and data.get("error"):
                    raise RuntimeError(f"RPC error from {url}: {data['error']}")
                if isinstance(payload, list):
                    if not isinstance(data, list):
                        raise RuntimeError(f"RPC batch from {url} returned non-list: {type(data).__name__}")
                    err_items = [item for item in data if isinstance(item, dict) and item.get("error")]
                    if err_items:
                        raise RuntimeError(f"RPC batch from {url} had {len(err_items)} item errors: {err_items[0]['error']}")
                self._set_healthy_idx(url_idx)
                return data
            except (http.client.HTTPException, urllib.error.URLError, TimeoutError, OSError, RuntimeError, json.JSONDecodeError) as e:
                self._drop_conn(url)
                last_err = e
                with self._lock:
                    self.error_count += 1
                    if attempt + 1 < retries:
                        self.retry_count += 1
                self._rotate_on_error(url_idx)
                # Fast-fail rotate on 400/unsupported-range/batch errors without long backoff
                err_str = str(e)
                if fail_on_archive and "Archive requests require" in err_str:
                    raise RuntimeError(f"RPC archive limit reached (fail-closed): {e}") from e
                if "HTTP Error 400" in err_str or "HTTP Error 403" in err_str or "-32602" in err_str or "limited to" in err_str:
                    backoff = 0.05
                elif "HTTP Error 429" in err_str:
                    round_num = attempt // max(1, len(self.urls))
                    backoff = min(3.0, 0.5 * (1.5 ** round_num)) + random.uniform(0.0, 0.2)
                else:
                    round_num = attempt // max(1, len(self.urls))
                    backoff = min(2.0, 0.25 * (1.5 ** round_num)) + random.uniform(0.0, 0.15)
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise RuntimeError(f"RPC deadline exceeded: {last_err}")
                    backoff = min(backoff, remaining)
                self._record_sleep(backoff)
        raise RuntimeError(f"All RPC attempts failed: {last_err}")

    def single(
        self,
        method: str,
        params: list[Any],
        timeout: float | None = None,
        deadline: float | None = None,
        fail_on_archive: bool = False,
    ) -> Any:
        res = self.call(
            {"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
            timeout=timeout,
            deadline=deadline,
            fail_on_archive=fail_on_archive,
        )
        return res.get("result")

    def batch(
        self,
        calls: list[tuple[str, list[Any]]],
        chunk_size: int = 40,
        workers: int = 2,
        timeout: float | None = None,
        deadline: float | None = None,
    ) -> list[Any]:
        chunks = [calls[i : i + chunk_size] for i in range(0, len(calls), chunk_size)]
        if not chunks:
            return []

        def run_chunk(chunk: list[tuple[str, list[Any]]]) -> list[Any]:
            payload = [
                {"jsonrpc": "2.0", "id": j, "method": m, "params": p}
                for j, (m, p) in enumerate(chunk)
            ]
            try:
                raw = self.call(payload, timeout=timeout, deadline=deadline)
            except RuntimeError:
                if len(chunk) > 1 and (deadline is None or time.monotonic() < deadline):
                    mid = len(chunk) // 2
                    return run_chunk(chunk[:mid]) + run_chunk(chunk[mid:])
                raise
            time.sleep(0.02)
            by_id = {item["id"]: item.get("result") for item in raw if isinstance(item, dict) and "id" in item}
            return [by_id.get(j) for j in range(len(chunk))]

        if deadline is None:
            results: list[Any] = []
            with ThreadPoolExecutor(max_workers=workers) as ex:
                for chunk_res in ex.map(run_chunk, chunks):
                    results.extend(chunk_res)
            return results

        chunk_results: list[list[Any]] = [[] for _ in chunks]
        hit_deadline = False
        ex = ThreadPoolExecutor(max_workers=workers)
        try:
            future_to_idx: dict[Future[list[Any]], int] = {
                ex.submit(run_chunk, ch): idx for idx, ch in enumerate(chunks)
            }
            pending = set(future_to_idx.keys())
            while pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    hit_deadline = True
                    break
                done, pending = wait(pending, timeout=remaining, return_when=FIRST_COMPLETED)
                if not done:
                    hit_deadline = True
                    break
                for fut in done:
                    idx = future_to_idx[fut]
                    chunk_results[idx] = fut.result()
            if hit_deadline:
                for fut in pending:
                    fut.cancel()
                raise RuntimeError("RPC batch deadline exceeded")
        finally:
            ex.shutdown(wait=not hit_deadline, cancel_futures=hit_deadline)
        results = []
        for cr in chunk_results:
            results.extend(cr)
        return results


class BlockTimeIndex:
    """Block-number <-> Unix-timestamp resolver backed solely by real block headers.

    Works identically at 2 s blocks, 200 ms blocks (Base Denim), or across an upgrade
    boundary without ever assuming a fixed block time.
    """

    def __init__(
        self,
        rpc: Any | None,
        latest_block: int,
        latest_ts: int,
        block_timestamps: dict[int, int] | None = None,
    ):
        self.rpc = rpc
        self.latest_block = int(latest_block)
        self.latest_ts = int(latest_ts)
        self._cache: dict[int, int] = {self.latest_block: self.latest_ts}
        if block_timestamps:
            for bn, ts in block_timestamps.items():
                self._cache[int(bn)] = int(ts)

    def _record(self, bn: int, ts: int) -> None:
        self._cache[int(bn)] = int(ts)

    def get_block_timestamp(self, block_number: int) -> int:
        bn = max(1, min(self.latest_block, int(block_number)))
        if bn in self._cache:
            return self._cache[bn]
        if self.rpc is None:
            raise RuntimeError(f"Block {bn} timestamp not in offline cache and no RPC client provided")
        blk = self.rpc.single("eth_getBlockByNumber", [hex(bn), False])
        if not isinstance(blk, dict) or "timestamp" not in blk:
            raise RuntimeError(f"eth_getBlockByNumber({bn}) returned invalid block header")
        ts = int(blk["timestamp"], 16) if isinstance(blk["timestamp"], str) else int(blk["timestamp"])
        self._record(bn, ts)
        return ts

    def resolve_block_timestamps(self, block_numbers: list[int] | set[int]) -> dict[int, int]:
        missing = sorted({max(1, min(self.latest_block, int(bn))) for bn in block_numbers} - set(self._cache.keys()))
        if missing:
            if self.rpc is None:
                raise RuntimeError(f"Missing {len(missing)} block timestamps in offline mode")
            calls = [("eth_getBlockByNumber", [hex(bn), False]) for bn in missing]
            results = self.rpc.batch(calls, chunk_size=50, workers=2)
            for bn, blk in zip(missing, results):
                if isinstance(blk, dict) and "timestamp" in blk:
                    ts = int(blk["timestamp"], 16) if isinstance(blk["timestamp"], str) else int(blk["timestamp"])
                    self._record(bn, ts)
        return {int(bn): self._cache[max(1, min(self.latest_block, int(bn)))] for bn in block_numbers if max(1, min(self.latest_block, int(bn))) in self._cache}

    def estimate_local_block_time(self, reference_block: int | None = None, span_blocks: int = 1000) -> float:
        """Measure actual seconds per block near reference_block using real block headers."""
        hi_b = max(2, min(self.latest_block, int(reference_block) if reference_block is not None else self.latest_block))
        lo_b = max(1, hi_b - max(10, int(span_blocks)))
        hi_t = self.get_block_timestamp(hi_b)
        lo_t = self.get_block_timestamp(lo_b)
        dt = max(1, hi_t - lo_t)
        db = max(1, hi_b - lo_b)
        return max(0.05, min(60.0, dt / db))

    def _bracket(self, target_ts: int) -> tuple[tuple[int, int], tuple[int, int]]:
        ordered = sorted(self._cache.items())
        lo: tuple[int, int] | None = None
        hi: tuple[int, int] | None = None
        for bn, ts in ordered:
            if ts <= target_ts:
                lo = (bn, ts)
            if ts >= target_ts and hi is None:
                hi = (bn, ts)
        if hi is None:
            hi = (self.latest_block, self.latest_ts)
        if lo is None:
            # Expand backward from earliest known block using measured local block time
            earliest_b, earliest_t = ordered[0]
            rate = self.estimate_local_block_time(earliest_b)
            step_blocks = max(100, int((earliest_t - target_ts) / rate * 1.08))
            cur_b = earliest_b
            cur_t = earliest_t
            while cur_t > target_ts and cur_b > 1:
                next_b = max(1, cur_b - step_blocks)
                next_t = self.get_block_timestamp(next_b)
                if next_t <= target_ts:
                    lo = (next_b, next_t)
                    hi = (cur_b, cur_t)
                    break
                hi = (next_b, next_t)
                # Adjust step using observed rate on this segment
                seg_rate = max(0.05, (cur_t - next_t) / max(1, cur_b - next_b))
                step_blocks = max(step_blocks, int((next_t - target_ts) / seg_rate * 1.15) + 100)
                cur_b, cur_t = next_b, next_t
            if lo is None:
                lo = (1, self.get_block_timestamp(1))
        return lo, hi

    def find_block_at_timestamp(self, target_ts: int, round_up: bool = True, tolerance_sec: int = 5) -> int:
        """Find the Base block number whose header timestamp matches target_ts within tolerance_sec."""
        target = int(target_ts)
        if target >= self.latest_ts:
            return self.latest_block
        (lo_b, lo_t), (hi_b, hi_t) = self._bracket(target)
        if target <= lo_t:
            return lo_b
        if target >= hi_t:
            return hi_b

        for step in range(40):
            if hi_b - lo_b <= 1:
                return hi_b if round_up else lo_b
            if hi_t > lo_t and step % 3 != 2:
                # Secant / linear interpolation hits exact block in 1 call on constant-rate segments
                frac = (target - lo_t) / (hi_t - lo_t)
                mid_b = lo_b + int(round(frac * (hi_b - lo_b)))
                mid_b = max(lo_b + 1, min(hi_b - 1, mid_b))
            else:
                # Periodic bisection guarantees O(log N) convergence across block-time upgrades
                mid_b = (lo_b + hi_b) // 2
            mid_t = self.get_block_timestamp(mid_b)
            if abs(mid_t - target) <= tolerance_sec:
                if round_up and mid_t < target:
                    return min(hi_b, mid_b + 1)
                if not round_up and mid_t > target:
                    return max(lo_b, mid_b - 1)
                return mid_b
            if mid_t < target:
                lo_b, lo_t = mid_b, mid_t
            else:
                hi_b, hi_t = mid_b, mid_t
        return hi_b if round_up else lo_b

    def resolve_time_windows(
        self,
        time_windows: list[tuple[int, int]],
        tolerance_sec: int = 5,
    ) -> list[tuple[int, int, int, int]]:
        """Resolve [(start_ts, end_ts), ...] to [(start_block, end_block, actual_start_ts, actual_end_ts), ...]."""
        if not time_windows:
            return []
        min_ts = min(s for s, _ in time_windows)
        max_ts = max(e for _, e in time_windows)
        # Seed anchors at endpoints and every ~5 days so interpolation is exact even across upgrades
        self.find_block_at_timestamp(min_ts, round_up=True, tolerance_sec=tolerance_sec)
        span = max_ts - min_ts
        if span > 5 * SECONDS_PER_DAY:
            n_anchors = min(8, max(2, span // (5 * SECONDS_PER_DAY)))
            for k in range(1, n_anchors):
                anchor_ts = min_ts + (span * k) // n_anchors
                self.find_block_at_timestamp(anchor_ts, round_up=True, tolerance_sec=tolerance_sec)

        # Interpolate initial block guesses for all window boundaries and verify in one batched RPC call
        ordered_anchors = sorted(self._cache.items())

        def _interp_guess(ts: int) -> int:
            if ts >= self.latest_ts:
                return self.latest_block
            lo_b, lo_t = ordered_anchors[0]
            hi_b, hi_t = ordered_anchors[-1]
            for bn, bt in ordered_anchors:
                if bt <= ts:
                    lo_b, lo_t = bn, bt
                if bt >= ts:
                    hi_b, hi_t = bn, bt
                    break
            if hi_t <= lo_t:
                return lo_b
            frac = (ts - lo_t) / (hi_t - lo_t)
            return max(1, min(self.latest_block, lo_b + int(round(frac * (hi_b - lo_b)))))

        guesses: list[tuple[int, int]] = [(_interp_guess(s_ts), _interp_guess(e_ts)) for s_ts, e_ts in time_windows]
        all_guess_blocks = {b for pair in guesses for b in pair}
        self.resolve_block_timestamps(all_guess_blocks)

        resolved: list[tuple[int, int, int, int]] = []
        for (s_ts, e_ts), (s_b, e_b) in zip(time_windows, guesses):
            actual_s_t = self._cache.get(s_b)
            if actual_s_t is None or abs(actual_s_t - s_ts) > tolerance_sec:
                s_b = self.find_block_at_timestamp(s_ts, round_up=True, tolerance_sec=tolerance_sec)
                actual_s_t = self.get_block_timestamp(s_b)
            actual_e_t = self._cache.get(e_b)
            if actual_e_t is None or abs(actual_e_t - e_ts) > tolerance_sec:
                e_b = self.find_block_at_timestamp(e_ts, round_up=False, tolerance_sec=tolerance_sec)
                actual_e_t = self.get_block_timestamp(e_b)
            if s_b < e_b:
                resolved.append((s_b, e_b, actual_s_t, actual_e_t))
        resolved.sort(key=lambda x: (x[0], x[1]))
        return resolved


def resolve_event_timestamps(
    rpc: Any | None,
    events: list[dict[str, Any]],
    block_time_index: BlockTimeIndex | None = None,
) -> dict[int, int]:
    """Resolve exact Unix timestamps for every event's block_number.

    Prefers `blockTimestamp` directly from `eth_getLogs` when present, and falls back
    to batched `eth_getBlockByNumber` headers for any block lacking `blockTimestamp`.
    Never multiplies block deltas by an assumed block time.
    """
    ts_by_block: dict[int, int] = {}
    missing_blocks: set[int] = set()
    for ev in events:
        bn = int(ev["block_number"])
        log_ts = ev.get("block_timestamp")
        if isinstance(log_ts, int) and log_ts > 0:
            ts_by_block[bn] = log_ts
            if block_time_index is not None:
                block_time_index._record(bn, log_ts)
        elif bn not in ts_by_block:
            missing_blocks.add(bn)
    missing_blocks -= set(ts_by_block.keys())
    if missing_blocks:
        if block_time_index is not None:
            ts_by_block.update(block_time_index.resolve_block_timestamps(missing_blocks))
        elif rpc is not None:
            missing_list = sorted(missing_blocks)
            results = rpc.batch([("eth_getBlockByNumber", [hex(bn), False]) for bn in missing_list], chunk_size=50, workers=2)
            for bn, blk in zip(missing_list, results):
                if isinstance(blk, dict) and "timestamp" in blk:
                    ts_by_block[bn] = int(blk["timestamp"], 16) if isinstance(blk["timestamp"], str) else int(blk["timestamp"])
        else:
            raise RuntimeError(f"Cannot resolve {len(missing_blocks)} missing block timestamps without RPC or BlockTimeIndex")
    return ts_by_block


def build_time_sampling_windows(
    latest_ts: int,
    days: int = 30,
    windows_per_day: int = 2,
    window_seconds: int = DEFAULT_WINDOW_SECONDS,
) -> list[tuple[int, int]]:
    """Generate deterministic UTC-grid-aligned stratified time windows spanning the rolling N-day period.

    Anchoring each day to integer multiples of SECONDS_PER_DAY keeps 29/30 days of window
    coordinates identical across consecutive daily runs so finalized windows are cache-stable
    and sample coverage stays comparable regardless of block time (2 s or 200 ms).
    """
    time_windows: list[tuple[int, int]] = []
    hour_step = max(1, 24 // max(1, windows_per_day))
    latest_day_idx = int(latest_ts) // SECONDS_PER_DAY
    for day_idx in range(latest_day_idx - days + 1, latest_day_idx + 1):
        day_start_ts = day_idx * SECONDS_PER_DAY
        for w in range(windows_per_day):
            # Rotate UTC hour offset per day_idx so all 24 hours are evenly represented and stable across runs
            hour_offset = (day_idx * 3 + w * hour_step) % 24
            start_ts = day_start_ts + hour_offset * SECONDS_PER_HOUR
            if start_ts <= 0 or start_ts >= latest_ts:
                continue
            end_ts = min(int(latest_ts), start_ts + int(window_seconds))
            if start_ts < end_ts:
                time_windows.append((start_ts, end_ts))
    time_windows.sort()
    return time_windows


def build_sampling_windows(
    latest_block: int,
    days: int = 30,
    windows_per_day: int = 2,
    window_seconds: int = DEFAULT_WINDOW_SECONDS,
    block_time_index: BlockTimeIndex | None = None,
    latest_ts: int | None = None,
) -> list[tuple[int, int]]:
    """Build stratified block windows defined in time using real block header timestamps."""
    if block_time_index is None:
        raise ValueError("block_time_index is required to resolve time-defined sampling windows without assuming block time")
    ref_ts = int(latest_ts) if latest_ts is not None else block_time_index.latest_ts
    time_windows = build_time_sampling_windows(
        latest_ts=ref_ts,
        days=days,
        windows_per_day=windows_per_day,
        window_seconds=window_seconds,
    )
    resolved = block_time_index.resolve_time_windows(time_windows)
    return [(s_b, e_b) for s_b, e_b, _, _ in resolved]


def _load_window_cache(cache_path: Path | None) -> dict[str, dict[str, Any]]:
    if not cache_path or not cache_path.exists():
        return {}
    try:
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and raw.get("version") == WINDOW_CACHE_VERSION and isinstance(raw.get("windows"), dict):
            return raw["windows"]
    except (OSError, json.JSONDecodeError):
        pass
    return {}


def _save_window_cache(cache_path: Path | None, windows_cache: dict[str, dict[str, Any]], min_ts: int) -> None:
    if not cache_path:
        return
    pruned: dict[str, dict[str, Any]] = {}
    for key, val in windows_cache.items():
        try:
            _, end_s = key.split("-")
            if int(end_s) >= min_ts:
                pruned[key] = val
        except ValueError:
            continue
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache_path.with_name(f".{cache_path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps({"version": WINDOW_CACHE_VERSION, "windows": pruned}), encoding="utf-8")
    os.replace(tmp, cache_path)


def compute_covered_utc_hours(
    settlements: list[Settlement],
    window_time_bounds: list[tuple[int, int]] | None = None,
) -> int:
    """Count distinct UTC hours actually covered by sampled settlements (or window timestamps if empty)."""
    hours: set[int] = set()
    if settlements:
        for s in settlements:
            hours.add(datetime.fromtimestamp(int(s.timestamp), tz=timezone.utc).hour)
    elif window_time_bounds:
        for start_ts, end_ts in window_time_bounds:
            t = int(start_ts)
            end_t = int(end_ts)
            while t <= end_t:
                hours.add(datetime.fromtimestamp(t, tz=timezone.utc).hour)
                t += SECONDS_PER_HOUR
            hours.add(datetime.fromtimestamp(end_t, tz=timezone.utc).hour)
    return max(1, min(24, len(hours)))


def fetch_window_authorization_logs(rpc: Any, from_b: int, to_b: int) -> list[dict[str, Any]]:
    """Fetch and parse settlement events for [from_b, to_b] in one eth_getLogs call: native Base USDC
    AuthorizationUsed (scheme eip3009) and x402 upto-proxy Settled / SettledWithPermit (scheme upto)."""
    logs = rpc.single("eth_getLogs", [settlement_log_filter(from_b, to_b)]) or []
    out: list[dict[str, Any]] = []
    for log in logs:
        parsed = parse_settlement_log(log)
        if parsed:
            out.append(parsed)
    return out


def compute_funding_scan_start_block(
    block_index: BlockTimeIndex,
    latest_ts: int,
    days: int,
    window_time_bounds: list[tuple[int, int]] | None,
    settlements: list[Settlement],
    min_seller_payers: int = DEFAULT_MIN_PAYERS,
    margin_days: int = 2,
    max_lookback_days: float = FUNDING_MAX_LOOKBACK_DAYS,
) -> tuple[int, int, int]:
    """Compute the funding lookback start block from real block timestamps.

    Anchors at `min(classification_window_start_ts, earliest_scope_payer_ts) - margin_days`,
    hard-capped within `max_lookback_days` of `latest_ts` (publicnode non-archive window), but
    never later than the classification window start, so the window itself is always covered.
    Returns `(scan_from_block, lookback_start_ts, classification_window_start_ts)`.
    """
    window_start_ts = (
        min(int(s_ts) for s_ts, _ in window_time_bounds)
        if window_time_bounds
        else int(latest_ts) - int(days) * SECONDS_PER_DAY
    )
    by_seller_payers: dict[str, set[str]] = defaultdict(set)
    for s in settlements:
        by_seller_payers[s.pay_to.lower()].add(s.payer.lower())
    scope_payers = {
        p
        for ps in by_seller_payers.values()
        if len(ps) >= min_seller_payers
        for p in ps
    }
    scope_timestamps = [
        int(s.timestamp)
        for s in settlements
        if s.payer.lower() in scope_payers and int(s.timestamp) > 0
    ]
    anchor_ts = min([window_start_ts] + scope_timestamps)
    # Cap lookback inside publicnode's non-archive history so eth_getLogs needs no personal token.
    min_allowed_ts = max(0, int(latest_ts) - int(float(max_lookback_days) * SECONDS_PER_DAY))
    lookback_start_ts = max(min_allowed_ts, anchor_ts - int(margin_days) * SECONDS_PER_DAY)
    lookback_start_ts = min(lookback_start_ts, window_start_ts)
    scan_from_block = block_index.find_block_at_timestamp(lookback_start_ts, round_up=True)
    return scan_from_block, lookback_start_ts, window_start_ts


def run_index(
    days: int = 30,
    windows_per_day: int = 2,
    window_seconds: int = DEFAULT_WINDOW_SECONDS,
    out_dir: Path | None = None,
    cache_file: Path | None = None,
    funder_cache_file: Path | None = None,
) -> dict[str, Any]:
    out_dir = out_dir or (ROOT / "public" / "data")
    out_dir.mkdir(parents=True, exist_ok=True)
    if funder_cache_file is None:
        funder_cache_file = (
            cache_file.with_name("funder_cache.json") if cache_file else (ROOT / ".cache" / "funder_cache.json")
        )

    fac_path = ROOT / "data" / "facilitators.json"
    fac_data = json.loads(fac_path.read_text(encoding="utf-8"))
    fac_map: dict[str, str] = {k.lower(): v for k, v in fac_data["address_map"].items()}

    rpc = RpcClient()
    latest_block_obj = rpc.single("eth_getBlockByNumber", ["latest", False])
    latest_block = int(latest_block_obj["number"], 16)
    latest_ts = int(latest_block_obj["timestamp"], 16)
    block_index = BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts)
    local_block_time = block_index.estimate_local_block_time()
    print(
        f"[indexer] Latest Base block: {latest_block} ({datetime.fromtimestamp(latest_ts, tz=timezone.utc).isoformat()}), "
        f"observed block time: {local_block_time:.3f}s/block ({1.0 / local_block_time:.2f} blocks/s)"
    )

    time_windows = build_time_sampling_windows(
        latest_ts=latest_ts,
        days=days,
        windows_per_day=windows_per_day,
        window_seconds=window_seconds,
    )
    window_cache = _load_window_cache(cache_file)

    # Reuse cached block ranges for already-finalized UTC time windows; only resolve uncached windows via RPC
    cached_time_windows: list[tuple[int, int]] = []
    uncached_time_windows: list[tuple[int, int]] = []
    for tw in time_windows:
        tkey = f"{tw[0]}-{tw[1]}"
        entry = window_cache.get(tkey)
        if entry and "start_block" in entry and "end_block" in entry:
            cached_time_windows.append(tw)
        else:
            uncached_time_windows.append(tw)

    resolved_uncached = block_index.resolve_time_windows(uncached_time_windows) if uncached_time_windows else []
    uncached_by_tw: dict[tuple[int, int], tuple[int, int, int, int]] = {
        tw: res for tw, res in zip(uncached_time_windows, resolved_uncached)
    }

    windows: list[tuple[int, int]] = []
    window_time_bounds: list[tuple[int, int]] = []
    cached_windows: list[tuple[int, int]] = []
    uncached_windows: list[tuple[int, int]] = []
    win_tkey_by_win: dict[tuple[int, int], str] = {}
    win_end_ts_by_key: dict[tuple[int, int], int] = {}

    for tw in time_windows:
        tkey = f"{tw[0]}-{tw[1]}"
        if tw in uncached_by_tw:
            s_b, e_b, s_t, e_t = uncached_by_tw[tw]
            win = (s_b, e_b)
            windows.append(win)
            window_time_bounds.append((s_t, e_t))
            uncached_windows.append(win)
            win_tkey_by_win[win] = tkey
            win_end_ts_by_key[win] = e_t
        elif tkey in window_cache and "start_block" in window_cache[tkey]:
            entry = window_cache[tkey]
            win = (int(entry["start_block"]), int(entry["end_block"]))
            windows.append(win)
            window_time_bounds.append((int(entry.get("start_ts", tw[0])), int(entry.get("end_ts", tw[1]))))
            cached_windows.append(win)
            win_tkey_by_win[win] = tkey
            win_end_ts_by_key[win] = int(entry.get("end_ts", tw[1]))

    total_blocks_scanned = sum(e - s + 1 for s, e in windows)
    total_seconds_sampled = sum(max(1, e_t - s_t) for s_t, e_t in window_time_bounds)

    print(
        f"[indexer] Scanning {len(windows)} stratified {window_seconds}s windows "
        f"({total_blocks_scanned:,} blocks, {total_seconds_sampled:,}s) across {days} days "
        f"({len(cached_windows)} cached, {len(uncached_windows)} to fetch)..."
    )

    def fetch_window(win: tuple[int, int]) -> tuple[tuple[int, int], list[dict[str, Any]]]:
        from_b, to_b = win
        return win, fetch_window_authorization_logs(rpc, from_b, to_b)

    fetched_events_by_win: dict[tuple[int, int], list[dict[str, Any]]] = {}
    all_fetched_events: list[dict[str, Any]] = []
    if uncached_windows:
        with ThreadPoolExecutor(max_workers=4) as ex:
            for idx, (win, evs) in enumerate(ex.map(fetch_window, uncached_windows), 1):
                fetched_events_by_win[win] = evs
                all_fetched_events.extend(evs)
                if idx % 15 == 0 or idx == len(uncached_windows):
                    print(
                        f"  windows {idx}/{len(uncached_windows)} -> {len(all_fetched_events):,} settlement logs "
                        f"({sum(1 for e in all_fetched_events if is_upto_event(e)):,} upto)",
                        flush=True,
                    )

    # Fetch unique transactions in batches for uncached windows only
    unique_tx_hashes = list(dict.fromkeys(e["tx_hash"] for e in all_fetched_events))
    tx_by_hash: dict[str, dict[str, Any]] = {}
    if unique_tx_hashes:
        print(f"[indexer] Fetching {len(unique_tx_hashes):,} unique transactions...")
        tx_results = rpc.batch([("eth_getTransactionByHash", [h]) for h in unique_tx_hashes], chunk_size=50, workers=2)
        tx_by_hash = {h: tx for h, tx in zip(unique_tx_hashes, tx_results) if tx}

    # Resolve real block timestamps (log.blockTimestamp first, batched eth_getBlockByNumber fallback)
    ts_by_block = resolve_event_timestamps(rpc, all_fetched_events, block_time_index=block_index)

    # First pass: direct USDC facilitator calls + collect proxy txs that need receipts
    fresh_settlements_by_win: dict[tuple[int, int], list[Settlement]] = defaultdict(list)
    proxy_candidates: list[tuple[tuple[int, int], dict[str, Any], dict[str, Any]]] = []

    for win, evs in fetched_events_by_win.items():
        for ev in evs:
            tx = tx_by_hash.get(ev["tx_hash"])
            if not tx:
                continue
            block_ts = ts_by_block.get(ev["block_number"])
            if block_ts is None:
                continue
            s = build_settlement_from_tx(ev, tx, block_ts, fac_map, receipt=None)
            if s is not None:
                fresh_settlements_by_win[win].append(s)
            else:
                frm = (tx.get("from") or "").lower()
                to = (tx.get("to") or "").lower()
                if (frm in fac_map or to in fac_map) and to != USDC_BASE:
                    proxy_candidates.append((win, ev, tx))

    if proxy_candidates:
        proxy_hashes = list(dict.fromkeys(ev["tx_hash"] for _, ev, _ in proxy_candidates))
        print(f"[indexer] Fetching {len(proxy_hashes):,} receipts for proxy/batch facilitator txs...", flush=True)
        rcpt_results = rpc.batch([("eth_getTransactionReceipt", [h]) for h in proxy_hashes], chunk_size=30, workers=2)
        rcpt_by_hash = {h: r for h, r in zip(proxy_hashes, rcpt_results) if r}
        for win, ev, tx in proxy_candidates:
            rcpt = rcpt_by_hash.get(ev["tx_hash"])
            if not rcpt:
                continue
            block_ts = ts_by_block.get(ev["block_number"])
            if block_ts is None:
                continue
            s = build_settlement_from_tx(ev, tx, block_ts, fac_map, receipt=rcpt)
            if s is not None:
                fresh_settlements_by_win[win].append(s)

    # Update cache with newly fetched finalized windows and combine all settlements
    raw_auth_logs_total = 0
    raw_upto_logs_total = 0
    settlements: list[Settlement] = []

    for win in cached_windows:
        entry = window_cache[win_tkey_by_win[win]]
        raw_auth_logs_total += int(entry.get("raw_logs", 0))
        raw_upto_logs_total += int(entry.get("raw_upto_logs", 0))
        for item in entry.get("settlements", []):
            # Windows cached before batch-settlement contracts were excluded still hold their rows.
            if not BATCH_SETTLEMENT_ADDRESSES & {item["payer"], item["pay_to"]}:
                settlements.append(Settlement(**item))

    for win in uncached_windows:
        evs = fetched_events_by_win.get(win, [])
        win_settlements = deduplicate_settlements(fresh_settlements_by_win.get(win, []))
        n_upto = sum(1 for e in evs if is_upto_event(e))
        raw_auth_logs_total += len(evs) - n_upto
        raw_upto_logs_total += n_upto
        settlements.extend(win_settlements)
        # Only cache finalized windows (at least FINALIZED_LAG_SECONDS behind tip)
        if win_end_ts_by_key.get(win, latest_ts) <= latest_ts - FINALIZED_LAG_SECONDS:
            tkey = win_tkey_by_win[win]
            start_t_s, end_t_s = tkey.split("-")
            window_cache[tkey] = {
                "start_block": win[0],
                "end_block": win[1],
                "start_ts": int(start_t_s),
                "end_ts": int(end_t_s),
                "raw_logs": len(evs) - n_upto,
                "raw_upto_logs": n_upto,
                "settlements": [asdict(s) for s in win_settlements],
            }

    if cache_file and time_windows:
        min_ts = time_windows[0][0]
        _save_window_cache(cache_file, window_cache, min_ts=min_ts)

    settlements = deduplicate_settlements(settlements)
    n_upto_settlements = sum(1 for s in settlements if s.scheme == "upto")
    print(
        f"[indexer] Matched {len(settlements):,} verified x402 facilitator settlements "
        f"({n_upto_settlements:,} upto, {len(settlements) - n_upto_settlements:,} eip3009)."
    )

    # Group settlements by payer
    by_payer: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for s in settlements:
        by_payer[s.payer].append(
            {
                "tx_hash": s.tx_hash,
                "block_number": s.block_number,
                "timestamp": s.timestamp,
                "payer": s.payer,
                "pay_to": s.pay_to,
                "amount_usdc": s.amount_usdc,
                "facilitator": s.facilitator,
                "method": s.method,
                "scheme": s.scheme,
            }
        )

    payer_addrs = sorted(by_payer.keys())
    classifiable_addrs = [a for a in payer_addrs if len(by_payer[a]) >= MIN_PAYMENTS_FOR_CLASSIFICATION]
    print(
        f"[indexer] Enriching {len(classifiable_addrs):,}/{len(payer_addrs):,} classifiable payers "
        f"(>= {MIN_PAYMENTS_FOR_CLASSIFICATION} payments; eth_getCode + eth_getTransactionCount)..."
    )
    code_calls = [("eth_getCode", [a, "latest"]) for a in classifiable_addrs]
    nonce_calls = [("eth_getTransactionCount", [a, "latest"]) for a in classifiable_addrs]
    code_results = rpc.batch(code_calls, chunk_size=20, workers=4) if code_calls else []
    nonce_results = rpc.batch(nonce_calls, chunk_size=20, workers=4) if nonce_calls else []
    code_by_addr = {a: c for a, c in zip(classifiable_addrs, code_results)}
    nonce_by_addr = {a: n for a, n in zip(classifiable_addrs, nonce_results)}
    codes = [code_by_addr.get(a, "0x") for a in payer_addrs]
    nonces = [nonce_by_addr.get(a, "0x0") for a in payer_addrs]

    covered_utc_hours = compute_covered_utc_hours(settlements, window_time_bounds=window_time_bounds)
    spread_thresh = hour_spread_threshold(covered_utc_hours)
    print(
        f"[indexer] Sample covers {covered_utc_hours}/24 distinct UTC hours "
        f"(24/7 hour-spread threshold: >= {spread_thresh} hours with >= 6 payments)."
    )

    # Scope funding scan to cover the full classification window minus 2d margin, capped within 32d
    funding_scan_start, funding_lookback_ts, class_window_start_ts = compute_funding_scan_start_block(
        block_index=block_index,
        latest_ts=latest_ts,
        days=days,
        window_time_bounds=window_time_bounds,
        settlements=settlements,
        min_seller_payers=DEFAULT_MIN_PAYERS,
        margin_days=2,
    )
    print(
        f"[indexer] Funding lookback start: block {funding_scan_start} "
        f"({datetime.fromtimestamp(funding_lookback_ts, tz=timezone.utc).isoformat()}, "
        f"classification start {datetime.fromtimestamp(class_window_start_ts, tz=timezone.utc).isoformat()})."
    )
    funding_max_seconds = float(os.environ.get("FUNDING_MAX_SECONDS", "600"))
    payer_nonces_map = {
        addr.lower(): (int(nonce_hex, 16) if isinstance(nonce_hex, str) and nonce_hex.startswith("0x") else 0)
        for addr, nonce_hex in zip(payer_addrs, nonces)
        if addr in nonce_by_addr
    }
    op_result = resolve_operator_test_links(
        rpc=rpc,
        settlements=settlements,
        fac_map=fac_map,
        scan_from_block=funding_scan_start,
        scan_to_block=latest_block,
        min_seller_payers=DEFAULT_MIN_PAYERS,
        cache_path=funder_cache_file,
        max_seconds=funding_max_seconds,
        payer_nonces=payer_nonces_map,
    )
    partial_reason = funding_partial_reason(op_result, funding_max_seconds)
    if partial_reason and not os.environ.get("ALLOW_PARTIAL_FUNDING"):
        raise RuntimeError(
            f"Operator-test funding trace {partial_reason}; refusing to publish partial operator_test labels."
        )
    op_matches = op_result["matches"]
    funder_confounds = op_result.get("funder_confounds", {})

    classified_list = []
    class_by_payer: dict[str, str] = {}
    for addr, code, nonce_hex in zip(payer_addrs, codes, nonces):
        nonce = int(nonce_hex, 16) if isinstance(nonce_hex, str) else 0
        op_match = op_matches.get(addr)
        op_reason = op_match.reason if op_match else None
        feats = extract_payer_features(
            addr,
            by_payer[addr],
            wallet_code=code,
            non_x402_tx_count=nonce,
            operator_test_reason=op_reason,
        )
        cp = classify_payer(feats, covered_utc_hours=covered_utc_hours, operator_test_reason=op_reason)
        d = cp.to_dict()
        # Annotation only: a common facilitator/exchange/custodial funder never sets the class.
        d["funder_confound"] = funder_confounds.get(addr)
        classified_list.append(d)
        class_by_payer[addr] = d["class"]

    # Monthly bars keep the pre-preview classes so every month uses one method; the preview flag is
    # recorded in dashboard meta "rules" and the chart marks the difference instead of showing a trend.
    monthly_class_by_payer = dict(class_by_payer)
    fleet_rule_on = cadence_fleet.flag_enabled()
    if fleet_rule_on:
        # CADENCE_FLEET_RULE=1 (set by the production daily refresh): full-chain pair cadence +
        # same-funder fleet rule. Off by default; when off this block never runs and the output is unchanged.
        conf_kinds = {v["funder"]: v["kind"] for v in funder_confounds.values() if v}
        classified_list = cadence_fleet.run_preview(
            rpc=rpc,
            classified=classified_list,
            settlements=[x for xs in by_payer.values() for x in xs],
            payer_funders=op_result.get("incoming", {}),
            funder_kinds=conf_kinds,
            blocked_funders=set(fac_map) | set(KNOWN_FUNDER_TAGS),
            latest_block=latest_block,
            blocks_per_sec=1.0 / local_block_time,
        )
        class_by_payer = {p["address"]: p["class"] for p in classified_list}

    classified_list.sort(key=lambda x: (-x["payments"], -x["usdc_volume"], x["address"]))
    hour_spread_fired_payers = sum(
        1 for p in classified_list if any(r.startswith("24/7 operation") for r in p["reasons"])
    )
    dependent_call_fired_payers = sum(
        1 for p in classified_list if any(r.startswith("Dependent-call proxy") for r in p["reasons"])
    )
    near_constant_cadence_payers = sum(1 for p in classified_list if is_near_constant_cadence(p))
    funder_confound_payers = sum(1 for p in classified_list if p.get("funder_confound"))

    # Aggregate class totals
    all_classes = ("operator_test", "human", "agent", "script", "insufficient_data")
    behavioral_classes = ("operator_test", "human", "agent", "script")
    class_totals: dict[str, dict[str, Any]] = {
        c: {"payers": 0, "payments": 0, "usdc_volume": 0.0, "confidence_sum": 0.0}
        for c in all_classes
    }
    for p in classified_list:
        c = p["class"]
        class_totals[c]["payers"] += 1
        class_totals[c]["payments"] += p["payments"]
        class_totals[c]["usdc_volume"] += p["usdc_volume"]
        class_totals[c]["confidence_sum"] += p["confidence"]

    total_payers = len(classified_list)
    total_payments = sum(x["payments"] for x in classified_list)
    total_volume = round(sum(x["usdc_volume"] for x in classified_list), 6)

    classified_payers = sum(class_totals[c]["payers"] for c in behavioral_classes)
    classified_payments = sum(class_totals[c]["payments"] for c in behavioral_classes)
    classified_volume = round(sum(class_totals[c]["usdc_volume"] for c in behavioral_classes), 6)

    classes_summary = {}
    for c in behavioral_classes:
        st = class_totals[c]
        classes_summary[c] = {
            "payers": st["payers"],
            "payers_share": round(st["payers"] / classified_payers, 4) if classified_payers else 0.0,
            "payments": st["payments"],
            "payments_share": round(st["payments"] / classified_payments, 4) if classified_payments else 0.0,
            "usdc_volume": round(st["usdc_volume"], 4),
            "volume_share": round(st["usdc_volume"] / classified_volume, 4) if classified_volume else 0.0,
            "avg_confidence": round(st["confidence_sum"] / st["payers"], 2) if st["payers"] else 0.0,
        }

    insuff = class_totals["insufficient_data"]
    classes_summary["insufficient_data"] = {
        "payers": insuff["payers"],
        "payers_share": round(insuff["payers"] / total_payers, 4) if total_payers else 0.0,
        "payments": insuff["payments"],
        "payments_share": round(insuff["payments"] / total_payments, 4) if total_payments else 0.0,
        "usdc_volume": round(insuff["usdc_volume"], 4),
        "volume_share": round(insuff["usdc_volume"] / total_volume, 4) if total_volume else 0.0,
        "avg_confidence": 0.0,
    }

    # Daily trend across rolling window
    daily_map: dict[str, dict[str, Any]] = {}
    end_dt = datetime.fromtimestamp(latest_ts, tz=timezone.utc).date()
    for offset in range(days - 1, -1, -1):
        day_str = (end_dt - timedelta(days=offset)).isoformat()
        daily_map[day_str] = {
            "date": day_str,
            "operator_test_payments": 0,
            "human_payments": 0,
            "agent_payments": 0,
            "script_payments": 0,
            "insufficient_data_payments": 0,
            "operator_test_volume": 0.0,
            "human_volume": 0.0,
            "agent_volume": 0.0,
            "script_volume": 0.0,
            "insufficient_data_volume": 0.0,
            "total_payments": 0,
            "total_volume": 0.0,
        }

    fac_stats: dict[str, dict[str, Any]] = {}
    pay_to_stats: dict[str, dict[str, Any]] = {}

    for s in settlements:
        cls = class_by_payer.get(s.payer, "insufficient_data")
        day_str = datetime.fromtimestamp(s.timestamp, tz=timezone.utc).date().isoformat()
        if day_str in daily_map:
            row = daily_map[day_str]
            row[f"{cls}_payments"] += 1
            row[f"{cls}_volume"] = round(row[f"{cls}_volume"] + s.amount_usdc, 4)
            row["total_payments"] += 1
            row["total_volume"] = round(row["total_volume"] + s.amount_usdc, 4)

        fs = fac_stats.setdefault(
            s.facilitator,
            {
                "name": s.facilitator,
                "payments": 0,
                "usdc_volume": 0.0,
                "payers": set(),
                "payer_settlements": defaultdict(int),
                "operator_test": 0,
                "human": 0,
                "agent": 0,
                "script": 0,
                "insufficient_data": 0,
            },
        )
        fs["payments"] += 1
        fs["usdc_volume"] += s.amount_usdc
        fs["payers"].add(s.payer)
        fs[cls] += 1

        pt = pay_to_stats.setdefault(
            s.pay_to,
            {
                "pay_to": s.pay_to,
                "payments": 0,
                "usdc_volume": 0.0,
                "payers": set(),
                "payer_settlements": defaultdict(int),
                "operator_test": 0,
                "human": 0,
                "agent": 0,
                "script": 0,
                "insufficient_data": 0,
                "facilitators": set(),
            },
        )
        pt["payments"] += 1
        pt["usdc_volume"] += s.amount_usdc
        pt["payers"].add(s.payer)
        pt["payer_settlements"][s.payer] += 1
        pt[cls] += 1
        pt["facilitators"].add(s.facilitator)

    facilitators_out = []
    for fs in sorted(fac_stats.values(), key=lambda x: (-x["payments"], -x["usdc_volume"])):
        facilitators_out.append(
            {
                "name": fs["name"],
                "payments": fs["payments"],
                "usdc_volume": round(fs["usdc_volume"], 4),
                "unique_payers": len(fs["payers"]),
                "operator_test": fs["operator_test"],
                "human": fs["human"],
                "agent": fs["agent"],
                "script": fs["script"],
                "insufficient_data": fs["insufficient_data"],
            }
        )

    top_pay_to = []
    for pt in sorted(pay_to_stats.values(), key=lambda x: (-x["payments"], -x["usdc_volume"]))[:20]:
        dom = max(all_classes, key=lambda c: pt[c])
        top_payer, top_payer_settlements, top_payer_share = compute_top_payer_stats(
            pt["payer_settlements"], pt["payments"]
        )
        top_pay_to.append(
            {
                "pay_to": pt["pay_to"],
                "payments": pt["payments"],
                "usdc_volume": round(pt["usdc_volume"], 4),
                "unique_payers": len(pt["payers"]),
                "top_payer": top_payer,
                "top_payer_settlements": top_payer_settlements,
                "top_payer_share": top_payer_share,
                **compute_top_n_payer_shares(pt["payer_settlements"], pt["payments"]),
                "dominant_class": dom,
                "operator_test": pt["operator_test"],
                "human": pt["human"],
                "agent": pt["agent"],
                "script": pt["script"],
                "insufficient_data": pt["insufficient_data"],
                "facilitators": sorted(pt["facilitators"]),
            }
        )

    # Balanced sample payers (up to 25 per class, sorted by activity)
    sample_payers = []
    for c in ("operator_test", "script", "agent", "human", "insufficient_data"):
        sample_payers.extend([p for p in classified_list if p["class"] == c][:25])
    sample_payers.sort(key=lambda x: (-x["payments"], -x["usdc_volume"]))

    window_start_date = (end_dt - timedelta(days=days - 1)).isoformat()
    window_end_date = end_dt.isoformat()

    from src.monthly import DEFAULT_HISTORY_PATH, update_monthly_history

    monthly_trend = update_monthly_history(
        rpc=rpc,
        fac_map=fac_map,
        latest_block=latest_block,
        latest_ts=latest_ts,
        rolling_settlements=settlements,
        rolling_class_by_payer=monthly_class_by_payer,
        rolling_windows=windows,
        rolling_window_time_bounds=window_time_bounds,
        block_time_index=block_index,
        history_path=DEFAULT_HISTORY_PATH,
        funder_cache_path=funder_cache_file,
        allow_backfill=True,
    )

    avg_window_blocks = round(total_blocks_scanned / len(windows)) if windows else 0
    rolling_start_ts = int(datetime.fromisoformat(f"{window_start_date}T00:00:00+00:00").timestamp())
    rolling_start_block = block_index.find_block_at_timestamp(rolling_start_ts, round_up=True, tolerance_sec=1)
    rolling_total_blocks = max(1, int(latest_block) - int(rolling_start_block) + 1)
    rolling_coverage_pct = round((total_blocks_scanned / rolling_total_blocks) * 100.0, 2)
    dashboard = {
        "meta": {
            "brand": "CipherHouse",
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "network": "Base Mainnet",
            "chain_id": 8453,
            "usdc_contract": USDC_BASE,
            "latest_block": latest_block,
            "observed_block_time_sec": round(local_block_time, 3),
            "timestamp_source": "block_header",
            "window_days": days,
            "start_date": window_start_date,
            "end_date": window_end_date,
            "windows_sampled": len(windows),
            "window_seconds": window_seconds,
            "window_blocks": avg_window_blocks,
            "total_seconds_sampled": total_seconds_sampled,
            "total_blocks_scanned": total_blocks_scanned,
            "window_start_block": int(rolling_start_block),
            "window_total_blocks": int(rolling_total_blocks),
            "coverage_pct": rolling_coverage_pct,
            "sample_covered_utc_hours": covered_utc_hours,
            "hour_spread_threshold": spread_thresh,
            "hour_spread_formula": HOUR_SPREAD_FORMULA,
            "hour_spread_fired_payers": hour_spread_fired_payers,
            "dependent_call_fired_payers": dependent_call_fired_payers,
            "near_constant_cadence_payers": near_constant_cadence_payers,
            "near_constant_cadence_rule": NEAR_CONSTANT_CADENCE_RULE,
            "funder_confound_payers": funder_confound_payers,
            "operator_test_scope": (
                f"Qualifying sellers with >= {DEFAULT_MIN_PAYERS} distinct payers "
                f"({op_result['scope_sellers']} sellers, {op_result['scope_payers']} payers checked)"
            ),
            "min_payments_for_classification": MIN_PAYMENTS_FOR_CLASSIFICATION,
            "raw_auth_logs_scanned": raw_auth_logs_total,
            "raw_upto_logs_scanned": raw_upto_logs_total,
            "settlement_schemes": ["eip3009", "upto"],
            "upto_settlements": n_upto_settlements,
            "facilitator_registry_count": fac_data["facilitator_count"],
            "facilitator_address_count": fac_data["address_count"],
            "facilitator_source": "Merit-Systems/x402scan (public GitHub registry)",
            "heuristic_version": HEURISTIC_VERSION,
            "method_version_note": METHOD_VERSION_NOTE,
            **({"rules": ["fleet_rule"]} if fleet_rule_on else {}),
            "disclaimer": (
                "Behavioral heuristic classification derived solely from public Base onchain data. "
                "Operator-test funding traces are checked first for qualifying sellers (>= 5 payers). "
                "Remaining payers with <= 2 sampled payments are labeled insufficient_data and excluded from "
                "classified shares. Labels estimate wallet operating patterns and do NOT identify real-world entities."
            ),
        },
        "totals": {
            "unique_payers": total_payers,
            "total_payments": total_payments,
            "total_usdc_volume": round(total_volume, 4),
            "classified_payers": classified_payers,
            "classified_payments": classified_payments,
            "classified_usdc_volume": round(classified_volume, 4),
            "classes": classes_summary,
            "payer_concentration": overall_payer_concentration(settlements),
        },
        "daily_trend": list(daily_map.values()),
        "monthly_trend": monthly_trend,
        "facilitators": facilitators_out,
        "top_pay_to": top_pay_to,
        "sample_payers": sample_payers,
        "heuristics": HEURISTIC_RULES,
    }

    payers_dataset = {
        "meta": {
            "brand": "CipherHouse",
            "generated_at": dashboard["meta"]["generated_at"],
            "network": "Base Mainnet",
            "window_days": days,
            "start_date": window_start_date,
            "end_date": window_end_date,
            "sample_covered_utc_hours": covered_utc_hours,
            "hour_spread_threshold": spread_thresh,
            "hour_spread_formula": HOUR_SPREAD_FORMULA,
            "min_payments_for_classification": MIN_PAYMENTS_FOR_CLASSIFICATION,
            "heuristic_version": HEURISTIC_VERSION,
            "count": len(classified_list),
            "disclaimer": dashboard["meta"]["disclaimer"],
        },
        "payers": classified_list,
    }

    qualifying_pay_tos = [
        pt_addr for pt_addr, pt in pay_to_stats.items() if len(pt["payers"]) >= DEFAULT_MIN_PAYERS
    ]
    seller_directory = resolve_seller_directory(
        qualifying_pay_tos,
        local_directory_path=ROOT / "data" / "sellers_directory.json",
        enable_remote=True,
    )
    window_start_ts = min(s_t for s_t, _ in window_time_bounds) if window_time_bounds else None
    window_end_ts = max(e_t for _, e_t in window_time_bounds) if window_time_bounds else None
    sellers_dataset = build_sellers_dataset(
        settlements=settlements,
        class_by_payer=class_by_payer,
        meta_base=dashboard["meta"],
        directory=seller_directory,
        min_payers=DEFAULT_MIN_PAYERS,
        limit=DEFAULT_TOP_LIMIT,
        window_start_ts=window_start_ts,
        window_end_ts=window_end_ts,
    )

    from src.seller_reports import build_reports

    reports = build_reports(
        sellers_dataset, settlements, class_by_payer, op_result.get("incoming", {}),
        op_matches, op_result.get("exchange_candidates", set()),
    )
    (out_dir / "seller_reports.json").write_text(json.dumps(reports) + "\n", encoding="utf-8")
    (out_dir / "dashboard.json").write_text(json.dumps(dashboard, indent=2) + "\n", encoding="utf-8")
    (out_dir / "payers.json").write_text(json.dumps(payers_dataset, indent=2) + "\n", encoding="utf-8")
    (out_dir / "sellers.json").write_text(json.dumps(sellers_dataset, indent=2) + "\n", encoding="utf-8")

    from src.weekly import build_weekly_source_from_index

    weekly_source = build_weekly_source_from_index(
        settlements=settlements,
        windows=windows,
        window_time_bounds=window_time_bounds,
        class_by_payer=class_by_payer,
        seller_directory=seller_directory,
        meta=dashboard["meta"],
        block_time_index=block_index,
    )
    (out_dir / "weekly_source.json").write_text(json.dumps(weekly_source, indent=2) + "\n", encoding="utf-8")

    print(
        f"[indexer] Wrote dashboard.json, payers.json, sellers.json & weekly_source.json "
        f"({total_payers} payers, {total_payments} payments, ${total_volume:,.4f} USDC, "
        f"{len(sellers_dataset['sellers'])} ranked sellers >= {DEFAULT_MIN_PAYERS} payers)"
    )
    return dashboard


def main() -> None:
    parser = argparse.ArgumentParser(description="Index Base mainnet x402 settlements and classify payers.")
    parser.add_argument("--days", type=int, default=30, help="Rolling window in days (default: 30)")
    parser.add_argument("--windows-per-day", type=int, default=2, help="Stratified windows per day (default: 2)")
    parser.add_argument(
        "--window-seconds",
        type=int,
        default=DEFAULT_WINDOW_SECONDS,
        help=f"Duration in seconds per stratified window (default: {DEFAULT_WINDOW_SECONDS})",
    )
    parser.add_argument("--out-dir", type=str, default="", help="Optional output directory (default: public/data)")
    parser.add_argument("--cache-file", type=str, default="", help="Optional incremental window cache JSON file")
    args = parser.parse_args()
    out_dir = Path(args.out_dir) if args.out_dir else None
    cache_file = Path(args.cache_file) if args.cache_file else None
    run_index(
        days=args.days,
        windows_per_day=args.windows_per_day,
        window_seconds=args.window_seconds,
        out_dir=out_dir,
        cache_file=cache_file,
    )


if __name__ == "__main__":
    main()
