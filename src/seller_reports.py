"""Payment-weighted seller statements from the existing classification run."""
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

from src.sellers import ALL_CLASSES, _get_field

# Public BaseScan tags, reviewed 2026-12-13. Keep unknowns in other.
# https://basescan.org/address/0x05e3a758fdd29d28435019ac453297ea37b61b62
# https://basescan.org/address/0x20fe51a9229eef2cf8ad9e89d91cab9312cf3b7a
# https://basescan.org/address/0x09aea4b2242abc8bb4bb78d537a67a245a7bec64
SOURCES = {
    "0x05e3a758fdd29d28435019ac453297ea37b61b62": "exchange",
    "0x20fe51a9229eef2cf8ad9e89d91cab9312cf3b7a": "exchange",
    "0x09aea4b2242abc8bb4bb78d537a67a245a7bec64": "bridge",
}


def source_type(seller, funders, match=None, exchanges=frozenset()):
    # An operator classification can belong to a different payTo. A common
    # third-party funder alone is not evidence of funds flowing from this seller.
    if (match and match.pay_to == seller and
            match.rule in {"direct_payto_funder", "single_seller_first_hop"}):
        return "seller"
    if funders is None:
        return "not_traced"
    if seller in funders and seller not in exchanges:
        return "seller"
    if any(SOURCES.get(f) == "bridge" for f in funders):
        return "bridge"
    if any(f in exchanges or SOURCES.get(f) == "exchange" for f in funders):
        return "exchange"
    return "other"


def build_reports(dataset, settlements, classes, incoming, matches=None, exchanges=frozenset()):
    matches = matches or {}
    groups = defaultdict(list)
    for item in settlements:
        groups[_get_field(item, "pay_to").lower()].append(item)
    reports = {}
    for seller in dataset["sellers"]:
        address = seller["pay_to"]
        first, last = (datetime.fromisoformat(seller[k]) for k in ("first_seen", "last_seen"))
        days = [(first.date() + timedelta(days=i)).isoformat()
                for i in range((last.date() - first.date()).days + 1)]
        daily = {day: dict.fromkeys(ALL_CLASSES, 0) for day in days}
        sources = dict.fromkeys(("exchange", "bridge", "seller", "other", "not_traced"), 0)
        totals = Counter()
        payer_sources = {}
        for item in groups[address]:
            time = datetime.fromtimestamp(_get_field(item, "timestamp"), timezone.utc)
            if not first <= time <= last:
                continue
            payer = _get_field(item, "payer").lower()
            if payer not in payer_sources:
                payer_sources[payer] = source_type(address, incoming.get(payer), matches.get(payer), exchanges)
            label = classes.get(payer, "insufficient_data")
            daily[time.date().isoformat()][label] += 1
            totals[label] += 1
            sources[payer_sources[payer]] += 1
        if (totals != Counter(seller["settlement_counts"]) or
                sum(sources.values()) != seller["settlements"] or
                len(payer_sources) != seller["distinct_payers"] or
                not sum(daily[days[0]].values()) or not sum(daily[days[-1]].values())):
            raise ValueError(f"Seller totals disagree for {address}")
        reports[address] = {
            "daily": daily,
            "funding": sources,
            "funding_payers": dict(Counter(payer_sources.values())),
        }
    return {"meta": {k: dataset["meta"][k] for k in
                     ("generated_at", "heuristic_version", "coverage_pct")}, "reports": reports}
