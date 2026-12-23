"""Per-seller (payTo) aggregation and public x402 directory enrichment.

Aggregates verified Base mainnet x402 settlements by recipient (`payTo`) address,
combining per-payer behavioral classifications (`human`, `agent`, `script`,
`insufficient_data`) with public x402 directory metadata (Coinbase CDP x402 Bazaar
discovery API + checked-in fallback directory).
"""
from __future__ import annotations

import json
import http.client
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import urlparse

from src import netpolicy

from src.classifier import load_shared_payto

ALL_CLASSES = ("operator_test", "human", "agent", "script", "insufficient_data")
DEFAULT_MIN_PAYERS = 5
DEFAULT_TOP_LIMIT = 25
CDP_DISCOVERY_URL = "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources"


def _get_field(item: Any, key: str, default: Any = None) -> Any:
    if isinstance(item, dict):
        return item.get(key, default)
    return getattr(item, key, default)


def _format_iso_utc(ts: int) -> str:
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).isoformat(timespec="seconds")


def _safe_https_url(url: str | None) -> str | None:
    if not url or not isinstance(url, str):
        return None
    cleaned = url.strip()
    if not cleaned:
        return None
    parsed = urlparse(cleaned)
    if parsed.scheme != "https" or not parsed.netloc:
        return None
    return f"https://{parsed.netloc}{parsed.path}".rstrip("/")


def load_seller_directory(path: Path | None) -> dict[str, dict[str, Any]]:
    """Load local checked-in seller directory JSON keyed by lowercase payTo address."""
    if not path or not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    entries = raw.get("sellers", raw) if isinstance(raw, dict) else {}
    if not isinstance(entries, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for addr, info in entries.items():
        if not isinstance(addr, str) or not isinstance(info, dict):
            continue
        name = str(info.get("name") or "").strip()
        url = _safe_https_url(info.get("url"))
        source = str(info.get("source") or "Public x402 directory").strip()
        if name:
            out[addr.lower()] = {
                "name": name,
                "url": url,
                "source": source,
            }
    return out


def _fetch_discovery_page(req: urllib.request.Request, timeout: int) -> Any:
    """One paced GET. A refusal raises; a second timeout or any other error returns None."""
    host = urlparse(req.full_url).hostname or ""
    for attempt in (0, 1):
        netpolicy.pace(host)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            if e.code in netpolicy.REFUSAL_STATUS:
                raise netpolicy.stop(host, f"HTTP {e.code}", refused=True) from e
            if e.code not in (408, 504):
                return None
        except (json.JSONDecodeError, ValueError) as e:
            raise netpolicy.stop(host, "non-JSON reply (challenge page?)", refused=True) from e
        except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
            cause = e.reason if isinstance(e, urllib.error.URLError) else e
            if not isinstance(cause, netpolicy.TRANSIENT_ERRORS):
                return None
    return None


def fetch_cdp_seller_directory(
    target_pay_tos: Iterable[str],
    max_pages: int = 8,
    page_size: int = 100,
    timeout: int = 15,
) -> dict[str, dict[str, Any]]:
    """Best-effort lookup of payTo origins from the public Coinbase CDP x402 discovery API.

    Stops early once all target payTo addresses are resolved or `max_pages` is reached.
    A refusal (403, 429, challenge) raises so nothing is published; other errors end the lookup.
    """
    remaining = {a.lower() for a in target_pay_tos if isinstance(a, str) and a.startswith("0x")}
    if not remaining:
        return {}

    found: dict[str, dict[str, Any]] = {}
    for page in range(max_pages):
        if not remaining:
            break
        offset = page * page_size
        url = f"{CDP_DISCOVERY_URL}?limit={page_size}&offset={offset}"
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "cipherhouse-x402-classifier/1.0",
                "Accept": "application/json",
            },
        )
        payload = _fetch_discovery_page(req, timeout)
        if payload is None:
            break

        items = payload.get("items") if isinstance(payload, dict) else None
        if not isinstance(items, list) or not items:
            break

        for item in items:
            if not isinstance(item, dict):
                continue
            res_url = item.get("resource") or ""
            parsed = urlparse(res_url)
            if parsed.scheme != "https" or not parsed.netloc:
                continue
            origin = f"https://{parsed.netloc}"
            host_label = parsed.netloc
            if host_label.startswith("www."):
                host_label = host_label[4:]
            accepts = item.get("accepts") or []
            if not isinstance(accepts, list):
                continue
            for acc in accepts:
                if not isinstance(acc, dict):
                    continue
                pt = (acc.get("payTo") or "").lower()
                if pt in remaining:
                    found[pt] = {
                        "name": host_label,
                        "url": origin,
                        "source": "Coinbase CDP x402 Bazaar",
                    }
                    remaining.discard(pt)
    return found


