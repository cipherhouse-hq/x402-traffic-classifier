"""Monthly Base x402 payer & settlement class-share backfill and incremental aggregator.

Backfills closed historical calendar months into data/monthly_history.json using
deterministic stratified block sampling over free public Base RPCs, and updates the
current open month incrementally from the rolling 30-day indexer settlements so daily
GitHub Actions runs stay well within free-tier runtime.
"""
from __future__ import annotations

import argparse
import calendar
import json
import math
import os
import random
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.classifier import (
    HEURISTIC_VERSION,
    MIN_PAYMENTS_FOR_CLASSIFICATION,
    classify_payer,
    extract_payer_features,
)
from src.funding import funding_partial_reason, resolve_operator_test_links
from src.sellers import load_seller_directory
from src.indexer import (
    BlockTimeIndex,
    DEFAULT_WINDOW_SECONDS,
    RpcClient,
    SECONDS_PER_DAY,
    SECONDS_PER_HOUR,
    compute_covered_utc_hours,
    resolve_event_timestamps,
)
from src.log_parser import (
    TOPIC_AUTHORIZATION_USED,
    USDC_BASE,
    Settlement,
    build_settlement_from_tx,
    deduplicate_settlements,
    parse_settlement_log,
    settlement_log_filter,
)

DEFAULT_HISTORY_PATH = ROOT / "data" / "monthly_history.json"
DEFAULT_BACKFILL_MONTHS = 6  # 6 closed past months + current open month = 7 months
DEFAULT_MONTHLY_WINDOWS = 30  # 1 stratified window/day across the month (rotates across all 24 UTC hours)
DEFAULT_MONTHLY_WINDOW_SECONDS = 200  # 30×200s = 6,000s (100 min, ~0.23% of month); uniform across all closed months
MONTHLY_SAMPLE_SPEC = f"{DEFAULT_MONTHLY_WINDOWS}x{DEFAULT_MONTHLY_WINDOW_SECONDS}s"
MONTHLY_TIMESTAMP_SOURCE = "block_header"

# Closed months sampled under these method versions are kept, not resampled. 2.1.0 only adds the x402
# upto scheme (about 0.1% of payments in the published scope, item 782); resampling six closed months
# through the free archive RPCs for that is slow and failed on archive limits (preview run 50263090024).
# Each month keeps its own heuristic_version and method label, so the history stays truthful.
CLOSED_MONTH_COMPATIBLE_VERSIONS = frozenset({"2.0.0", HEURISTIC_VERSION})

ARCHIVE_LOG_RPCS = [
    "https://base.gateway.tenderly.co",
    "https://base.drpc.org",
    "https://base-rpc.publicnode.com",
    "https://mainnet.base.org",
]
ARCHIVE_TX_RPCS = [
    "https://mainnet.base.org",
    "https://base.gateway.tenderly.co",
    "https://base-rpc.publicnode.com",
]


DEFAULT_BOOTSTRAP_REPS = 2000
DEFAULT_BOOTSTRAP_SEED = 20261207


# Time budget for the closed-month backfill funding trace (smaller month windows than the daily trace).
MONTHLY_FUNDING_MAX_SECONDS = 30.0


def wilson_ci_95(successes: int, total: int, z: float = 1.96) -> dict[str, Any]:
    """Return 95% Wilson score interval {low, high, half_width, method} as proportions in [0, 1]."""
    if total <= 0:
        return {"low": 0.0, "high": 0.0, "half_width": 0.0, "method": "wilson"}
    k = max(0, min(int(total), int(successes)))
    n = float(total)
    p = k / n
    z2 = z * z
    denom = 1.0 + z2 / n
    center = (p + z2 / (2.0 * n)) / denom
    half = (z * math.sqrt((p * (1.0 - p) / n) + (z2 / (4.0 * n * n)))) / denom
    low = max(0.0, center - half)
    high = min(1.0, center + half)
    return {
        "low": round(low, 4),
        "high": round(high, 4),
        "half_width": round((high - low) / 2.0, 4),
        "method": "wilson",
    }


def payer_cluster_bootstrap_ci_95(
    payer_clusters: list[tuple[str, int]],
    target_class: str,
    reps: int = DEFAULT_BOOTSTRAP_REPS,
    seed: int = DEFAULT_BOOTSTRAP_SEED,
) -> dict[str, Any]:
    """Return 95% percentile bootstrap CI for a settlement share, resampling payer addresses with replacement.

    Each element of payer_clusters is (payer_class, settlement_count) for one unique payer address.
    Resampling whole payers preserves within-payer correlation (heavy-hitter clustering) that naive
    per-settlement Wilson intervals ignore.
    """
    n = len(payer_clusters)
    if n == 0 or reps <= 0:
        return {
            "low": 0.0,
            "high": 0.0,
            "half_width": 0.0,
            "method": "payer_cluster_bootstrap",
            "reps": int(reps),
            "seed": int(seed),
        }
    total_all = sum(cnt for _, cnt in payer_clusters)
    if total_all <= 0:
        return {
            "low": 0.0,
            "high": 0.0,
            "half_width": 0.0,
            "method": "payer_cluster_bootstrap",
            "reps": int(reps),
            "seed": int(seed),
        }

    # Collapse identical (is_target, count) pairs into weighted buckets to speed up pure-Python resampling
    # while remaining mathematically identical to uniform resampling over all n payers.
    bucket_counts: dict[tuple[bool, int], int] = defaultdict(int)
    for cls, cnt in payer_clusters:
        bucket_counts[(cls == target_class, int(cnt))] += 1
    items = list(bucket_counts.items())
    # If n is small or buckets are numerous, direct indexing is fast; choices(population, weights, k=n) is O(n log B)
    pop_tgt = [cnt if is_t else 0 for (is_t, cnt), _ in items]
    pop_tot = [cnt for (_, cnt), _ in items]
    weights = [w for _, w in items]
    indices = list(range(len(items)))

    rng = random.Random(int(seed))
    shares: list[float] = []
    choices = rng.choices
    for _ in range(reps):
        picked = choices(indices, weights=weights, k=n)
        t_sum = 0
        a_sum = 0
        for idx in picked:
            t_sum += pop_tgt[idx]
            a_sum += pop_tot[idx]
        shares.append(t_sum / a_sum if a_sum > 0 else 0.0)

    shares.sort()
    lo_idx = max(0, min(reps - 1, int(math.floor(0.025 * reps))))
    hi_idx = max(0, min(reps - 1, int(math.ceil(0.975 * reps)) - 1))
    low = shares[lo_idx]
    high = shares[hi_idx]
    return {
        "low": round(low, 4),
        "high": round(high, 4),
        "half_width": round((high - low) / 2.0, 4),
        "method": "payer_cluster_bootstrap",
        "reps": int(reps),
        "seed": int(seed),
    }


