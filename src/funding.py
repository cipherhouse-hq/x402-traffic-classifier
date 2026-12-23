"""Incremental onchain USDC funder-link resolver for x402 operator-test detection.

Uses keyless public Base JSON-RPC (`eth_getLogs` on USDC `Transfer`) to trace whether
a payer address was funded by a seller's `payTo` address, shares a funder with `payTo`,
or paid only that single `payTo` while sharing a first-hop funder with it.

To stay well within public RPC and GitHub Actions free-tier limits, lookups are scoped
to qualifying sellers (`>= 5` distinct payers in the sampled window) and cached
incrementally in `.cache/funder_cache.json`.
"""
from __future__ import annotations

from collections import defaultdict
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
import json
import os
import time
from pathlib import Path
from typing import Any, Iterable

from src.log_parser import BATCH_SETTLEMENT_ADDRESSES, TOPIC_AUTHORIZATION_USED, USDC_BASE, normalize_address

# ERC-20 Transfer(address indexed from, address indexed to, uint256 value)
TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

# Publicnode allows up to 50,000 blocks per eth_getLogs call.
DEFAULT_LOG_CHUNK_BLOCKS = 48_000
DEFAULT_TOPIC_BATCH_SIZE = 2000
# Exclude CEX hot wallets / public routers / high-fan-out faucets from operator-test matches.
HIGH_NONCE_FUNDER_CUTOFF = 50_000
# Exclude any shared funder that funded >= 4 distinct qualifying sellers (bridge/router/CEX).
MAX_SELLERS_PER_SHARED_FUNDER = 3
# Exclude any funder that funded > 20 unrelated addresses (or a payTo with > 500 outgoing recipients, e.g. faucet/distributor).
MAX_UNRELATED_FUNDER_FANOUT = 20
MAX_PAYTO_OUTGOING_RECIPIENTS = 500
# A wide fan-out funder below this nonce is a fresh distributor (relayed USDC moves only), never custodial.
MIN_ESTABLISHED_FUNDER_NONCE = 10
DEFAULT_REQUEST_TIMEOUT_SECONDS = 15.0
# Chunks that still fail after the RPC client's own retries are re-run in bounded rounds with
# backoff (fewer workers each round) before the trace is declared partial.
DEFAULT_RETRY_BACKOFF_SECONDS: tuple[float, ...] = (5.0, 15.0, 30.0)


def _pad_addr(addr: str) -> str:
    clean = addr.lower().removeprefix("0x").rjust(40, "0")
    return "0x" + ("0" * 24) + clean


def _unpad_topic_addr(topic: str) -> str:
    if not isinstance(topic, str) or len(topic) < 42:
        return ""
    return "0x" + topic[-40:].lower()


@dataclass
class OperatorTestMatch:
    rule: str  # "direct_payto_funder" | "shared_funder" | "single_seller_first_hop"
    pay_to: str
    funder: str
    reason: str


def report_exchange_candidates(nonces, funded_payers, outgoing, seller_funders, seller_payers, sample_payers=None):
    """Exchange / custodial funders (seller-report ``exchange`` label and the custodial_or_router caveat).

    Never the payer itself. A funder counts with a high nonce (>= HIGH_NONCE_FUNDER_CUTOFF), or with
    wide fan-out (more than MAX_PAYTO_OUTGOING_RECIPIENTS observed recipients, or more than
    MAX_UNRELATED_FUNDER_FANOUT funded payers in the sample) when it is an established wallet
    (nonce >= MIN_ESTABLISHED_FUNDER_NONCE). A fresh distributor (nonce below that: it moves USDC only
    by relayed authorizations, like a fleet's own per-group wallets fed by one upstream) never counts on
    fan-out alone: its fan-out is one operator's fleet, not a custodian's users. An established
    custodial funder counts even when a seller also funds it (the 0x3dd6 shape): the seller link
    is operator evidence per payer (src.seller_reports.source_type checks it first), not per funder.

    Scope: funded payers are counted only inside the current sample (``sample_payers``, by default
    every payer in ``seller_payers``). A cached payer that rolled out of the sample is unknown.
    ``seller_funders`` is kept for call compatibility.
    """
    sample = set().union(*seller_payers.values()) if sample_payers is None else set(sample_payers)
    candidates = set()
    for funder, payers in funded_payers.items():
        nonce = nonces.get(funder, 0)
        if nonce >= HIGH_NONCE_FUNDER_CUTOFF:
            candidates.add(funder)
        elif nonce >= MIN_ESTABLISHED_FUNDER_NONCE and (
                len(outgoing.get(funder, ())) > MAX_PAYTO_OUTGOING_RECIPIENTS or
                len(set(payers) & sample) > MAX_UNRELATED_FUNDER_FANOUT):
            candidates.add(funder)
    return candidates


def wide_fanout_funders(funded_payers, sample_payers) -> set[str]:
    """Funders with more than MAX_UNRELATED_FUNDER_FANOUT funded payers inside the sample.

    Only these can pass the fan-out leg of report_exchange_candidates, so only these need a nonce
    lookup beyond the operator-test candidates.
    """
    sample = set(sample_payers)
    return {f for f, ps in funded_payers.items() if len(set(ps) & sample) > MAX_UNRELATED_FUNDER_FANOUT}


# Known custodial / bridge funders (public BaseScan tags). Shared with seller_reports.
# A common funder of this kind is a confound (arXiv 2607.12575: custodial agent-wallet
# treasuries look like wash pools on the funding signal alone), never evidence of self-dealing.
KNOWN_FUNDER_TAGS: dict[str, str] = {
    "0x05e3a758fdd29d28435019ac453297ea37b61b62": "exchange",
    "0x20fe51a9229eef2cf8ad9e89d91cab9312cf3b7a": "exchange",
    "0x09aea4b2242abc8bb4bb78d537a67a245a7bec64": "bridge",
}
FUNDER_CONFOUND_MIN_PAYERS = 2