def resolve_seller_directory(
    target_pay_tos: Iterable[str],
    local_directory_path: Path | None = None,
    enable_remote: bool = True,
) -> dict[str, dict[str, Any]]:
    """Combine checked-in curated seller directory with live CDP x402 discovery lookups.

    Local curated entries take precedence for display name and verified homepage URL;
    remote CDP discovery fills in any newly active sellers not yet in the local file.
    """
    local_map = load_seller_directory(local_directory_path)
    targets = [a.lower() for a in target_pay_tos if isinstance(a, str)]
    unresolved = [a for a in targets if a not in local_map]
    merged = dict(local_map)
    if enable_remote and unresolved:
        remote_map = fetch_cdp_seller_directory(unresolved)
        for addr, info in remote_map.items():
            if addr not in merged:
                merged[addr] = info
    return merged


def compute_top_payer_stats(
    payer_settlement_counts: dict[str, int],
    total_settlements: int,
) -> tuple[str | None, int, float]:
    """Return (top_payer, top_payer_settlements, top_payer_share) for a seller.

    Deterministic tie-breaker: highest settlement count, then lexicographically
    smallest lowercase payer address.
    """
    if not payer_settlement_counts or total_settlements <= 0:
        return None, 0, 0.0
    top_payer, top_count = min(
        payer_settlement_counts.items(),
        key=lambda kv: (-kv[1], kv[0]),
    )
    return top_payer, top_count, round(top_count / total_settlements, 4)


TOP_N_PAYER_SHARE_NS = (3, 10)


def compute_top_n_payer_shares(
    payer_settlement_counts: dict[str, int],
    total_settlements: int,
    ns: tuple[int, ...] = TOP_N_PAYER_SHARE_NS,
) -> dict[str, float]:
    """Return {"top3_payer_share": x, "top10_payer_share": y} for a payTo or the whole sample.

    Same numerator unit and denominator as ``top_payer_share`` (settlements by the N busiest
    payers / all settlements), so top1 <= top3 <= top10 <= 1 always holds.
    """
    counts = sorted((int(c) for c in payer_settlement_counts.values()), reverse=True)
    out: dict[str, float] = {}
    for n in ns:
        if not counts or total_settlements <= 0:
            out[f"top{n}_payer_share"] = 0.0
        else:
            out[f"top{n}_payer_share"] = round(sum(counts[:n]) / total_settlements, 4)
    return out


def overall_payer_concentration(settlements: Iterable[Any]) -> dict[str, Any]:
    """Top-1/3/10 payer share of all sampled settlements (denominator = totals.total_payments)."""
    counts: dict[str, int] = {}
    total = 0
    for s in settlements:
        payer = str(_get_field(s, "payer", "") or "").lower()
        if not payer:
            continue
        counts[payer] = counts.get(payer, 0) + 1
        total += 1
    _, top_count, top_share = compute_top_payer_stats(counts, total)
    return {
        "basis": "settlements",
        "top_payer_settlements": top_count,
        "top_payer_share": top_share,
        **compute_top_n_payer_shares(counts, total),
    }