def _month_bootstrap_seed(month_key: str) -> int:
    digits = "".join(ch for ch in str(month_key) if ch.isdigit())
    return int(digits) if digits else DEFAULT_BOOTSTRAP_SEED


def _build_ci_95(
    payer_counts: dict[str, int],
    unique_payers: int,
    classified_payers: int,
    txs_by_cls: dict[str, int],
    total_payments: int,
    payer_clusters: list[tuple[str, int]] | None = None,
    month_key: str = "",
    bootstrap_reps: int = DEFAULT_BOOTSTRAP_REPS,
) -> dict[str, Any]:
    seed = _month_bootstrap_seed(month_key)
    if payer_clusters is not None:
        agent_stl_ci = payer_cluster_bootstrap_ci_95(payer_clusters, "agent", reps=bootstrap_reps, seed=seed)
        script_stl_ci = payer_cluster_bootstrap_ci_95(payer_clusters, "script", reps=bootstrap_reps, seed=seed + 1)
    else:
        agent_stl_ci = wilson_ci_95(txs_by_cls.get("agent", 0), total_payments)
        script_stl_ci = wilson_ci_95(txs_by_cls.get("script", 0), total_payments)
    return {
        "agent": {
            "settlement_shares_all": agent_stl_ci,
            "payer_shares_all": wilson_ci_95(payer_counts.get("agent", 0), unique_payers),
            "payer_shares_classified": wilson_ci_95(payer_counts.get("agent", 0), classified_payers),
        },
        "script": {
            "settlement_shares_all": script_stl_ci,
            "payer_shares_all": wilson_ci_95(payer_counts.get("script", 0), unique_payers),
            "payer_shares_classified": wilson_ci_95(payer_counts.get("script", 0), classified_payers),
        },
    }


def month_bounds_utc(year: int, month: int) -> tuple[int, int]:
    """Return inclusive [start_ts, end_ts] UTC Unix timestamps for a calendar month."""
    days_in_month = calendar.monthrange(year, month)[1]
    start_dt = datetime(year, month, 1, 0, 0, 0, tzinfo=timezone.utc)
    end_dt = datetime(year, month, days_in_month, 23, 59, 59, tzinfo=timezone.utc)
    return int(start_dt.timestamp()), int(end_dt.timestamp())


def shift_month(year: int, month: int, delta: int) -> tuple[int, int]:
    total = (year * 12 + (month - 1)) + delta
    return total // 12, (total % 12) + 1


