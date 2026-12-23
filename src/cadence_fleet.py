"""Preview (flag-gated, default OFF): full-chain pair cadence test and same-funder fleet rule.

Why: the published sample is 1% of time (500 s windows, 2 a day). A payer-seller pair seen in it
shows about one payment per window, so a sampled interval CV measures the window schedule, not the
payer. These rules read the pair's full-chain history (every block in a lookback) instead.

1. Robust cadence (per payer -> seller pair, full chain):
   payments >= CADENCE_MIN_PAYMENTS, span >= CADENCE_MIN_SPAN_DAYS, near-identical amount
   (>= CADENCE_MIN_AMOUNT_MODE_SHARE of payments within 1% of the modal amount), median gap
   >= CADENCE_MIN_MEDIAN_GAP_SEC (a schedule, not a burst), and around the median gap:
   share of gaps within +/-20% of the median >= CADENCE_MIN_BAND_SHARE and IQR / median
   <= CADENCE_MAX_IQR_RATIO. Median and IQR ignore downtime gaps, which inflate a plain CV.

2. Fleet: >= FLEET_MIN_WALLETS wallets that share one first-hop funder, pay the same seller the
   same modal amount, and each pass the cadence test on that pair with a median gap within +/-20%
   of the fleet's median gap. Facilitator, exchange and bridge funders never define a fleet (they
   fund unrelated end users). A custodial/router funder (high nonce or high fan-out) may: the
   funder alone is a confound and is never evidence by itself, but the funder is only the grouping
   key here; the evidence is the shared fixed schedule, seller and amount.

Class mapping (method doc: script = mechanical cadence, fixed micro-amount, single endpoint):
only fleet members move from agent/human to script, so every move needs all four conditions
(shared funder, same seller, same exact amount, fixed schedule). A payer whose pair passes the
cadence test outside any fleet is annotated, never moved. operator_test (checked first) and
insufficient_data (sample gate) never change.

Enable with CADENCE_FLEET_RULE=1. When off, nothing here runs and the output is unchanged.
"""
from __future__ import annotations

import copy
import os
from collections import Counter, defaultdict
from typing import Any, Iterable

from src.netpolicy import RpcError

FLAG_ENV = "CADENCE_FLEET_RULE"

CADENCE_MIN_PAYMENTS = 24
CADENCE_MIN_SPAN_DAYS = 3.0
CADENCE_BAND = 0.20
CADENCE_MIN_BAND_SHARE = 0.60
CADENCE_MAX_IQR_RATIO = 0.25
CADENCE_MIN_MEDIAN_GAP_SEC = 300.0
CADENCE_AMOUNT_TOLERANCE = 0.01
CADENCE_MIN_AMOUNT_MODE_SHARE = 0.95

FLEET_MIN_WALLETS = 20
FLEET_GAP_TOLERANCE = 0.20
FLEET_BLOCKED_FUNDER_KINDS = frozenset({"facilitator", "exchange", "bridge"})

RECLASSIFIABLE = frozenset({"agent", "human"})


def flag_enabled(env: dict[str, str] | None = None) -> bool:
    val = (os.environ if env is None else env).get(FLAG_ENV, "")
    return str(val).strip().lower() in {"1", "true", "yes", "on"}