def aggregate_sellers(
    settlements: Iterable[Any],
    class_by_payer: dict[str, str],
    directory: dict[str, dict[str, Any]] | None = None,
    min_payers: int = DEFAULT_MIN_PAYERS,
    limit: int | None = DEFAULT_TOP_LIMIT,
    shared_payto: dict[str, dict[str, Any]] | None = None,
    window_start_ts: int | None = None,
    window_end_ts: int | None = None,
) -> dict[str, Any]:
    """Aggregate settlement and payer-cohort metrics per seller (payTo address).

    When `window_start_ts` / `window_end_ts` are provided, settlements outside the
    inclusive block-timestamp window `[window_start_ts, window_end_ts]` are excluded.

    Returns a dict with:
      - `sellers`: ranked list of qualifying sellers (`distinct_payers >= min_payers`),
        sorted by distinct payers desc, then human-like payer share desc, then settlements desc.
      - `summary`: counts of observed, qualifying, hidden, and identified sellers.
    """
    dir_map = {k.lower(): v for k, v in (directory or {}).items()}
    shared_raw = load_shared_payto() if shared_payto is None else shared_payto
    shared_map = {k.lower(): v for k, v in shared_raw.items()}
    norm_classes = {k.lower(): v for k, v in class_by_payer.items()}

    buckets: dict[str, dict[str, Any]] = {}
    for s in settlements:
        pay_to = str(_get_field(s, "pay_to", "") or "").lower()
        payer = str(_get_field(s, "payer", "") or "").lower()
        if not pay_to or not payer:
            continue
        amount = float(_get_field(s, "amount_usdc", 0.0) or 0.0)
        ts = int(_get_field(s, "timestamp", 0) or 0)
        if window_start_ts is not None and ts < window_start_ts:
            continue
        if window_end_ts is not None and ts > window_end_ts:
            continue
        facilitator = str(_get_field(s, "facilitator", "Unknown") or "Unknown")
        cls = norm_classes.get(payer, "insufficient_data")
        if cls not in ALL_CLASSES:
            cls = "insufficient_data"

        b = buckets.get(pay_to)
        if b is None:
            b = {
                "pay_to": pay_to,
                "payers_by_class": {c: set() for c in ALL_CLASSES},
                "settlement_counts": {c: 0 for c in ALL_CLASSES},
                "payer_settlements": {},
                "payer_days": {},
                "usdc_volume": 0.0,
                "first_ts": ts,
                "last_ts": ts,
                "facilitators": set(),
            }
            buckets[pay_to] = b

        b["payers_by_class"][cls].add(payer)
        b["settlement_counts"][cls] += 1
        b["payer_settlements"][payer] = b["payer_settlements"].get(payer, 0) + 1
        day_str = datetime.fromtimestamp(ts, tz=timezone.utc).date().isoformat()
        b["payer_days"].setdefault(payer, set()).add(day_str)
        b["usdc_volume"] += amount
        if ts < b["first_ts"]:
            b["first_ts"] = ts
        if ts > b["last_ts"]:
            b["last_ts"] = ts
        b["facilitators"].add(facilitator)

    total_sellers_observed = len(buckets)
    qualifying: list[dict[str, Any]] = []

    for pay_to, b in buckets.items():
        payer_counts = {c: len(b["payers_by_class"][c]) for c in ALL_CLASSES}
        distinct_payers = sum(payer_counts.values())
        if distinct_payers < min_payers:
            continue

        settlement_counts = dict(b["settlement_counts"])
        total_settlements = sum(settlement_counts.values())
        classified_payers = distinct_payers - payer_counts["insufficient_data"]
        classified_settlements = total_settlements - settlement_counts["insufficient_data"]

        payer_shares = {
            c: round(payer_counts[c] / distinct_payers, 4) if distinct_payers else 0.0
            for c in ALL_CLASSES
        }
        settlement_shares = {
            c: round(settlement_counts[c] / total_settlements, 4) if total_settlements else 0.0
            for c in ALL_CLASSES
        }

        dominant_payer_class = max(ALL_CLASSES, key=lambda c: payer_counts[c])
        returning_payers = sum(1 for days_set in b["payer_days"].values() if len(days_set) >= 2)
        returning_payers_share = round(returning_payers / distinct_payers, 4) if distinct_payers else 0.0
        top_payer, top_payer_settlements, top_payer_share = compute_top_payer_stats(
            b["payer_settlements"], total_settlements
        )
        info = dir_map.get(pay_to) or {}
        shared_info = shared_map.get(pay_to)
        if shared_info:
            name = str(shared_info.get("label") or "").strip() or "Multi-agent house address"
            url = _safe_https_url(shared_info.get("url") or info.get("url"))
            source = "Known shared payTo (HTTP 402 verified)"
            is_shared = True
            shared_agent_count = shared_info.get("agent_count")
        else:
            name = str(info.get("name") or "").strip() or None
            url = _safe_https_url(info.get("url"))
            source = str(info.get("source") or "").strip() or None
            is_shared = False
            shared_agent_count = None

        row: dict[str, Any] = {
            "pay_to": pay_to,
            "name": name,
            "url": url,
            "directory_source": source if name else None,
            "is_shared_payto": is_shared,
            "shared_agent_count": shared_agent_count,
            "distinct_payers": distinct_payers,
            "returning_payers": returning_payers,
            "returning_payers_share": returning_payers_share,
            "classified_payers": classified_payers,
            "settlements": total_settlements,
            "classified_settlements": classified_settlements,
            "top_payer": top_payer,
            "top_payer_settlements": top_payer_settlements,
            "top_payer_share": top_payer_share,
            **compute_top_n_payer_shares(b["payer_settlements"], total_settlements),
            "usdc_volume": round(b["usdc_volume"], 4),
            "first_seen": _format_iso_utc(b["first_ts"]),
            "last_seen": _format_iso_utc(b["last_ts"]),
            "facilitators": sorted(b["facilitators"]),
            "dominant_payer_class": dominant_payer_class,
            "payer_counts": payer_counts,
            "payer_shares": payer_shares,
            "settlement_counts": settlement_counts,
            "settlement_shares": settlement_shares,
        }
        qualifying.append(row)

    qualifying.sort(
        key=lambda r: (
            -r["distinct_payers"],
            -r["payer_shares"]["human"],
            -r["settlements"],
            -r["usdc_volume"],
            r["pay_to"],
        )
    )

    qualifying_count = len(qualifying)
    if limit is not None and limit > 0:
        ranked = qualifying[:limit]
    else:
        ranked = qualifying

    for idx, row in enumerate(ranked, 1):
        row["rank"] = idx

    identified_count = sum(1 for r in ranked if r["name"])

    return {
        "sellers": ranked,
        "summary": {
            "total_sellers_observed": total_sellers_observed,
            "qualifying_sellers": qualifying_count,
            "displayed_sellers": len(ranked),
            "hidden_below_min_payers": total_sellers_observed - qualifying_count,
            "identified_sellers": identified_count,
            "min_payers": min_payers,
            "limit": limit,
        },
    }