def compute_funder_confounds(
    payer_funders: dict[str, set[str]],
    funder_total_payers: dict[str, set[str]],
    facilitator_addresses: set[str],
    custodial_or_router: set[str],
    known_tags: dict[str, str] | None = None,
    min_payers: int = FUNDER_CONFOUND_MIN_PAYERS,
    seller_addresses: set[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Annotate payers whose common funder is a facilitator, exchange, bridge or custodial/router address.

    Annotation only: it never changes a payer's class. A funder counts when it funded at least
    ``min_payers`` distinct payers. Kinds, in priority order: facilitator, the public tag
    (exchange / bridge), custodial_or_router (high nonce or high fan-out). Deterministic pick:
    the funder with the most funded payers, then the smallest address. Seller payTo addresses are
    never a confound: a seller funding its own payers stays operator evidence.
    """
    tags = KNOWN_FUNDER_TAGS if known_tags is None else known_tags
    fac = {a.lower() for a in facilitator_addresses}
    cust = {a.lower() for a in custodial_or_router}
    sellers = {a.lower() for a in (seller_addresses or ())}
    out: dict[str, dict[str, Any]] = {}
    for payer, funders in payer_funders.items():
        best: tuple[int, str, str] | None = None
        for f in funders:
            f = f.lower()
            n = len(funder_total_payers.get(f, ()))
            if n < min_payers or f in sellers:
                continue
            if f in fac:
                kind = "facilitator"
            elif f in tags:
                kind = tags[f]
            elif f in cust:
                kind = "custodial_or_router"
            else:
                continue
            if best is None or (-n, f) < (-best[0], best[1]):
                best = (n, f, kind)
        if best is not None:
            out[payer.lower()] = {"funder": best[1], "kind": best[2], "payers_funded": best[0]}
    return out


def unrelated_funded_payers(funded_payers, linked_payers, sample_payers) -> set[str]:
    """Funded payers that are in the current sample and do not pay a linked seller.

    A funded payer outside the current sample is unknown, not unrelated: it is ignored, so a
    seller-funded wallet does not turn into a "faucet" as its older payers roll out of the window.
    """
    sample = set(sample_payers)
    return {p for p in funded_payers if p in sample} - set(linked_payers)


def evaluate_operator_test(
    payer: str,
    paid_pay_tos: set[str],
    payer_funders: set[str],
    pay_to_funders_map: dict[str, set[str]],
    pay_to_funded_map: dict[str, set[str]],
    excluded_funders: set[str] | None = None,
) -> OperatorTestMatch | None:
    """Pure, deterministic check for whether a payer traces to a seller's operator.

    Checked BEFORE human, agent, script, and insufficient_data:
      1. Direct funding from `payTo` (`payTo -> payer`).
      2. Funded from the same non-excluded address that funded `payTo` (`F -> payTo` and `F -> payer`).
      3. Payer has only ever paid that one `payTo` (`len(paid_pay_tos) == 1`) AND shares a
         first-hop funder with it (`payTo -> intermediary -> payer` or `F -> payTo` & `F -> payer`).
    """
    p = payer.lower()
    excl = {ZERO_ADDRESS, USDC_BASE.lower(), p, *BATCH_SETTLEMENT_ADDRESSES}
    if excluded_funders:
        excl.update(a.lower() for a in excluded_funders)

    norm_paid = sorted({a.lower() for a in paid_pay_tos if a})
    norm_payer_funders = {a.lower() for a in payer_funders if a}

    # 1. Funded directly from any payTo address it paid (excluding high-fan-out faucet/distributor payTos)
    for pt in norm_paid:
        if pt in excl:
            continue
        pt_funded = {a.lower() for a in pay_to_funded_map.get(pt, set())}
        if pt in norm_payer_funders or p in pt_funded:
            return OperatorTestMatch(
                rule="direct_payto_funder",
                pay_to=pt,
                funder=pt,
                reason=f"Operator test: funded directly by seller payTo {pt[:8]}…{pt[-4:]}",
            )

    # 2. Funded from the same address that funded the payTo
    for pt in norm_paid:
        pt_funders = {a.lower() for a in pay_to_funders_map.get(pt, set())}
        shared = sorted((norm_payer_funders & pt_funders) - excl - {pt})
        if shared:
            f = shared[0]
            return OperatorTestMatch(
                rule="shared_funder",
                pay_to=pt,
                funder=f,
                reason=f"Operator test: shares funder {f[:8]}…{f[-4:]} with seller {pt[:8]}…{pt[-4:]}",
            )

    # 3. Single-seller payer sharing a first-hop funder (e.g. payTo -> intermediary -> payer)
    if len(norm_paid) == 1:
        pt = norm_paid[0]
        pt_funded = {a.lower() for a in pay_to_funded_map.get(pt, set())}
        via_intermediary = sorted((norm_payer_funders & pt_funded) - excl - {pt})
        if via_intermediary:
            f = via_intermediary[0]
            return OperatorTestMatch(
                rule="single_seller_first_hop",
                pay_to=pt,
                funder=f,
                reason=(
                    f"Operator test: pays only {pt[:8]}…{pt[-4:]} and shares first-hop funder "
                    f"{f[:8]}…{f[-4:]} funded by payTo"
                ),
            )

    return None


def _merge_ranges(ranges: list[list[int]]) -> list[list[int]]:
    if not ranges:
        return []
    ordered = sorted((int(a), int(b)) for a, b in ranges if int(a) <= int(b))
    merged: list[list[int]] = [[ordered[0][0], ordered[0][1]]]
    for s, e in ordered[1:]:
        if s <= merged[-1][1] + 1:
            if e > merged[-1][1]:
                merged[-1][1] = e
        else:
            merged.append([s, e])
    return merged


def _missing_ranges(covered: list[list[int]], start_b: int, end_b: int) -> list[tuple[int, int]]:
    if start_b > end_b:
        return []
    merged = _merge_ranges(covered)
    missing: list[tuple[int, int]] = []
    cur = start_b
    for s, e in merged:
        if e < cur:
            continue
        if s > end_b:
            break
        if s > cur:
            missing.append((cur, min(end_b, s - 1)))
        cur = max(cur, e + 1)
        if cur > end_b:
            break
    if cur <= end_b:
        missing.append((cur, end_b))
    return missing


def _chunk_range(start_b: int, end_b: int, step: int = DEFAULT_LOG_CHUNK_BLOCKS) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    cur = start_b
    while cur <= end_b:
        hi = min(end_b, cur + step - 1)
        out.append((cur, hi))
        cur = hi + 1
    return out


def load_funder_cache(path: Path | None) -> dict[str, Any]:
    empty = {
        "version": 1,
        "payer_incoming": {},
        "pay_to_outgoing": {},
        "funder_to_payto": {},
        "nonces": {},
    }
    if not path or not path.exists():
        return empty
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and raw.get("version") == 1:
            for k in ("payer_incoming", "pay_to_outgoing", "funder_to_payto", "nonces"):
                if not isinstance(raw.get(k), dict):
                    raw[k] = {}
            return raw
    except (OSError, json.JSONDecodeError):
        pass
    return empty


def save_funder_cache(path: Path | None, cache: dict[str, Any]) -> None:
    if not path:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(cache), encoding="utf-8")
    os.replace(tmp, path)


def _rpc_get_transfer_logs(
    rpc: Any,
    from_topic: list[str] | str | None,
    to_topic: list[str] | str | None,
    start_b: int,
    end_b: int,
    deadline: float | None = None,
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT_SECONDS,
    topic0: str = TOPIC_TRANSFER,
) -> list[dict[str, Any]]:
    """Fetch USDC Transfer (or AuthorizationUsed) logs for [start_b, end_b], splitting on RPC errors."""
    if deadline is not None and time.monotonic() >= deadline:
        raise RuntimeError("Funding scan deadline exceeded")
    topics: list[Any] = [topic0, from_topic] if to_topic is None and topic0 != TOPIC_TRANSFER else [topic0, from_topic, to_topic]
    params = [
        {
            "address": USDC_BASE,
            "topics": topics,
            "fromBlock": hex(start_b),
            "toBlock": hex(end_b),
        }
    ]
    try:
        if getattr(rpc, "supports_request_options", False):
            res = rpc.single("eth_getLogs", params, timeout=request_timeout, deadline=deadline, fail_on_archive=True)
        else:
            res = rpc.single("eth_getLogs", params)
        if not isinstance(res, list):
            return []
        target_usdc = normalize_address(USDC_BASE)
        return [
            lg
            for lg in res
            if isinstance(lg, dict)
            and ("address" not in lg or normalize_address(lg.get("address")) == target_usdc)
        ]
    except RuntimeError:
        if deadline is not None and time.monotonic() >= deadline:
            raise
        if isinstance(from_topic, list) and len(from_topic) > 300:
            mid_t = len(from_topic) // 2
            return _rpc_get_transfer_logs(
                rpc, from_topic[:mid_t], to_topic, start_b, end_b, deadline=deadline, request_timeout=request_timeout, topic0=topic0
            ) + _rpc_get_transfer_logs(
                rpc, from_topic[mid_t:], to_topic, start_b, end_b, deadline=deadline, request_timeout=request_timeout, topic0=topic0
            )
        if isinstance(to_topic, list) and len(to_topic) > 300:
            mid_t = len(to_topic) // 2
            return _rpc_get_transfer_logs(
                rpc, from_topic, to_topic[:mid_t], start_b, end_b, deadline=deadline, request_timeout=request_timeout, topic0=topic0
            ) + _rpc_get_transfer_logs(
                rpc, from_topic, to_topic[mid_t:], start_b, end_b, deadline=deadline, request_timeout=request_timeout, topic0=topic0
            )
        span = end_b - start_b + 1
        if span <= 2_000:
            raise
        mid = (start_b + end_b) // 2
        return _rpc_get_transfer_logs(
            rpc, from_topic, to_topic, start_b, mid, deadline=deadline, request_timeout=request_timeout, topic0=topic0
        ) + _rpc_get_transfer_logs(
            rpc, from_topic, to_topic, mid + 1, end_b, deadline=deadline, request_timeout=request_timeout, topic0=topic0
        )


def _run_bounded_pool(
    fn: Any,
    items: list[Any],
    workers: int,
    deadline: float,
) -> tuple[list[tuple[int, Any]], bool]:
    """Run `fn(item)` across `items` with bounded concurrency and hard deadline enforcement."""
    if not items:
        return [], False
    results: list[tuple[int, Any]] = []
    hit_deadline = False
    ex = ThreadPoolExecutor(max_workers=workers)
    try:
        future_to_idx: dict[Future[Any], int] = {
            ex.submit(fn, item): idx for idx, item in enumerate(items)
        }
        pending = set(future_to_idx.keys())
        while pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                hit_deadline = True
                break
            done, pending = wait(pending, timeout=remaining, return_when=FIRST_COMPLETED)
            if not done:
                hit_deadline = True
                break
            for fut in done:
                idx = future_to_idx[fut]
                try:
                    results.append((idx, fut.result()))
                except Exception:
                    results.append((idx, None))
        if hit_deadline:
            for fut in pending:
                fut.cancel()
    finally:
        ex.shutdown(wait=not hit_deadline, cancel_futures=hit_deadline)
    results.sort(key=lambda pair: pair[0])
    return results, hit_deadline


def _run_pool_with_retries(
    fn: Any,
    items: list[Any],
    workers: int,
    deadline: float,
    backoff: tuple[float, ...] = DEFAULT_RETRY_BACKOFF_SECONDS,
) -> tuple[list[Any], list[Any], bool, int]:
    """Run `fn` over `items`, then retry failed items in bounded rounds with backoff.

    `fn(item)` returns a tuple whose last element is a `completed` bool. Returns
    `(ok_results, still_failed_items, hit_deadline, retried_jobs)`. `hit_deadline` is True only
    when the overall deadline (not an RPC error) left work unfinished, so callers can tell a real
    timeout apart from chunks that kept failing after every retry.
    """
    ok: list[Any] = []
    pending = list(items)
    retried = 0
    hit_deadline = False
    for attempt in range(len(backoff) + 1):
        if not pending:
            break
        if attempt > 0:
            wait_s = float(backoff[attempt - 1])
            if time.monotonic() + wait_s >= deadline:
                break
            time.sleep(wait_s)
            retried += len(pending)
        round_workers = workers if attempt == 0 else max(1, workers // 2)
        results, hit_deadline = _run_bounded_pool(fn, pending, round_workers, deadline)
        done_idx: set[int] = set()
        for idx, res in results:
            if res is not None and res[-1]:
                ok.append(res)
                done_idx.add(idx)
        pending = [it for i, it in enumerate(pending) if i not in done_idx]
        if hit_deadline:
            break
    if pending and time.monotonic() >= deadline:
        hit_deadline = True
    return ok, pending, hit_deadline, retried


def _call_with_retries(
    fn: Any,
    deadline: float,
    backoff: tuple[float, ...] = DEFAULT_RETRY_BACKOFF_SECONDS,
) -> tuple[Any, bool]:
    """Call `fn()` with bounded backoff retries on RuntimeError. Returns `(result, ok)`."""
    for attempt in range(len(backoff) + 1):
        if attempt > 0:
            wait_s = float(backoff[attempt - 1])
            if time.monotonic() + wait_s >= deadline:
                break
            time.sleep(wait_s)
        if time.monotonic() >= deadline:
            break
        try:
            return fn(), True
        except RuntimeError:
            continue
    return None, False


def funding_partial_reason(result: dict[str, Any], max_seconds: float | None = None) -> str | None:
    """Explain why a funding trace result is partial (timeout vs failed chunks), or None if complete."""
    reasons: list[str] = []
    if result.get("timed_out"):
        limit = f" (FUNDING_MAX_SECONDS={max_seconds:g})" if max_seconds is not None else ""
        reasons.append(f"timed out{limit}")
    failed = int(result.get("failed_chunks") or 0)
    if failed:
        reasons.append(f"left {failed} RPC chunk(s) failed after retries")
    return " and ".join(reasons) or None


def resolve_operator_test_links(
    rpc: Any,
    settlements: Iterable[Any],
    fac_map: dict[str, str],
    scan_from_block: int,
    scan_to_block: int,
    min_seller_payers: int = 5,
    cache_path: Path | None = None,
    workers: int = 6,
    max_seconds: float = 150.0,
    payer_nonces: dict[str, int] | None = None,
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT_SECONDS,
    retry_backoff: tuple[float, ...] = DEFAULT_RETRY_BACKOFF_SECONDS,
) -> dict[str, Any]:
    """Trace USDC funding links for qualifying sellers (`>= min_seller_payers` distinct payers).

    Timeboxed by `max_seconds` across all scan phases and backed by incremental
    `.cache/funder_cache.json` so daily GitHub Actions runs stay well within free-tier runtime
    even at 5 blocks/s (200 ms Base blocks).

    The result is `partial` when any work is left unfinished. Two distinct causes are reported:
    `timed_out` (the `max_seconds` deadline was reached) and `failed_chunks` (RPC calls that
    kept failing after bounded backoff retries, while time remained).
    """
    started = time.monotonic()
    deadline = started + max_seconds
    workers = min(6, max(1, int(workers)))
    timed_out = False
    failed_chunks = 0
    retried_jobs = 0

    def _note_incomplete(count: int, hit_deadline: bool) -> None:
        """Record unfinished work as a deadline timeout or as RPC failures that survived retries."""
        nonlocal timed_out, failed_chunks
        if count <= 0 and not hit_deadline:
            return
        if hit_deadline or time.monotonic() >= deadline:
            timed_out = True
        else:
            failed_chunks += max(1, count)

    def _partial() -> bool:
        return timed_out or failed_chunks > 0
    by_seller_payers: dict[str, set[str]] = defaultdict(set)
    by_payer_sellers: dict[str, set[str]] = defaultdict(set)
    x402_tx_hashes: set[str] = set()

    for s in settlements:
        pt = (s.get("pay_to") if isinstance(s, dict) else getattr(s, "pay_to", "")).lower()
        pr = (s.get("payer") if isinstance(s, dict) else getattr(s, "payer", "")).lower()
        txh = (s.get("tx_hash") if isinstance(s, dict) else getattr(s, "tx_hash", "")).lower()
        if not pt or not pr:
            continue
        by_seller_payers[pt].add(pr)
        by_payer_sellers[pr].add(pt)
        if txh:
            x402_tx_hashes.add(txh)

    qualifying_sellers = sorted(pt for pt, ps in by_seller_payers.items() if len(ps) >= min_seller_payers)
    if not qualifying_sellers or scan_from_block > scan_to_block:
        return {
            "matches": {},
            "scope_sellers": len(qualifying_sellers),
            "scope_payers": 0,
            "excluded_high_nonce": 0,
        }

    scope_payers = sorted({p for pt in qualifying_sellers for p in by_seller_payers[pt]})
    cache = load_funder_cache(cache_path)
    payer_inc_cache: dict[str, dict[str, Any]] = cache["payer_incoming"]
    payto_out_cache: dict[str, dict[str, Any]] = cache["pay_to_outgoing"]
    f2p_cache: dict[str, dict[str, Any]] = cache["funder_to_payto"]
    nonce_cache: dict[str, int] = cache["nonces"]

    # Exclude high-nonce public routers / CEXs / relayers from scope_payers before scanning incoming transfers
    if payer_nonces:
        for addr, nval in payer_nonces.items():
            al = addr.lower()
            if al not in nonce_cache:
                nonce_cache[al] = int(nval)
    uncached_payer_nonces = sorted(p for p in scope_payers if p not in nonce_cache)
    if uncached_payer_nonces:
        if time.monotonic() >= deadline:
            timed_out = True
        else:

            def _batch_payer_nonces() -> list[Any]:
                if getattr(rpc, "supports_request_options", False):
                    return rpc.batch(
                        [("eth_getTransactionCount", [a, "latest"]) for a in uncached_payer_nonces],
                        chunk_size=20,
                        workers=workers,
                        timeout=request_timeout,
                        deadline=deadline,
                    )
                return rpc.batch(
                    [("eth_getTransactionCount", [a, "latest"]) for a in uncached_payer_nonces],
                    chunk_size=20,
                    workers=workers,
                )

            res_pnonces, ok_pn = _call_with_retries(_batch_payer_nonces, deadline, retry_backoff)
            if ok_pn:
                for a, nhex in zip(uncached_payer_nonces, res_pnonces):
                    nonce_cache[a] = int(nhex, 16) if isinstance(nhex, str) and nhex.startswith("0x") else 0
            else:
                _note_incomplete(1, False)
    scan_payers = [p for p in scope_payers if nonce_cache.get(p, 0) < HIGH_NONCE_FUNDER_CUTOFF]
    excluded_high_nonce_payers = len(scope_payers) - len(scan_payers)

    # 1. Scan outgoing USDC transfers from qualifying payTo addresses
    payto_missing_chunks: dict[tuple[int, int], list[str]] = defaultdict(list)
    for pt in qualifying_sellers:
        rec = payto_out_cache.get(pt, {"ranges": [], "recipients": []})
        for ms, me in _missing_ranges(rec.get("ranges", []), scan_from_block, scan_to_block):
            for cs, ce in _chunk_range(ms, me):
                payto_missing_chunks[(cs, ce)].append(pt)

    if payto_missing_chunks:
        print(
            f"[funding] Scanning outgoing USDC transfers for {len(qualifying_sellers)} qualifying sellers "
            f"across {len(payto_missing_chunks)} block chunks...",
            flush=True,
        )

        def _fetch_payto_out(
            item: tuple[tuple[int, int], list[str]],
        ) -> tuple[tuple[int, int], list[str], dict[str, set[str]], bool]:
            (cs, ce), pts = item
            if time.monotonic() >= deadline:
                return (cs, ce), pts, {}, False
            try:
                logs = _rpc_get_transfer_logs(
                    rpc,
                    [_pad_addr(a) for a in pts],
                    None,
                    cs,
                    ce,
                    deadline=deadline,
                    request_timeout=request_timeout,
                )
            except RuntimeError:
                return (cs, ce), pts, {}, False
            found: dict[str, set[str]] = defaultdict(set)
            for lg in logs:
                topics = lg.get("topics") or []
                if len(topics) >= 3:
                    frm = _unpad_topic_addr(topics[1])
                    to = _unpad_topic_addr(topics[2])
                    if frm and to and to != ZERO_ADDRESS:
                        found[frm].add(to)
            return (cs, ce), pts, found, True

        payto_jobs = [(chunk, sorted(pts)) for chunk, pts in sorted(payto_missing_chunks.items())]
        payto_ok, payto_failed, payto_dl, payto_retried = _run_pool_with_retries(
            _fetch_payto_out, payto_jobs, workers, deadline, retry_backoff
        )
        retried_jobs += payto_retried
        _note_incomplete(len(payto_failed), payto_dl)
        if payto_failed or payto_retried:
            print(
                f"[funding] Outgoing scan: retried_jobs={payto_retried}, failed_chunks={len(payto_failed)}"
                f"{' (deadline reached)' if payto_dl else ''}.",
                flush=True,
            )
        for (cs, ce), pts, found, _completed in payto_ok:
            for pt in pts:
                rec = payto_out_cache.setdefault(pt, {"ranges": [], "recipients": []})
                merged_rec = set(rec.get("recipients", [])) | found.get(pt, set())
                rec["recipients"] = sorted(merged_rec)
                rec["ranges"] = _merge_ranges(rec.get("ranges", []) + [[cs, ce]])

    # 2. Scan incoming USDC transfers to non-router scope payers (batched topic arrays)
    payer_missing_chunks: dict[tuple[int, int], list[str]] = defaultdict(list)
    for pr in scan_payers:
        rec = payer_inc_cache.get(pr, {"ranges": [], "funders": []})
        for ms, me in _missing_ranges(rec.get("ranges", []), scan_from_block, scan_to_block):
            for cs, ce in _chunk_range(ms, me):
                payer_missing_chunks[(cs, ce)].append(pr)

    if payer_missing_chunks:
        jobs: list[tuple[tuple[int, int], list[str]]] = []
        for (cs, ce), prs in sorted(payer_missing_chunks.items()):
            for i in range(0, len(prs), DEFAULT_TOPIC_BATCH_SIZE):
                jobs.append(((cs, ce), prs[i : i + DEFAULT_TOPIC_BATCH_SIZE]))
        print(
            f"[funding] Scanning incoming USDC funders for {len(scan_payers)} payers "
            f"({len(jobs)} batched eth_getLogs calls, {excluded_high_nonce_payers} high-nonce payers excluded)...",
            flush=True,
        )

        def _fetch_payer_in(
            item: tuple[tuple[int, int], list[str]],
        ) -> tuple[tuple[int, int], list[str], dict[str, set[str]], bool]:
            (cs, ce), prs = item
            if time.monotonic() >= deadline:
                return (cs, ce), prs, {}, False
            try:
                logs = _rpc_get_transfer_logs(
                    rpc,
                    None,
                    [_pad_addr(a) for a in prs],
                    cs,
                    ce,
                    deadline=deadline,
                    request_timeout=request_timeout,
                )
            except RuntimeError:
                return (cs, ce), prs, {}, False
            found: dict[str, set[str]] = defaultdict(set)
            for lg in logs:
                topics = lg.get("topics") or []
                if len(topics) >= 3:
                    frm = _unpad_topic_addr(topics[1])
                    to = _unpad_topic_addr(topics[2])
                    if frm and to and frm != ZERO_ADDRESS:
                        found[to].add(frm)
            return (cs, ce), prs, found, True

        in_started = time.monotonic()
        pre_stats = rpc.get_stats() if hasattr(rpc, "get_stats") else {"retries": 0, "errors": 0, "sleep_seconds": 0.0}
        in_ok, in_failed, in_hit_dl, in_retried = _run_pool_with_retries(
            _fetch_payer_in, jobs, workers, deadline, retry_backoff
        )
        retried_jobs += in_retried
        in_failed_chunks = len(in_failed)
        _note_incomplete(in_failed_chunks, in_hit_dl)
        for (cs, ce), prs, found, _completed in in_ok:
            for pr in prs:
                rec = payer_inc_cache.setdefault(pr, {"ranges": [], "funders": []})
                merged_f = set(rec.get("funders", [])) | found.get(pr, set())
                rec["funders"] = sorted(merged_f)
                rec["ranges"] = _merge_ranges(rec.get("ranges", []) + [[cs, ce]])
        post_stats = rpc.get_stats() if hasattr(rpc, "get_stats") else {"retries": 0, "errors": 0, "sleep_seconds": 0.0}
        in_elapsed = time.monotonic() - in_started
        in_retries = int(post_stats.get("retries", 0)) - int(pre_stats.get("retries", 0))
        in_errors = int(post_stats.get("errors", 0)) - int(pre_stats.get("errors", 0))
        in_sleep = float(post_stats.get("sleep_seconds", 0.0)) - float(pre_stats.get("sleep_seconds", 0.0))
        print(
            f"[funding] Incoming scan finished in {in_elapsed:.1f}s "
            f"(retries={in_retries}, rpc_errors={in_errors}, retried_jobs={in_retried}, "
            f"failed_chunks={in_failed_chunks}{' (deadline reached)' if in_hit_dl else ''}, sleep={in_sleep:.1f}s).",
            flush=True,
        )

    # Build in-memory maps
    pay_to_funded_map: dict[str, set[str]] = {
        pt: set(payto_out_cache.get(pt, {}).get("recipients", [])) for pt in qualifying_sellers
    }
    payer_funders_map: dict[str, set[str]] = {
        pr: set(payer_inc_cache.get(pr, {}).get("funders", [])) - BATCH_SETTLEMENT_ADDRESSES for pr in scan_payers
    }

    # 3. Collect candidate shared funders (addresses that funded any non-router scope payer, excluding payTos, facilitators, zero)
    fac_addrs = {a.lower() for a in fac_map.keys()}
    qualifying_set = set(qualifying_sellers)
    scan_payers_set = set(scan_payers)
    candidate_funders_by_seller: dict[str, set[str]] = defaultdict(set)
    for pt in qualifying_sellers:
        for pr in by_seller_payers[pt]:
            if pr not in scan_payers_set:
                continue
            for f in payer_funders_map.get(pr, set()):
                if f in (ZERO_ADDRESS, USDC_BASE.lower(), pt, pr) or f in fac_addrs:
                    continue
                candidate_funders_by_seller[pt].add(f)

    all_candidate_funders = sorted({f for fs in candidate_funders_by_seller.values() for f in fs})

    # Query Transfer(candidate_funders -> qualifying_sellers) to see which funders also funded a payTo
    f2p_missing_chunks: dict[tuple[int, int], tuple[set[str], set[str]]] = {}
    for pt in qualifying_sellers:
        for f in candidate_funders_by_seller.get(pt, set()):
            pair_key = f"{f}:{pt}"
            rec = f2p_cache.get(pair_key, {"ranges": [], "funded": False})
            for ms, me in _missing_ranges(rec.get("ranges", []), scan_from_block, scan_to_block):
                for cs, ce in _chunk_range(ms, me):
                    entry = f2p_missing_chunks.setdefault((cs, ce), (set(), set()))
                    entry[0].add(f)
                    entry[1].add(pt)

    if f2p_missing_chunks:
        f2p_jobs: list[tuple[tuple[int, int], list[str], list[str]]] = []
        for (cs, ce), (f_set, pt_set) in sorted(f2p_missing_chunks.items()):
            fs_list = sorted(f_set)
            pts_list = sorted(pt_set)
            for i in range(0, len(fs_list), DEFAULT_TOPIC_BATCH_SIZE):
                f2p_jobs.append(((cs, ce), fs_list[i : i + DEFAULT_TOPIC_BATCH_SIZE], pts_list))
        print(
            f"[funding] Checking {len(all_candidate_funders)} candidate funders against {len(qualifying_sellers)} sellers "
            f"({len(f2p_jobs)} calls)...",
            flush=True,
        )

        def _fetch_f2p(
            item: tuple[tuple[int, int], list[str], list[str]],
        ) -> tuple[tuple[int, int], list[str], list[str], list[tuple[str, str, str]], bool]:
            (cs, ce), fs, pts = item
            if time.monotonic() >= deadline:
                return (cs, ce), fs, pts, [], False
            try:
                logs = _rpc_get_transfer_logs(
                    rpc,
                    [_pad_addr(a) for a in fs],
                    [_pad_addr(a) for a in pts],
                    cs,
                    ce,
                    deadline=deadline,
                    request_timeout=request_timeout,
                )
            except RuntimeError:
                return (cs, ce), fs, pts, [], False
            hits: list[tuple[str, str, str]] = []
            for lg in logs:
                topics = lg.get("topics") or []
                txh = str(lg.get("transactionHash") or "").lower()
                if len(topics) >= 3 and txh not in x402_tx_hashes:
                    frm = _unpad_topic_addr(topics[1])
                    to = _unpad_topic_addr(topics[2])
                    if frm and to and frm != to:
                        hits.append((frm, to, txh))
            return (cs, ce), fs, pts, hits, True

        f2p_started = time.monotonic()
        pre_f2p_stats = rpc.get_stats() if hasattr(rpc, "get_stats") else {"retries": 0, "errors": 0, "sleep_seconds": 0.0}
        raw_hits: list[tuple[str, str, str]] = []
        f2p_ok, f2p_failed, f2p_hit_dl, f2p_retried = _run_pool_with_retries(
            _fetch_f2p, f2p_jobs, workers, deadline, retry_backoff
        )
        retried_jobs += f2p_retried
        f2p_failed_chunks = len(f2p_failed)
        _note_incomplete(f2p_failed_chunks, f2p_hit_dl)
        for (cs, ce), fs, pts, hits, _completed in f2p_ok:
            raw_hits.extend(hits)
            for pt in pts:
                pt_cands = candidate_funders_by_seller.get(pt, set())
                for f in fs:
                    if f in pt_cands:
                        pair_key = f"{f}:{pt}"
                        rec = f2p_cache.setdefault(pair_key, {"ranges": [], "funded": False})
                        rec["ranges"] = _merge_ranges(rec.get("ranges", []) + [[cs, ce]])
        raw_hits.sort()
        post_f2p_stats = rpc.get_stats() if hasattr(rpc, "get_stats") else {"retries": 0, "errors": 0, "sleep_seconds": 0.0}
        f2p_elapsed = time.monotonic() - f2p_started
        f2p_retries = int(post_f2p_stats.get("retries", 0)) - int(pre_f2p_stats.get("retries", 0))
        f2p_errors = int(post_f2p_stats.get("errors", 0)) - int(pre_f2p_stats.get("errors", 0))
        f2p_sleep = float(post_f2p_stats.get("sleep_seconds", 0.0)) - float(pre_f2p_stats.get("sleep_seconds", 0.0))
        print(
            f"[funding] Candidate funder check finished in {f2p_elapsed:.1f}s "
            f"(retries={f2p_retries}, rpc_errors={f2p_errors}, retried_jobs={f2p_retried}, "
            f"failed_chunks={f2p_failed_chunks}{' (deadline reached)' if f2p_hit_dl else ''}, sleep={f2p_sleep:.1f}s).",
            flush=True,
        )

        # Verify hit txs are genuine non-x402 funding transfers (not facilitator EIP-3009 settlements)
        if raw_hits:
            if time.monotonic() >= deadline:
                timed_out = True
            else:
                target_usdc = normalize_address(USDC_BASE)

                def _is_valid_funding_receipt(rcpt: dict[str, Any] | None) -> bool:
                    if not rcpt:
                        return False
                    tx_from = str(rcpt.get("from") or "").lower()
                    if tx_from in fac_addrs:
                        return False
                    return not any(
                        ("address" not in lg or normalize_address(lg.get("address")) == target_usdc)
                        and (lg.get("topics") or [""])[0].lower() == TOPIC_AUTHORIZATION_USED
                        for lg in (rcpt.get("logs") or [])
                        if isinstance(lg, dict)
                    )

                def _fetch_receipts(tx_list: list[str]) -> dict[str, dict[str, Any]]:
                    nonlocal timed_out
                    if not tx_list:
                        return {}
                    if time.monotonic() >= deadline:
                        timed_out = True
                        return {}

                    def _batch_receipts() -> list[Any]:
                        if getattr(rpc, "supports_request_options", False):
                            return rpc.batch(
                                [("eth_getTransactionReceipt", [h]) for h in tx_list],
                                chunk_size=20,
                                workers=workers,
                                timeout=request_timeout,
                                deadline=deadline,
                            )
                        return rpc.batch(
                            [("eth_getTransactionReceipt", [h]) for h in tx_list],
                            chunk_size=20,
                            workers=workers,
                        )

                    rcpts, ok_r = _call_with_retries(_batch_receipts, deadline, retry_backoff)
                    if not ok_r:
                        _note_incomplete(1, False)
                        return {}
                    return {h: r for h, r in zip(tx_list, rcpts) if isinstance(r, dict)}

                hits_by_pair: dict[tuple[str, str], list[str]] = defaultdict(list)
                pair_tx_seen: dict[tuple[str, str], set[str]] = defaultdict(set)
                for frm, to, txh in raw_hits:
                    if txh and txh not in pair_tx_seen[(frm, to)]:
                        pair_tx_seen[(frm, to)].add(txh)
                        hits_by_pair[(frm, to)].append(txh)

                # Wave 1: verify 1 tx per (funder, seller) pair; any pair confirmed funded needs no further checks
                wave1_txs = sorted({txhs[0] for txhs in hits_by_pair.values()})
                print(
                    f"[funding] Verifying {len(wave1_txs)} wave-1 hit txs across {len(hits_by_pair)} (funder, seller) pairs "
                    f"({sum(len(v) for v in hits_by_pair.values())} total hit txs)...",
                    flush=True,
                )
                rcpt_by_tx = _fetch_receipts(wave1_txs)
                unresolved_pairs: dict[tuple[str, str], list[str]] = {}
                for pair, txhs in sorted(hits_by_pair.items()):
                    if _is_valid_funding_receipt(rcpt_by_tx.get(txhs[0])):
                        frm, to = pair
                        rec = f2p_cache.setdefault(f"{frm}:{to}", {"ranges": [], "funded": False})
                        rec["funded"] = True
                    elif len(txhs) > 1:
                        unresolved_pairs[pair] = txhs[1:]

                # Wave 2: for unresolved pairs, filter out AuthorizationUsed txs via eth_getLogs if >200 txs remain
                if unresolved_pairs and not _partial():
                    rem_tx_count = sum(len(v) for v in unresolved_pairs.values())
                    auth_used_txs: set[str] = set()
                    if rem_tx_count > 200:
                        rem_funders = sorted({frm for frm, _ in unresolved_pairs})
                        auth_jobs: list[tuple[tuple[int, int], list[str]]] = []
                        for cs, ce in _chunk_range(scan_from_block, scan_to_block):
                            for i in range(0, len(rem_funders), DEFAULT_TOPIC_BATCH_SIZE):
                                auth_jobs.append(((cs, ce), rem_funders[i : i + DEFAULT_TOPIC_BATCH_SIZE]))

                        def _fetch_auth_used(item: tuple[tuple[int, int], list[str]]) -> tuple[set[str], bool]:
                            (cs, ce), fs_batch = item
                            if time.monotonic() >= deadline:
                                return set(), False
                            try:
                                logs = _rpc_get_transfer_logs(
                                    rpc,
                                    [_pad_addr(a) for a in fs_batch],
                                    None,
                                    cs,
                                    ce,
                                    deadline=deadline,
                                    request_timeout=request_timeout,
                                    topic0=TOPIC_AUTHORIZATION_USED,
                                )
                            except RuntimeError:
                                return set(), False
                            return {
                                str(lg.get("transactionHash") or "").lower()
                                for lg in logs
                                if lg.get("transactionHash")
                            }, True

                        auth_ok, auth_failed, auth_hit_dl, auth_retried = _run_pool_with_retries(
                            _fetch_auth_used, auth_jobs, workers, deadline, retry_backoff
                        )
                        retried_jobs += auth_retried
                        _note_incomplete(len(auth_failed), auth_hit_dl)
                        for tx_set, _completed in auth_ok:
                            auth_used_txs.update(tx_set)

                    if not _partial():
                        rem_txs = sorted(
                            {
                                txh
                                for txhs in unresolved_pairs.values()
                                for txh in txhs
                                if txh not in auth_used_txs
                            }
                        )
                        if rem_txs:
                            print(
                                f"[funding] Verifying {len(rem_txs)} remaining non-AuthorizationUsed hit txs across {len(unresolved_pairs)} pairs...",
                                flush=True,
                            )
                            rcpt_by_tx.update(_fetch_receipts(rem_txs))
                        for (frm, to), txhs in sorted(unresolved_pairs.items()):
                            for txh in txhs:
                                if txh in auth_used_txs:
                                    continue
                                if _is_valid_funding_receipt(rcpt_by_tx.get(txh)):
                                    rec = f2p_cache.setdefault(f"{frm}:{to}", {"ranges": [], "funded": False})
                                    rec["funded"] = True
                                    break

    pay_to_funders_map: dict[str, set[str]] = defaultdict(set)
    funder_seller_count: dict[str, set[str]] = defaultdict(set)
    for pair_key, rec in f2p_cache.items():
        if not rec.get("funded") or ":" not in pair_key:
            continue
        f, pt = pair_key.split(":", 1)
        if pt in qualifying_set and f not in BATCH_SETTLEMENT_ADDRESSES:
            pay_to_funders_map[pt].add(f)
            funder_seller_count[f].add(pt)

    # Also collect qualifying sellers and intermediary funders (payTo -> M -> payer) for high-nonce / fan-out filtering
    candidate_check_nonces: set[str] = set(qualifying_sellers)
    for pt in qualifying_sellers:
        candidate_check_nonces.update(pay_to_funders_map.get(pt, set()))
        pt_funded = pay_to_funded_map.get(pt, set())
        for pr in by_seller_payers[pt]:
            candidate_check_nonces.update(payer_funders_map.get(pr, set()) & pt_funded)

    # Count distinct payers funded by each funder across the cache to catch high-fan-out faucets/CEXs/bridges
    funder_total_payers: dict[str, set[str]] = defaultdict(set)
    for pr_addr, rec in payer_inc_cache.items():
        for f_addr in set(rec.get("funders", [])) - BATCH_SETTLEMENT_ADDRESSES:
            funder_total_payers[f_addr].add(pr_addr)

    # Wide fan-out funders also need a nonce for the exchange label and the fresh-distributor check (report_exchange_candidates); they
    # are looked up in the same batch but are not operator-test exclusion candidates.
    fanout_nonce_checks = wide_fanout_funders(funder_total_payers, by_payer_sellers.keys()) - fac_addrs
    uncached_nonces = sorted(a for a in candidate_check_nonces | fanout_nonce_checks if a not in nonce_cache)
    if uncached_nonces:
        if time.monotonic() >= deadline:
            timed_out = True
        else:

            def _batch_candidate_nonces() -> list[Any]:
                if getattr(rpc, "supports_request_options", False):
                    return rpc.batch(
                        [("eth_getTransactionCount", [a, "latest"]) for a in uncached_nonces],
                        chunk_size=20,
                        workers=workers,
                        timeout=request_timeout,
                        deadline=deadline,
                    )
                return rpc.batch(
                    [("eth_getTransactionCount", [a, "latest"]) for a in uncached_nonces],
                    chunk_size=20,
                    workers=workers,
                )

            res_nonces, ok_n = _call_with_retries(_batch_candidate_nonces, deadline, retry_backoff)
            if ok_n:
                for a, nhex in zip(uncached_nonces, res_nonces):
                    nonce_cache[a] = int(nhex, 16) if isinstance(nhex, str) and nhex.startswith("0x") else 0
            else:
                _note_incomplete(1, False)

    excluded_funders: set[str] = {ZERO_ADDRESS, USDC_BASE.lower()} | fac_addrs
    high_nonce_count = 0
    for a in candidate_check_nonces:
        if nonce_cache.get(a, 0) >= HIGH_NONCE_FUNDER_CUTOFF:
            excluded_funders.add(a)
            high_nonce_count += 1
        elif len(funder_seller_count.get(a, set())) > MAX_SELLERS_PER_SHARED_FUNDER:
            excluded_funders.add(a)
        elif a in qualifying_set and len(pay_to_funded_map.get(a, set())) > MAX_PAYTO_OUTGOING_RECIPIENTS:
            excluded_funders.add(a)
            high_nonce_count += 1
        elif a not in qualifying_set:
            # Exclude shared/intermediary funders that funded > 20 unrelated addresses (payers outside the linked seller)
            linked_sellers = {pt for pt in qualifying_sellers if a in pay_to_funders_map.get(pt, set()) or a in pay_to_funded_map.get(pt, set())}
            linked_payers = set().union(*(by_seller_payers[pt] for pt in linked_sellers)) if linked_sellers else set()
            unrelated_funded = unrelated_funded_payers(
                funder_total_payers.get(a, set()), linked_payers, sample_payers=by_payer_sellers.keys()
            )
            if len(unrelated_funded) > MAX_UNRELATED_FUNDER_FANOUT:
                excluded_funders.add(a)
                high_nonce_count += 1

    # Known exchange/bridge tags are never operator evidence, whatever their nonce.
    excluded_funders.update(KNOWN_FUNDER_TAGS)

    save_funder_cache(cache_path, cache)

    exchange_candidates = report_exchange_candidates(
        nonce_cache, funder_total_payers, pay_to_funded_map, pay_to_funders_map,
        {pt: by_seller_payers[pt] for pt in qualifying_sellers},
        sample_payers=by_payer_sellers.keys(),
    )
    funder_confounds = compute_funder_confounds(
        payer_funders={pr: payer_funders_map.get(pr, set()) for pr in scan_payers},
        funder_total_payers=funder_total_payers,
        facilitator_addresses=fac_addrs,
        custodial_or_router=(excluded_funders - {ZERO_ADDRESS, USDC_BASE.lower()} - fac_addrs) | exchange_candidates,
        seller_addresses=qualifying_set,
    )

    matches: dict[str, OperatorTestMatch] = {}
    for pr in scan_payers:
        m = evaluate_operator_test(
            payer=pr,
            paid_pay_tos=by_payer_sellers[pr],
            payer_funders=payer_funders_map.get(pr, set()),
            pay_to_funders_map=pay_to_funders_map,
            pay_to_funded_map=pay_to_funded_map,
            excluded_funders=excluded_funders,
        )
        if m is not None:
            matches[pr] = m

    elapsed_sec = round(time.monotonic() - started, 2)
    status_bits: list[str] = []
    if timed_out:
        status_bits.append(f"TIMED OUT at max_seconds={max_seconds:g}")
    if failed_chunks:
        status_bits.append(f"PARTIAL: {failed_chunks} failed chunks after retries")
    if retried_jobs:
        status_bits.append(f"retried_jobs={retried_jobs}")
    status = f" ({'; '.join(status_bits)})" if status_bits else ""
    print(
        f"[funding] Operator-test trace complete in {elapsed_sec:.1f}s{status}: "
        f"{len(matches)} matched payers across {len(qualifying_sellers)} qualifying sellers "
        f"({len(scope_payers)} payers checked, {high_nonce_count} high-nonce CEX/router funders excluded).",
        flush=True,
    )
    return {
        "matches": matches,
        "incoming": {p: fs for p, fs in payer_funders_map.items() if payer_inc_cache.get(p, {}).get("ranges")},
        "exchange_candidates": exchange_candidates,
        "funder_confounds": funder_confounds,
        "scope_sellers": len(qualifying_sellers),
        "scope_payers": len(scope_payers),
        "excluded_high_nonce": high_nonce_count,
        "elapsed_sec": elapsed_sec,
        "timed_out": timed_out,
        "failed_chunks": failed_chunks,
        "retried_jobs": retried_jobs,
        "partial": _partial(),
    }
