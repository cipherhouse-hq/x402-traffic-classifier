"""Offline flag-ON preview build for CADENCE_FLEET_RULE. Never publishes; the only RPC use is read-only block headers for --weekly.

Takes a copy of the repo whose public/ holds the latest CI output (flag off) and rewrites that copy's
public/ as if the CI run had the flag on:
  - payers.json: src.cadence_fleet.apply_overlay over the CI payers (same code path as the indexer hook);
  - dashboard.json, sellers.json: the CI numbers with each moved payer's sampled
    settlements shifted from its old class to script (only class-dependent fields change);
  - seller pages, badges and OG images (src.seller_pages), index.html KPIs (refresh.sync_index_html_from_dashboard);
  - one method-log line in the home and /sellers/ methodology sections;
  - monthly bars unchanged (one method for every month; dashboard meta.rules marks the headline rule);
  - --weekly <week>: the open week page rebuilt with flag-on classes (src.weekly).

Inputs from the offline study (not in the repo): the rebuilt CI sample (settlements.json), full-chain pair
logs (progress.json) and the funder cache. Every moved payer's rebuilt sample must match its CI payment
count exactly, or the build stops.

usage: python scripts/build_fleet_preview.py --site-root <repo copy> --artifacts <dir> --out <changes.json>
"""
from __future__ import annotations

import argparse
import copy
import json
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

CLASSES = ("operator_test", "human", "agent", "script", "insufficient_data")
BEHAVIORAL = ("operator_test", "human", "agent", "script")
METHOD_LINE = (" 17 Dec 2026: groups of 20 or more wallets that share one funder and pay one seller the same amount "
               "on a fixed schedule now count as script, not agent.")