def build_sellers_dataset(
    settlements: Iterable[Any],
    class_by_payer: dict[str, str],
    meta_base: dict[str, Any],
    directory: dict[str, dict[str, Any]] | None = None,
    min_payers: int = DEFAULT_MIN_PAYERS,
    limit: int = DEFAULT_TOP_LIMIT,
    shared_payto: dict[str, dict[str, Any]] | None = None,
    window_start_ts: int | None = None,
    window_end_ts: int | None = None,
) -> dict[str, Any]:
    """Build the complete public/data/sellers.json payload."""
    agg = aggregate_sellers(
        settlements=settlements,
        class_by_payer=class_by_payer,
        directory=directory,
        min_payers=min_payers,
        limit=limit,
        shared_payto=shared_payto,
        window_start_ts=window_start_ts,
        window_end_ts=window_end_ts,
    )
    return {
        "meta": {
            "brand": meta_base.get("brand", "CipherHouse"),
            "generated_at": meta_base["generated_at"],
            "network": meta_base.get("network", "Base Mainnet"),
            "chain_id": meta_base.get("chain_id", 8453),
            "latest_block": meta_base.get("latest_block"),
            "window_days": meta_base.get("window_days", 30),
            "start_date": meta_base.get("start_date"),
            "end_date": meta_base.get("end_date"),
            "coverage_pct": meta_base.get("coverage_pct"),
            "heuristic_version": meta_base.get("heuristic_version"),
            "min_payers": min_payers,
            "top_limit": limit,
            "total_sellers_observed": agg["summary"]["total_sellers_observed"],
            "qualifying_sellers": agg["summary"]["qualifying_sellers"],
            "displayed_sellers": agg["summary"]["displayed_sellers"],
            "hidden_below_min_payers": agg["summary"]["hidden_below_min_payers"],
            "identified_sellers": agg["summary"]["identified_sellers"],
            "directory_sources": [
                "Coinbase CDP x402 Bazaar (public discovery API)",
                "Public x402 manifests",
            ],
            "disclaimer": (
                "Heuristic behavioral estimates from public Base mainnet x402 USDC settlements (EIP-3009 and upto schemes). "
                "A 'script-like' label describes automated payment cadence and is not an accusation "
                "or judgment of seller legitimacy."
            ),
        },
        "sellers": agg["sellers"],
    }
