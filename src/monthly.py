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
import os
import sys
from collections import defaultdict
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
from src.funding import resolve_operator_test_links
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
    parse_authorization_used_log,
)

DEFAULT_HISTORY_PATH = ROOT / "data" / "monthly_history.json"
DEFAULT_BACKFILL_MONTHS = 6  # 6 closed past months + current open month = 7 months
DEFAULT_MONTHLY_WINDOWS = 15
DEFAULT_MONTHLY_WINDOW_SECONDS = 200  # 200 s per window (block-time independent; ~100 blocks @2s, ~1,000 blocks @200ms)
MONTHLY_TIMESTAMP_SOURCE = "block_header"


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
        "version": 2,
        "heuristic_version": HEURISTIC_VERSION,
        "timestamp_source": MONTHLY_TIMESTAMP_SOURCE,
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "months": ordered,
    }
    tmp = history_path.with_name(f".{history_path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, history_path)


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

    for s in settlements:
        cls = class_by_payer.get(s.payer, "insufficient_data")
        if cls not in payers_by_cls:
            cls = "insufficient_data"
        payers_by_cls[cls].add(s.payer)
        txs_by_cls[cls] += 1
        usdc_by_cls[cls] += float(s.amount_usdc)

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
        "method": method_label,
        "heuristic_version": HEURISTIC_VERSION,
        "timestamp_source": MONTHLY_TIMESTAMP_SOURCE,
    }
    if seconds_sampled is not None:
        out["seconds_sampled"] = int(seconds_sampled)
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
    eff_window_seconds = min(window_seconds, 40) if archive_mode else window_seconds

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
    #    Archive months (> ~30d behind tip) use free archive RPC (base.drpc.org: <= 100 blocks/log call, <= 3/batch)
    fetch_rpc = RpcClient(["https://base.drpc.org", "https://mainnet.base.org"], timeout=20) if archive_mode else rpc

    def _fetch_month_win(win: tuple[int, int]) -> list[dict[str, Any]]:
        s, e = win
        if not archive_mode:
            try:
                res = fetch_rpc.single(
                    "eth_getLogs",
                    [
                        {
                            "address": USDC_BASE,
                            "topics": [TOPIC_AUTHORIZATION_USED],
                            "fromBlock": hex(s),
                            "toBlock": hex(e),
                        }
                    ],
                )
                return res if isinstance(res, list) else []
            except RuntimeError:
                pass
        out_logs: list[dict[str, Any]] = []
        cur = s
        while cur <= e:
            hi = min(e, cur + 99)
            chunk_res = fetch_rpc.single(
                "eth_getLogs",
                [
                    {
                        "address": USDC_BASE,
                        "topics": [TOPIC_AUTHORIZATION_USED],
                        "fromBlock": hex(cur),
                        "toBlock": hex(hi),
                    }
                ],
            )
            if isinstance(chunk_res, list):
                out_logs.extend(chunk_res)
            cur = hi + 1
        return out_logs

    parsed_logs = []
    if windows:
        with ThreadPoolExecutor(max_workers=3) as ex:
            for res in ex.map(_fetch_month_win, windows):
                for lg in res:
                    p = parse_authorization_used_log(lg)
                    if p is not None:
                        parsed_logs.append(p)

    # 2. Fetch unique tx details to filter to registered x402 facilitators
    unique_tx_hashes = sorted({p["tx_hash"] for p in parsed_logs if p.get("tx_hash")})
    print(f"[monthly] {month_key}: {len(parsed_logs):,} logs ({len(unique_tx_hashes):,} unique txs) across {len(windows)} windows ({'archive' if archive_mode else 'recent'})", flush=True)
    tx_calls = [("eth_getTransactionByHash", [h]) for h in unique_tx_hashes]
    if archive_mode:
        tx_results = fetch_rpc.batch(tx_calls, chunk_size=3, workers=4) if tx_calls else []
    else:
        tx_results = rpc.batch(tx_calls, chunk_size=50, workers=2) if tx_calls else []
    tx_by_hash = {h: r for h, r in zip(unique_tx_hashes, tx_results) if isinstance(r, dict)}

    # Resolve real block timestamps (log.blockTimestamp first, batched eth_getBlockByNumber fallback)
    ts_by_block = resolve_event_timestamps(fetch_rpc, parsed_logs, block_time_index=bidx)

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
        if archive_mode:
            rcpt_results = fetch_rpc.batch(
                [("eth_getTransactionReceipt", [h]) for h in proxy_hashes],
                chunk_size=3,
                workers=4,
            )
        else:
            rcpt_results = rpc.batch(
                [("eth_getTransactionReceipt", [h]) for h in proxy_hashes],
                chunk_size=30,
                workers=2,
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
            }
        )

    # Only query code/nonce for wallets meeting the classification threshold (>= 3 payments)
    classifiable_payers = sorted(addr for addr, txs in by_payer.items() if len(txs) >= MIN_PAYMENTS_FOR_CLASSIFICATION)
    code_calls = [("eth_getCode", [addr, "latest"]) for addr in classifiable_payers]
    nonce_calls = [("eth_getTransactionCount", [addr, "latest"]) for addr in classifiable_payers]
    code_results = rpc.batch(code_calls, chunk_size=50, workers=2) if code_calls else []
    nonce_results = rpc.batch(nonce_calls, chunk_size=50, workers=2) if nonce_calls else []

    code_map = {a: str(r or "0x") for a, r in zip(classifiable_payers, code_results)}
    nonce_map = {a: int(r, 16) if isinstance(r, str) and r.startswith("0x") else 0 for a, r in zip(classifiable_payers, nonce_results)}

    if archive_mode:
        # Free archive RPCs cap eth_getLogs at 100 blocks; skip multi-week funding trace on archive months
        op_matches = {}
    else:
        funding_scan_start = bidx.find_block_at_timestamp(start_ts - 7 * SECONDS_PER_DAY, round_up=True)
        op_result = resolve_operator_test_links(
            rpc=rpc,
            settlements=settlements,
            fac_map=fac_map,
            scan_from_block=funding_scan_start,
            scan_to_block=end_block,
            min_seller_payers=5,
            cache_path=funder_cache_path,
            max_seconds=30.0,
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

    method_label = f"{num_windows}×{eff_window_seconds}s stratified windows, heuristic v{HEURISTIC_VERSION}"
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
                and existing.get("heuristic_version") == HEURISTIC_VERSION
                and existing.get("timestamp_source") == MONTHLY_TIMESTAMP_SOURCE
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
    args = parser.parse_args()

    fac_data = json.loads((ROOT / "data" / "facilitators.json").read_text(encoding="utf-8"))
    fac_map = {k.lower(): v for k, v in fac_data["address_map"].items()}
    rpc = RpcClient()
    latest = rpc.single("eth_getBlockByNumber", ["latest", False])
    latest_block = int(latest["number"], 16)
    latest_ts = int(latest["timestamp"], 16)

    history_path = Path(args.history_file)
    months_cache = load_monthly_history(history_path)
    now_dt = datetime.fromtimestamp(latest_ts, tz=timezone.utc)
    cur_year, cur_month = now_dt.year, now_dt.month

    bidx = BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts)
    for delta in range(-args.months, 0):
        y, m = shift_month(cur_year, cur_month, delta)
        mkey = f"{y:04d}-{m:02d}"
        existing = months_cache.get(mkey)
        if (
            existing
            and not existing.get("is_partial", False)
            and existing.get("heuristic_version") == HEURISTIC_VERSION
            and existing.get("timestamp_source") == MONTHLY_TIMESTAMP_SOURCE
        ):
            print(f"[monthly] Cached closed month {mkey}: {existing['unique_payers']} payers, {existing['total_payments']} txs", flush=True)
            continue
        print(f"[monthly] Sampling closed month {mkey} under v{HEURISTIC_VERSION} (block_header timing)...", flush=True)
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
        print(
            f"[monthly] Saved {mkey}: {entry['blocks_sampled']} blocks, {entry['classified_payers']}/{entry['unique_payers']} classified payers, "
            f"{entry['total_payments']} txs (Op={entry['settlement_shares_all']['operator_test']*100:.1f}%, S={entry['settlement_shares_all']['script']*100:.1f}%, A={entry['settlement_shares_all']['agent']*100:.1f}%, H={entry['settlement_shares_all']['human']*100:.1f}%)",
            flush=True,
        )

    # Also build current month (MTD) from public/data/dashboard.json + payers.json if available
    dash_path = ROOT / "public" / "data" / "dashboard.json"
    if args.patch_dashboard and dash_path.exists():
        dash = json.loads(dash_path.read_text(encoding="utf-8"))
        cur_key = f"{cur_year:04d}-{cur_month:02d}"
        cur_days = [d for d in dash.get("daily_trend", []) if str(d.get("date", "")).startswith(cur_key)]
        if cur_days:
            # Estimate MTD blocks sampled proportionally from dashboard meta
            total_days = max(1, len(dash.get("daily_trend", [])))
            est_blocks = round(dash["meta"]["total_blocks_scanned"] * (len(cur_days) / total_days))
            txs_op = sum(int(d.get("operator_test_payments", 0)) for d in cur_days)
            txs_s = sum(int(d.get("script_payments", 0)) for d in cur_days)
            txs_a = sum(int(d.get("agent_payments", 0)) for d in cur_days)
            txs_h = sum(int(d.get("human_payments", 0)) for d in cur_days)
            txs_u = sum(int(d.get("insufficient_data_payments", 0)) for d in cur_days)
            tot_tx = txs_op + txs_s + txs_a + txs_h + txs_u
            cls_tx = txs_op + txs_s + txs_a + txs_h

            # Count MTD payers from public/data/payers.json whose last_seen is in cur_key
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
                "settlement_counts": {
                    "operator_test": txs_op,
                    "human": txs_h,
                    "agent": txs_a,
                    "script": txs_s,
                    "insufficient_data": txs_u,
                },
                "settlement_shares_all": {
                    "operator_test": sh(txs_op, tot_tx),
                    "human": sh(txs_h, tot_tx),
                    "agent": sh(txs_a, tot_tx),
                    "script": sh(txs_s, tot_tx),
                    "insufficient_data": sh(txs_u, tot_tx),
                },
                "settlement_shares_classified": {
                    "operator_test": sh(txs_op, cls_tx),
                    "human": sh(txs_h, cls_tx),
                    "agent": sh(txs_a, cls_tx),
                    "script": sh(txs_s, cls_tx),
                },
                "method": f"MTD rolling sample ({len(cur_days)}d), heuristic v{HEURISTIC_VERSION}",
                "heuristic_version": HEURISTIC_VERSION,
            }
            save_monthly_history(months_cache, history_path)

        dash["monthly_trend"] = [months_cache[k] for k in sorted(months_cache.keys())]
        dash_path.write_text(json.dumps(dash, indent=2) + "\n", encoding="utf-8")
        print(f"[monthly] Patched dashboard.json with {len(dash['monthly_trend'])} months.", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
