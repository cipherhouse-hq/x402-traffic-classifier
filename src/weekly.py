"""Weekly "x402 on Base this week" snapshot generator for CipherHouse.

Reads classifier data (either from a live refresh's weekly_source payload or by
resolving a target ISO week's deterministic stratified block windows via Base RPC
block headers + public/data/payers.json) and writes:
  - public/weekly/<yyyy-ww>/data.json   (verifiable numbers, daily rows, top sellers, block windows)
  - public/weekly/<yyyy-ww>/chart.png   (deterministic 1200x675 matplotlib PNG)
  - public/weekly/<yyyy-ww>/index.html  (static HTML page)
  - public/weekly/index.html            (archive index listing all generated ISO weeks)

Completed past ISO weeks stay frozen: once a week's data.json is marked complete,
subsequent refresh runs do not overwrite it.
"""
from __future__ import annotations

import argparse
import html
import json
import os
import shutil
import sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from PIL import Image, ImageDraw

from src.seller_pages import draw_share_brand, share_font
from src.log_parser import (
    TOPIC_AUTHORIZATION_USED,
    USDC_BASE,
    Settlement,
    build_settlement_from_tx,
    deduplicate_settlements,
    parse_settlement_log,
    settlement_log_filter,
    settlement_scope_label,
)

CANONICAL_ORIGIN = "https://x402.ratingplay.cc"
SECONDS_PER_WEEK = 7 * 86400
WINDOWS_PER_WEEK = 14  # 7 days x 2 stratified windows per day (the daily run default)
STANDING_CAVEAT = "Estimates from published heuristics, not identities."

ALL_CLASSES = ("script", "agent", "operator_test", "human", "insufficient_data")
CLASSIFIED_CLASSES = ("script", "agent", "operator_test", "human")

CLASS_META: dict[str, tuple[str, str]] = {
    "script": ("Script-like", "#E0963E"),
    "agent": ("Agent-like", "#6A8242"),
    "operator_test": ("Operator test", "#5B8E8A"),
    "human": ("Human-like", "#B2C0CC"),
    "insufficient_data": ("Insufficient data", "#6E6A61"),
}

DEFAULT_GROWTH_DIR = Path(
    "C:/Users/albor/.orca/bots/cipherhouse-growth/deliverables/cipherhouse-x402/weekly"
)


def iso_week_key(dt: date | datetime) -> str:
    d = dt.date() if isinstance(dt, datetime) else dt
    iso = d.isocalendar()
    return f"{iso.year}-{iso.week:02d}"


def iso_week_bounds_utc(week_key: str) -> tuple[int, int, date, date]:
    """Return (start_ts, end_ts, monday_date, sunday_date) in UTC for YYYY-WW."""
    parts = week_key.strip().split("-")
    if len(parts) != 2:
        raise ValueError(f"Invalid ISO week key: {week_key!r} (expected YYYY-WW)")
    year = int(parts[0])
    week = int(parts[1])
    monday = date.fromisocalendar(year, week, 1)
    sunday = date.fromisocalendar(year, week, 7)
    start_ts = int(datetime(monday.year, monday.month, monday.day, 0, 0, 0, tzinfo=timezone.utc).timestamp())
    end_ts = int(datetime(sunday.year, sunday.month, sunday.day, 23, 59, 59, tzinfo=timezone.utc).timestamp())
    return start_ts, end_ts, monday, sunday


def format_utc_iso(ts: int) -> str:
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).isoformat(timespec="seconds")


def format_utc_short(ts: int) -> str:
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def format_utc_label(iso_str: str) -> str:
    dt = datetime.fromisoformat(str(iso_str).replace("Z", "+00:00")).astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%d %H:%M:%S UTC")


def short_addr(addr: str) -> str:
    a = str(addr or "")
    return f"{a[:6]}…{a[-4:]}" if len(a) > 12 else (a or "—")


def fmt_int(n: Any) -> str:
    return f"{int(n or 0):,}"


def fmt_pct(share: Any, digits: int = 1) -> str:
    return f"{float(share or 0.0) * 100:.{digits}f}%"


def fmt_usd(val: Any) -> str:
    v = float(val or 0.0)
    if v >= 1000:
        return f"${v:,.2f}"
    if v >= 1:
        return f"${v:.2f}"
    if v >= 0.01:
        return f"${v:.3f}"
    return f"${v:.4f}"


def is_week_frozen(week_dir: Path) -> bool:
    """Return True only if data.json on disk is marked complete (week ended and all windows in)."""
    data_path = week_dir / "data.json"
    if not data_path.exists():
        return False
    try:
        existing = json.loads(data_path.read_text(encoding="utf-8"))
        win = existing.get("window") or {}
        return win.get("is_complete") is True
    except (OSError, json.JSONDecodeError):
        return False


def _atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def resolve_week_block_bounds(week_key: str, block_time_index: Any) -> dict[str, int | str]:
    """Find exact ISO week boundary blocks by binary search on real block-header timestamps.

    - week_first_block: first block with timestamp >= week_start_ts (Monday 00:00:00 UTC)
    - week_last_block: last block with timestamp < week_next_start_ts (next Monday 00:00:00 UTC),
      or latest_block if the week is still open.
    Never derives block numbers from an assumed block time.
    """
    week_start_ts, week_end_ts, _, _ = iso_week_bounds_utc(week_key)
    week_next_start_ts = week_end_ts + 1

    def first_block_ge(target_ts: int) -> tuple[int, int]:
        lo_pair, hi_pair = block_time_index._bracket(target_ts)
        lo, hi = int(lo_pair[0]), int(hi_pair[0])
        while lo < hi:
            mid = (lo + hi) // 2
            if block_time_index.get_block_timestamp(mid) >= target_ts:
                hi = mid
            else:
                lo = mid + 1
        return lo, int(block_time_index.get_block_timestamp(lo))

    wk_first_b, wk_first_ts = first_block_ge(week_start_ts)
    if int(block_time_index.latest_ts) >= week_next_start_ts:
        next_wk_b, _ = first_block_ge(week_next_start_ts)
        wk_last_b = max(wk_first_b, next_wk_b - 1)
        wk_last_ts = int(block_time_index.get_block_timestamp(wk_last_b))
    else:
        wk_last_b = int(block_time_index.latest_block)
        wk_last_ts = int(block_time_index.latest_ts)

    return {
        "week_first_block": wk_first_b,
        "week_first_block_timestamp": wk_first_ts,
        "week_first_block_utc": format_utc_iso(wk_first_ts),
        "week_last_block": wk_last_b,
        "week_last_block_timestamp": wk_last_ts,
        "week_last_block_utc": format_utc_iso(wk_last_ts),
    }


def build_weekly_source_from_index(
    settlements: list[Settlement],
    windows: list[tuple[int, int]],
    window_time_bounds: list[tuple[int, int]],
    class_by_payer: dict[str, str],
    seller_directory: dict[str, dict[str, Any]],
    meta: dict[str, Any],
    block_time_index: Any | None = None,
) -> dict[str, Any]:
    """Group rolling-index settlements and block-header windows by ISO week."""
    windows_by_week: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for (s_b, e_b), (s_t, e_t) in zip(windows, window_time_bounds):
        wk = iso_week_key(datetime.fromtimestamp(int(s_t), tz=timezone.utc))
        windows_by_week[wk].append(
            {
                "start_block": int(s_b),
                "end_block": int(e_b),
                "blocks": int(e_b) - int(s_b) + 1,
                "start_ts": int(s_t),
                "end_ts": int(e_t),
                "seconds": max(1, int(e_t) - int(s_t)),
                "start_utc": format_utc_iso(int(s_t)),
                "end_utc": format_utc_iso(int(e_t)),
            }
        )

    settlements_by_week: dict[str, list[Settlement]] = defaultdict(list)
    for s in settlements:
        wk = iso_week_key(datetime.fromtimestamp(int(s.timestamp), tz=timezone.utc))
        settlements_by_week[wk].append(s)

    weeks_out: dict[str, dict[str, Any]] = {}
    for wk in sorted(windows_by_week.keys()):
        wk_windows = sorted(windows_by_week[wk], key=lambda w: w["start_block"])
        wk_settlements = settlements_by_week.get(wk, [])
        if not wk_windows or not wk_settlements:
            continue
        wk_bounds = resolve_week_block_bounds(wk, block_time_index) if block_time_index is not None else None
        weeks_out[wk] = build_weekly_payload(
            week_key=wk,
            sampled_windows=wk_windows,
            settlements=wk_settlements,
            class_by_payer=class_by_payer,
            seller_directory=seller_directory,
            meta=meta,
            week_block_bounds=wk_bounds,
        )
    return {
        "generated_at": str(meta.get("generated_at") or datetime.now(timezone.utc).isoformat(timespec="seconds")),
        "weeks": weeks_out,
    }


