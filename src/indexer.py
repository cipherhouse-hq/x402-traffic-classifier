"""Rolling 30-day Base mainnet x402 settlement indexer & payer classifier.

Uses free, keyless public Base JSON-RPC endpoints (eth_getLogs + batched tx/code/nonce lookups)
and the documented Merit-Systems/x402scan facilitator registry to produce:
  - public/data/dashboard.json
  - public/data/payers.json
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
import json
import os
import random
import sys
import threading
import time
import urllib.error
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
    classify_payer,
    extract_payer_features,
    hour_spread_threshold,
)
from src.funding import resolve_operator_test_links
from src.log_parser import (
    TOPIC_AUTHORIZATION_USED,
    USDC_BASE,
    Settlement,
    build_settlement_from_tx,
    deduplicate_settlements,
    parse_authorization_used_log,
)
from src.sellers import (
    DEFAULT_MIN_PAYERS,
    DEFAULT_TOP_LIMIT,
    build_sellers_dataset,
    resolve_seller_directory,
)

DEFAULT_RPCS = [
    "https://base-rpc.publicnode.com",
    "https://mainnet.base.org",
    "https://base.drpc.org",
    "https://1rpc.io/base",
]
BLOCKS_PER_HOUR = 1800  # Base OP-Stack 2s block time
BLOCKS_PER_DAY = 43200


class RpcClient:
    def __init__(self, urls: list[str] | None = None, timeout: int = 25):
        self.urls = urls or list(DEFAULT_RPCS)
        self.idx = 0
        self._lock = threading.Lock()
        self.timeout = timeout

    def _next_start_idx(self) -> int:
        with self._lock:
            return self.idx

    def _rotate_on_error(self, failed_idx: int) -> None:
        with self._lock:
            if self.idx == failed_idx:
                self.idx = (self.idx + 1) % len(self.urls)

    def call(self, payload: Any, retries: int = 10) -> Any:
        last_err: Exception | None = None
        start_idx = self._next_start_idx()
        for attempt in range(retries):
            url_idx = (start_idx + attempt) % len(self.urls)
            url = self.urls[url_idx]
            try:
                req = urllib.request.Request(
                    url,
                    data=json.dumps(payload).encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "User-Agent": "cipherhouse-x402-classifier/1.0",
                    },
                )
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    data = json.load(resp)
                if isinstance(data, dict) and data.get("error"):
                    raise RuntimeError(f"RPC error from {url}: {data['error']}")
                if isinstance(payload, list):
                    if not isinstance(data, list):
                        raise RuntimeError(f"RPC batch from {url} returned non-list: {type(data).__name__}")
                    err_items = [item for item in data if isinstance(item, dict) and item.get("error")]
                    if err_items:
                        raise RuntimeError(f"RPC batch from {url} had {len(err_items)} item errors: {err_items[0]['error']}")
                return data
            except (urllib.error.URLError, TimeoutError, OSError, RuntimeError, json.JSONDecodeError) as e:
                last_err = e
                self._rotate_on_error(url_idx)
                backoff = min(15.0, 0.7 * (1.6 ** attempt)) + random.uniform(0.0, 0.4)
                time.sleep(backoff)
        raise RuntimeError(f"All RPC attempts failed: {last_err}")

    def single(self, method: str, params: list[Any]) -> Any:
        res = self.call({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        return res.get("result")

    def batch(self, calls: list[tuple[str, list[Any]]], chunk_size: int = 40, workers: int = 2) -> list[Any]:
        chunks = [calls[i : i + chunk_size] for i in range(0, len(calls), chunk_size)]
        if not chunks:
            return []

        def run_chunk(chunk: list[tuple[str, list[Any]]]) -> list[Any]:
            payload = [
                {"jsonrpc": "2.0", "id": j, "method": m, "params": p}
                for j, (m, p) in enumerate(chunk)
            ]
            try:
                raw = self.call(payload)
            except RuntimeError:
                if len(chunk) > 5:
                    mid = len(chunk) // 2
                    return run_chunk(chunk[:mid]) + run_chunk(chunk[mid:])
                raise
            time.sleep(0.15)
            by_id = {item["id"]: item.get("result") for item in raw if isinstance(item, dict) and "id" in item}
            return [by_id.get(j) for j in range(len(chunk))]

        results: list[Any] = []
        with ThreadPoolExecutor(max_workers=workers) as ex:
            for chunk_res in ex.map(run_chunk, chunks):
                results.extend(chunk_res)
        return results


def build_sampling_windows(
    latest_block: int,
    days: int = 30,
    windows_per_day: int = 3,
    window_blocks: int = 350,
) -> list[tuple[int, int]]:
    """Generate deterministic grid-aligned stratified block windows spanning the rolling N-day period.

    Anchoring each day to integer multiples of BLOCKS_PER_DAY keeps 29/30 days of window coordinates
    identical across consecutive daily runs so finalized windows can be served from cache.
    """
    windows: list[tuple[int, int]] = []
    hour_step = max(1, 24 // windows_per_day)
    latest_day_idx = latest_block // BLOCKS_PER_DAY
    for day_idx in range(latest_day_idx - days + 1, latest_day_idx + 1):
        day_start = day_idx * BLOCKS_PER_DAY
        for w in range(windows_per_day):
            # Rotate UTC hour offset per day_idx so all 24 hours are evenly represented and stable across runs
            hour_offset = (day_idx * 3 + w * hour_step) % 24
            start_b = day_start + hour_offset * BLOCKS_PER_HOUR
            if start_b <= 0 or start_b >= latest_block:
                continue
            end_b = min(latest_block, start_b + window_blocks - 1)
            if start_b < end_b:
                windows.append((start_b, end_b))
    windows.sort()
    return windows


def _load_window_cache(cache_path: Path | None) -> dict[str, dict[str, Any]]:
    if not cache_path or not cache_path.exists():
        return {}
    try:
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and raw.get("version") == 1 and isinstance(raw.get("windows"), dict):
            return raw["windows"]
    except (OSError, json.JSONDecodeError):
        pass
    return {}


def _save_window_cache(cache_path: Path | None, windows_cache: dict[str, dict[str, Any]], min_block: int) -> None:
    if not cache_path:
        return
    pruned: dict[str, dict[str, Any]] = {}
    for key, val in windows_cache.items():
        try:
            _, end_s = key.split("-")
            if int(end_s) >= min_block:
                pruned[key] = val
        except ValueError:
            continue
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache_path.with_name(f".{cache_path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps({"version": 1, "windows": pruned}), encoding="utf-8")
    os.replace(tmp, cache_path)


def compute_covered_utc_hours(
    settlements: list[Settlement],
    windows: list[tuple[int, int]],
    latest_block: int,
    latest_ts: int,
) -> int:
    """Count distinct UTC hours actually covered by the sampled settlements (or windows if empty)."""
    hours: set[int] = set()
    if settlements:
        for s in settlements:
            hours.add(datetime.fromtimestamp(int(s.timestamp), tz=timezone.utc).hour)
    else:
        for start_b, end_b in windows:
            start_ts = latest_ts - max(0, latest_block - start_b) * 2
            end_ts = latest_ts - max(0, latest_block - end_b) * 2
            t = start_ts
            while t <= end_ts:
                hours.add(datetime.fromtimestamp(t, tz=timezone.utc).hour)
                t += 3600
            hours.add(datetime.fromtimestamp(end_ts, tz=timezone.utc).hour)
    return max(1, min(24, len(hours)))


def run_index(
    days: int = 30,
    windows_per_day: int = 3,
    window_blocks: int = 350,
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
    print(f"[indexer] Latest Base block: {latest_block} ({datetime.fromtimestamp(latest_ts, tz=timezone.utc).isoformat()})")

    windows = build_sampling_windows(latest_block, days=days, windows_per_day=windows_per_day, window_blocks=window_blocks)
    total_blocks_scanned = sum(e - s + 1 for s, e in windows)

    window_cache = _load_window_cache(cache_file)
    cached_windows: list[tuple[int, int]] = []
    uncached_windows: list[tuple[int, int]] = []
    for win in windows:
        key = f"{win[0]}-{win[1]}"
        if key in window_cache:
            cached_windows.append(win)
        else:
            uncached_windows.append(win)

    print(
        f"[indexer] Scanning {len(windows)} stratified windows ({total_blocks_scanned:,} blocks) across {days} days "
        f"({len(cached_windows)} cached, {len(uncached_windows)} to fetch)..."
    )

    def fetch_window(win: tuple[int, int]) -> tuple[tuple[int, int], list[dict[str, Any]]]:
        from_b, to_b = win
        logs = rpc.single(
            "eth_getLogs",
            [
                {
                    "address": USDC_BASE,
                    "topics": [TOPIC_AUTHORIZATION_USED],
                    "fromBlock": hex(from_b),
                    "toBlock": hex(to_b),
                }
            ],
        ) or []
        out = []
        for log in logs:
            parsed = parse_authorization_used_log(log)
            if parsed:
                out.append(parsed)
        return win, out

    fetched_events_by_win: dict[tuple[int, int], list[dict[str, Any]]] = {}
    all_fetched_events: list[dict[str, Any]] = []
    if uncached_windows:
        with ThreadPoolExecutor(max_workers=4) as ex:
            for idx, (win, evs) in enumerate(ex.map(fetch_window, uncached_windows), 1):
                fetched_events_by_win[win] = evs
                all_fetched_events.extend(evs)
                if idx % 15 == 0 or idx == len(uncached_windows):
                    print(
                        f"  windows {idx}/{len(uncached_windows)} -> {len(all_fetched_events):,} EIP-3009 AuthorizationUsed logs",
                        flush=True,
                    )

    # Fetch unique transactions in batches for uncached windows only
    unique_tx_hashes = list(dict.fromkeys(e["tx_hash"] for e in all_fetched_events))
    tx_by_hash: dict[str, dict[str, Any]] = {}
    if unique_tx_hashes:
        print(f"[indexer] Fetching {len(unique_tx_hashes):,} unique transactions...")
        tx_results = rpc.batch([("eth_getTransactionByHash", [h]) for h in unique_tx_hashes], chunk_size=50)
        tx_by_hash = {h: tx for h, tx in zip(unique_tx_hashes, tx_results) if tx}

    # First pass: direct USDC facilitator calls + collect proxy txs that need receipts
    fresh_settlements_by_win: dict[tuple[int, int], list[Settlement]] = defaultdict(list)
    proxy_candidates: list[tuple[tuple[int, int], dict[str, Any], dict[str, Any]]] = []

    for win, evs in fetched_events_by_win.items():
        for ev in evs:
            tx = tx_by_hash.get(ev["tx_hash"])
            if not tx:
                continue
            est_ts = latest_ts - max(0, latest_block - ev["block_number"]) * 2
            s = build_settlement_from_tx(ev, tx, est_ts, fac_map, receipt=None)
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
        rcpt_results = rpc.batch([("eth_getTransactionReceipt", [h]) for h in proxy_hashes], chunk_size=25, workers=2)
        rcpt_by_hash = {h: r for h, r in zip(proxy_hashes, rcpt_results) if r}
        for win, ev, tx in proxy_candidates:
            rcpt = rcpt_by_hash.get(ev["tx_hash"])
            if not rcpt:
                continue
            est_ts = latest_ts - max(0, latest_block - ev["block_number"]) * 2
            s = build_settlement_from_tx(ev, tx, est_ts, fac_map, receipt=rcpt)
            if s is not None:
                fresh_settlements_by_win[win].append(s)

    # Update cache with newly fetched finalized windows and combine all settlements
    raw_auth_logs_total = 0
    settlements: list[Settlement] = []

    for win in cached_windows:
        entry = window_cache[f"{win[0]}-{win[1]}"]
        raw_auth_logs_total += int(entry.get("raw_logs", 0))
        for item in entry.get("settlements", []):
            settlements.append(Settlement(**item))

    for win in uncached_windows:
        evs = fetched_events_by_win.get(win, [])
        win_settlements = deduplicate_settlements(fresh_settlements_by_win.get(win, []))
        raw_auth_logs_total += len(evs)
        settlements.extend(win_settlements)
        # Only cache finalized windows (at least 100 blocks behind tip)
        if win[1] <= latest_block - 100:
            window_cache[f"{win[0]}-{win[1]}"] = {
                "raw_logs": len(evs),
                "settlements": [asdict(s) for s in win_settlements],
            }

    if cache_file and windows:
        min_block = windows[0][0]
        _save_window_cache(cache_file, window_cache, min_block=min_block)

    settlements = deduplicate_settlements(settlements)
    print(f"[indexer] Matched {len(settlements):,} verified x402 facilitator settlements.")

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
            }
        )

    payer_addrs = sorted(by_payer.keys())
    print(f"[indexer] Enriching {len(payer_addrs):,} unique payers (eth_getCode + eth_getTransactionCount)...")
    code_calls = [("eth_getCode", [a, "latest"]) for a in payer_addrs]
    nonce_calls = [("eth_getTransactionCount", [a, "latest"]) for a in payer_addrs]
    codes = rpc.batch(code_calls, chunk_size=50)
    nonces = rpc.batch(nonce_calls, chunk_size=50)

    covered_utc_hours = compute_covered_utc_hours(settlements, windows, latest_block, latest_ts)
    spread_thresh = hour_spread_threshold(covered_utc_hours)
    print(
        f"[indexer] Sample covers {covered_utc_hours}/24 distinct UTC hours "
        f"(24/7 hour-spread threshold: >= {spread_thresh} hours with >= 6 payments)."
    )

    funding_scan_start = max(1, (windows[0][0] if windows else latest_block) - 7 * BLOCKS_PER_DAY)
    op_result = resolve_operator_test_links(
        rpc=rpc,
        settlements=settlements,
        fac_map=fac_map,
        scan_from_block=funding_scan_start,
        scan_to_block=latest_block,
        min_seller_payers=DEFAULT_MIN_PAYERS,
        cache_path=funder_cache_file,
    )
    op_matches = op_result["matches"]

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
        classified_list.append(d)
        class_by_payer[addr] = d["class"]

    classified_list.sort(key=lambda x: (-x["payments"], -x["usdc_volume"], x["address"]))
    hour_spread_fired_payers = sum(
        1 for p in classified_list if any(r.startswith("24/7 operation") for r in p["reasons"])
    )
    dependent_call_fired_payers = sum(
        1 for p in classified_list if any(r.startswith("Dependent-call proxy") for r in p["reasons"])
    )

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
        top_pay_to.append(
            {
                "pay_to": pt["pay_to"],
                "payments": pt["payments"],
                "usdc_volume": round(pt["usdc_volume"], 4),
                "unique_payers": len(pt["payers"]),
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
        rolling_class_by_payer=class_by_payer,
        rolling_windows=windows,
        history_path=DEFAULT_HISTORY_PATH,
        funder_cache_path=funder_cache_file,
        allow_backfill=True,
    )

    dashboard = {
        "meta": {
            "brand": "CipherHouse",
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "network": "Base Mainnet",
            "chain_id": 8453,
            "usdc_contract": USDC_BASE,
            "latest_block": latest_block,
            "window_days": days,
            "start_date": window_start_date,
            "end_date": window_end_date,
            "windows_sampled": len(windows),
            "window_blocks": window_blocks,
            "total_blocks_scanned": total_blocks_scanned,
            "coverage_pct": round((total_blocks_scanned / (days * BLOCKS_PER_DAY)) * 100, 2),
            "sample_covered_utc_hours": covered_utc_hours,
            "hour_spread_threshold": spread_thresh,
            "hour_spread_formula": HOUR_SPREAD_FORMULA,
            "hour_spread_fired_payers": hour_spread_fired_payers,
            "dependent_call_fired_payers": dependent_call_fired_payers,
            "operator_test_scope": (
                f"Qualifying sellers with >= {DEFAULT_MIN_PAYERS} distinct payers "
                f"({op_result['scope_sellers']} sellers, {op_result['scope_payers']} payers checked)"
            ),
            "min_payments_for_classification": MIN_PAYMENTS_FOR_CLASSIFICATION,
            "raw_auth_logs_scanned": raw_auth_logs_total,
            "facilitator_registry_count": fac_data["facilitator_count"],
            "facilitator_address_count": fac_data["address_count"],
            "facilitator_source": "Merit-Systems/x402scan (public GitHub registry)",
            "heuristic_version": HEURISTIC_VERSION,
            "method_version_note": METHOD_VERSION_NOTE,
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
    sellers_dataset = build_sellers_dataset(
        settlements=settlements,
        class_by_payer=class_by_payer,
        meta_base=dashboard["meta"],
        directory=seller_directory,
        min_payers=DEFAULT_MIN_PAYERS,
        limit=DEFAULT_TOP_LIMIT,
    )

    (out_dir / "dashboard.json").write_text(json.dumps(dashboard, indent=2) + "\n", encoding="utf-8")
    (out_dir / "payers.json").write_text(json.dumps(payers_dataset, indent=2) + "\n", encoding="utf-8")
    (out_dir / "sellers.json").write_text(json.dumps(sellers_dataset, indent=2) + "\n", encoding="utf-8")
    print(
        f"[indexer] Wrote dashboard.json, payers.json & sellers.json "
        f"({total_payers} payers, {total_payments} payments, ${total_volume:,.4f} USDC, "
        f"{len(sellers_dataset['sellers'])} ranked sellers >= {DEFAULT_MIN_PAYERS} payers)"
    )
    return dashboard


def main() -> None:
    parser = argparse.ArgumentParser(description="Index Base mainnet x402 settlements and classify payers.")
    parser.add_argument("--days", type=int, default=30, help="Rolling window in days (default: 30)")
    parser.add_argument("--windows-per-day", type=int, default=2, help="Stratified windows per day (default: 2)")
    parser.add_argument("--window-blocks", type=int, default=250, help="Blocks per window (default: 250)")
    parser.add_argument("--out-dir", type=str, default="", help="Optional output directory (default: public/data)")
    parser.add_argument("--cache-file", type=str, default="", help="Optional incremental window cache JSON file")
    args = parser.parse_args()
    out_dir = Path(args.out_dir) if args.out_dir else None
    cache_file = Path(args.cache_file) if args.cache_file else None
    run_index(
        days=args.days,
        windows_per_day=args.windows_per_day,
        window_blocks=args.window_blocks,
        out_dir=out_dir,
        cache_file=cache_file,
    )


if __name__ == "__main__":
    main()
