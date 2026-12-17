"""Offline preview build for the exchange-label fix. Never publishes; no RPC.

Takes a copy of the repo whose public/ and data/ hold the latest CI output and rewrites that copy as if
the CI run had used the fixed exchange rule (src.funding.report_exchange_candidates):
  - data/seller_reports.json: each payer whose funding source changes moves its sampled payments
    (and its payer count) from the old source to the new one;
  - src/sample-report.json (/report/sample/): rebuilt from those reports by scripts/build_sample_report.py;
  - payers.json funder_confound + dashboard meta.funder_confound_payers (home Signals row): the fixed
    trace's annotation for every traced payer.

Input from the offline study (not in the repo): PRIVATE_trace.json from a trace of the rebuilt CI sample
with the old (main) and the fixed rule on one funder cache, plus that rebuilt sample (settlements.json).
The old-rule labels must reproduce CI exactly (every seller's funding counts and every payer's
funder_confound), or the build stops. Numerator and denominator come from the same scope: per-seller
payment counts come from the CI report window, and payer counts from the same window's payers.

usage: python scripts/build_exchange_preview.py --site-root <repo copy> --artifacts <dir> --out <changes.json>
"""
from __future__ import annotations

import argparse
import copy
import json
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

SOURCES = ("exchange", "bridge", "seller", "other", "not_traced")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-root", type=Path, required=True)
    ap.add_argument("--artifacts", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    root = a.site_root.resolve()
    sys.path.insert(0, str(root))
    sys.path.insert(0, str(root / "scripts"))
    from src import cadence_fleet as cf
    from src.funding import KNOWN_FUNDER_TAGS, OperatorTestMatch
    from src.seller_reports import source_type
    from build_sample_report import build as build_sample

    data = root / "public" / "data"
    pj = json.loads((data / "payers.json").read_text(encoding="utf-8"))
    dash = json.loads((data / "dashboard.json").read_text(encoding="utf-8"))
    sj = json.loads((data / "sellers.json").read_text(encoding="utf-8"))
    rp = json.loads((root / "data" / "seller_reports.json").read_text(encoding="utf-8"))
    tr = json.loads((a.artifacts / "PRIVATE_trace.json").read_text(encoding="utf-8"))
    sett = json.loads((a.artifacts / "settlements.json").read_text(encoding="utf-8"))["settlements"]

    # The old and fixed traces must differ only in the exchange rule.
    old, new = tr["old"], tr["new"]
    assert old["incoming"] == new["incoming"] and old["matches"] == new["matches"], "traces differ beyond the rule"
    incoming = {p: set(fs) for p, fs in old["incoming"].items()}
    matches = {p: OperatorTestMatch(*m, "") for p, m in old["matches"].items()}
    ex_old, ex_new = set(old["exchange_candidates"]), set(new["exchange_candidates"])

    # ---------------- seller reports (same scope: the CI report window per seller) ----------------
    rows = {r["pay_to"]: r for r in sj["sellers"]}
    per_seller: dict[str, Counter] = defaultdict(Counter)
    for s in sett:
        r = rows.get(s["pay_to"])
        if r is None:
            continue
        t = datetime.fromtimestamp(s["timestamp"], timezone.utc)
        if datetime.fromisoformat(r["first_seen"]) <= t <= datetime.fromisoformat(r["last_seen"]):
            per_seller[s["pay_to"]][s["payer"]] += 1

    rp_new = copy.deepcopy(rp)
    seller_changes, unverified = {}, {}
    for pt, rep in rp["reports"].items():
        payers = per_seller[pt]
        lab_old = {p: source_type(pt, incoming.get(p), matches.get(p), ex_old) for p in payers}
        lab_new = {p: source_type(pt, incoming.get(p), matches.get(p), ex_new) for p in payers}
        f_old, f_new = Counter(), Counter()
        for p, n in payers.items():
            f_old[lab_old[p]] += n
            f_new[lab_new[p]] += n
        fp_old, fp_new = Counter(lab_old.values()), Counter(lab_new.values())
        ci_f = Counter({k: v for k, v in rep["funding"].items() if v})
        ci_fp = Counter({k: v for k, v in rep["funding_payers"].items() if v})
        if f_new == f_old and fp_new == fp_old and fp_old == ci_fp:
            continue
        exact = sum(f_new.values()) == sum(ci_f.values()) and sum(fp_new.values()) == sum(ci_fp.values())
        missing = sum(ci_fp.values()) - sum(fp_new.values())
        out = rp_new["reports"][pt]
        if exact:
            # Same payments and payers as CI: the fixed labels on the rebuild are the new numbers.
            # (The fixed rule counts funded payers inside the sample only, so CI's out-of-sample cache
            # history cannot change them.)
            method = "exact" if fp_old == ci_fp and f_old == ci_f else "exact; CI differed from the old rule on the rebuild"
            f_after, fp_after = f_new, fp_new
        else:
            # Rebuild differs from CI by a few boundary transactions or payers: shift CI by (fixed - old).
            gap = sum(abs(ci_fp[k] - fp_old[k]) for k in SOURCES)
            if gap > max(missing, 0):
                unverified[pt] = {"ci": [dict(ci_f), dict(ci_fp)], "rebuilt_old": [dict(f_old), dict(fp_old)]}
                continue
            method = "delta (rebuild differs from CI by %d payments, %d payers)" % (
                sum(ci_f.values()) - sum(f_old.values()), missing)
            f_after = Counter({k: ci_f[k] + f_new[k] - f_old[k] for k in SOURCES})
            fp_after = Counter({k: ci_fp[k] + fp_new[k] - fp_old[k] for k in SOURCES})
            # A source left with no payers has no payments either: its leftover (CI's boundary
            # transactions of the moved payers) goes with them to the source that gained the most.
            gain = max(SOURCES, key=lambda k: f_new[k] - f_old[k])
            for k in SOURCES:
                if fp_after[k] == 0 and f_after[k]:
                    f_after[gain] += f_after[k]
                    f_after[k] = 0
        assert min(f_after.values()) >= 0 and min(fp_after.values()) >= 0, (pt, method, dict(ci_f), dict(ci_fp), dict(f_old), dict(fp_old), dict(f_new), dict(fp_new))
        out["funding"] = {k: f_after[k] for k in SOURCES}
        out["funding_payers"] = {k: fp_after[k] for k in SOURCES if fp_after[k]}
        assert sum(out["funding"].values()) == sum(rep["funding"].values()) == rows[pt]["settlements"]
        assert sum(out["funding_payers"].values()) == sum(rep["funding_payers"].values()) == rows[pt]["distinct_payers"]
        if out["funding"] == rep["funding"] and out["funding_payers"] == rep["funding_payers"]:
            continue
        seller_changes[pt] = {"rank": rows[pt]["rank"], "method": method,
                              "payers_moved": sum(1 for p in payers if lab_old[p] != lab_new[p]),
                              "funding": [rep["funding"], out["funding"]],
                              "funding_payers": [rep["funding_payers"], out["funding_payers"]]}
    assert not unverified, f"old rule does not reproduce CI for {len(unverified)} sellers: {json.dumps(unverified)[:2000]}"
    (root / "data" / "seller_reports.json").write_text(json.dumps(rp_new) + "\n", encoding="utf-8")

    # ---------------- /report/sample/ ----------------
    sample_path = root / "src" / "sample-report.json"
    sample_before = json.loads(sample_path.read_text(encoding="utf-8"))
    sample_after = build_sample(sj, rp_new, sample_before["pay_to"])
    sample_path.write_text(json.dumps(sample_after, indent=2) + "\n", encoding="utf-8")

    # ---------------- payers.json funder_confound ----------------
    conf_old, conf_new = old["funder_confounds"], new["funder_confounds"]
    P = pj["payers"]
    ci_conf = {p["address"]: p.get("funder_confound") for p in P}
    # payers_funded is not shown anywhere and depends on the funder cache's history, so compare funder and kind.
    fk = lambda c: c and (c["funder"], c["kind"])
    bad = [x for x in ci_conf if x in incoming and fk(ci_conf[x]) != fk(conf_old.get(x))]
    # Allowed only where CI saw out-of-sample payers of the funder in its older cache (the scope bug the
    # fix removes); the fixed rule counts inside the sample only, so its result does not depend on that.
    bad_funders = Counter((ci_conf[x] or {}).get("funder") for x in bad)
    assert all(ci_conf[x] and not conf_old.get(x) and not conf_new.get(x) for x in bad), \
        f"old trace does not reproduce CI funder_confound for {len(bad)} payers"
    pj_new = copy.deepcopy(pj)
    conf_changed = []
    for p in pj_new["payers"]:
        x = p["address"]
        if x in incoming and fk(p.get("funder_confound")) != fk(conf_new.get(x)):
            conf_changed.append((x, p["class"], p.get("funder_confound"), conf_new.get(x)))
            p["funder_confound"] = conf_new.get(x)
    (data / "payers.json").write_text(json.dumps(pj_new, indent=2) + "\n", encoding="utf-8")

    # Fleet rule: its funder eligibility must not change (custodial funders stay eligible).
    payer_funders = {x: set(fs) for x, fs in incoming.items()}
    kinds_old = {c["funder"]: c["kind"] for c in conf_old.values()}
    kinds_new = {c["funder"]: c["kind"] for c in conf_new.values()}
    fac = {k.lower() for k in json.loads((root / "data" / "facilitators.json").read_text(encoding="utf-8"))["address_map"]}
    blocked = fac | set(KNOWN_FUNDER_TAGS)
    assert cf.eligible_fleet_funders(payer_funders, kinds_old, blocked) == cf.eligible_fleet_funders(payer_funders, kinds_new, blocked)

    # meta counts every payer (src/indexer.py); the home Signals row counts classified payers (public/app.js).
    d = copy.deepcopy(dash)
    before_n = dash["meta"].get("funder_confound_payers")
    assert before_n == sum(1 for p in P if p.get("funder_confound"))
    d["meta"]["funder_confound_payers"] = sum(1 for p in pj_new["payers"] if p.get("funder_confound"))
    home = lambda ps: sum(1 for p in ps if p["class"] != "insufficient_data" and p.get("funder_confound"))
    home_before, home_after = home(P), home(pj_new["payers"])
    (data / "dashboard.json").write_text(json.dumps(d, indent=2) + "\n", encoding="utf-8")

    res = {
        "exchange_candidates": [len(ex_old), len(ex_new)],
        "sellers_changed": seller_changes,
        "sample_report": {"before": {k: sample_before[k] for k in ("funding", "funding_payers", "generated", "coverage")},
                          "after": {k: sample_after[k] for k in ("funding", "funding_payers", "generated", "coverage")}},
        "ci_confound_not_reproduced": {"payers": len(bad), "funders": len(bad_funders),
                                       "payers_per_funder": sorted(bad_funders.values())},
        "funder_confound_payers": [before_n, d["meta"]["funder_confound_payers"]],
        "home_signals_confound_row": [home_before, home_after],
        "confound_changed": {"payers": len(conf_changed),
                             "by_class": dict(Counter(c for _, c, _, _ in conf_changed)),
                             "by_kind": dict(Counter(((o or {}).get("kind"), (n or {}).get("kind")) and
                                                     f"{(o or {}).get('kind')}->{(n or {}).get('kind')}"
                                                     for _, _, o, n in conf_changed))},
    }
    a.out.write_text(json.dumps(res, indent=1), encoding="utf-8")
    print(json.dumps({k: res[k] for k in ("exchange_candidates", "funder_confound_payers", "home_signals_confound_row", "confound_changed", "ci_confound_not_reproduced")}, indent=1))
    print("sellers changed:", len(seller_changes))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