def load_monthly_history(history_path: Path = DEFAULT_HISTORY_PATH) -> dict[str, dict[str, Any]]:
    if not history_path.exists():
        return {}
    try:
        raw = json.loads(history_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(raw.get("months"), dict):
            return raw["months"]
    except (OSError, json.JSONDecodeError):
        pass
    return {}


def save_monthly_history(months: dict[str, dict[str, Any]], history_path: Path = DEFAULT_HISTORY_PATH) -> None:
    history_path.parent.mkdir(parents=True, exist_ok=True)
    ordered = {k: months[k] for k in sorted(months.keys())}
    payload = {
        "version": 3,
        "heuristic_version": HEURISTIC_VERSION,
        "sample_spec": MONTHLY_SAMPLE_SPEC,
        "timestamp_source": MONTHLY_TIMESTAMP_SOURCE,
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "months": ordered,
    }
    tmp = history_path.with_name(f".{history_path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, history_path)


def _load_known_seller_names() -> dict[str, str]:
    """Load known payTo -> display name mappings from local checked-in directory and sellers.json."""
    names: dict[str, str] = {}
    local_dir = load_seller_directory(ROOT / "data" / "sellers_directory.json")
    for addr, info in local_dir.items():
        if info.get("name"):
            names[addr.lower()] = str(info["name"])
    sellers_json = ROOT / "public" / "data" / "sellers.json"
    if sellers_json.exists():
        try:
            raw = json.loads(sellers_json.read_text(encoding="utf-8"))
            for s in raw.get("sellers") or []:
                addr = str(s.get("pay_to") or "").lower()
                name = str(s.get("name") or "").strip()
                if addr and name and addr not in names:
                    names[addr] = name
        except (OSError, json.JSONDecodeError):
            pass
    return names


def build_top_pay_to_by_class(
    settlements: list[Settlement],
    class_by_payer: dict[str, str],
    seller_names: dict[str, str] | None = None,
    top_n: int = 3,
) -> dict[str, list[dict[str, Any]]]:
    """Compute top-N payTo sellers by classified script payers and by agent payers.

    For each (class, pay_to), records distinct classified payer count, each payer's modal
    payment amount to that seller, the seller's modal payment amount across those payers,
    and the share of that seller's payers in that class whose modal payment equals it.
    """
    names = seller_names if seller_names is not None else _load_known_seller_names()
    out: dict[str, list[dict[str, Any]]] = {"script": [], "agent": []}

    for cls in ("script", "agent"):
        # pay_to -> payer -> Counter(amount_usdc)
        by_seller: dict[str, dict[str, Counter[float]]] = defaultdict(lambda: defaultdict(Counter))
        tx_counts: Counter[str] = Counter()
        for s in settlements:
            if class_by_payer.get(s.payer) != cls:
                continue
            pt = str(s.pay_to or "").lower()
            if not pt:
                continue
            amt = round(float(s.amount_usdc), 6)
            by_seller[pt][s.payer][amt] += 1
            tx_counts[pt] += 1

        ranked_sellers = sorted(
            by_seller.keys(),
            key=lambda pt: (-len(by_seller[pt]), -tx_counts[pt], pt),
        )[:top_n]

        rows: list[dict[str, Any]] = []
        for pt in ranked_sellers:
            payer_amts = by_seller[pt]
            payer_count = len(payer_amts)
            # Determine each payer's modal payment amount to this pay_to (tie-break: smallest amount)
            modal_payer_counts: Counter[float] = Counter()
            modal_tx_counts: Counter[float] = Counter()
            for payer_counter in payer_amts.values():
                payer_modal_amt = min(
                    payer_counter.keys(),
                    key=lambda a: (-payer_counter[a], a),
                )
                modal_payer_counts[payer_modal_amt] += 1
                modal_tx_counts[payer_modal_amt] += payer_counter[payer_modal_amt]

            best_amt = min(
                modal_payer_counts.keys(),
                key=lambda a: (-modal_payer_counts[a], -modal_tx_counts[a], a),
            )
            best_payers = modal_payer_counts[best_amt]
            rows.append(
                {
                    "pay_to": pt,
                    "name": names.get(pt),
                    "payer_count": payer_count,
                    "modal_amount": best_amt,
                    "modal_amount_payers": best_payers,
                    "modal_amount_share": round(best_payers / payer_count, 4) if payer_count > 0 else 0.0,
                }
            )
        out[cls] = rows

    return out


def aggregate_month_from_settlements(
    month_key: str,
    settlements: list[Settlement],
    class_by_payer: dict[str, str],
    blocks_sampled: int,
    total_month_blocks: int,
    is_partial: bool,
    method_label: str,
    seconds_sampled: int | None = None,
    total_month_seconds: int | None = None,
    windows_sampled: int | None = None,
    window_seconds: int | None = None,
    sample_spec: str | None = None,
    seller_names: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Compute standardized monthly payer and settlement class shares from classified settlements."""
    classified_keys = ("operator_test", "human", "agent", "script")
    payers_by_cls: dict[str, set[str]] = {
        "operator_test": set(),
        "human": set(),
        "agent": set(),
        "script": set(),
        "insufficient_data": set(),
    }
    txs_by_cls: dict[str, int] = {
        "operator_test": 0,
        "human": 0,
        "agent": 0,
        "script": 0,
        "insufficient_data": 0,
    }
    usdc_by_cls: dict[str, float] = {
        "operator_test": 0.0,
        "human": 0.0,
        "agent": 0.0,
        "script": 0.0,
        "insufficient_data": 0.0,
    }

    txs_by_payer: dict[str, int] = defaultdict(int)
    cls_of_payer: dict[str, str] = {}
    for s in settlements:
        cls = class_by_payer.get(s.payer, "insufficient_data")
        if cls not in payers_by_cls:
            cls = "insufficient_data"
        payers_by_cls[cls].add(s.payer)
        txs_by_cls[cls] += 1
        usdc_by_cls[cls] += float(s.amount_usdc)
        txs_by_payer[s.payer] += 1
        cls_of_payer[s.payer] = cls

    payer_clusters = [(cls_of_payer[addr], cnt) for addr, cnt in txs_by_payer.items()]

    payer_counts = {k: len(v) for k, v in payers_by_cls.items()}
    unique_payers = sum(payer_counts.values())
    classified_payers = sum(payer_counts[k] for k in classified_keys)

    total_payments = sum(txs_by_cls.values())
    classified_payments = sum(txs_by_cls[k] for k in classified_keys)

    def share(num: int, den: int) -> float:
        return round(num / den, 4) if den > 0 else 0.0

    if seconds_sampled is not None and total_month_seconds is not None and total_month_seconds > 0:
        coverage_pct = round((seconds_sampled / total_month_seconds) * 100, 2)
    else:
        coverage_pct = round((blocks_sampled / max(1, total_month_blocks)) * 100, 2)

    out = {
        "month": month_key,
        "is_partial": is_partial,
        "blocks_sampled": int(blocks_sampled),
        "coverage_pct": coverage_pct,
        "unique_payers": unique_payers,
        "classified_payers": classified_payers,
        "total_payments": total_payments,
        "classified_payments": classified_payments,
        "total_usdc_volume": round(sum(usdc_by_cls.values()), 4),
        "payer_counts": payer_counts,
        "payer_shares_all": {k: share(payer_counts[k], unique_payers) for k in payer_counts},
        "payer_shares_classified": {
            k: share(payer_counts[k], classified_payers) for k in classified_keys
        },
        "settlement_counts": dict(txs_by_cls),
        "settlement_shares_all": {k: share(txs_by_cls[k], total_payments) for k in txs_by_cls},
        "settlement_shares_classified": {
            k: share(txs_by_cls[k], classified_payments) for k in classified_keys
        },
        "ci_95": _build_ci_95(
            payer_counts,
            unique_payers,
            classified_payers,
            txs_by_cls,
            total_payments,
            payer_clusters=payer_clusters,
            month_key=month_key,
        ),
        "top_pay_to_by_class": build_top_pay_to_by_class(
            settlements,
            class_by_payer,
            seller_names=seller_names,
            top_n=3,
        ),
        "method": method_label,
        "heuristic_version": HEURISTIC_VERSION,
        "timestamp_source": MONTHLY_TIMESTAMP_SOURCE,
    }
    if seconds_sampled is not None:
        out["seconds_sampled"] = int(seconds_sampled)
    if windows_sampled is not None:
        out["windows_sampled"] = int(windows_sampled)
    if window_seconds is not None:
        out["window_seconds"] = int(window_seconds)
    if sample_spec is not None:
        out["sample_spec"] = str(sample_spec)
    return out


def sample_historical_month(
    rpc: RpcClient,
    fac_map: dict[str, str],
    latest_block: int,
    latest_ts: int,
    year: int,
    month: int,
    num_windows: int = DEFAULT_MONTHLY_WINDOWS,
    window_seconds: int = DEFAULT_MONTHLY_WINDOW_SECONDS,
    funder_cache_path: Path | None = None,
    block_time_index: BlockTimeIndex | None = None,
) -> dict[str, Any]:
    """Sample a single closed calendar month on Base mainnet using real block timestamps."""
    month_key = f"{year:04d}-{month:02d}"
    start_ts, end_ts = month_bounds_utc(year, month)
    total_month_seconds = max(1, end_ts - start_ts + 1)

    bidx = block_time_index or BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts)
    start_block = bidx.find_block_at_timestamp(start_ts, round_up=True)
    end_block = bidx.find_block_at_timestamp(end_ts, round_up=False)
    total_month_blocks = max(1, end_block - start_block + 1)
    archive_mode = (latest_block - end_block) > 12_000_000
    eff_window_seconds = window_seconds

    time_windows: list[tuple[int, int]] = []
    if end_ts > start_ts + eff_window_seconds:
        step = (end_ts - start_ts - eff_window_seconds) // max(1, num_windows - 1)
        for i in range(num_windows):
            # Add deterministic UTC-hour rotation so windows cover diverse hours of day
            hour_rot = ((i * 5) % 24) * SECONDS_PER_HOUR
            ws_ts = min(end_ts - eff_window_seconds, start_ts + i * step + (hour_rot % max(1, step)))
            we_ts = min(end_ts, ws_ts + eff_window_seconds)
            if ws_ts < we_ts:
                time_windows.append((ws_ts, we_ts))

    resolved = bidx.resolve_time_windows(time_windows)
    windows = [(s_b, e_b) for s_b, e_b, _, _ in resolved]
    window_time_bounds = [(s_t, e_t) for _, _, s_t, e_t in resolved]
    blocks_sampled = sum(e - s + 1 for s, e in windows)
    seconds_sampled = sum(max(1, e_t - s_t) for s_t, e_t in window_time_bounds)

    # 1. Fetch AuthorizationUsed logs across the month's windows
    #    Use archive-capable free RPCs (tenderly <= 500 blks, drpc <= 100 blks) with safe chunking
    log_rpc = RpcClient(ARCHIVE_LOG_RPCS, timeout=20)
    tx_rpc = RpcClient(ARCHIVE_TX_RPCS, timeout=20)

    def _get_logs_chunk(s_blk: int, e_blk: int) -> list[dict[str, Any]]:
        try:
            res = log_rpc.single(
                "eth_getLogs",
                [
                    settlement_log_filter(s_blk, e_blk)
                ],
            )
            return res if isinstance(res, list) else []
        except RuntimeError:
            if e_blk - s_blk + 1 <= 100:
                raise
            out: list[dict[str, Any]] = []
            cur = s_blk
            while cur <= e_blk:
                hi = min(e_blk, cur + 99)
                chunk_res = log_rpc.single(
                    "eth_getLogs",
                    [
                        settlement_log_filter(cur, hi)
                    ],
                )
                if isinstance(chunk_res, list):
                    out.extend(chunk_res)
                cur = hi + 1
            return out

    def _fetch_month_win(win: tuple[int, int]) -> list[dict[str, Any]]:
        s, e = win
        out_logs: list[dict[str, Any]] = []
        cur = s
        while cur <= e:
            hi = min(e, cur + 399)
            out_logs.extend(_get_logs_chunk(cur, hi))
            cur = hi + 1
        return out_logs

    parsed_logs = []
    if windows:
        with ThreadPoolExecutor(max_workers=3) as ex:
            for res in ex.map(_fetch_month_win, windows):
                for lg in res:
                    p = parse_settlement_log(lg)
                    if p is not None:
                        parsed_logs.append(p)

    # 2. Fetch unique tx details to filter to registered x402 facilitators.
    #    Adaptive block-vs-tx fetch: blocks with >= 2 AuthorizationUsed txs are fetched once via
    #    eth_getBlockByNumber(..., true) (~10x fewer RPC calls on pre-Denim 2s blocks);
    #    single-tx blocks use eth_getTransactionByHash.
    txs_by_block: dict[int, set[str]] = defaultdict(set)
    for p in parsed_logs:
        if p.get("tx_hash"):
            txs_by_block[int(p["block_number"])].add(str(p["tx_hash"]).lower())
    unique_tx_hashes = sorted({h for hs in txs_by_block.values() for h in hs})
    multi_tx_blocks = sorted(bn for bn, hs in txs_by_block.items() if len(hs) >= 2)
    single_tx_hashes = sorted(h for bn, hs in txs_by_block.items() if len(hs) == 1 for h in hs)
    print(
        f"[monthly] {month_key}: {len(parsed_logs):,} logs ({len(unique_tx_hashes):,} unique txs: "
        f"{len(multi_tx_blocks):,} multi-tx blocks + {len(single_tx_hashes):,} single-tx calls) "
        f"across {len(windows)}×{eff_window_seconds}s windows ({blocks_sampled:,} blocks, {'archive' if archive_mode else 'recent'})",
        flush=True,
    )
    t_tx0 = time.monotonic()
    tx_by_hash: dict[str, dict[str, Any]] = {}
    ts_from_blocks: dict[int, int] = {}
    if multi_tx_blocks:
        blk_calls = [("eth_getBlockByNumber", [hex(bn), True]) for bn in multi_tx_blocks]
        blk_results = tx_rpc.batch(blk_calls, chunk_size=10, workers=3)
        for bn, blk in zip(multi_tx_blocks, blk_results):
            if not isinstance(blk, dict):
                continue
            if blk.get("timestamp"):
                ts_from_blocks[bn] = int(blk["timestamp"], 16)
            wanted = txs_by_block[bn]
            for tx_obj in blk.get("transactions") or []:
                if isinstance(tx_obj, dict):
                    h = str(tx_obj.get("hash") or "").lower()
                    if h in wanted:
                        tx_by_hash[h] = tx_obj
    if single_tx_hashes:
        tx_calls = [("eth_getTransactionByHash", [h]) for h in single_tx_hashes]
        tx_results = tx_rpc.batch(tx_calls, chunk_size=10, workers=3)
        for h, r in zip(single_tx_hashes, tx_results):
            if isinstance(r, dict):
                tx_by_hash[h] = r
    print(f"[monthly] {month_key}: resolved {len(tx_by_hash):,}/{len(unique_tx_hashes):,} txs in {time.monotonic() - t_tx0:.1f}s", flush=True)

    # Resolve real block timestamps (block header cache + log.blockTimestamp first, batched fallback)
    ts_by_block = resolve_event_timestamps(tx_rpc, parsed_logs, block_time_index=bidx)
    ts_by_block.update(ts_from_blocks)

    # 3. Build settlements (direct EIP-3009 calls + receipt fallback for proxy/batch facilitators)
    raw_settlements: list[Settlement] = []
    proxy_candidates: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for p in parsed_logs:
        tx = tx_by_hash.get(p["tx_hash"])
        if not tx:
            continue
        block_ts = ts_by_block.get(p["block_number"])
        if block_ts is None:
            continue
        s = build_settlement_from_tx(p, tx, block_ts, fac_map, receipt=None)
        if s is not None:
            raw_settlements.append(s)
        else:
            frm = str(tx.get("from") or "").lower()
            to = str(tx.get("to") or "").lower()
            if (frm in fac_map or to in fac_map) and to != USDC_BASE:
                proxy_candidates.append((p, tx))

    if proxy_candidates:
        proxy_hashes = list(dict.fromkeys(p["tx_hash"] for p, _ in proxy_candidates))
        rcpt_results = tx_rpc.batch(
            [("eth_getTransactionReceipt", [h]) for h in proxy_hashes],
            chunk_size=10,
            workers=4,
        )
        rcpt_by_hash = {h: r for h, r in zip(proxy_hashes, rcpt_results) if isinstance(r, dict)}
        for p, tx in proxy_candidates:
            rcpt = rcpt_by_hash.get(p["tx_hash"])
            if not rcpt:
                continue
            block_ts = ts_by_block.get(p["block_number"])
            if block_ts is None:
                continue
            s = build_settlement_from_tx(p, tx, block_ts, fac_map, receipt=rcpt)
            if s is not None:
                raw_settlements.append(s)

    settlements = deduplicate_settlements(raw_settlements)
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

    # Only query code/nonce for wallets meeting the classification threshold (>= 3 payments)
    classifiable_payers = sorted(addr for addr, txs in by_payer.items() if len(txs) >= MIN_PAYMENTS_FOR_CLASSIFICATION)
    code_calls = [("eth_getCode", [addr, "latest"]) for addr in classifiable_payers]
    nonce_calls = [("eth_getTransactionCount", [addr, "latest"]) for addr in classifiable_payers]
    code_results = tx_rpc.batch(code_calls, chunk_size=10, workers=4) if code_calls else []
    nonce_results = tx_rpc.batch(nonce_calls, chunk_size=10, workers=4) if nonce_calls else []

    code_map = {a: str(r or "0x") for a, r in zip(classifiable_payers, code_results)}
    nonce_map = {a: int(r, 16) if isinstance(r, str) and r.startswith("0x") else 0 for a, r in zip(classifiable_payers, nonce_results)}

    if archive_mode:
        # Free archive RPCs cap eth_getLogs at 100–500 blocks; skip multi-week funding trace on archive months
        op_matches = {}
    else:
        funding_scan_start = bidx.find_block_at_timestamp(start_ts - 7 * SECONDS_PER_DAY, round_up=True)
        op_result = resolve_operator_test_links(
            rpc=log_rpc,
            settlements=settlements,
            fac_map=fac_map,
            scan_from_block=funding_scan_start,
            scan_to_block=end_block,
            min_seller_payers=5,
            cache_path=funder_cache_path,
            max_seconds=MONTHLY_FUNDING_MAX_SECONDS,
        )
        partial_reason = funding_partial_reason(op_result, MONTHLY_FUNDING_MAX_SECONDS)
        if partial_reason and not os.environ.get("ALLOW_PARTIAL_FUNDING"):
            raise RuntimeError(
                f"Monthly {month_key} operator-test funding trace {partial_reason}; "
                "refusing to publish partial operator_test labels."
            )
        op_matches = op_result["matches"]

    covered_utc_hours = compute_covered_utc_hours(settlements, window_time_bounds=window_time_bounds)
    class_by_payer: dict[str, str] = {}
    for addr, txs in by_payer.items():
        op_match = op_matches.get(addr)
        if op_match is not None:
            class_by_payer[addr] = "operator_test"
            continue
        if len(txs) < MIN_PAYMENTS_FOR_CLASSIFICATION:
            class_by_payer[addr] = "insufficient_data"
            continue
        feats = extract_payer_features(
            addr,
            txs,
            wallet_code=code_map.get(addr, "0x"),
            non_x402_tx_count=nonce_map.get(addr, 0),
        )
        res = classify_payer(feats, covered_utc_hours=covered_utc_hours)
        class_by_payer[addr] = res.to_dict()["class"]

    spec = f"{len(windows)}x{eff_window_seconds}s"
    method_label = f"{len(windows)}×{eff_window_seconds}s stratified windows, heuristic v{HEURISTIC_VERSION}"
    return aggregate_month_from_settlements(
        month_key=month_key,
        settlements=settlements,
        class_by_payer=class_by_payer,
        blocks_sampled=blocks_sampled,
        total_month_blocks=total_month_blocks,
        is_partial=False,
        method_label=method_label,
        seconds_sampled=seconds_sampled,
        total_month_seconds=total_month_seconds,
        windows_sampled=len(windows),
        window_seconds=eff_window_seconds,
        sample_spec=spec,
    )


def update_monthly_history(
    rpc: RpcClient | None,
    fac_map: dict[str, str],
    latest_block: int,
    latest_ts: int,
    rolling_settlements: list[Settlement],
    rolling_class_by_payer: dict[str, str],
    rolling_windows: list[tuple[int, int]],
    rolling_window_time_bounds: list[tuple[int, int]] | None = None,
    block_time_index: BlockTimeIndex | None = None,
    history_path: Path = DEFAULT_HISTORY_PATH,
    backfill_months: int = DEFAULT_BACKFILL_MONTHS,
    funder_cache_path: Path | None = None,
    allow_backfill: bool = True,
) -> list[dict[str, Any]]:
    """Load cached closed months, backfill any missing or outdated closed months, and update the open month."""
    months_cache = load_monthly_history(history_path)
    now_dt = datetime.fromtimestamp(latest_ts, tz=timezone.utc)
    cur_year, cur_month = now_dt.year, now_dt.month
    cur_key = f"{cur_year:04d}-{cur_month:02d}"
    bidx = block_time_index or (
        BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts) if rpc is not None else None
    )

    # Ensure past closed months exist in cache and match current HEURISTIC_VERSION + block_header timing
    dirty = False
    if allow_backfill and rpc is not None:
        for delta in range(-backfill_months, 0):
            y, m = shift_month(cur_year, cur_month, delta)
            mkey = f"{y:04d}-{m:02d}"
            existing = months_cache.get(mkey)
            if (
                existing
                and not existing.get("is_partial", False)
                and existing.get("heuristic_version") in CLOSED_MONTH_COMPATIBLE_VERSIONS
                and existing.get("timestamp_source") == MONTHLY_TIMESTAMP_SOURCE
                and existing.get("sample_spec") == MONTHLY_SAMPLE_SPEC
                and existing.get("ci_95", {}).get("agent", {}).get("settlement_shares_all", {}).get("method") == "payer_cluster_bootstrap"
            ):
                continue
            print(f"[monthly] Backfilling closed month {mkey} under v{HEURISTIC_VERSION} (block_header timing)...", flush=True)
            entry = sample_historical_month(
                rpc,
                fac_map,
                latest_block,
                latest_ts,
                y,
                m,
                funder_cache_path=funder_cache_path,
                block_time_index=bidx,
            )
            months_cache[mkey] = entry
            dirty = True
            save_monthly_history(months_cache, history_path)

    # Update current open month (MTD) directly from rolling 30-day settlements
    cur_start_ts, _ = month_bounds_utc(cur_year, cur_month)
    cur_settlements = [s for s in rolling_settlements if int(s.timestamp) >= cur_start_ts]
    elapsed_month_seconds = max(1, int(latest_ts) - cur_start_ts + 1)
    if rolling_window_time_bounds and len(rolling_window_time_bounds) == len(rolling_windows):
        cur_blocks_sampled = 0
        cur_seconds_sampled = 0
        for (sb, eb), (st, et) in zip(rolling_windows, rolling_window_time_bounds):
            if et < cur_start_ts:
                continue
            overlap_s = max(0, min(et, int(latest_ts)) - max(st, cur_start_ts))
            if overlap_s > 0:
                cur_seconds_sampled += overlap_s
                win_span_s = max(1, et - st)
                cur_blocks_sampled += round((eb - sb + 1) * (overlap_s / win_span_s))
    else:
        cur_start_block = bidx.find_block_at_timestamp(cur_start_ts, round_up=True) if bidx is not None else 1
        cur_blocks_sampled = sum(
            max(0, min(e, latest_block) - max(s, cur_start_block) + 1)
            for s, e in rolling_windows
            if e >= cur_start_block
        )
        cur_seconds_sampled = None
    cur_start_block_est = bidx.find_block_at_timestamp(cur_start_ts, round_up=True) if bidx is not None else 1
    elapsed_month_blocks = max(1, latest_block - cur_start_block_est + 1)
    # Re-classify current-month wallets: operator_test always applies; others require >= 3 MTD payments
    cur_tx_counts: dict[str, int] = defaultdict(int)
    for s in cur_settlements:
        cur_tx_counts[s.payer] += 1
    cur_class_by_payer: dict[str, str] = {}
    for addr, cnt in cur_tx_counts.items():
        rolling_cls = rolling_class_by_payer.get(addr, "insufficient_data")
        if rolling_cls == "operator_test":
            cur_class_by_payer[addr] = "operator_test"
        elif cnt >= MIN_PAYMENTS_FOR_CLASSIFICATION:
            cur_class_by_payer[addr] = rolling_cls
        else:
            cur_class_by_payer[addr] = "insufficient_data"
    months_cache[cur_key] = aggregate_month_from_settlements(
        month_key=cur_key,
        settlements=cur_settlements,
        class_by_payer=cur_class_by_payer,
        blocks_sampled=cur_blocks_sampled,
        total_month_blocks=elapsed_month_blocks,
        is_partial=True,
        method_label=f"MTD rolling sample, heuristic v{HEURISTIC_VERSION}",
        seconds_sampled=cur_seconds_sampled,
        total_month_seconds=elapsed_month_seconds,
    )
    dirty = True

    if dirty:
        save_monthly_history(months_cache, history_path)

    return [months_cache[k] for k in sorted(months_cache.keys())]


def main() -> int:
    parser = argparse.ArgumentParser(description="Backfill Base x402 monthly class-share history.")
    parser.add_argument("--months", type=int, default=DEFAULT_BACKFILL_MONTHS, help="Closed past months to backfill")
    parser.add_argument("--history-file", type=str, default=str(DEFAULT_HISTORY_PATH))
    parser.add_argument("--patch-dashboard", action="store_true", help="Attach monthly_trend to public/data/dashboard.json")
    parser.add_argument(
        "--force-month",
        action="append",
        default=[],
        help="Force resampling of specific closed month(s) in YYYY-MM format (repeatable)",
    )
    args = parser.parse_args()
    force_months = {m.strip() for m in (args.force_month or []) if m.strip()}

    fac_data = json.loads((ROOT / "data" / "facilitators.json").read_text(encoding="utf-8"))
    fac_map = {k.lower(): v for k, v in fac_data["address_map"].items()}
    rpc = RpcClient(ARCHIVE_TX_RPCS + ["https://base.drpc.org"], timeout=20)
    latest = rpc.single("eth_getBlockByNumber", ["latest", False])
    latest_block = int(latest["number"], 16)
    latest_ts = int(latest["timestamp"], 16)

    history_path = Path(args.history_file)
    months_cache = load_monthly_history(history_path)
    now_dt = datetime.fromtimestamp(latest_ts, tz=timezone.utc)
    cur_year, cur_month = now_dt.year, now_dt.month

    bidx = BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts)
    total_backfill_t0 = time.monotonic()
    for delta in range(-args.months, 0):
        y, m = shift_month(cur_year, cur_month, delta)
        mkey = f"{y:04d}-{m:02d}"
        existing = months_cache.get(mkey)
        if (
            mkey not in force_months
            and existing
            and not existing.get("is_partial", False)
            and existing.get("heuristic_version") in CLOSED_MONTH_COMPATIBLE_VERSIONS
            and existing.get("timestamp_source") == MONTHLY_TIMESTAMP_SOURCE
            and existing.get("sample_spec") == MONTHLY_SAMPLE_SPEC
            and existing.get("ci_95", {}).get("agent", {}).get("settlement_shares_all", {}).get("method") == "payer_cluster_bootstrap"
        ):
            print(f"[monthly] Cached closed month {mkey}: {existing['unique_payers']} payers, {existing['total_payments']} txs", flush=True)
            continue
        t_m0 = time.monotonic()
        print(f"[monthly] Sampling closed month {mkey} under {MONTHLY_SAMPLE_SPEC} v{HEURISTIC_VERSION} (block_header timing)...", flush=True)
        entry = sample_historical_month(
            rpc,
            fac_map,
            latest_block,
            latest_ts,
            y,
            m,
            funder_cache_path=ROOT / ".cache" / "funder_cache.json",
            block_time_index=bidx,
        )
        months_cache[mkey] = entry
        save_monthly_history(months_cache, history_path)
        m_elapsed = time.monotonic() - t_m0
        print(
            f"[monthly] Saved {mkey} in {m_elapsed:.1f}s: {entry['seconds_sampled']}s ({entry['coverage_pct']}%), {entry['blocks_sampled']} blocks, "
            f"{entry['classified_payers']}/{entry['unique_payers']} classified payers, "
            f"{entry['total_payments']} txs (Op={entry['settlement_shares_all']['operator_test']*100:.1f}%, S={entry['settlement_shares_all']['script']*100:.1f}%, A={entry['settlement_shares_all']['agent']*100:.1f}%, H={entry['settlement_shares_all']['human']*100:.1f}%)",
            flush=True,
        )
    print(f"[monthly] Backfill loop finished in {time.monotonic() - total_backfill_t0:.1f}s.", flush=True)

    # Also build current month (MTD) from public/data/dashboard.json + payers.json if available
    dash_path = ROOT / "public" / "data" / "dashboard.json"
    if args.patch_dashboard and dash_path.exists():
        dash = json.loads(dash_path.read_text(encoding="utf-8"))
        cur_key = f"{cur_year:04d}-{cur_month:02d}"
        existing_cur = months_cache.get(cur_key)
        if existing_cur and existing_cur.get("is_partial"):
            # Build payer-clustered bootstrap for MTD from public/data/payers.json (scaled to MTD settlement_counts per class)
            p_counts = existing_cur.get("payer_counts", {})
            tx_counts = existing_cur.get("settlement_counts", {})
            payers_path = ROOT / "public" / "data" / "payers.json"
            dec_clusters: list[tuple[str, int]] | None = None
            if payers_path.exists():
                payers_obj = json.loads(payers_path.read_text(encoding="utf-8"))
                by_cls_raw: dict[str, list[float]] = defaultdict(list)
                cur_start_iso = f"{cur_key}-01"
                for p in payers_obj.get("payers", []):
                    ls = str(p.get("last_seen", ""))
                    if not ls.startswith(cur_key):
                        continue
                    c = p.get("class", "insufficient_data")
                    if c not in tx_counts:
                        c = "insufficient_data"
                    fs = str(p.get("first_seen", ls))
                    try:
                        d_fs = datetime.fromisoformat(fs.replace("Z", "+00:00"))
                        d_ls = datetime.fromisoformat(ls.replace("Z", "+00:00"))
                        d_cs = datetime.fromisoformat(cur_start_iso + "T00:00:00+00:00")
                        span_s = max(1.0, (d_ls - d_fs).total_seconds())
                        ov_s = max(1.0, (d_ls - max(d_fs, d_cs)).total_seconds())
                        frac = min(1.0, ov_s / span_s)
                    except ValueError:
                        frac = 1.0
                    by_cls_raw[c].append(max(1.0, float(p.get("payments", 1)) * frac))
                if by_cls_raw:
                    dec_clusters = []
                    for c, weights in by_cls_raw.items():
                        target_tx = int(tx_counts.get(c, 0))
                        raw_sum = sum(weights) or 1.0
                        scale = target_tx / raw_sum if target_tx > 0 else 0.0
                        for w in weights:
                            dec_clusters.append((c, max(1, round(w * scale)) if target_tx > 0 else 0))
            existing_cur["ci_95"] = _build_ci_95(
                p_counts,
                int(existing_cur.get("unique_payers", 0)),
                int(existing_cur.get("classified_payers", 0)),
                tx_counts,
                int(existing_cur.get("total_payments", 0)),
                payer_clusters=dec_clusters,
                month_key=cur_key,
            )
            months_cache[cur_key] = existing_cur
            save_monthly_history(months_cache, history_path)
        else:
            cur_days = [d for d in dash.get("daily_trend", []) if str(d.get("date", "")).startswith(cur_key)]
            if cur_days:
                total_days = max(1, len(dash.get("daily_trend", [])))
                est_blocks = round(dash["meta"]["total_blocks_scanned"] * (len(cur_days) / total_days))
                txs_op = sum(int(d.get("operator_test_payments", 0)) for d in cur_days)
                txs_s = sum(int(d.get("script_payments", 0)) for d in cur_days)
                txs_a = sum(int(d.get("agent_payments", 0)) for d in cur_days)
                txs_h = sum(int(d.get("human_payments", 0)) for d in cur_days)
                txs_u = sum(int(d.get("insufficient_data_payments", 0)) for d in cur_days)
                tot_tx = txs_op + txs_s + txs_a + txs_h + txs_u
                cls_tx = txs_op + txs_s + txs_a + txs_h

                payers_path = ROOT / "public" / "data" / "payers.json"
                p_counts = {"operator_test": 0, "human": 0, "agent": 0, "script": 0, "insufficient_data": 0}
                if payers_path.exists():
                    payers_obj = json.loads(payers_path.read_text(encoding="utf-8"))
                    for p in payers_obj.get("payers", []):
                        if str(p.get("last_seen", "")).startswith(cur_key):
                            c = p.get("class", "insufficient_data")
                            if c not in p_counts:
                                c = "insufficient_data"
                            p_counts[c] += 1
                tot_p = sum(p_counts.values())
                cls_p = p_counts["operator_test"] + p_counts["human"] + p_counts["agent"] + p_counts["script"]
                sh = lambda n, d: round(n / d, 4) if d > 0 else 0.0
                cur_start_ts, _ = month_bounds_utc(cur_year, cur_month)
                elapsed_seconds = max(1, latest_ts - cur_start_ts + 1)
                est_seconds = round(dash["meta"].get("total_seconds_sampled", 0) * (len(cur_days) / total_days))
                tx_counts = {
                    "operator_test": txs_op,
                    "human": txs_h,
                    "agent": txs_a,
                    "script": txs_s,
                    "insufficient_data": txs_u,
                }
                months_cache[cur_key] = {
                    "month": cur_key,
                    "is_partial": True,
                    "blocks_sampled": est_blocks,
                    "seconds_sampled": est_seconds,
                    "coverage_pct": round((est_seconds / elapsed_seconds) * 100, 2) if est_seconds else 0.0,
                    "unique_payers": tot_p,
                    "classified_payers": cls_p,
                    "total_payments": tot_tx,
                    "classified_payments": cls_tx,
                    "total_usdc_volume": round(sum(float(d.get("total_volume", 0)) for d in cur_days), 4),
                    "payer_counts": p_counts,
                    "payer_shares_all": {k: sh(p_counts[k], tot_p) for k in p_counts},
                    "payer_shares_classified": {
                        k: sh(p_counts[k], cls_p) for k in ("operator_test", "human", "agent", "script")
                    },
                    "settlement_counts": tx_counts,
                    "settlement_shares_all": {k: sh(tx_counts[k], tot_tx) for k in tx_counts},
                    "settlement_shares_classified": {
                        k: sh(tx_counts[k], cls_tx) for k in ("operator_test", "human", "agent", "script")
                    },
                    "ci_95": _build_ci_95(p_counts, tot_p, cls_p, tx_counts, tot_tx),
                    "method": f"MTD rolling sample ({len(cur_days)}d), heuristic v{HEURISTIC_VERSION}",
                    "heuristic_version": HEURISTIC_VERSION,
                    "timestamp_source": MONTHLY_TIMESTAMP_SOURCE,
                }
                save_monthly_history(months_cache, history_path)

        dash["monthly_trend"] = [months_cache[k] for k in sorted(months_cache.keys())]
        dash_path.write_text(json.dumps(dash, indent=2) + "\n", encoding="utf-8")
        public_history_path = ROOT / "public" / "data" / "monthly_history.json"
        if history_path.exists():
            save_monthly_history(months_cache, public_history_path)
        print(f"[monthly] Patched dashboard.json with {len(dash['monthly_trend'])} months.", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
