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


def source_type(seller, funders):
    types = {"seller" if f == seller else SOURCES.get(f, "other") for f in funders}
    return types.pop() if len(types) == 1 else "other"


def build_reports(dataset, settlements, classes, incoming):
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
        sources = dict.fromkeys(("exchange", "bridge", "seller", "other"), 0)
        totals = Counter()
        seen = set()
        for item in groups[address]:
            time = datetime.fromtimestamp(_get_field(item, "timestamp"), timezone.utc)
            if not first <= time <= last:
                continue
            payer = _get_field(item, "payer").lower()
            seen.add(payer)
            label = classes.get(payer, "insufficient_data")
            daily[time.date().isoformat()][label] += 1
            totals[label] += 1
            sources[source_type(address, incoming.get(payer, ()))] += 1
        if (totals != Counter(seller["settlement_counts"]) or
                sum(sources.values()) != seller["settlements"] or
                len(seen) != seller["distinct_payers"] or
                not sum(daily[days[0]].values()) or not sum(daily[days[-1]].values())):
            raise ValueError(f"Seller totals disagree for {address}")
        reports[address] = {"daily": daily, "funding": sources}
    return {"meta": {k: dataset["meta"][k] for k in
                     ("generated_at", "heuristic_version", "coverage_pct")}, "reports": reports}
