"""Rebuild src/sample-report.json (the /report/sample/ snapshot) from published CI data.

Reads only committed files: public/data/sellers.json and data/seller_reports.json.
No network calls. Run after a daily refresh so the sample uses the same window and
classifier output as /sellers/ and /lookup/.

    python scripts/build_sample_report.py [--pay-to 0x...] [--sellers PATH] [--reports PATH] [--out PATH]
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PAY_TO = "0xcc1984e79726e7a0ae2b9df2ac9e79fb4983930e"


def epoch(iso: str) -> int:
    return int(datetime.fromisoformat(iso).timestamp())


def build(sellers: dict, reports: dict, pay_to: str) -> dict:
    pay_to = pay_to.lower()
    row = next(s for s in sellers["sellers"] if s["pay_to"].lower() == pay_to)
    report = reports["reports"][pay_to]
    meta = sellers["meta"]
    if reports["meta"]["generated_at"] != meta["generated_at"]:
        raise SystemExit("sellers.json and seller_reports.json come from different refreshes")
    return {
        "rank": row["rank"],
        "pay_to": pay_to,
        "payer_counts": row["payer_counts"],
        "first": epoch(row["first_seen"]),
        "last": epoch(row["last_seen"]),
        "version": meta["heuristic_version"],
        "generated": epoch(meta["generated_at"]) * 1000,
        "coverage": meta["coverage_pct"],
        "daily": report["daily"],
        "funding": report["funding"],
        "funding_payers": report["funding_payers"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--pay-to", default=DEFAULT_PAY_TO)
    parser.add_argument("--sellers", default=str(ROOT / "public" / "data" / "sellers.json"))
    parser.add_argument("--reports", default=str(ROOT / "data" / "seller_reports.json"))
    parser.add_argument("--out", default=str(ROOT / "src" / "sample-report.json"))
    args = parser.parse_args()
    load = lambda p: json.loads(Path(p).read_text(encoding="utf-8"))
    sample = build(load(args.sellers), load(args.reports), args.pay_to)
    Path(args.out).write_text(json.dumps(sample, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {args.out}: {sample['payer_counts']}")


if __name__ == "__main__":
    main()