def r4(x: float) -> float:
    return round(x, 4)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-root", type=Path, required=True)
    ap.add_argument("--artifacts", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--weekly", default="", help="ISO week to rebuild with flag-on classes (needs RPC for block bounds)")
    a = ap.parse_args()
    root = a.site_root.resolve()
    sys.path.insert(0, str(root))
    from src import cadence_fleet as cf
    from src.classifier import is_near_constant_cadence
    from src.funding import KNOWN_FUNDER_TAGS
    from src.seller_pages import generate_seller_assets
    sys.path.insert(0, str(root / "scripts"))
    from refresh import sync_index_html_from_dashboard

    data = root / "public" / "data"
    pj = json.loads((data / "payers.json").read_text(encoding="utf-8"))
    dash = json.loads((data / "dashboard.json").read_text(encoding="utf-8"))
    sj = json.loads((data / "sellers.json").read_text(encoding="utf-8"))
    payers = pj["payers"]
    P = {p["address"]: p for p in payers}

    art = a.artifacts
    sett = json.loads((art / "settlements.json").read_text(encoding="utf-8"))["settlements"]
    logs = json.loads((art / "progress.json").read_text(encoding="utf-8"))["logs"]
    fc = json.loads((art / "funder_cache_local.json").read_text(encoding="utf-8"))
    fac = {k.lower() for k in json.loads((root / "data" / "facilitators.json").read_text(encoding="utf-8"))["address_map"]}

    payer_funders: dict[str, set[str]] = defaultdict(set)
    kinds: dict[str, str] = {}
    for addr, rec in fc["payer_incoming"].items():
        payer_funders[addr].update(f.lower() for f in rec.get("funders", []))
    for p in payers:
        c = p.get("funder_confound")
        if c:
            payer_funders[p["address"]].add(c["funder"])
            kinds[c["funder"]] = c["kind"]
    blocked = fac | set(KNOWN_FUNDER_TAGS) | {"0x0000000000000000000000000000000000000000", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"}
    funders = cf.eligible_fleet_funders(payer_funders, kinds, blocked)
    hist: dict[tuple[str, str], list[tuple[int, float]]] = defaultdict(list)
    seen = set()
    no_ts = 0
    for frm, to, bn, ts, amt, txh, li in logs:
        if ts is None:
            no_ts += 1
            continue
        if (txh, li) in seen:
            continue
        seen.add((txh, li))
        hist[(frm, to)].append((ts, amt))
    stats = {k: cf.pair_cadence_stats(v) for k, v in hist.items()}
    fleets = cf.detect_fleets(stats, funders)

    off = cf.apply_overlay(payers, stats, fleets, enabled=False)
    assert off is payers
    on = cf.apply_overlay(payers, stats, fleets, enabled=True)
    ON = {r["address"]: r for r in on}
    moved = sorted(x for x in P if P[x]["class"] != ON[x]["class"])
    assert all(P[x]["class"] in cf.RECLASSIFIABLE and ON[x]["class"] == "script" for x in moved)
    assert all((ON[x].get("cadence_fleet") or {}).get("fleet") for x in moved), "a move without a fleet"

    # The rebuild can hold an extra boundary-block tx at a window edge; keep each moved payer's rows
    # inside its CI first_seen..last_seen, then require exact CI payment count and volume.
    def _ts(iso: str) -> int:
        return int(datetime.fromisoformat(iso).timestamp())
    span = {x: (_ts(P[x]["first_seen"]), _ts(P[x]["last_seen"])) for x in moved}
    msett = [s for s in sett if s["payer"] in span and span[s["payer"]][0] <= s["timestamp"] <= span[s["payer"]][1]]
    cnt = Counter(s["payer"] for s in msett)
    vol: dict[str, float] = defaultdict(float)
    for s in msett:
        vol[s["payer"]] += s["amount_usdc"]
    bad = [x for x in moved if cnt[x] != P[x]["payments"] or abs(vol[x] - P[x]["usdc_volume"]) > 1e-6]
    assert not bad, f"rebuilt sample differs from CI for moved payers: {bad[:5]}"
    old_cls = {x: P[x]["class"] for x in moved}

    # ---------------- payers.json ----------------
    pj_on = copy.deepcopy(pj)
    pj_on["payers"] = on
    (data / "payers.json").write_text(json.dumps(pj_on, indent=2) + "\n", encoding="utf-8")

    # ---------------- dashboard.json ----------------
    d = copy.deepcopy(dash)
    t = d["totals"]
    tot = {c: {"payers": 0, "payments": 0, "usdc_volume": 0.0, "conf": 0.0} for c in CLASSES}
    for p in on:
        x = tot[p["class"]]
        x["payers"] += 1
        x["payments"] += p["payments"]
        x["usdc_volume"] += p["usdc_volume"]
        x["conf"] += p["confidence"]
    cp = sum(tot[c]["payers"] for c in BEHAVIORAL)
    cpay = sum(tot[c]["payments"] for c in BEHAVIORAL)
    cvol = round(sum(tot[c]["usdc_volume"] for c in BEHAVIORAL), 6)
    assert cp == t["classified_payers"] and cpay == t["classified_payments"]
    for c in BEHAVIORAL:
        x = tot[c]
        t["classes"][c] = {
            "payers": x["payers"], "payers_share": r4(x["payers"] / cp), "payments": x["payments"],
            "payments_share": r4(x["payments"] / cpay), "usdc_volume": r4(x["usdc_volume"]),
            "volume_share": r4(x["usdc_volume"] / cvol), "avg_confidence": round(x["conf"] / x["payers"], 2) if x["payers"] else 0.0,
        }
    # Flag-off recompute must equal CI for the classes that did not move.
    for c in ("operator_test", "human"):
        assert t["classes"][c] == dash["totals"]["classes"][c], c

    day_moves: dict[str, Counter] = defaultdict(Counter)
    for s in msett:
        day = datetime.fromtimestamp(s["timestamp"], tz=timezone.utc).date().isoformat()
        day_moves[day][(old_cls[s["payer"]], "n")] += 1
        day_moves[day][(old_cls[s["payer"]], "v")] += s["amount_usdc"]
    for row in d["daily_trend"]:
        for (c, kind), v in day_moves.get(row["date"], {}).items():
            if kind == "n":
                row[f"{c}_payments"] -= v
                row["script_payments"] += v
            else:
                row[f"{c}_volume"] = r4(row[f"{c}_volume"] - v)
                row["script_volume"] = r4(row["script_volume"] + v)

    fac_moves: dict[str, Counter] = defaultdict(Counter)
    pt_moves: dict[str, Counter] = defaultdict(Counter)
    pt_payer_moves: dict[str, Counter] = defaultdict(Counter)
    pt_payers_seen: dict[str, set] = defaultdict(set)
    for s in msett:
        c = old_cls[s["payer"]]
        fac_moves[s["facilitator"]][c] += 1
        pt_moves[s["pay_to"]][c] += 1
        if s["payer"] not in pt_payers_seen[s["pay_to"]]:
            pt_payers_seen[s["pay_to"]].add(s["payer"])
            pt_payer_moves[s["pay_to"]][c] += 1
    for f in d["facilitators"]:
        for c, v in fac_moves.get(f["name"], {}).items():
            f[c] -= v
            f["script"] += v
    for r in d["top_pay_to"]:
        for c, v in pt_moves.get(r["pay_to"], {}).items():
            r[c] -= v
            r["script"] += v
        r["dominant_class"] = max(CLASSES, key=lambda c: r[c])

    on_sorted = sorted(on, key=lambda x: (-x["payments"], -x["usdc_volume"], x["address"]))
    sample = []
    for c in ("operator_test", "script", "agent", "human", "insufficient_data"):
        sample.extend([p for p in on_sorted if p["class"] == c][:25])
    sample.sort(key=lambda x: (-x["payments"], -x["usdc_volume"]))
    d["sample_payers"] = sample
    m = d["meta"]
    m["hour_spread_fired_payers"] = sum(1 for p in on if any(r.startswith("24/7 operation") for r in p["reasons"]))
    m["dependent_call_fired_payers"] = sum(1 for p in on if any(r.startswith("Dependent-call proxy") for r in p["reasons"]))
    m["near_constant_cadence_payers"] = sum(1 for p in on if is_near_constant_cadence(p))

    # Monthly bars stay on the earlier method (src/indexer.py passes pre-overlay classes to src/monthly.py
    # when the flag is on), so monthly_history.json is unchanged; the headline records the rule it uses.
    m["rules"] = ["fleet_rule"]
    (data / "dashboard.json").write_text(json.dumps(d, indent=2) + "\n", encoding="utf-8")

    # ---------------- sellers.json ----------------
    s_on = copy.deepcopy(sj)
    for r in s_on["sellers"]:
        pt = r["pay_to"]
        for c, v in pt_payer_moves.get(pt, {}).items():
            r["payer_counts"][c] -= v
            r["payer_counts"]["script"] += v
        for c, v in pt_moves.get(pt, {}).items():
            r["settlement_counts"][c] -= v
            r["settlement_counts"]["script"] += v
        for c in CLASSES:
            r["payer_shares"][c] = r4(r["payer_counts"][c] / r["distinct_payers"])
            r["settlement_shares"][c] = r4(r["settlement_counts"][c] / r["settlements"])
        r["dominant_payer_class"] = max(CLASSES, key=lambda c: r["payer_counts"][c])
    # Shares recomputed for unchanged sellers must equal CI (guards the share formula).
    for r0, r1 in zip(sj["sellers"], s_on["sellers"]):
        if r0["pay_to"] not in pt_moves:
            assert r0 == r1, r0["pay_to"]
    (data / "sellers.json").write_text(json.dumps(s_on, indent=2) + "\n", encoding="utf-8")
    generate_seller_assets(s_on, root / "public")

    # ---------------- index.html ----------------
    idx = root / "public" / "index.html"
    html = sync_index_html_from_dashboard(idx.read_text(encoding="utf-8"), d)
    anchor = "now use block-header timestamps (recomputed after Base's 5 Nov 2026 move to 200 ms blocks)."
    assert html.count(anchor) == 1
    html = html.replace(anchor, anchor + METHOD_LINE)
    idx.write_text(html, encoding="utf-8")
    sidx = root / "public" / "sellers" / "index.html"
    shtml = sidx.read_text(encoding="utf-8")
    assert shtml.count(anchor) == 1
    sidx.write_text(shtml.replace(anchor, anchor + METHOD_LINE), encoding="utf-8")

    weekly_res = None
    if a.weekly:
        weekly_res = rebuild_week(root, a.weekly, sett, {p["address"]: p["class"] for p in payers},
                                  {p["address"]: p["class"] for p in on}, d["meta"], art)

    res = {
        "moved": len(moved), "moved_from": dict(Counter(old_cls.values())), "fleets": len({v["funder"] for v in fleets.values()}),
        "fleet_members": len(fleets), "logs_without_ts": no_ts, "pairs": len(hist),
        "classes_before": dash["totals"]["classes"], "classes_after": t["classes"],
        "meta_before": {k: dash["meta"][k] for k in ("hour_spread_fired_payers", "dependent_call_fired_payers", "near_constant_cadence_payers")},
        "meta_after": {k: m[k] for k in ("hour_spread_fired_payers", "dependent_call_fired_payers", "near_constant_cadence_payers")},

        "sellers_changed": {pt: {"payer_moves": dict(pt_payer_moves[pt]), "settlement_moves": dict(pt_moves[pt])} for pt in pt_moves},
        "facilitators_changed": {k: dict(v) for k, v in fac_moves.items()},
        "daily_changed_days": sorted(day_moves),
        "weekly": weekly_res,
    }
    a.out.write_text(json.dumps(res, indent=1, default=str), encoding="utf-8")
    print(json.dumps({k: res[k] for k in ("moved", "moved_from", "fleets", "fleet_members", "logs_without_ts")}, indent=1))
    return 0


def _delta(ci, off, on, path=""):
    """CI value moved by (flag-on - flag-off) of the rebuilt sample; equal on/off leaves CI untouched."""
    if isinstance(ci, dict):
        # Text derived from the numbers is rebuilt afterwards (_rederive), not shifted.
        return {k: (_delta(v, off[k], on[k], f"{path}/{k}") if k in off and k in on and k not in ("display_value", "finding", "window", "sampled_windows")
                    else v) for k, v in ci.items()}
    if isinstance(ci, list):
        if ci and isinstance(ci[0], dict) and "pay_to" in ci[0]:
            ob = {x["pay_to"]: x for x in off}
            nb = {x["pay_to"]: x for x in on}
            assert [x["pay_to"] for x in off] == [x["pay_to"] for x in on], f"order changes at {path}"
            return [_delta(x, ob[x["pay_to"]], nb[x["pay_to"]], path) if x["pay_to"] in ob else x for x in ci]
        assert len(ci) == len(off) == len(on), f"length differs at {path}"
        return [_delta(x, y, z, f"{path}[{i}]") for i, (x, y, z) in enumerate(zip(ci, off, on))]
    if on == off or (isinstance(on, float) and abs(on - off) < 1.5e-4):  # equal, or float rounding noise
        return ci
    assert isinstance(ci, (int, float)) and not isinstance(ci, bool), f"non-numeric change at {path}: {off!r} -> {on!r}"
    v = ci + (on - off)
    return int(round(v)) if isinstance(ci, int) and isinstance(on, int) else round(v, 4)


def _rederive(data: dict) -> dict:
    """Recompute metric values, display strings and the finding sentence from the (shifted) numbers."""
    import re
    from src.weekly import build_finding_text, fmt_pct
    for m in data["metrics"]:
        m["value"] = round(m["numerator"] / m["denominator"], 4) if m["denominator"] else 0.0
        m["display_value"] = fmt_pct(m["value"], 1)
    mt = {m["id"]: m for m in data["metrics"]}
    sellers = int(re.search(r"across ([\d,]+) observed sellers", data["finding"]).group(1).replace(",", ""))
    a, b, c = mt["script_payment_share"], mt["top3_seller_settlement_share"], mt["script_usdc_share"]
    data["finding"] = build_finding_text(
        week_key=data["meta"]["week"], script_payment_share=a["value"], script_payments=a["numerator"],
        classified_payments=a["denominator"], top3_share=b["value"], top3_settlements=b["numerator"],
        total_payments=b["denominator"], script_usdc_share=c["value"], script_volume=c["numerator"],
        total_volume=c["denominator"], total_sellers=sellers, window_summary=a["window_summary"])
    return data


def rebuild_week(root: Path, week: str, sett: list, cls_off: dict, cls_on: dict, meta: dict, art: Path) -> dict:
    """Rebuild one open ISO week. The rebuilt sample differs slightly from CI's (window edges, remote
    seller names), so every value that the flag moves is shifted by (flag-on - flag-off) of that rebuild
    and everything else stays as CI wrote it; the page is then rendered by src.weekly."""
    import shutil
    import tempfile
    from src.indexer import BlockTimeIndex, RpcClient
    from src.log_parser import Settlement
    from src.sellers import resolve_seller_directory
    from src.weekly import build_weekly_source_from_index, generate_weekly_assets, iso_week_key

    swin = json.loads((art / "settlements.json").read_text(encoding="utf-8"))["windows"]
    rpc = RpcClient()
    bidx = BlockTimeIndex(rpc, latest_block=int(meta["latest_block"]),
                          latest_ts=int(datetime.fromisoformat(meta["generated_at"]).timestamp()))
    tws = [tuple(w) for w in swin if iso_week_key(datetime.fromtimestamp(w[0], tz=timezone.utc)) == week]
    resolved = bidx.resolve_time_windows(tws)
    S = [Settlement(**{k: s[k] for k in Settlement.__dataclass_fields__}) for s in sett]
    S = [s for s in S if iso_week_key(datetime.fromtimestamp(s.timestamp, tz=timezone.utc)) == week]
    directory = resolve_seller_directory(sorted({s.pay_to for s in S}), local_directory_path=root / "data" / "sellers_directory.json",
                                         enable_remote=False)
    wdir = root / "public" / "weekly" / week
    ci_data = json.loads((wdir / "data.json").read_text(encoding="utf-8"))
    pay = {}
    for tag, cls in (("off", cls_off), ("on", cls_on)):
        src = build_weekly_source_from_index(S, [(r[0], r[1]) for r in resolved], [(r[2], r[3]) for r in resolved],
                                             cls, directory, meta, block_time_index=bidx)
        pay[tag] = json.loads(json.dumps(src["weeks"][week]))
    control = _rederive(json.loads(json.dumps(ci_data)))
    assert control == ci_data, "re-deriving CI's own text and values does not reproduce CI data.json"
    new_data = _rederive(_delta(ci_data, pay["off"], pay["on"]))
    new_data["meta"] = {**new_data["meta"], **({"rules": list(meta["rules"])} if meta.get("rules") else {})}
    with tempfile.TemporaryDirectory() as td:
        pub = Path(td) / "public"
        shutil.copytree(root / "public" / "weekly", pub / "weekly")
        # Control: re-rendering CI's own payload must give CI's page, so only the data changes the page.
        generate_weekly_assets({"generated_at": meta["generated_at"], "weeks": {week: ci_data}}, pub, target_weeks=[week], force=True)
        same = (pub / "weekly" / week / "index.html").read_bytes().replace(b"\r\n", b"\n") == \
            (wdir / "index.html").read_bytes().replace(b"\r\n", b"\n")
        generate_weekly_assets({"generated_at": meta["generated_at"], "weeks": {week: new_data}}, root / "public",
                               target_weeks=[week], force=True)
    return {"week": week, "ci_page_rerender_identical": same, "before": ci_data, "after": new_data}


if __name__ == "__main__":
    raise SystemExit(main())