def build_weekly_payload(
    week_key: str,
    sampled_windows: list[dict[str, Any]],
    settlements: list[Settlement],
    class_by_payer: dict[str, str],
    seller_directory: dict[str, dict[str, Any]],
    meta: dict[str, Any],
    week_block_bounds: dict[str, int | str] | None = None,
) -> dict[str, Any]:
    """Build the verifiable weekly data.json payload for a single ISO week."""
    if not sampled_windows:
        raise ValueError(f"No sampled block windows available for ISO week {week_key}")

    week_start_ts, week_end_ts, monday, sunday = iso_week_bounds_utc(week_key)
    ordered_windows = sorted(sampled_windows, key=lambda w: int(w["start_block"]))

    first_win = ordered_windows[0]
    last_win = ordered_windows[-1]
    first_block = int(first_win["start_block"])
    first_block_ts = int(first_win["start_ts"])
    last_block = int(last_win["end_block"])
    last_block_ts = int(last_win["end_ts"])

    blocks_sampled = sum(int(w["blocks"]) for w in ordered_windows)
    seconds_sampled = sum(int(w["seconds"]) for w in ordered_windows)

    # (a) Coverage of the sampled span: sampled blocks / (last sampled block - first sampled block + 1)
    sampled_span_blocks = max(1, last_block - first_block + 1)
    sampled_span_coverage_pct = round((blocks_sampled / sampled_span_blocks) * 100.0, 2)
    sampled_span_label = f"{sampled_span_coverage_pct:.2f}% of blocks between the first and last sample"

    # (b) Share of the ISO week: sampled blocks / (week_last_block - week_first_block + 1) from real block headers
    if week_block_bounds is not None:
        week_first_block = int(week_block_bounds["week_first_block"])
        week_first_block_ts = int(week_block_bounds["week_first_block_timestamp"])
        week_last_block = int(week_block_bounds["week_last_block"])
        week_last_block_ts = int(week_block_bounds["week_last_block_timestamp"])
    else:
        # Fallback only for synthetic unit tests that don't supply full-week boundary blocks
        week_first_block = first_block
        week_first_block_ts = first_block_ts
        week_last_block = last_block
        week_last_block_ts = last_block_ts

    week_total_blocks = max(1, week_last_block - week_first_block + 1)
    week_block_share_pct = round((blocks_sampled / week_total_blocks) * 100.0, 2)
    week_block_share_label = f"{week_block_share_pct:.2f}% of all blocks in the week"
    coverage_pct = week_block_share_pct

    # Complete only if the week has ended as of meta.generated_at (or now) and all its windows are in
    gen_iso = str(meta.get("generated_at") or datetime.now(timezone.utc).isoformat(timespec="seconds"))
    gen_ts = int(datetime.fromisoformat(gen_iso.replace("Z", "+00:00")).timestamp())
    is_complete = gen_ts > week_end_ts and len(ordered_windows) >= WINDOWS_PER_WEEK

    # Daily breakdown (all 7 days Mon..Sun)
    daily_map: dict[str, dict[str, Any]] = {}
    for offset in range(7):
        day_str = (monday + timedelta(days=offset)).isoformat()
        daily_map[day_str] = {
            "date": day_str,
            "script_payments": 0,
            "agent_payments": 0,
            "operator_test_payments": 0,
            "human_payments": 0,
            "insufficient_data_payments": 0,
            "classified_payments": 0,
            "total_payments": 0,
            "script_volume": 0.0,
            "agent_volume": 0.0,
            "operator_test_volume": 0.0,
            "human_volume": 0.0,
            "insufficient_data_volume": 0.0,
            "total_volume": 0.0,
        }

    # Per-seller aggregation for the week
    seller_acc: dict[str, dict[str, Any]] = {}
    unique_payers: set[str] = set()
    payers_by_class: dict[str, set[str]] = {c: set() for c in ALL_CLASSES}
    first_s: Settlement | None = None
    last_s: Settlement | None = None

    for s in settlements:
        cls = class_by_payer.get(s.payer.lower(), "insufficient_data")
        if cls not in ALL_CLASSES:
            cls = "insufficient_data"
        day_str = datetime.fromtimestamp(int(s.timestamp), tz=timezone.utc).date().isoformat()
        if day_str in daily_map:
            row = daily_map[day_str]
            row[f"{cls}_payments"] += 1
            if cls in CLASSIFIED_CLASSES:
                row["classified_payments"] += 1
            row["total_payments"] += 1
            row[f"{cls}_volume"] += float(s.amount_usdc)
            row["total_volume"] += float(s.amount_usdc)

        unique_payers.add(s.payer.lower())
        payers_by_class[cls].add(s.payer.lower())
        if first_s is None or (s.block_number, s.timestamp) < (first_s.block_number, first_s.timestamp):
            first_s = s
        if last_s is None or (s.block_number, s.timestamp) > (last_s.block_number, last_s.timestamp):
            last_s = s

        pt = s.pay_to.lower()
        sa = seller_acc.setdefault(
            pt,
            {
                "pay_to": pt,
                "settlements": 0,
                "usdc_volume": 0.0,
                "payers": set(),
                "script_settlements": 0,
                "agent_settlements": 0,
                "operator_test_settlements": 0,
                "human_settlements": 0,
                "insufficient_data_settlements": 0,
            },
        )
        sa["settlements"] += 1
        sa["usdc_volume"] += float(s.amount_usdc)
        sa["payers"].add(s.payer.lower())
        sa[f"{cls}_settlements"] += 1

    # Round daily volumes deterministically so sums match
    daily_rows: list[dict[str, Any]] = []
    for day_str in sorted(daily_map.keys()):
        row = daily_map[day_str]
        for k in (
            "script_volume",
            "agent_volume",
            "operator_test_volume",
            "human_volume",
            "insufficient_data_volume",
        ):
            row[k] = round(row[k], 4)
        row["total_volume"] = round(
            row["script_volume"]
            + row["agent_volume"]
            + row["operator_test_volume"]
            + row["human_volume"]
            + row["insufficient_data_volume"],
            4,
        )
        daily_rows.append(row)

    total_payments = sum(r["total_payments"] for r in daily_rows)
    classified_payments = sum(r["classified_payments"] for r in daily_rows)
    script_payments = sum(r["script_payments"] for r in daily_rows)
    agent_payments = sum(r["agent_payments"] for r in daily_rows)
    operator_test_payments = sum(r["operator_test_payments"] for r in daily_rows)
    human_payments = sum(r["human_payments"] for r in daily_rows)
    insufficient_data_payments = sum(r["insufficient_data_payments"] for r in daily_rows)

    total_volume = round(sum(r["total_volume"] for r in daily_rows), 4)
    script_volume = round(sum(r["script_volume"] for r in daily_rows), 4)
    agent_volume = round(sum(r["agent_volume"] for r in daily_rows), 4)
    operator_test_volume = round(sum(r["operator_test_volume"] for r in daily_rows), 4)
    human_volume = round(sum(r["human_volume"] for r in daily_rows), 4)
    insufficient_data_volume = round(sum(r["insufficient_data_volume"] for r in daily_rows), 4)

    # Top sellers sorted by weekly settlements desc, then usdc_volume desc, then pay_to asc
    sorted_sellers = sorted(
        seller_acc.values(),
        key=lambda x: (-x["settlements"], -x["usdc_volume"], x["pay_to"]),
    )
    top_sellers: list[dict[str, Any]] = []
    for rank, sa in enumerate(sorted_sellers[:15], 1):
        entry = seller_directory.get(sa["pay_to"]) or {}
        top_sellers.append(
            {
                "rank": rank,
                "pay_to": sa["pay_to"],
                "name": entry.get("name"),
                "url": entry.get("url"),
                "settlements": int(sa["settlements"]),
                "settlement_share": round(sa["settlements"] / total_payments, 4) if total_payments else 0.0,
                "usdc_volume": round(sa["usdc_volume"], 4),
                "distinct_payers": len(sa["payers"]),
                "script_settlements": int(sa["script_settlements"]),
                "agent_settlements": int(sa["agent_settlements"]),
                "operator_test_settlements": int(sa["operator_test_settlements"]),
                "human_settlements": int(sa["human_settlements"]),
                "insufficient_data_settlements": int(sa["insufficient_data_settlements"]),
            }
        )

    top3_settlements = sum(s["settlements"] for s in top_sellers[:3])
    top3_share = round(top3_settlements / total_payments, 4) if total_payments else 0.0
    script_payment_share = round(script_payments / classified_payments, 4) if classified_payments else 0.0
    usdc_metric = build_script_usdc_metric(script_volume, total_volume, insufficient_data_volume)

    span_start_str = datetime.fromtimestamp(first_block_ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")
    span_end_str = datetime.fromtimestamp(last_block_ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")
    window_summary = (
        f"sampled blocks span {span_start_str}–{span_end_str} UTC, "
        f"{blocks_sampled:,} blocks ({sampled_span_label}; {week_block_share_label})"
    )

    page_url = f"{CANONICAL_ORIGIN}/weekly/{week_key}/"
    data_url = f"{CANONICAL_ORIGIN}/weekly/{week_key}/data.json"
    chart_url = f"{CANONICAL_ORIGIN}/weekly/{week_key}/chart.png"

    finding_text = build_finding_text(
        week_key=week_key,
        script_payment_share=script_payment_share,
        script_payments=script_payments,
        classified_payments=classified_payments,
        top3_share=top3_share,
        top3_settlements=top3_settlements,
        total_payments=total_payments,
        script_usdc_share=usdc_metric["value"],
        script_volume=script_volume,
        total_volume=total_volume,
        unclassified_volume=insufficient_data_volume,
        total_sellers=len(sorted_sellers),
        window_summary=window_summary,
    )

    return {
        "meta": {
            "brand": "CipherHouse",
            "week": week_key,
            "generated_at": gen_iso,
            "network": "Base Mainnet",
            "chain_id": 8453,
            "usdc_contract": USDC_BASE,
            "timestamp_source": "block_header",
            "heuristic_version": str(meta.get("heuristic_version") or "2.1.0"),
            "page_url": page_url,
            "data_url": data_url,
            "chart_url": chart_url,
            "caveat": STANDING_CAVEAT,
            **({"rules": list(meta["rules"])} if meta.get("rules") else {}),
        },
        "window": {
            "iso_week": week_key,
            "week_start_date": monday.isoformat(),
            "week_end_date": sunday.isoformat(),
            "week_start_utc": format_utc_iso(week_start_ts),
            "week_end_utc": format_utc_iso(week_end_ts),
            "is_complete": is_complete,
            "windows_sampled": len(ordered_windows),
            "blocks_sampled": blocks_sampled,
            "seconds_sampled": seconds_sampled,
            "week_total_seconds": SECONDS_PER_WEEK,
            "sampled_span_blocks": sampled_span_blocks,
            "sampled_span_coverage_pct": sampled_span_coverage_pct,
            "sampled_span_label": sampled_span_label,
            "week_first_block": week_first_block,
            "week_first_block_timestamp": week_first_block_ts,
            "week_first_block_utc": format_utc_iso(week_first_block_ts),
            "week_last_block": week_last_block,
            "week_last_block_timestamp": week_last_block_ts,
            "week_last_block_utc": format_utc_iso(week_last_block_ts),
            "week_total_blocks": week_total_blocks,
            "week_block_share_pct": week_block_share_pct,
            "week_block_share_label": week_block_share_label,
            "coverage_pct": coverage_pct,
            "first_block": first_block,
            "first_block_timestamp": first_block_ts,
            "first_block_utc": format_utc_iso(first_block_ts),
            "last_block": last_block,
            "last_block_timestamp": last_block_ts,
            "last_block_utc": format_utc_iso(last_block_ts),
            "first_settlement_block": int(first_s.block_number) if first_s else None,
            "first_settlement_timestamp": int(first_s.timestamp) if first_s else None,
            "first_settlement_utc": format_utc_iso(int(first_s.timestamp)) if first_s else None,
            "last_settlement_block": int(last_s.block_number) if last_s else None,
            "last_settlement_timestamp": int(last_s.timestamp) if last_s else None,
            "last_settlement_utc": format_utc_iso(int(last_s.timestamp)) if last_s else None,
            "summary": window_summary,
        },
        "metrics": [
            {
                "id": "script_payment_share",
                "label": "Script-like share of classified payments",
                "value": script_payment_share,
                "display_value": fmt_pct(script_payment_share, 1),
                "numerator": script_payments,
                "denominator": classified_payments,
                "numerator_label": "script-like settlements",
                "denominator_label": "classified settlements",
                "unit": "ratio",
                "window_summary": window_summary,
                "check_json_key": "daily_breakdown",
                "check_formula": "sum(daily_breakdown[].script_payments) / sum(daily_breakdown[].classified_payments)",
            },
            {
                "id": "top3_seller_settlement_share",
                "label": "Top 3 sellers' share of settlements",
                "value": top3_share,
                "display_value": fmt_pct(top3_share, 1),
                "numerator": top3_settlements,
                "denominator": total_payments,
                "numerator_label": "settlements to top 3 payTo addresses",
                "denominator_label": "total sampled settlements",
                "unit": "ratio",
                "window_summary": window_summary,
                "check_json_key": "top_sellers",
                "check_formula": "sum(top_sellers[0..2].settlements) / sum(daily_breakdown[].total_payments)",
            },
            {**usdc_metric, "window_summary": window_summary},
        ],
        "totals": {
            "unique_payers": len(unique_payers),
            "payers_by_class": {c: len(p) for c, p in payers_by_class.items()},
            "total_sellers_observed": len(sorted_sellers),
            "total_payments": total_payments,
            "classified_payments": classified_payments,
            "script_payments": script_payments,
            "agent_payments": agent_payments,
            "operator_test_payments": operator_test_payments,
            "human_payments": human_payments,
            "insufficient_data_payments": insufficient_data_payments,
            "total_volume": total_volume,
            "script_volume": script_volume,
            "agent_volume": agent_volume,
            "operator_test_volume": operator_test_volume,
            "human_volume": human_volume,
            "insufficient_data_volume": insufficient_data_volume,
        },
        "finding": finding_text,
        "daily_breakdown": daily_rows,
        "top_sellers": top_sellers,
        "sampled_windows": ordered_windows,
    }


FLEET_RULE_NOTE = (
    "Groups of 20 or more wallets that share one funder and pay one seller the same amount on a fixed "
    "schedule count as script from this week on. Earlier weekly snapshots were classified without that rule, "
    "so their script shares are not directly comparable."
)


# Below this, the settlement share and the USDC share read as "about the same": no gap is claimed.
USDC_GAP_MIN = 0.05


def build_script_usdc_metric(script_volume: float, total_volume: float, unclassified_volume: float) -> dict[str, Any]:
    """Script-like share of the USDC paid by classified wallets; unclassified USDC is kept as its own figure."""
    classified = round(total_volume - unclassified_volume, 4)
    share = round(script_volume / classified, 4) if classified > 0 else 0.0
    return {
        "id": "script_usdc_share",
        "label": "Script-like share of classified USDC",
        "value": share,
        "display_value": fmt_pct(share, 1),
        "numerator": script_volume,
        "denominator": classified,
        "numerator_label": "USDC from script-like payers",
        "denominator_label": "USDC from classified payers",
        "unclassified_usdc": unclassified_volume,
        "total_usdc": total_volume,
        "unit": "ratio",
        "check_json_key": "daily_breakdown",
        "check_formula": (
            "sum(daily_breakdown[].script_volume) / "
            "(sum(daily_breakdown[].total_volume) - sum(daily_breakdown[].insufficient_data_volume))"
        ),
    }


def build_finding_text(
    *,
    week_key: str,
    script_payment_share: float,
    script_payments: int,
    classified_payments: int,
    top3_share: float,
    top3_settlements: int,
    total_payments: int,
    script_usdc_share: float,
    script_volume: float,
    total_volume: float,
    unclassified_volume: float,
    total_sellers: int,
    window_summary: str,
) -> str:
    """Plain-English finding following human-craft CipherHouse tone."""
    joiner = "while accounting" if abs(script_payment_share - script_usdc_share) >= USDC_GAP_MIN else "and"
    return (
        f"In ISO week {week_key} on Base mainnet, script-like wallets accounted for "
        f"{fmt_pct(script_payment_share, 1)} of classified x402 settlements "
        f"({fmt_int(script_payments)} of {fmt_int(classified_payments)}), {joiner} for "
        f"{fmt_pct(script_usdc_share, 1)} of classified USDC volume "
        f"({fmt_usd(script_volume)} of {fmt_usd(total_volume - unclassified_volume)}). "
        f"Another {fmt_usd(unclassified_volume)} of the {fmt_usd(total_volume)} sampled USDC "
        f"came from wallets we could not classify. "
        f"Settlement volume concentrated heavily at the top: the 3 busiest payTo endpoints took "
        f"{fmt_pct(top3_share, 1)} of all sampled settlements "
        f"({fmt_int(top3_settlements)} of {fmt_int(total_payments)} across {fmt_int(total_sellers)} observed sellers). "
        f"This snapshot is a stratified block sample, not a full-chain scan ({window_summary}). "
        f"{STANDING_CAVEAT}"
    )


def render_weekly_share_png(payload: dict[str, Any], out_path: Path) -> None:
    """Render the 1200x630 share card of a complete week (the /weekly/ social preview)."""
    win = payload["window"]
    totals = payload["totals"]
    metric = {m["id"]: m for m in payload["metrics"]}["top3_seller_settlement_share"]
    total = int(metric["denominator"])
    top = [int(x["settlements"]) for x in payload["top_sellers"][:3]]
    if len(top) != 3 or sum(top) != int(metric["numerator"]):
        raise ValueError("top sellers do not add up to the top-3 metric")

    img = Image.new("RGB", (1200, 630), "#141413")
    draw = ImageDraw.Draw(img)
    ink, muted = "#EDEAE2", "#A39E93"

    def text(x: float, y: int, value: str, size: int, fill: str = ink, weight: int = 400) -> None:
        draw.text((x, y), value, font=share_font(size, weight), fill=fill, anchor="ls")

    days = [date.fromisoformat(win[k]) for k in ("week_start_date", "week_end_date")]
    first, last = (f"{d.strftime('%b')} {d.day}" for d in days)
    text(80, 104, f"Base x402, week of {first} to {last}", 30, muted)
    draw_share_brand(draw, 104)
    text(80, 186, "Three sellers took", 64, weight=600)
    text(80, 258, f"{metric['display_value']} of sampled payments", 64, weight=600)

    def segment(x0: int, x1: int, fill: str, label: str, value: str, colour: str) -> None:
        draw.rectangle((x0, 304, x1, 424), fill=fill)
        width = max(draw.textlength(label, font=share_font(28, 600)), draw.textlength(value, font=share_font(32, 600)))
        if width + 30 <= x1 - x0:
            text(x0 + 18, 356, label, 28, colour, 600)
            text(x0 + 18, 396, value, 32, colour, 600)

    x = 80
    for count, fill, label in zip(top, ("#E0963E", "#C27F30", "#A06826"), ("Top seller", "2nd", "3rd")):
        end = x + round(1040 * count / total)
        segment(x, max(x, end - 4), fill, label, f"{100 * count / total:.1f}%", "#141413")
        x = end
    others = int(totals["total_sellers_observed"]) - 3
    segment(x, 1119, "#3A3833", f"{others:,} other sellers", f"{100 * (total - sum(top)) / total:.1f}%", ink)

    text(80, 484, f"{total:,} payments seen, {totals['unique_payers']:,} payers", 32)
    text(80, 540, f"Block sample covering {win['week_block_share_pct']}% of the week, not a full scan.", 28, muted)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(f".{out_path.name}.{os.getpid()}.tmp.png")
    img.save(tmp, format="PNG", optimize=True)
    os.replace(tmp, out_path)


def render_weekly_chart_png(payload: dict[str, Any], out_path: Path) -> None:
    """Render a deterministic 1200x675 PNG chart using matplotlib and CipherHouse palette."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.ticker import FuncFormatter

    daily = payload["daily_breakdown"]
    win = payload["window"]
    week_key = payload["meta"]["week"]
    totals = payload["totals"]

    dates = [r["date"] for r in daily]
    x_labels = [datetime.strptime(d, "%Y-%m-%d").strftime("%a\n%b %d") for d in dates]
    x = list(range(len(dates)))

    series = [
        ("script", "Script-like", "#E0963E", [int(r["script_payments"]) for r in daily]),
        ("agent", "Agent-like", "#6A8242", [int(r["agent_payments"]) for r in daily]),
        ("operator_test", "Operator test", "#5B8E8A", [int(r["operator_test_payments"]) for r in daily]),
        ("human", "Human-like", "#B2C0CC", [int(r["human_payments"]) for r in daily]),
        ("insufficient_data", "Insufficient data", "#6E6A61", [int(r["insufficient_data_payments"]) for r in daily]),
    ]
    bar_totals = [int(r["total_payments"]) for r in daily]
    max_total = max(bar_totals) if bar_totals else 1

    bg = "#141413"
    ink = "#EDEAE2"
    ink_muted = "#A39E93"
    grid_col = "#2B2A26"
    spine_col = "#3A3833"

    plt.rcParams["font.family"] = "DejaVu Sans"
    plt.rcParams["axes.edgecolor"] = spine_col
    plt.rcParams["axes.linewidth"] = 0.9

    fig, ax = plt.subplots(figsize=(12.0, 6.75), dpi=100)
    fig.patch.set_facecolor(bg)
    ax.set_facecolor(bg)

    bottoms = [0] * len(dates)
    bar_width = 0.56
    for _key, label, color, vals in series:
        ax.bar(
            x,
            vals,
            width=bar_width,
            bottom=bottoms,
            color=color,
            label=label,
            linewidth=0,
            zorder=3,
        )
        bottoms = [b + v for b, v in zip(bottoms, vals)]

    # Honest Y-axis starting at 0 with clean headroom for direct bar labels
    y_top = max(10, int(max_total * 1.22))
    ax.set_ylim(0, y_top)
    ax.yaxis.grid(True, color=grid_col, linewidth=0.8, zorder=0)
    ax.set_axisbelow(True)

    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.spines["left"].set_color(spine_col)
    ax.spines["bottom"].set_color(spine_col)

    ax.set_xticks(x)
    ax.set_xticklabels(x_labels, fontsize=11, color=ink)
    ax.tick_params(axis="x", length=0, pad=10)
    ax.tick_params(axis="y", colors=ink_muted, labelsize=10.5, length=0, pad=8)
    ax.yaxis.set_major_formatter(FuncFormatter(lambda v, _pos: f"{int(v):,}"))
    ax.set_ylabel("Sampled settlements", color=ink_muted, fontsize=11, labelpad=10)

    # Direct labels above each bar: total settlements + script %
    for idx, (tot, row) in enumerate(zip(bar_totals, daily)):
        cls_tot = int(row["classified_payments"])
        scr_pct = (int(row["script_payments"]) / cls_tot * 100.0) if cls_tot > 0 else 0.0
        lbl = f"{tot:,}\n({scr_pct:.0f}% script)" if tot > 0 else "0"
        ax.text(
            idx,
            tot + y_top * 0.018,
            lbl,
            ha="center",
            va="bottom",
            fontsize=9.5,
            color=ink,
            linespacing=1.25,
            zorder=4,
        )

    # Header block: title + window subtitle
    fig.text(
        0.075,
        0.925,
        f"Base x402 settlements by payer class — Week {week_key}",
        fontsize=18,
        fontweight="bold",
        color=ink,
        ha="left",
        va="top",
    )
    fig.text(
        0.075,
        0.872,
        (
            f"Sampled {win['first_block_utc'][:16].replace('T', ' ')}–{win['last_block_utc'][:16].replace('T', ' ')} UTC · "
            f"{win['blocks_sampled']:,} blocks ({win['sampled_span_coverage_pct']:.2f}% of span · "
            f"{win['week_block_share_pct']:.2f}% of week) · {totals['total_payments']:,} settlements"
        ),
        fontsize=10.5,
        color=ink_muted,
        ha="left",
        va="top",
    )

    usdc = {m["id"]: m for m in payload["metrics"]}["script_usdc_share"]
    fig.text(
        0.075,
        0.838,
        (
            f"Script-like share of classified USDC: {usdc['display_value']} · "
            f"unclassified USDC: {fmt_usd(usdc['unclassified_usdc'])}"
        ),
        fontsize=12,
        color=ink,
        ha="left",
        va="top",
    )

    # Clean horizontal legend under subtitle
    leg = ax.legend(
        loc="upper left",
        bbox_to_anchor=(-0.01, 1.11),
        ncol=5,
        frameon=False,
        fontsize=10.5,
        handlelength=1.1,
        handletextpad=0.5,
        columnspacing=1.5,
    )
    for text in leg.get_texts():
        text.set_color(ink)

    # Footer attribution + standing caveat
    fig.text(
        0.075,
        0.032,
        f"CipherHouse · Base mainnet x402 USDC · {STANDING_CAVEAT}",
        fontsize=9.5,
        color=ink_muted,
        ha="left",
        va="bottom",
    )
    fig.text(
        0.955,
        0.032,
        f"x402.ratingplay.cc/weekly/{week_key}/",
        fontsize=9.5,
        color=ink_muted,
        ha="right",
        va="bottom",
    )

    fig.subplots_adjust(left=0.095, right=0.955, top=0.725, bottom=0.155)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(f".{out_path.name}.{os.getpid()}.tmp.png")
    fig.savefig(tmp, dpi=100, facecolor=bg)
    plt.close(fig)
    os.replace(tmp, out_path)


def render_weekly_page_html(
    payload: dict[str, Any],
    all_weeks: list[dict[str, Any]],
    canonical_origin: str = CANONICAL_ORIGIN,
) -> str:
    """Render static HTML for /weekly/<yyyy-ww>/index.html."""
    meta = payload["meta"]
    win = payload["window"]
    metrics = payload["metrics"]
    totals = payload["totals"]
    daily = payload["daily_breakdown"]
    top_sellers = payload["top_sellers"]
    sampled_windows = payload["sampled_windows"]

    week_key = meta["week"]
    generated_at_iso = meta["generated_at"]
    data_as_of = format_utc_label(generated_at_iso)
    heuristic_version = meta.get("heuristic_version", "2.1.0")

    canonical_url = f"{canonical_origin}/weekly/{week_key}/"
    chart_abs_url = f"{canonical_origin}/weekly/{week_key}/chart.png"
    data_rel_url = f"/weekly/{week_key}/data.json"

    page_title = f"x402 on Base — Week {week_key} — CipherHouse"
    page_desc = (
        f"Base mainnet x402 weekly snapshot for ISO week {week_key} "
        f"({win['week_start_date']} to {win['week_end_date']}): "
        f"{metrics[0]['display_value']} script-like classified payments, "
        f"{metrics[1]['display_value']} top-3 seller concentration, "
        f"{metrics[2]['display_value']} script-like share of classified USDC."
    )

    # 3-card headline strip
    metric_cards: list[str] = []
    for m in metrics:
        if m["id"] == "script_usdc_share":
            ratio_text = (f"{fmt_usd(m['numerator'])} / {fmt_usd(m['denominator'])} classified USDC"
                          f" · unclassified {fmt_usd(m['unclassified_usdc'])}")
        else:
            ratio_text = f"{fmt_int(m['numerator'])} / {fmt_int(m['denominator'])} {m['denominator_label']}"
        anchor = "#daily-table" if m["check_json_key"] == "daily_breakdown" else "#sellers-table"
        metric_cards.append(
            f'        <div class="stat-cell" data-metric-id="{html.escape(m["id"])}">\n'
            f'          <div class="stat-label">{html.escape(m["label"])}</div>\n'
            f'          <div class="stat-line"><span class="stat-value">{html.escape(m["display_value"])}</span></div>\n'
            f'          <div class="stat-sub">{html.escape(ratio_text)}</div>\n'
            f'          <div class="weekly-metric-meta">{html.escape(m["window_summary"])}</div>\n'
            f'          <div class="weekly-metric-links">\n'
            f'            <a href="{anchor}">Inspect table</a> &middot; '
            f'<a href="{data_rel_url}" target="_blank" rel="noopener">data.json ({html.escape(m["check_json_key"])})</a>\n'
            f"          </div>\n"
            f"        </div>"
        )
    metric_cards_html = "\n".join(metric_cards)

    # Daily table rows
    daily_rows_html_parts: list[str] = []
    for r in daily:
        cls_p = int(r["classified_payments"])
        scr_share = (int(r["script_payments"]) / cls_p) if cls_p > 0 else 0.0
        daily_rows_html_parts.append(
            "            <tr>\n"
            f'              <td class="mono cell-primary" data-label="Date (UTC)">{html.escape(r["date"])}</td>\n'
            f'              <td class="num" data-label="Script">{fmt_int(r["script_payments"])}</td>\n'
            f'              <td class="num" data-label="Agent">{fmt_int(r["agent_payments"])}</td>\n'
            f'              <td class="num" data-label="Op-test">{fmt_int(r["operator_test_payments"])}</td>\n'
            f'              <td class="num" data-label="Human">{fmt_int(r["human_payments"])}</td>\n'
            f'              <td class="num muted-pct" data-label="Insuff.">{fmt_int(r["insufficient_data_payments"])}</td>\n'
            f'              <td class="num" data-label="Total"><strong>{fmt_int(r["total_payments"])}</strong></td>\n'
            f'              <td class="num" data-label="Script % (cls.)">{fmt_pct(scr_share, 1)}</td>\n'
            f'              <td class="num" data-label="USDC">{fmt_usd(r["total_volume"])}</td>\n'
            "            </tr>"
        )
    daily_rows_html = "\n".join(daily_rows_html_parts)

    # Top sellers table rows (top 10)
    seller_rows_html_parts: list[str] = []
    for s in top_sellers[:10]:
        pay_to = s["pay_to"]
        has_name = bool(s.get("name"))
        label = s.get("name") or short_addr(pay_to)
        seller_page_exists = (ROOT / "public" / "seller" / pay_to / "index.html").exists()
        if seller_page_exists:
            name_cell = f'<a href="/seller/{pay_to}/">{html.escape(label)}</a>'
        else:
            name_cell = f'<a href="https://basescan.org/address/{pay_to}" target="_blank" rel="noopener noreferrer">{html.escape(label)}</a>'
        suffix = f' <span class="mono muted-pct">{html.escape(short_addr(pay_to))}</span>' if has_name else ""
        seller_rows_html_parts.append(
            "            <tr>\n"
            f'              <td class="num" data-label="Rank">#{int(s["rank"])}</td>\n'
            f'              <td class="cell-primary" data-label="Seller (payTo)">{name_cell}{suffix}</td>\n'
            f'              <td class="num" data-label="Settlements">{fmt_int(s["settlements"])}</td>\n'
            f'              <td class="num" data-label="Share">{fmt_pct(s["settlement_share"], 1)}</td>\n'
            f'              <td class="num" data-label="Payer addrs">{fmt_int(s["distinct_payers"])}</td>\n'
            f'              <td class="num" data-label="USDC">{fmt_usd(s["usdc_volume"])}</td>\n'
            "            </tr>"
        )
    seller_rows_html = "\n".join(seller_rows_html_parts)

    # Sampled windows evidence rows
    win_rows_parts: list[str] = []
    for idx, w in enumerate(sampled_windows, 1):
        win_rows_parts.append(
            "            <tr>\n"
            f'              <td class="num cell-primary" data-label="Window">#{idx}</td>\n'
            f'              <td class="mono" data-label="Block range">{fmt_int(w["start_block"])} &ndash; {fmt_int(w["end_block"])}</td>\n'
            f'              <td class="num" data-label="Blocks">{fmt_int(w["blocks"])}</td>\n'
            f'              <td class="mono" data-label="Start (UTC)">{html.escape(w["start_utc"].replace("T", " ").replace("+00:00", " UTC"))}</td>\n'
            f'              <td class="mono" data-label="End (UTC)">{html.escape(w["end_utc"].replace("T", " ").replace("+00:00", " UTC"))}</td>\n'
            "            </tr>"
        )
    win_rows_html = "\n".join(win_rows_parts)

    # Weeks built before method 2.1.0 counted EIP-3009 only and keep that wording.
    scope_word = "x402" if settlement_scope_label(heuristic_version).endswith("upto") else "EIP-3009"
    status_note = "Frozen completed week" if win["is_complete"] else "Open week (updates paused)"

    rules_note_html = (
        f'\n      <p class="method-note">{html.escape(FLEET_RULE_NOTE)}</p>' if "fleet_rule" in (meta.get("rules") or []) else ""
    )

    # Archive links if multiple weeks exist
    week_nav_links = " &middot; ".join(
        f'<a href="/weekly/{html.escape(w["week"])}/"{" class=\"active-week\"" if w["week"] == week_key else ""}>{html.escape(w["week"])}</a>'
        for w in all_weeks
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{html.escape(page_title)}</title>
  <meta name="description" content="{html.escape(page_desc, quote=True)}" />
  <meta property="og:type" content="article" />
  <meta property="og:url" content="{html.escape(canonical_url, quote=True)}" />
  <meta property="og:title" content="{html.escape(page_title, quote=True)}" />
  <meta property="og:description" content="{html.escape(page_desc, quote=True)}" />
  <meta property="og:image" content="{html.escape(chart_abs_url, quote=True)}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="675" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="{html.escape(page_title, quote=True)}" />
  <meta name="twitter:description" content="{html.escape(page_desc, quote=True)}" />
  <meta name="twitter:image" content="{html.escape(chart_abs_url, quote=True)}" />
  <link rel="canonical" href="{html.escape(canonical_url, quote=True)}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/fonts/fonts.css" />
  <link rel="stylesheet" href="/styles.css" />
  <script defer src="https://analytics.ratingplay.cc/script.js" data-website-id="609dc5ec-318d-47c8-9d76-6c12f71d0797" data-domains="x402.ratingplay.cc,cipherhouse-x402-classifier.pages.dev" data-before-send="buyIntentFilter"></script>
  <script src="/buy-filter.js"></script>
</head>
<body>
  <header class="site-header">
    <div class="container topbar">
      <div class="topbar-left">
        <a class="wordmark" href="/">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect x="1" y="1" width="5" height="5" fill="#E0963E" />
            <rect x="8" y="1" width="5" height="5" fill="#6A8242" />
            <rect x="1" y="8" width="5" height="5" fill="#B2C0CC" />
            <rect x="8" y="8" width="5" height="5" fill="#6E6A61" />
          </svg>
          <span>CipherHouse</span>
        </a>
        <nav class="site-nav" aria-label="Primary">
          <a class="nav-link" href="/">Payer overview</a>
          <a class="nav-link" href="/sellers">Top sellers</a>
          <a class="nav-link active" href="/weekly/" aria-current="page">Weekly</a>
        </nav>
      </div>
      <div class="topbar-right">
        <div class="meta-badge" id="dataAsOfBadge">Data as of {html.escape(data_as_of)}</div>
        <a class="btn-primary" href="{data_rel_url}" target="_blank" rel="noopener">data.json</a>
      </div>
    </div>
  </header>

  <main class="container">
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <a href="/weekly/">&larr; All weekly snapshots</a>
      <span class="breadcrumb-sep">&middot;</span>
      <span>{html.escape(status_note)}</span>
    </nav>

    <div class="context-bar">
      <div class="context-title">
        <h1>x402 on Base &mdash; Week {html.escape(week_key)}</h1>
        <p class="context-summary">
          ISO week {html.escape(week_key)} ({html.escape(win["week_start_date"])} to {html.escape(win["week_end_date"])} UTC) &middot;
          {html.escape(win["summary"][:1].upper() + win["summary"][1:])} &middot;
          Blocks {fmt_int(win["first_block"])}&ndash;{fmt_int(win["last_block"])}
        </p>
      </div>
    </div>

    <section class="dashboard-frame" aria-label="Three weekly numbers">
      <div class="stats-strip cols-3">
{metric_cards_html}
      </div>
    </section>

    <section class="data-section" aria-label="Weekly summary">
      <div class="section-head">
        <div>
          <h2>Finding</h2>
        </div>
        <a class="section-link" href="{data_rel_url}" target="_blank" rel="noopener">Verify in data.json &rarr;</a>
      </div>
      <p class="weekly-finding">{html.escape(payload["finding"])}</p>{rules_note_html}
    </section>

    <section class="data-section" aria-label="Daily settlements chart">
      <div class="section-head">
        <div>
          <h2>Daily settlements by payer class</h2>
          <p class="section-sub">Base mainnet {scope_word} USDC settlements across the {int(win["windows_sampled"])} sampled 500-second windows in week {html.escape(week_key)}.</p>
        </div>
        <a class="section-link" href="/weekly/{html.escape(week_key)}/chart.png" target="_blank" rel="noopener">Open PNG (1200&times;675) &rarr;</a>
      </div>
      <figure class="weekly-chart-figure">
        <img
          src="/weekly/{html.escape(week_key)}/chart.png"
          alt="Stacked bar chart of Base x402 daily settlements by payer class for ISO week {html.escape(week_key)}"
          width="1200"
          height="675"
          class="weekly-chart-img"
        />
      </figure>
    </section>

    <section class="data-section" id="daily-table" aria-label="Daily breakdown table">
      <div class="section-head">
        <div>
          <h2>Daily breakdown</h2>
          <p class="section-sub">Checkable rows matching <code>daily_breakdown</code> in <a href="{data_rel_url}" target="_blank" rel="noopener">data.json</a>.</p>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table mobile-card-table">
          <thead>
            <tr>
              <th>Date (UTC)</th>
              <th class="num">Script</th>
              <th class="num">Agent</th>
              <th class="num">Op-test</th>
              <th class="num">Human</th>
              <th class="num">Insuff.</th>
              <th class="num">Total</th>
              <th class="num">Script % (cls.)</th>
              <th class="num">USDC</th>
            </tr>
          </thead>
          <tbody>
{daily_rows_html}
          </tbody>
          <tfoot>
            <tr class="row-total">
              <td class="mono cell-primary" data-label="Summary">Week {html.escape(week_key)}</td>
              <td class="num" data-label="Script">{fmt_int(totals["script_payments"])}</td>
              <td class="num" data-label="Agent">{fmt_int(totals["agent_payments"])}</td>
              <td class="num" data-label="Op-test">{fmt_int(totals["operator_test_payments"])}</td>
              <td class="num" data-label="Human">{fmt_int(totals["human_payments"])}</td>
              <td class="num muted-pct" data-label="Insuff.">{fmt_int(totals["insufficient_data_payments"])}</td>
              <td class="num" data-label="Total"><strong>{fmt_int(totals["total_payments"])}</strong></td>
              <td class="num" data-label="Script % (cls.)"><strong>{html.escape(metrics[0]["display_value"])}</strong></td>
              <td class="num" data-label="USDC"><strong>{fmt_usd(totals["total_volume"])}</strong></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>

    <section class="data-section" id="sellers-table" aria-label="Top sellers in week">
      <div class="section-head">
        <div>
          <h2>Top sellers in week {html.escape(week_key)}</h2>
          <p class="section-sub">Top {min(10, len(top_sellers))} of {fmt_int(totals["total_sellers_observed"])} observed <code>payTo</code> addresses, matching <code>top_sellers</code> in <a href="{data_rel_url}" target="_blank" rel="noopener">data.json</a>.</p>
        </div>
        <a class="section-link" href="/sellers">30-day seller ranking &rarr;</a>
      </div>
      <div class="table-wrap">
        <table class="data-table mobile-card-table">
          <thead>
            <tr>
              <th class="num">Rank</th>
              <th>Seller (payTo)</th>
              <th class="num">Settlements</th>
              <th class="num">Share</th>
              <th class="num">Payer addrs</th>
              <th class="num">USDC</th>
            </tr>
          </thead>
          <tbody>
{seller_rows_html}
          </tbody>
        </table>
      </div>
    </section>

    <section class="data-section" id="block-windows" aria-label="Sampled block windows">
      <div class="section-head">
        <div>
          <h2>Sampled block windows</h2>
          <p class="section-sub">
            Timestamps fetched directly from Base mainnet block headers (<code>eth_getBlockByNumber</code>), never inferred from assumed block times.
            Sampled span: {fmt_int(win["blocks_sampled"])} / {fmt_int(win["sampled_span_blocks"])} blocks ({html.escape(win["sampled_span_label"])}, blocks {fmt_int(win["first_block"])}&ndash;{fmt_int(win["last_block"])}).
            Full ISO week: {fmt_int(win["blocks_sampled"])} / {fmt_int(win["week_total_blocks"])} blocks ({html.escape(win["week_block_share_label"])}, blocks {fmt_int(win["week_first_block"])}&ndash;{fmt_int(win["week_last_block"])}).
          </p>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table mobile-card-table">
          <thead>
            <tr>
              <th class="num">#</th>
              <th>Block range</th>
              <th class="num">Blocks</th>
              <th>Start block (UTC)</th>
              <th>End block (UTC)</th>
            </tr>
          </thead>
          <tbody>
{win_rows_html}
          </tbody>
        </table>
      </div>
      <p class="method-note">
        Archive: {week_nav_links}. <a href="/#method">Read the full classification rule set</a>.
      </p>
    </section>
  </main>

  <footer class="site-footer">
    <div class="container footer-grid">
      <div class="footer-row">
        <span>CipherHouse &mdash; Public onchain analytics for Base x402 settlements</span>
        <span class="footer-links">
          <a href="https://github.com/cipherhouse-hq" target="_blank" rel="noopener noreferrer">GitHub</a>
          <a href="https://x.com/cipher__house" target="_blank" rel="noopener noreferrer">@cipher__house</a>
          <a href="https://cipherhouse-hq.github.io/" target="_blank" rel="noopener noreferrer">Hub</a>
          <a href="https://github.com/cipherhouse-hq/x402-traffic-classifier/issues" target="_blank" rel="noopener noreferrer">Contact</a>
        </span>
      </div>
      <div class="footer-row">
        <span class="footer-links">
          <span>Data and API:</span>
          <a href="{data_rel_url}" target="_blank" rel="noopener">weekly data.json</a>
          <a href="/data/dashboard.json" target="_blank" rel="noopener">dashboard.json</a>
          <a href="/api/metrics" target="_blank" rel="noopener">/api/metrics</a>
        </span>
        <span>Base mainnet &middot; {html.escape(settlement_scope_label(heuristic_version))} &middot; Heuristic v{html.escape(heuristic_version)}</span>
      </div>
    </div>
  </footer>
</body>
</html>
"""


def render_weekly_index_html(
    weeks: list[dict[str, Any]],
    generated_at_iso: str,
    heuristic_version: str = "2.1.0",
    canonical_origin: str = CANONICAL_ORIGIN,
    share_week: str | None = None,
) -> str:
    """Render static HTML for /weekly/index.html listing all ISO weeks newest first."""
    ordered = sorted(weeks, key=lambda w: w["week"], reverse=True)
    data_as_of = format_utc_label(generated_at_iso) if generated_at_iso else "Unknown"
    canonical_url = f"{canonical_origin}/weekly/"
    latest_chart = (
        f"{canonical_origin}/weekly/{share_week}/og.png" if share_week else f"{canonical_origin}/og.png"
    )
    page_title = "Weekly x402 on Base snapshots — CipherHouse"
    page_desc = (
        "Weekly Base mainnet x402 settlement snapshots: script-like payment share, "
        "top-3 seller concentration, and USDC volume breakdown with verifiable JSON."
    )

    # Weeks classified with different rules are marked, so their script shares are not read as a trend.
    mixed_rules = len({tuple(w.get("rules") or []) for w in ordered}) > 1
    rows_parts: list[str] = []
    for w in ordered:
        wk = w["week"]
        status = "Frozen" if w.get("is_complete") else "Open"
        mark = " &dagger;" if mixed_rules and "fleet_rule" in (w.get("rules") or []) else ""
        rows_parts.append(
            "            <tr>\n"
            f'              <td class="mono cell-primary" data-label="ISO week"><a href="/weekly/{html.escape(wk)}/"><strong>{html.escape(wk)}</strong></a></td>\n'
            f'              <td data-label="Dates (UTC)">{html.escape(w["week_start_date"])} &ndash; {html.escape(w["week_end_date"])}</td>\n'
            f'              <td class="num" data-label="Script % (cls.)">{html.escape(w["script_payment_share_display"])}{mark}</td>\n'
            f'              <td class="num" data-label="Top-3 sellers">{html.escape(w["top3_seller_share_display"])}</td>\n'
            f'              <td class="num" data-label="Script % of cls. USDC">{html.escape(w["script_usdc_share_display"])}{mark}</td>\n'
            f'              <td class="num" data-label="Settlements">{fmt_int(w["total_payments"])}</td>\n'
            f'              <td class="num" data-label="Coverage">{w["coverage_pct"]:.2f}%</td>\n'
            f'              <td data-label="Status"><span>{html.escape(status)} &middot; <a href="/weekly/{html.escape(wk)}/data.json" target="_blank" rel="noopener">JSON</a></span></td>\n'
            "            </tr>"
        )
    rows_html = "\n".join(rows_parts)
    rules_note = (f'      <p class="method-note">&dagger; {html.escape(FLEET_RULE_NOTE)}</p>\n'
                  if any("fleet_rule" in (w.get("rules") or []) for w in ordered) and mixed_rules else "")

    latest_cta = (
        f'<a class="btn-primary" href="/weekly/{html.escape(ordered[0]["week"])}/">Latest: {html.escape(ordered[0]["week"])}</a>'
        if ordered
        else '<a class="btn-primary" href="/">Payer overview</a>'
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{html.escape(page_title)}</title>
  <meta name="description" content="{html.escape(page_desc, quote=True)}" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="{html.escape(canonical_url, quote=True)}" />
  <meta property="og:title" content="{html.escape(page_title, quote=True)}" />
  <meta property="og:description" content="{html.escape(page_desc, quote=True)}" />
  <meta property="og:image" content="{html.escape(latest_chart, quote=True)}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="{html.escape(page_title, quote=True)}" />
  <meta name="twitter:description" content="{html.escape(page_desc, quote=True)}" />
  <meta name="twitter:image" content="{html.escape(latest_chart, quote=True)}" />
  <link rel="canonical" href="{html.escape(canonical_url, quote=True)}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/fonts/fonts.css" />
  <link rel="stylesheet" href="/styles.css" />
  <script defer src="https://analytics.ratingplay.cc/script.js" data-website-id="609dc5ec-318d-47c8-9d76-6c12f71d0797" data-domains="x402.ratingplay.cc,cipherhouse-x402-classifier.pages.dev" data-before-send="buyIntentFilter"></script>
  <script src="/buy-filter.js"></script>
</head>
<body>
  <header class="site-header">
    <div class="container topbar">
      <div class="topbar-left">
        <a class="wordmark" href="/">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect x="1" y="1" width="5" height="5" fill="#E0963E" />
            <rect x="8" y="1" width="5" height="5" fill="#6A8242" />
            <rect x="1" y="8" width="5" height="5" fill="#B2C0CC" />
            <rect x="8" y="8" width="5" height="5" fill="#6E6A61" />
          </svg>
          <span>CipherHouse</span>
        </a>
        <nav class="site-nav" aria-label="Primary">
          <a class="nav-link" href="/">Payer overview</a>
          <a class="nav-link" href="/sellers">Top sellers</a>
          <a class="nav-link active" href="/weekly/" aria-current="page">Weekly</a>
        </nav>
      </div>
      <div class="topbar-right">
        <div class="meta-badge" id="dataAsOfBadge">Data as of {html.escape(data_as_of)}</div>
        {latest_cta}
      </div>
    </div>
  </header>

  <main class="container">
    <div class="context-bar">
      <div class="context-title">
        <h1>x402 on Base &mdash; Weekly snapshots</h1>
        <p class="context-summary">
          One checkable snapshot per ISO week from Base mainnet x402 USDC settlements. Past completed weeks stay frozen.
        </p>
      </div>
    </div>

    <section class="data-section" aria-label="Weekly snapshots archive">
      <div class="table-wrap">
        <table class="data-table mobile-card-table">
          <thead>
            <tr>
              <th>ISO week</th>
              <th>Dates (UTC)</th>
              <th class="num">Script % (cls.)</th>
              <th class="num">Top-3 sellers</th>
              <th class="num">Script % of cls. USDC</th>
              <th class="num">Settlements</th>
              <th class="num">Coverage</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
{rows_html}
          </tbody>
        </table>
      </div>
{rules_note}      <p class="method-note">
        {STANDING_CAVEAT} Every weekly page publishes its exact sampled block headers and checkable JSON rows.
      </p>
    </section>
  </main>

  <footer class="site-footer">
    <div class="container footer-grid">
      <div class="footer-row">
        <span>CipherHouse &mdash; Public onchain analytics for Base x402 settlements</span>
        <span class="footer-links">
          <a href="https://github.com/cipherhouse-hq" target="_blank" rel="noopener noreferrer">GitHub</a>
          <a href="https://x.com/cipher__house" target="_blank" rel="noopener noreferrer">@cipher__house</a>
          <a href="https://cipherhouse-hq.github.io/" target="_blank" rel="noopener noreferrer">Hub</a>
          <a href="https://github.com/cipherhouse-hq/x402-traffic-classifier/issues" target="_blank" rel="noopener noreferrer">Contact</a>
        </span>
      </div>
      <div class="footer-row">
        <span class="footer-links">
          <span>Data and API:</span>
          <a href="/data/dashboard.json" target="_blank" rel="noopener">dashboard.json</a>
          <a href="/data/sellers.json" target="_blank" rel="noopener">sellers.json</a>
          <a href="/api/metrics" target="_blank" rel="noopener">/api/metrics</a>
        </span>
        <span>Base mainnet &middot; {html.escape(settlement_scope_label(heuristic_version))} &middot; Heuristic v{html.escape(heuristic_version)}</span>
      </div>
    </div>
  </footer>
</body>
</html>
"""


def _summarize_payload(payload: dict[str, Any]) -> dict[str, Any]:
    metrics_by_id = {m["id"]: m for m in payload["metrics"]}
    win = payload["window"]
    return {
        "week": payload["meta"]["week"],
        "week_start_date": win["week_start_date"],
        "week_end_date": win["week_end_date"],
        "is_complete": bool(win["is_complete"]),
        "coverage_pct": float(win["coverage_pct"]),
        "total_payments": int(payload["totals"]["total_payments"]),
        "script_payment_share_display": metrics_by_id["script_payment_share"]["display_value"],
        "top3_seller_share_display": metrics_by_id["top3_seller_settlement_share"]["display_value"],
        "script_usdc_share_display": metrics_by_id["script_usdc_share"]["display_value"],
        "rules": list(payload["meta"].get("rules") or []),
    }


def _scan_existing_weeks(weekly_root: Path) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    if not weekly_root.exists():
        return found
    for child in sorted(weekly_root.iterdir()):
        if not child.is_dir():
            continue
        data_file = child / "data.json"
        if not data_file.exists():
            continue
        try:
            payload = json.loads(data_file.read_text(encoding="utf-8"))
            wk = str(payload["meta"]["week"])
            found[wk] = payload
        except (OSError, KeyError, json.JSONDecodeError):
            continue
    return found


def write_growth_deliverables(payload: dict[str, Any], growth_root: Path = DEFAULT_GROWTH_DIR, chart_path: Path | None = None) -> dict[str, Path]:
    """Write chart.png and post.txt for cipherhouse-growth under deliverables/.../weekly/<yyyy-ww>/."""
    week_key = payload["meta"]["week"]
    out_dir = growth_root / week_key
    out_dir.mkdir(parents=True, exist_ok=True)

    dst_chart = out_dir / "chart.png"
    if chart_path and chart_path.exists():
        shutil.copy2(chart_path, dst_chart)
    else:
        render_weekly_chart_png(payload, dst_chart)

    metrics = payload["metrics"]
    win = payload["window"]
    page_url = payload["meta"]["page_url"]
    post_text = (
        f"Base x402 week {week_key} ({win['week_start_date']} to {win['week_end_date']} UTC):\n\n"
        f"{payload['finding']}\n\n"
        f"Numbers (checkable in data.json):\n"
        f"- {metrics[0]['label']}: {metrics[0]['display_value']} ({fmt_int(metrics[0]['numerator'])} / {fmt_int(metrics[0]['denominator'])})\n"
        f"- {metrics[1]['label']}: {metrics[1]['display_value']} ({fmt_int(metrics[1]['numerator'])} / {fmt_int(metrics[1]['denominator'])})\n"
        f"- {metrics[2]['label']}: {metrics[2]['display_value']} ({fmt_usd(metrics[2]['numerator'])} / {fmt_usd(metrics[2]['denominator'])} USDC)\n"
        f"- Unclassified USDC: {fmt_usd(metrics[2]['unclassified_usdc'])}\n\n"
        f"Window: {win['summary']}.\n"
        f"- Sampled span: {fmt_int(win['blocks_sampled'])} / {fmt_int(win['sampled_span_blocks'])} blocks ({win['sampled_span_label']}, blocks {fmt_int(win['first_block'])}–{fmt_int(win['last_block'])}, {win['first_block_utc']} to {win['last_block_utc']})\n"
        f"- Full ISO week: {fmt_int(win['blocks_sampled'])} / {fmt_int(win['week_total_blocks'])} blocks ({win['week_block_share_label']}, blocks {fmt_int(win['week_first_block'])}–{fmt_int(win['week_last_block'])}, {win['week_first_block_utc']} to {win['week_last_block_utc']})\n"
        f"Full breakdown + JSON: {page_url}\n"
    )
    dst_post = out_dir / "post.txt"
    _atomic_write_text(dst_post, post_text)
    return {"chart": dst_chart, "post": dst_post}


def generate_weekly_assets(
    weekly_source: dict[str, Any],
    public_dir: Path,
    *,
    target_weeks: list[str] | None = None,
    force: bool = False,
    canonical_origin: str = CANONICAL_ORIGIN,
) -> dict[str, Any]:
    """Write /weekly/<yyyy-ww>/{data.json,chart.png,index.html} and /weekly/index.html.

    Frozen completed weeks already on disk are preserved unless force=True. Open weeks on disk are
    updated by later runs until complete, but never replaced by a payload with fewer windows.
    """
    weekly_root = public_dir / "weekly"
    weekly_root.mkdir(parents=True, exist_ok=True)

    generated_at = str(weekly_source.get("generated_at") or datetime.now(timezone.utc).isoformat(timespec="seconds"))

    existing_payloads = _scan_existing_weeks(weekly_root)
    candidate_weeks: dict[str, dict[str, Any]] = weekly_source.get("weeks") or {}

    if target_weeks is not None:
        selected_keys = [wk for wk in target_weeks if wk in candidate_weeks]
    else:
        # By default, materialize the latest ISO week with data and update open weeks on disk.
        latest = sorted(candidate_weeks)[-1:]
        selected_keys = sorted(set(latest) | (set(existing_payloads) & set(candidate_weeks)))

    written_weeks: list[str] = []
    skipped_frozen: list[str] = []
    merged_payloads: dict[str, dict[str, Any]] = dict(existing_payloads)

    for wk in selected_keys:
        wk_dir = weekly_root / wk
        if not force and is_week_frozen(wk_dir):
            skipped_frozen.append(wk)
            continue
        payload = candidate_weeks[wk]
        old = existing_payloads.get(wk)
        # An open week that starts to leave the rolling sample keeps its fuller figures.
        if not force and old and payload["window"]["windows_sampled"] < old["window"]["windows_sampled"]:
            continue
        merged_payloads[wk] = payload
        written_weeks.append(wk)

    all_summaries = [_summarize_payload(p) for p in merged_payloads.values()]
    all_summaries.sort(key=lambda w: w["week"], reverse=True)

    for wk in written_weeks:
        payload = merged_payloads[wk]
        wk_dir = weekly_root / wk
        wk_dir.mkdir(parents=True, exist_ok=True)
        _atomic_write_text(wk_dir / "data.json", json.dumps(payload, indent=2) + "\n")
        render_weekly_chart_png(payload, wk_dir / "chart.png")
        page_html = render_weekly_page_html(payload, all_summaries, canonical_origin=canonical_origin)
        _atomic_write_text(wk_dir / "index.html", page_html)

    heuristic_version = "2.1.0"
    if merged_payloads:
        any_payload = next(iter(merged_payloads.values()))
        heuristic_version = str(any_payload["meta"].get("heuristic_version") or "2.1.0")

    # The share image shows the newest complete week; an open week would print unsampled days as zero.
    share_week = None
    for wk in sorted((k for k, p in merged_payloads.items() if p["window"].get("is_complete")), reverse=True):
        og_path = weekly_root / wk / "og.png"
        try:
            render_weekly_share_png(merged_payloads[wk], og_path)
        except Exception as exc:  # a share card must never stop the data refresh
            print(f"::warning::weekly share card {wk} not rendered: {exc}")
        if og_path.exists():
            share_week = wk
            break

    index_html = render_weekly_index_html(
        all_summaries,
        generated_at_iso=generated_at,
        heuristic_version=heuristic_version,
        canonical_origin=canonical_origin,
        share_week=share_week,
    )
    _atomic_write_text(weekly_root / "index.html", index_html)

    return {
        "written": written_weeks,
        "skipped_frozen": skipped_frozen,
        "total_weeks": len(all_summaries),
    }


def fetch_week_window_logs(rpc: Any, from_b: int, to_b: int) -> list[dict[str, Any]]:
    """Fetch and parse settlement events for [from_b, to_b]: USDC AuthorizationUsed and upto-proxy Settled."""
    logs = rpc.single("eth_getLogs", [settlement_log_filter(from_b, to_b)]) or []
    out: list[dict[str, Any]] = []
    for log in logs:
        parsed = parse_settlement_log(log)
        if parsed:
            out.append(parsed)
    return out


def fetch_week_from_rpc(
    week_key: str,
    *,
    dashboard_path: Path = ROOT / "public" / "data" / "dashboard.json",
    payers_path: Path = ROOT / "public" / "data" / "payers.json",
    facilitators_path: Path = ROOT / "data" / "facilitators.json",
    directory_path: Path = ROOT / "data" / "sellers_directory.json",
    windows_per_day: int = 2,
    window_seconds: int = 500,
) -> dict[str, Any]:
    """Fetch a single ISO week's deterministic stratified windows and settlements from Base RPC."""
    from src.indexer import BlockTimeIndex, RpcClient, build_time_sampling_windows, resolve_event_timestamps
    from src.sellers import resolve_seller_directory

    dash = json.loads(dashboard_path.read_text(encoding="utf-8"))
    payers_data = json.loads(payers_path.read_text(encoding="utf-8"))
    fac_data = json.loads(facilitators_path.read_text(encoding="utf-8"))

    class_by_payer = {str(p["address"]).lower(): str(p["class"]) for p in payers_data.get("payers", [])}
    fac_map = {k.lower(): v for k, v in fac_data["address_map"].items()}

    week_start_ts, week_end_ts, _, _ = iso_week_bounds_utc(week_key)
    gen_iso = str(dash["meta"]["generated_at"])
    gen_ts = int(datetime.fromisoformat(gen_iso.replace("Z", "+00:00")).timestamp())

    rpc = RpcClient()
    latest_blk = rpc.single("eth_getBlockByNumber", ["latest", False])
    latest_block = int(latest_blk["number"], 16)
    latest_ts = int(latest_blk["timestamp"], 16)
    bti = BlockTimeIndex(rpc, latest_block=latest_block, latest_ts=latest_ts)

    # Anchor deterministic time windows to max(gen_ts, week_end_ts + 1) across 30 days
    anchor_ts = max(gen_ts, min(latest_ts, week_end_ts + 1))
    all_tw = build_time_sampling_windows(
        latest_ts=anchor_ts,
        days=30,
        windows_per_day=windows_per_day,
        window_seconds=window_seconds,
    )
    wk_tw = [tw for tw in all_tw if week_start_ts <= tw[0] <= week_end_ts]
    if not wk_tw:
        raise RuntimeError(f"No deterministic time windows found in ISO week {week_key}")

    resolved = bti.resolve_time_windows(wk_tw)
    sampled_windows: list[dict[str, Any]] = []
    win_ranges: list[tuple[int, int]] = []
    for s_b, e_b, s_t, e_t in resolved:
        win_ranges.append((s_b, e_b))
        sampled_windows.append(
            {
                "start_block": int(s_b),
                "end_block": int(e_b),
                "blocks": int(e_b) - int(s_b) + 1,
                "start_ts": int(s_t),
                "end_ts": int(e_t),
                "seconds": max(1, int(e_t) - int(s_t)),
                "start_utc": format_utc_iso(int(s_t)),
                "end_utc": format_utc_iso(int(e_t)),
            }
        )

    def fetch_win(win: tuple[int, int]) -> list[dict[str, Any]]:
        from_b, to_b = win
        return fetch_week_window_logs(rpc, from_b, to_b)

    raw_events: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=4) as ex:
        for evs in ex.map(fetch_win, win_ranges):
            raw_events.extend(evs)

    unique_tx_hashes = list(dict.fromkeys(e["tx_hash"] for e in raw_events))
    tx_results = rpc.batch([("eth_getTransactionByHash", [h]) for h in unique_tx_hashes], chunk_size=50, workers=2)
    tx_by_hash = {h: tx for h, tx in zip(unique_tx_hashes, tx_results) if tx}
    block_ts_map = resolve_event_timestamps(rpc, raw_events, block_time_index=bti)

    settlements_raw: list[Settlement] = []
    proxy_candidates: list[tuple[dict[str, Any], dict[str, Any], int]] = []
    for ev in raw_events:
        tx = tx_by_hash.get(ev["tx_hash"])
        if not tx:
            continue
        ts = block_ts_map.get(ev["block_number"])
        if ts is None:
            continue
        s = build_settlement_from_tx(ev, tx, ts, fac_map, receipt=None)
        if s is not None:
            settlements_raw.append(s)
        else:
            frm = (tx.get("from") or "").lower()
            to = (tx.get("to") or "").lower()
            if (frm in fac_map or to in fac_map) and to != USDC_BASE:
                proxy_candidates.append((ev, tx, ts))

    if proxy_candidates:
        proxy_hashes = list(dict.fromkeys(ev["tx_hash"] for ev, _, _ in proxy_candidates))
        rcpt_results = rpc.batch([("eth_getTransactionReceipt", [h]) for h in proxy_hashes], chunk_size=30, workers=2)
        rcpt_by_hash = {h: r for h, r in zip(proxy_hashes, rcpt_results) if r}
        for ev, tx, ts in proxy_candidates:
            rcpt = rcpt_by_hash.get(ev["tx_hash"])
            if not rcpt:
                continue
            s = build_settlement_from_tx(ev, tx, ts, fac_map, receipt=rcpt)
            if s is not None:
                settlements_raw.append(s)

    settlements = deduplicate_settlements(settlements_raw)

    pay_tos = sorted({s.pay_to.lower() for s in settlements})
    seller_directory = resolve_seller_directory(
        pay_tos,
        local_directory_path=directory_path,
        enable_remote=False,
    )

    week_block_bounds = resolve_week_block_bounds(week_key, bti)
    payload = build_weekly_payload(
        week_key=week_key,
        sampled_windows=sampled_windows,
        settlements=settlements,
        class_by_payer=class_by_payer,
        seller_directory=seller_directory,
        meta=dash["meta"],
        week_block_bounds=week_block_bounds,
    )
    return {
        "generated_at": gen_iso,
        "weeks": {week_key: payload},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate CipherHouse weekly x402 snapshot pages and chart.")
    parser.add_argument("--week", type=str, required=True, help="ISO week key (e.g. 2026-49)")
    parser.add_argument("--source", type=str, default="", help="Optional weekly_source.json path")
    parser.add_argument("--fetch-rpc", action="store_true", help="Fetch target week's windows & logs from Base RPC")
    parser.add_argument("--public-dir", type=str, default=str(ROOT / "public"))
    parser.add_argument("--force", action="store_true", help="Overwrite even if week is already frozen")
    parser.add_argument("--write-growth", action="store_true", help="Also write chart.png and post.txt to cipherhouse-growth deliverables")
    parser.add_argument("--growth-dir", type=str, default=str(DEFAULT_GROWTH_DIR))
    args = parser.parse_args()

    if args.source:
        weekly_source = json.loads(Path(args.source).read_text(encoding="utf-8"))
    elif args.fetch_rpc:
        weekly_source = fetch_week_from_rpc(args.week)
    else:
        raise SystemExit("Specify either --source <path> or --fetch-rpc")

    public_dir = Path(args.public_dir)
    res = generate_weekly_assets(
        weekly_source,
        public_dir,
        target_weeks=[args.week],
        force=args.force,
    )
    print(f"[weekly] Result: {json.dumps(res)}", flush=True)

    if args.write_growth and args.week in (weekly_source.get("weeks") or {}):
        payload = weekly_source["weeks"][args.week]
        chart_src = public_dir / "weekly" / args.week / "chart.png"
        paths = write_growth_deliverables(payload, Path(args.growth_dir), chart_path=chart_src)
        print(f"[weekly] Growth deliverables written: {paths['chart']} , {paths['post']}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