def _quantile(sorted_vals: list[float], q: float) -> float:
    n = len(sorted_vals)
    if n == 0:
        return 0.0
    pos = (n - 1) * q
    lo = int(pos)
    hi = min(lo + 1, n - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


def pair_cadence_stats(events: Iterable[tuple[int, float]]) -> dict[str, Any]:
    """Stats for one payer->seller pair from (timestamp, amount_usdc) events (full chain)."""
    ev = sorted((int(t), float(a)) for t, a in events)
    n = len(ev)
    out: dict[str, Any] = {"payments": n, "span_days": 0.0, "median_gap_sec": None, "band_share": 0.0,
                           "iqr_ratio": None, "modal_amount": None, "amount_mode_share": 0.0}
    if n == 0:
        return out
    amounts = [a for _, a in ev]
    modal = Counter(round(a, 6) for a in amounts).most_common(1)[0][0]
    tol = abs(modal) * CADENCE_AMOUNT_TOLERANCE
    out["modal_amount"] = modal
    out["amount_mode_share"] = round(sum(1 for a in amounts if abs(a - modal) <= tol) / n, 4)
    out["span_days"] = round((ev[-1][0] - ev[0][0]) / 86400.0, 3)
    gaps = sorted(float(ev[i][0] - ev[i - 1][0]) for i in range(1, n))
    if not gaps:
        return out
    med = _quantile(gaps, 0.5)
    out["median_gap_sec"] = round(med, 2)
    if med > 0:
        out["band_share"] = round(sum(1 for g in gaps if abs(g - med) <= CADENCE_BAND * med) / len(gaps), 4)
        out["iqr_ratio"] = round((_quantile(gaps, 0.75) - _quantile(gaps, 0.25)) / med, 4)
    return out


def passes_cadence(stats: dict[str, Any]) -> bool:
    med = stats.get("median_gap_sec")
    iqr = stats.get("iqr_ratio")
    return (
        stats.get("payments", 0) >= CADENCE_MIN_PAYMENTS
        and stats.get("span_days", 0.0) >= CADENCE_MIN_SPAN_DAYS
        and stats.get("amount_mode_share", 0.0) >= CADENCE_MIN_AMOUNT_MODE_SHARE
        and med is not None
        and med >= CADENCE_MIN_MEDIAN_GAP_SEC
        and stats.get("band_share", 0.0) >= CADENCE_MIN_BAND_SHARE
        and iqr is not None
        and iqr <= CADENCE_MAX_IQR_RATIO
    )


def eligible_fleet_funders(payer_funders: dict[str, Iterable[str]], funder_kinds: dict[str, str],
                           blocked: Iterable[str] = ()) -> dict[str, set[str]]:
    """Drop facilitator / exchange / bridge (and explicitly blocked) funders; custodial stays."""
    block = {b.lower() for b in blocked}
    out: dict[str, set[str]] = {}
    for p, fs in payer_funders.items():
        keep = {f.lower() for f in fs if f and f.lower() not in block
                and funder_kinds.get(f.lower()) not in FLEET_BLOCKED_FUNDER_KINDS}
        if keep:
            out[p.lower()] = keep
    return out


def detect_fleets(pair_stats: dict[tuple[str, str], dict[str, Any]], payer_funders: dict[str, set[str]],
                  min_wallets: int | None = None) -> dict[str, dict[str, Any]]:
    """Return payer -> fleet info. A payer joins the largest qualifying fleet it belongs to."""
    if min_wallets is None:
        min_wallets = FLEET_MIN_WALLETS
    groups: dict[tuple[str, str, float], list[tuple[str, float]]] = defaultdict(list)
    for (payer, seller), st in pair_stats.items():
        if not passes_cadence(st):
            continue
        for f in payer_funders.get(payer, ()):
            groups[(f, seller, st["modal_amount"])].append((payer, float(st["median_gap_sec"])))
    fleets: list[dict[str, Any]] = []
    for (f, seller, amt), mem in groups.items():
        if len(mem) < min_wallets:
            continue
        gaps = sorted(g for _, g in mem)
        fmed = _quantile(gaps, 0.5)
        core = sorted({p for p, g in mem if abs(g - fmed) <= FLEET_GAP_TOLERANCE * fmed})
        if len(core) >= min_wallets:
            fleets.append({"funder": f, "seller": seller, "amount_usdc": amt,
                           "median_gap_sec": round(fmed, 2), "wallets": len(core), "members": core})
    fleets.sort(key=lambda x: (-x["wallets"], x["funder"], x["seller"]))
    out: dict[str, dict[str, Any]] = {}
    for fl in fleets:
        info = {k: v for k, v in fl.items() if k != "members"}
        for p in fl["members"]:
            out.setdefault(p, info)
    return out


def apply_overlay(classified: list[dict[str, Any]], pair_stats: dict[tuple[str, str], dict[str, Any]],
                  fleets: dict[str, dict[str, Any]], enabled: bool) -> list[dict[str, Any]]:
    """Return the classified list with the preview rules applied. enabled=False returns it untouched.

    Only fleet members move (all four conditions). A cadence-passing pair outside a fleet is
    recorded in the row's cadence_fleet annotation and the class stays as it was."""
    if not enabled:
        return classified
    by_payer_pairs: dict[str, list[tuple[str, dict[str, Any]]]] = defaultdict(list)
    for (p, s), st in pair_stats.items():
        by_payer_pairs[p].append((s, st))
    out: list[dict[str, Any]] = []
    for row in classified:
        r = copy.deepcopy(row)
        addr = r["address"].lower()
        cls = r["class"]
        fleet = fleets.get(addr)
        passing = [(s, st) for s, st in by_payer_pairs.get(addr, []) if passes_cadence(st)]
        if fleet is None and not passing:
            out.append(r)
            continue
        r["cadence_fleet"] = {
            "fleet": fleet,
            "cadence_pairs": [{"seller": s, **{k: st[k] for k in ("payments", "span_days", "median_gap_sec",
                                                                    "band_share", "iqr_ratio", "modal_amount")}}
                              for s, st in passing],
            "class_before": cls,
        }
        if cls in RECLASSIFIABLE and fleet is not None:
            r["class"] = "script"
            reason = (f"Same-funder fleet: {fleet['wallets']} wallets funded by {fleet['funder'][:10]} pay "
                      f"{fleet['seller'][:10]} ${fleet['amount_usdc']:g} every ~{fleet['median_gap_sec'] / 3600:.2f}h (full chain)")
            r["confidence"] = max(float(r.get("confidence", 0.0)), 0.80)
            r["reasons"] = [reason] + list(r.get("reasons", []))  # keep every fired signal for the signal counts
        out.append(r)
    return out


def class_shares(classified: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Payer and payment shares over behavioral classes (insufficient_data excluded), as the site does."""
    beh = ("operator_test", "human", "agent", "script")
    pc = Counter(r["class"] for r in classified)
    pay = Counter()
    for r in classified:
        pay[r["class"]] += int(r.get("payments", 0) or 0)
    tp = sum(pc[c] for c in beh)
    tpay = sum(pay[c] for c in beh)
    return {c: {"payers": pc[c], "payers_share": round(pc[c] / tp, 4) if tp else 0.0,
                "payments": pay[c], "payments_share": round(pay[c] / tpay, 4) if tpay else 0.0} for c in beh}


# --------------------------------------------------------------------------------------------
# Pipeline glue (only called by the indexer when the flag is on)
# --------------------------------------------------------------------------------------------
PAIR_LOOKBACK_DAYS = 30  # whole classification window: fleet wallets rotate every 1-3 days
PAIR_MIN_SAMPLED = 2
PAIR_SAMPLE_MODE_SHARE = 0.90
# Small enough to stay under the provider's per-query result cap without splitting a refused range
# (the busiest seller averaged ~3.5k logs per range of this size).
PAIR_CHUNK_BLOCKS = 24_000


def select_candidate_pairs(classified: list[dict[str, Any]], settlements: Iterable[dict[str, Any]],
                           payer_funders: dict[str, set[str]], min_group: int = FLEET_MIN_WALLETS) -> set[tuple[str, str]]:
    """Pairs worth a full-chain fetch: (a) agent/human payer, >= 2 sampled payments at one amount;
    (b) every member of a (funder, seller, sampled modal amount) group of >= min_group wallets that
    holds at least one agent/human payer, so the fleet size is measured across classes."""
    cls = {r["address"].lower(): r["class"] for r in classified}
    amts: dict[tuple[str, str], list[float]] = defaultdict(list)
    for s in settlements:
        amts[(str(s["payer"]).lower(), str(s["pay_to"]).lower())].append(round(float(s["amount_usdc"]), 4))
    out: set[tuple[str, str]] = set()
    groups: dict[tuple[str, str, float], set[str]] = defaultdict(set)
    for (p, t), am in amts.items():
        mode, cnt = Counter(am).most_common(1)[0]
        if cls.get(p) in RECLASSIFIABLE and len(am) >= PAIR_MIN_SAMPLED and cnt / len(am) >= PAIR_SAMPLE_MODE_SHARE:
            out.add((p, t))
        for f in payer_funders.get(p, ()):
            groups[(f, t, mode)].add(p)
    for (f, t, _), mem in groups.items():
        if len(mem) >= min_group and any(cls.get(p) in RECLASSIFIABLE for p in mem):
            out.update((p, t) for p in mem)
    return out


def fetch_pair_histories(rpc: Any, pairs: set[tuple[str, str]], start_block: int, end_block: int,
                         chunk_blocks: int = PAIR_CHUNK_BLOCKS, own_query_min_payers: int = 20) -> dict[tuple[str, str], list[tuple[int, float]]]:
    """USDC Transfer(from=payer, to=seller) logs over every block in [start_block, end_block].

    A log without blockTimestamp (some providers omit it) gets its block's header timestamp. Logs whose
    header cannot be read are counted and reported in one warning, never dropped silently."""
    from src.funding import TOPIC_TRANSFER, _pad_addr, _rpc_get_transfer_logs

    by_seller: dict[str, list[str]] = defaultdict(list)
    for p, t in sorted(pairs):
        by_seller[t].append(p)
    # One query per large seller; every small seller shares one query (payers OR-ed, sellers OR-ed,
    # unwanted pairs filtered below). Keeps the 30-day full-chain fetch at a few hundred eth_getLogs
    # calls in CI instead of one pass over the window per seller.
    jobs: list[tuple[list[str], list[str]]] = []
    small_payers: set[str] = set()
    small_sellers: set[str] = set()
    for t, plist in sorted(by_seller.items()):
        if len(plist) >= own_query_min_payers:
            jobs.append((plist, [t]))
        else:
            small_payers.update(plist)
            small_sellers.add(t)
    if small_sellers:
        jobs.append((sorted(small_payers), sorted(small_sellers)))
    hist: dict[tuple[str, str], list[tuple[int, float]]] = defaultdict(list)
    block_ts: dict[int, int | None] = {}
    filled = dropped = 0
    for plist, slist in jobs:
        to_topic = _pad_addr(slist[0]) if len(slist) == 1 else [_pad_addr(t) for t in slist]
        for cs in range(start_block, end_block + 1, chunk_blocks):
            ce = min(end_block, cs + chunk_blocks - 1)
            for lg in _rpc_get_transfer_logs(rpc, [_pad_addr(a) for a in plist], to_topic, cs, ce, topic0=TOPIC_TRANSFER):
                frm = "0x" + lg["topics"][1][-40:].lower()
                t = "0x" + lg["topics"][2][-40:].lower()
                if (frm, t) not in pairs:
                    continue
                bts = lg.get("blockTimestamp")
                if bts:
                    ts = int(bts, 16)
                else:
                    ts = _block_timestamp(rpc, lg.get("blockNumber"), block_ts)
                    if ts is None:
                        dropped += 1
                        continue
                    filled += 1
                hist[(frm, t)].append((ts, int(lg["data"], 16) / 1e6))
    if filled or dropped:
        print(f"[cadence_fleet] WARNING: {filled + dropped} pair logs had no blockTimestamp; "
              f"{filled} filled from block headers, {dropped} dropped (header unavailable).", flush=True)
    return hist


def _block_timestamp(rpc: Any, block_hex: Any, cache: dict[int, int | None]) -> int | None:
    """Header timestamp for a log's block, cached per block; None when it cannot be read."""
    try:
        bn = int(block_hex, 16) if isinstance(block_hex, str) else int(block_hex)
    except (TypeError, ValueError):
        return None
    if bn not in cache:
        try:
            blk = rpc.single("eth_getBlockByNumber", [hex(bn), False])
            ts = blk.get("timestamp") if isinstance(blk, dict) else None
            cache[bn] = (int(ts, 16) if isinstance(ts, str) else int(ts)) if ts is not None else None
        except RpcError:
            raise
        except Exception:  # noqa: BLE001 - a failed header read is counted, not fatal
            cache[bn] = None
    return cache[bn]


def run_preview(rpc: Any, classified: list[dict[str, Any]], settlements: Iterable[dict[str, Any]],
                payer_funders: dict[str, Iterable[str]], funder_kinds: dict[str, str], blocked_funders: Iterable[str],
                latest_block: int, blocks_per_sec: float) -> list[dict[str, Any]]:
    sett = list(settlements)
    funders = eligible_fleet_funders(payer_funders, funder_kinds, blocked_funders)
    pairs = select_candidate_pairs(classified, sett, funders)
    start = max(0, latest_block - int(PAIR_LOOKBACK_DAYS * 86400 * blocks_per_sec))
    hist = fetch_pair_histories(rpc, pairs, start, latest_block)
    stats = {k: pair_cadence_stats(v) for k, v in hist.items()}
    return apply_overlay(classified, stats, detect_fleets(stats, funders), enabled=True)
