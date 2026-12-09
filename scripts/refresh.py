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

        generated_at_iso = str(dash_obj["meta"]["generated_at"])
        generated_at_label = format_utc_label(generated_at_iso)

        live_data_dir = ROOT / "public" / "data"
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
                if html_path.parent.name == "sellers":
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
