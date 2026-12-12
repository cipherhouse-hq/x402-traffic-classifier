"""Cross-platform idempotent refresh of the CipherHouse x402 Base Payer Classifier.

1. Indexes the rolling 30-day Base mainnet window into a temporary staging directory,
   using an optional incremental block-window cache so daily runs only query new windows.
2. Validates the staged JSON outputs (non-zero payers & payments, consistent counts,
   valid ISO generated_at timestamp).
3. Atomically replaces public/data/dashboard.json and public/data/payers.json ONLY on success.
4. Updates the fallback "Data as of ..." badge in public/index.html to match meta.generated_at.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.seller_pages import generate_seller_assets
from src.weekly import generate_weekly_assets


def format_utc_label(iso_str: str) -> str:
    dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00")).astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%d %H:%M:%S UTC")


def _fmt_usd(val: float) -> str:
    if abs(val) < 1.0:
        return f"${val:,.4f}"
    return f"${val:,.2f}"


def check_operator_test_drop(
    prev_dash: dict | None,
    new_dash: dict,
    reason: str | None = None,
) -> None:
    """Fail if operator_test payers drop by >50% between consecutive builds without a recorded reason."""
    if not prev_dash:
        return
    prev_op = int(prev_dash.get("totals", {}).get("classes", {}).get("operator_test", {}).get("payers", 0))
    new_op = int(new_dash.get("totals", {}).get("classes", {}).get("operator_test", {}).get("payers", 0))
    if prev_op <= 0:
        return
    drop_ratio = (prev_op - new_op) / prev_op
    if drop_ratio > 0.50:
        msg = (
            f"[refresh] WARNING: operator_test payers dropped {drop_ratio * 100:.1f}% "
            f"({prev_op} -> {new_op})"
        )
        if reason and reason.strip():
            print(f"{msg} — recorded reason: {reason.strip()}", flush=True)
            return
        print(msg, file=sys.stderr, flush=True)
        raise RuntimeError(
            f"operator_test payers dropped >50% ({prev_op} -> {new_op}) without a recorded reason."
        )


def sync_index_html_from_dashboard(html: str, dash_obj: dict) -> str:
    """Sync overview HTML fallback headline, KPIs, footnote, and timestamps from dashboard.json."""
    meta = dash_obj["meta"]
    totals = dash_obj["totals"]
    c = totals["classes"]

    generated_at_iso = str(meta["generated_at"])
    generated_at_label = format_utc_label(generated_at_iso)

    script_share = c["script"]["payers_share"] * 100.0
    script_payers = int(c["script"]["payers"])
    classified_payers = int(totals["classified_payers"])
    unique_payers = int(totals["unique_payers"])
    insuff_payers = int(c["insufficient_data"]["payers"])
    total_payments = int(totals["total_payments"])
    classified_payments = int(totals["classified_payments"])
    insuff_payments = int(c["insufficient_data"]["payments"])
    total_vol = float(totals["total_usdc_volume"])
    avg_vol = total_vol / max(1, total_payments)
    agent_pay_share = (int(c["agent"]["payments"]) / max(1, total_payments)) * 100.0
    agent_payers = int(c["agent"]["payers"])
    op_payers = int(c["operator_test"]["payers"])
    human_payers = int(c["human"]["payers"])
    cov_pct = meta["coverage_pct"]
    blocks_scanned = int(meta["total_blocks_scanned"])

    replacements = [
        (r'(<div class="meta-badge" id="dataAsOfBadge">)[^<]*(</div>)', rf"\g<1>Data as of {generated_at_label}\g<2>"),
        (r'("dateModified"\s*:\s*")[^"]*(")', rf"\g<1>{generated_at_iso}\g<2>"),
        (
            r'(<p class="context-summary" id="contextSummary">)[^<]*(</p>)',
            rf"\g<1>{script_share:.1f}% of classified payer addresses ({script_payers:,} / {classified_payers:,}) behave like scripts &middot; {cov_pct}% sample of {blocks_scanned:,} blocks\g<2>",
        ),
        (r'(<span class="stat-value" id="kpiScriptShare">)[^<]*(</span>)', rf"\g<1>{script_share:.1f}%\g<2>"),
        (r'(<div class="stat-sub" id="kpiScriptSub">)[^<]*(</div>)', rf"\g<1>{script_payers:,} of {classified_payers:,} classified\g<2>"),
        (r'(<span class="stat-value" id="kpiPayers">)[^<]*(</span>)', rf"\g<1>{unique_payers:,}\g<2>"),
        (r'(<div class="stat-sub" id="kpiPayersSub">)[^<]*(</div>)', rf"\g<1>{classified_payers:,} classified &middot; {insuff_payers:,} &le; 2 txs\g<2>"),
        (r'(<span class="stat-value" id="kpiPayments">)[^<]*(</span>)', rf"\g<1>{total_payments:,}\g<2>"),
        (r'(<div class="stat-sub" id="kpiPaymentsSub">)[^<]*(</div>)', rf"\g<1>{classified_payments:,} classified &middot; {insuff_payments:,} &le; 2 txs\g<2>"),
        (r'(<span class="stat-value" id="kpiVolume">)[^<]*(</span>)', rf"\g<1>{_fmt_usd(total_vol)}\g<2>"),
        (r'(<div class="stat-sub" id="kpiVolumeSub">)[^<]*(</div>)', rf"\g<1>Avg {_fmt_usd(avg_vol)} per tx\g<2>"),
        (r'(<span class="stat-value" id="kpiAgentShare">)[^<]*(</span>)', rf"\g<1>{agent_pay_share:.1f}%\g<2>"),
        (r'(<div class="stat-sub" id="kpiAgentSub">)[^<]*(</div>)', rf"\g<1>payer addresses: {agent_payers:,} agent &middot; {op_payers:,} operator test &middot; {human_payers:,} human\g<2>"),
        (
            r'(<p class="chart-footnote" id="chartFootnote">)[\s\S]*?(</p>)',
            rf'\g<1>{cov_pct}% sample of {blocks_scanned:,} blocks ({classified_payers:,} classified of {unique_payers:,} payer addresses); strip sparklines show 30-day sample cadence; labels are behaviour estimates, not identities. <a href="#methodology">How we classify</a>\g<2>',
        ),
    ]
    out = html
    for pattern, repl in replacements:
        out = re.sub(pattern, repl, out)
    return out


def atomic_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f".{dst.name}.{os.getpid()}.tmp")
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)


def main() -> int:
    parser = argparse.ArgumentParser(description="Cross-platform x402 dataset refresh.")
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--windows-per-day", type=int, default=2)
    parser.add_argument("--window-seconds", type=int, default=500)
    parser.add_argument(
        "--cache-file",
        type=str,
        default=str(ROOT / ".cache" / "window_cache.json"),
        help="Path to incremental window cache JSON (empty string disables caching)",
    )
    parser.add_argument(
        "--allow-operator-test-drop-reason",
        type=str,
        default=os.environ.get("ALLOW_OPERATOR_TEST_DROP_REASON", ""),
        help="Recorded reason if operator_test drops >50%% between consecutive builds",
    )
    args = parser.parse_args()

    started = time.monotonic()
    stage_dir = Path(tempfile.mkdtemp(prefix="x402-refresh-"))
    try:
        cmd = [
            sys.executable,
            "-u",
            str(ROOT / "src" / "indexer.py"),
            "--days",
            str(args.days),
            "--windows-per-day",
            str(args.windows_per_day),
            "--window-seconds",
            str(args.window_seconds),
            "--out-dir",
            str(stage_dir),
        ]
        if args.cache_file:
            cmd.extend(["--cache-file", args.cache_file])

        print(f"[refresh] Indexing rolling {args.days}d Base x402 window into staging dir...", flush=True)
        proc = subprocess.run(cmd, cwd=str(ROOT))
        if proc.returncode != 0:
            raise RuntimeError(f"Indexer failed with exit code {proc.returncode}; live data untouched.")

        staged_dash = stage_dir / "dashboard.json"
        staged_payers = stage_dir / "payers.json"
        staged_sellers = stage_dir / "sellers.json"
        if not staged_dash.exists() or not staged_payers.exists() or not staged_sellers.exists():
            raise RuntimeError("Staged JSON files missing; live data untouched.")

        dash_obj = json.loads(staged_dash.read_text(encoding="utf-8"))
        payers_obj = json.loads(staged_payers.read_text(encoding="utf-8"))
        sellers_obj = json.loads(staged_sellers.read_text(encoding="utf-8"))

        unique_payers = int(dash_obj["totals"]["unique_payers"])
        total_payments = int(dash_obj["totals"]["total_payments"])
        if unique_payers <= 0 or total_payments <= 0:
            raise RuntimeError("Validation failed: zero payers or payments in staged dashboard.json.")
        if len(payers_obj.get("payers", [])) != unique_payers:
            raise RuntimeError("Validation failed: payers.json count mismatch.")
        if not isinstance(sellers_obj.get("sellers"), list):
            raise RuntimeError("Validation failed: sellers.json missing sellers list.")

        staged_reports = stage_dir / "seller_reports.json"
        reports = json.loads(staged_reports.read_text(encoding="utf-8"))
        if (set(reports["reports"]) != {s["pay_to"] for s in sellers_obj["sellers"]}
                or reports["meta"]["generated_at"] != sellers_obj["meta"]["generated_at"]):
            raise RuntimeError("Stale seller report snapshot")

        generated_at_iso = str(dash_obj["meta"]["generated_at"])
        generated_at_label = format_utc_label(generated_at_iso)

        live_data_dir = ROOT / "public" / "data"
        prev_dash_path = live_data_dir / "dashboard.json"
        prev_dash = json.loads(prev_dash_path.read_text(encoding="utf-8")) if prev_dash_path.exists() else None
        check_operator_test_drop(prev_dash, dash_obj, reason=args.allow_operator_test_drop_reason)

        atomic_copy(staged_reports, ROOT / "data" / "seller_reports.json")
        atomic_copy(staged_dash, live_data_dir / "dashboard.json")
        atomic_copy(staged_payers, live_data_dir / "payers.json")
        atomic_copy(staged_sellers, live_data_dir / "sellers.json")
        monthly_history_src = ROOT / "data" / "monthly_history.json"
        if monthly_history_src.exists():
            atomic_copy(monthly_history_src, live_data_dir / "monthly_history.json")

        seller_assets = generate_seller_assets(sellers_obj, ROOT / "public")

        staged_weekly = stage_dir / "weekly_source.json"
        weekly_res = {"written": [], "skipped_frozen": [], "total_weeks": 0}
        if staged_weekly.exists():
            weekly_source = json.loads(staged_weekly.read_text(encoding="utf-8"))
            weekly_res = generate_weekly_assets(weekly_source, ROOT / "public")

        for html_path in (ROOT / "public" / "index.html", ROOT / "public" / "sellers" / "index.html"):
            if html_path.exists():
                html = html_path.read_text(encoding="utf-8")
                if html_path.parent.name == "sellers":
                    updated_html = re.sub(
                        r'(<div class="meta-badge" id="dataAsOfBadge">)[^<]*(</div>)',
                        rf"\g<1>Data as of {generated_at_label}\g<2>",
                        html,
                    )
                    updated_html = re.sub(
                        r'("dateModified"\s*:\s*")[^"]*(")',
                        rf"\g<1>{generated_at_iso}\g<2>",
                        updated_html,
                    )
                    sm = sellers_obj["meta"]
                    deck_text = (
                        f"{int(sm['displayed_sellers']):,} sellers with &ge; {int(sm['min_payers'])} distinct payer addresses "
                        f"out of {int(sm['total_sellers_observed']):,} observed &middot; "
                        f"{sm['coverage_pct']}% sample ({sm['start_date']} to {sm['end_date']})"
                    )
                    updated_html = re.sub(
                        r'(<p class="context-summary" id="sellersDeck">)[^<]*(</p>)',
                        rf"\g<1>{deck_text}\g<2>",
                        updated_html,
                    )
                else:
                    updated_html = sync_index_html_from_dashboard(html, dash_obj)
                html_path.write_text(updated_html, encoding="utf-8")

        elapsed = time.monotonic() - started
        print(
            f"[refresh] Promoted verified dataset: {unique_payers} payers, {total_payments} payments, "
            f"${dash_obj['totals']['total_usdc_volume']} USDC, {len(sellers_obj['sellers'])} ranked sellers, "
            f"{len(seller_assets['pages'])} seller pages & badges, "
            f"weekly written={weekly_res['written']} frozen={weekly_res['skipped_frozen']} "
            f"(Data as of {generated_at_label}) in {elapsed:.1f}s.",
            flush=True,
        )
        return 0
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
