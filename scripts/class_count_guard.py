"""CI guard: compare a fresh build's payment and class counts with the last main build.

Consecutive main builds share all but one or two days of the 30-day window, and the time windows are
deterministic, so on the full days both builds cover the payment counts are identical when the method
is unchanged (0.000% across the 7 main builds of 14-18 Dec 2026). Class counts on those days move a
little as payers' 30-day features shift (<= 0.55% of payments without a rule change; the 17 Dec fleet
rule moved 4.56%). Comparing only the overlapping full days isolates a method change from the window
moving forward a day.

Fails (exit 1, ::error::) when, on the overlapping full days:
  - total payments move by more than --max-move (default 2%), or
  - more than --max-move of payments change class (half the sum of absolute per-class differences).
Whole-window totals and per-class payer counts are printed for the record but never fail the run,
because they also move with the window.

Usage: python scripts/class_count_guard.py --base <main dashboard.json> --new public/data/dashboard.json
                                           [--max-move 0.02] [--summary <markdown file>]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

CLASSES = ["operator_test", "human", "agent", "script", "insufficient_data"]
DEFAULT_MAX_MOVE = 0.02


def overlap_days(base: dict[str, Any], new: dict[str, Any]) -> list[str]:
    """Days in both daily trends, minus the first and last (partial in one of the builds)."""
    common = sorted({r["date"] for r in base["daily_trend"]} & {r["date"] for r in new["daily_trend"]})
    return common[1:-1]


def compare(base: dict[str, Any], new: dict[str, Any], max_move: float = DEFAULT_MAX_MOVE) -> dict[str, Any]:
    days = overlap_days(base, new)
    if not days:
        raise ValueError("no overlapping full days between the two builds")
    b = {r["date"]: r for r in base["daily_trend"]}
    n = {r["date"]: r for r in new["daily_trend"]}
    base_total = sum(int(b[d]["total_payments"]) for d in days)
    new_total = sum(int(n[d]["total_payments"]) for d in days)
    per_class = {
        k: {
            "base": sum(int(b[d].get(f"{k}_payments", 0)) for d in days),
            "new": sum(int(n[d].get(f"{k}_payments", 0)) for d in days),
        }
        for k in CLASSES
    }
    moved = sum(abs(v["new"] - v["base"]) for v in per_class.values()) / 2
    payments_move = (new_total - base_total) / base_total if base_total else 0.0
    class_move = moved / base_total if base_total else 0.0

    bt, nt = base["totals"], new["totals"]
    window = {
        key: {"base": bt.get(key), "new": nt.get(key)}
        for key in ("total_payments", "unique_payers", "classified_payers", "classified_payments")
    }
    payers = {
        k: {"base": bt["classes"].get(k, {}).get("payers"), "new": nt["classes"].get(k, {}).get("payers")}
        for k in CLASSES
    }
    failures = []
    if abs(payments_move) > max_move:
        failures.append(f"overlap-day payments moved {payments_move:+.2%} (limit ±{max_move:.0%})")
    if class_move > max_move:
        failures.append(f"{class_move:.2%} of overlap-day payments changed class (limit {max_move:.0%})")
    return {
        "overlap": {"first": days[0], "last": days[-1], "days": len(days)},
        "payments": {"base": base_total, "new": new_total, "move": payments_move},
        "class_payments": per_class,
        "class_move": class_move,
        "window_totals": window,
        "class_payers": payers,
        "base_version": base["meta"].get("heuristic_version"),
        "new_version": new["meta"].get("heuristic_version"),
        "new_upto_settlements": new["meta"].get("upto_settlements"),
        "max_move": max_move,
        "failures": failures,
        "ok": not failures,
    }


def _pct(base: Any, new: Any) -> str:
    try:
        return f"{(new - base) / base:+.2%}" if base else "n/a"
    except TypeError:
        return "n/a"


def summary_markdown(r: dict[str, Any]) -> str:
    o, p = r["overlap"], r["payments"]
    lines = [
        f"### Class-count guard: {'PASS' if r['ok'] else 'FAIL'}",
        "",
        f"Method {r['base_version']} (last main build) -> {r['new_version']} (this build); "
        f"upto settlements in this build: {r['new_upto_settlements']}.",
        f"Overlapping full days: {o['first']} to {o['last']} ({o['days']} days). Limit: {r['max_move']:.0%}.",
        "",
        "| overlap days | main | this build | change |",
        "|---|---:|---:|---:|",
        f"| payments | {p['base']:,} | {p['new']:,} | {p['move']:+.2%} |",
    ]
    for k, v in r["class_payments"].items():
        lines.append(f"| {k} payments | {v['base']:,} | {v['new']:,} | {_pct(v['base'], v['new'])} |")
    lines += [f"| payments that changed class | | | {r['class_move']:.2%} |", "",
              "| whole window (moves with the window, not gated) | main | this build | change |", "|---|---:|---:|---:|"]
    for k, v in {**r["window_totals"], **{f"{c} payers": v for c, v in r["class_payers"].items()}}.items():
        lines.append(f"| {k} | {v['base']:,} | {v['new']:,} | {_pct(v['base'], v['new'])} |")
    if r["failures"]:
        lines += ["", *[f"- FAIL: {f}" for f in r["failures"]]]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--base", required=True)
    ap.add_argument("--new", required=True)
    ap.add_argument("--max-move", type=float, default=DEFAULT_MAX_MOVE)
    ap.add_argument("--summary")
    args = ap.parse_args(argv)
    base = json.loads(Path(args.base).read_text(encoding="utf-8"))
    new = json.loads(Path(args.new).read_text(encoding="utf-8"))
    r = compare(base, new, args.max_move)
    md = summary_markdown(r)
    print(md)
    if args.summary:
        with open(args.summary, "a", encoding="utf-8") as f:
            f.write(md)
    for f in r["failures"]:
        print(f"::error title=Class-count guard::{f}", flush=True)
    return 0 if r["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
