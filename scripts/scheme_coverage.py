"""Internal monthly metric: x402 settlements the reader does not count.

Counts, market-wide on Base over the CI build's own 30-day window, the distinct txs that emitted a
log from each x402 Permit2 proxy, and compares them with the reader's counted settlements
extrapolated from the build's time sample (same method as the item-782 measurement):

    counted_estimate = totals.total_payments / (meta.total_blocks_scanned / meta.window_total_blocks)

What is uncounted follows the build's method version (meta.heuristic_version):
- before 2.1.0 the reader counts EIP-3009 only, so total_payments is EIP-3009 only and
      share_by_count = (exact_permit2_txs + upto_permit2_txs) / counted_estimate
- from 2.1.0 the reader also counts upto settlements (listed facilitator, USDC), so total_payments
  includes them (meta.upto_settlements of them) and only exact-Permit2 is uncounted:
      share_by_count = exact_permit2_txs / counted_estimate
  upto proxy txs are then reported on a separate information line, never in the share: many of them
  move other tokens or come from submitters outside the facilitator registry, so they are not
  payments under the reader's rule and are not comparable 1:1 with counted upto settlements.

Proxy addresses: x402-foundation/x402 contracts/evm/README.md (Base deployment table).
Logs come from eth_getLogs on publicnode (first entry of src/indexer.py DEFAULT_RPCS); the Alchemy
free key caps eth_getLogs at 10 blocks, so it is not used here.

Output is internal: data/internal/scheme_coverage.json is git-ignored, never committed by the
refresh workflow, and outside public/ (not deployed to Pages). CI uploads it as a run artifact.

Usage: python -u scripts/scheme_coverage.py [--dashboard public/data/dashboard.json]
                                            [--out data/internal/scheme_coverage.json]
Exit code is 0 even when the share is above the threshold (that only prints a ::warning:: line).
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

REPO = Path(__file__).resolve().parents[1]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

PROXIES = {
    "exact_permit2": "0x402085c248eea27d92e8b30b2c58ed07f9e20001",  # x402ExactPermit2Proxy
    "upto_permit2": "0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002",  # x402UptoPermit2Proxy
}
PUBLIC_RPC = "https://base-rpc.publicnode.com"
CHUNK_BLOCKS = 49_999  # publicnode serves up to 50,000 blocks per eth_getLogs call
WARN_SHARE = 0.02
UPTO_COUNTED_FROM = (2, 1)
METHOD_NOTE_COMMON = (
    "Proxy counts: distinct tx hashes that emitted any log from the x402 exact-Permit2 proxy "
    "(0x402085c2...0001) or the upto-Permit2 proxy (0x4020a4f3...0002) on Base, full window, "
    "eth_getLogs via publicnode; exact for the full population, not seller-scoped. "
    "Denominator: the build's sampled counted settlements (dashboard totals.total_payments) "
    "divided by its block coverage (meta.total_blocks_scanned / meta.window_total_blocks); this is "
    "an extrapolation from a ~1.2% time sample, as in the item-782 measurement. Share is by count "
    "only; USD is not measured. Batch-settlement and upto-ERC3009 txs are not included. "
)
METHOD_NOTE_V2_0 = METHOD_NOTE_COMMON + (
    "Method < 2.1.0: the reader counts EIP-3009 only, so the denominator is EIP-3009 only and "
    "exact-Permit2 plus upto proxy txs are uncounted."
)
METHOD_NOTE_V2_1 = METHOD_NOTE_COMMON + (
    "Method >= 2.1.0: the reader also counts upto settlements (listed facilitator, USDC), so the "
    "denominator includes them (meta.upto_settlements) and only exact-Permit2 txs are uncounted. "
    "upto proxy txs are an information line only: many move other tokens or come from submitters "
    "outside the facilitator registry, so they are not payments under the reader's rule."
)
METHOD_NOTE = METHOD_NOTE_V2_1


def _version_tuple(version: Any) -> tuple[int, ...]:
    try:
        return tuple(int(x) for x in str(version or "").split("."))
    except ValueError:
        return ()


def upto_counted(heuristic_version: Any) -> bool:
    """True when a build with this method version already counts upto settlements (2.1.0 on)."""
    return _version_tuple(heuristic_version) >= UPTO_COUNTED_FROM


def counted_estimate(total_payments: int, blocks_scanned: int, window_total_blocks: int) -> float:
    """Full-window counted settlement count extrapolated from the build's block sample."""
    if total_payments < 0 or blocks_scanned <= 0 or window_total_blocks <= 0:
        raise ValueError("sample inputs must be positive")
    coverage = blocks_scanned / window_total_blocks
    if coverage > 1:
        raise ValueError("blocks_scanned exceeds window_total_blocks")
    return total_payments / coverage


# Name kept for the item-782 callers: under method < 2.1.0 the counted estimate is EIP-3009 only.
eip3009_estimate = counted_estimate


def compute_share(exact_txs: int, upto_txs: int, counted_est: float, upto_is_counted: bool = False) -> dict[str, float]:
    """Uncounted proxy settlements as a share of the counted estimate, by count.

    upto_is_counted (method >= 2.1.0): upto is already in counted_est, so only exact-Permit2 is
    uncounted and upto_permit2 is left out of the share (information only)."""
    if counted_est <= 0:
        raise ValueError("counted estimate must be positive")
    uncounted = exact_txs + (0 if upto_is_counted else upto_txs)
    return {
        "exact_permit2": exact_txs / counted_est,
        "upto_permit2": 0.0 if upto_is_counted else upto_txs / counted_est,
        "uncounted_vs_counted": uncounted / counted_est,
        "uncounted_of_all": uncounted / (uncounted + counted_est),
    }


def should_warn(share: float, threshold: float = WARN_SHARE) -> bool:
    return share > threshold


def summary_line(result: dict[str, Any]) -> str:
    c, s = result["counts"], result["share_by_count"]
    if result["upto_counted"]:
        return (
            f"scheme coverage {result['window']['start_date']}..{result['window']['end_date']} "
            f"(method {result['method_version']}): exact-Permit2 {c['exact_permit2_txs']:,} txs uncounted, "
            f"counted est {c['counted_settlements_est']:,} (EIP-3009 + upto) -> uncounted share by count "
            f"{s['uncounted_vs_counted'] * 100:.2f}% (threshold {result['warn_threshold'] * 100:.0f}%)"
        )
    return (
        f"scheme coverage {result['window']['start_date']}..{result['window']['end_date']} "
        f"(method {result['method_version']}): "
        f"exact-Permit2 {c['exact_permit2_txs']:,} txs, upto-Permit2 {c['upto_permit2_txs']:,} txs, "
        f"EIP-3009 est {c['counted_settlements_est']:,} -> uncounted share by count "
        f"{s['uncounted_vs_counted'] * 100:.2f}% (threshold {result['warn_threshold'] * 100:.0f}%)"
    )


def upto_info_line(result: dict[str, Any]) -> str | None:
    """Information only (method >= 2.1.0): upto proxy txs vs the upto settlements the reader counts."""
    if not result["upto_counted"]:
        return None
    c = result["counts"]
    return (
        f"info: upto proxy {c['upto_permit2_txs']:,} txs in the window vs about "
        f"{c['upto_counted_est']:,} counted upto settlements (est). Not in the share: many upto proxy "
        f"txs move other tokens or come from submitters outside the facilitator registry, so they are "
        f"not payments under the reader's rule."
    )


def warning_line(result: dict[str, Any]) -> str | None:
    if not should_warn(result["share_by_count"]["uncounted_vs_counted"], result["warn_threshold"]):
        return None
    return "::warning title=x402 scheme coverage::" + summary_line(result)


def build_result(meta: dict[str, Any], totals: dict[str, Any], tx_counts: dict[str, int],
                 fetch: dict[str, Any]) -> dict[str, Any]:
    version = meta.get("heuristic_version")
    counts_upto = upto_counted(version)
    blocks, window_blocks = int(meta["total_blocks_scanned"]), int(meta["window_total_blocks"])
    total = int(totals["total_payments"])
    upto_sampled = int(meta.get("upto_settlements") or 0) if counts_upto else 0
    if upto_sampled > total:
        raise ValueError("meta.upto_settlements exceeds totals.total_payments")
    est = counted_estimate(total, blocks, window_blocks)
    coverage = blocks / window_blocks
    share = compute_share(tx_counts["exact_permit2"], tx_counts["upto_permit2"], est, upto_is_counted=counts_upto)
    uncounted = tx_counts["exact_permit2"] + (0 if counts_upto else tx_counts["upto_permit2"])
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "internal": True,
        "window": {
            "start_date": meta["start_date"],
            "end_date": meta["end_date"],
            "start_block": int(meta["window_start_block"]),
            "end_block": int(meta["latest_block"]),
            "build_generated_at": meta.get("generated_at"),
        },
        "counts": {
            "exact_permit2_txs": tx_counts["exact_permit2"],
            "upto_permit2_txs": tx_counts["upto_permit2"],
            "uncounted_txs": uncounted,
            "counted_sampled_settlements": total,
            "eip3009_sampled_settlements": total - upto_sampled,
            "upto_sampled_settlements": upto_sampled,
            "counted_settlements_est": round(est),
            "eip3009_settlements_est": round((total - upto_sampled) / coverage),
            "upto_counted_est": round(upto_sampled / coverage),
            "sample_block_coverage": round(coverage, 6),
        },
        "method_version": version,
        "upto_counted": counts_upto,
        "uncounted_schemes": ["exact_permit2"] if counts_upto else ["exact_permit2", "upto_permit2"],
        "share_by_count": {k: round(v, 6) for k, v in share.items()},
        "warn_threshold": WARN_SHARE,
        "proxies": PROXIES,
        "fetch": fetch,
        "method": METHOD_NOTE_V2_1 if counts_upto else METHOD_NOTE_V2_0,
    }


def _get_logs_range(rpc: Any, addresses: list[str], lo: int, hi: int, deadline: float,
                    topics: list[Any] | None = None) -> list[dict[str, Any]]:
    """eth_getLogs over [lo, hi], halving the range on RPC errors (result-size caps)."""
    out: list[dict[str, Any]] = []
    stack = [(lo, hi)]
    while stack:
        if time.monotonic() > deadline:
            raise RuntimeError("scheme coverage deadline exceeded")
        a, b = stack.pop()
        flt = {"address": addresses, "fromBlock": hex(a), "toBlock": hex(b)}
        if topics:
            flt["topics"] = topics
        try:
            res = rpc.call({"jsonrpc": "2.0", "id": 1, "method": "eth_getLogs", "params": [flt]},
                           retries=4, deadline=deadline, fail_on_archive=True)
        except RuntimeError as e:
            # publicnode serves ~31 days without a token; past that, splitting cannot help.
            if "archive limit" in str(e) or b - a < 100:
                raise
            mid = (a + b) // 2
            stack.extend([(mid + 1, b), (a, mid)])
            continue
        out.extend(res.get("result") or [])
    return out


def fetch_proxy_tx_counts(rpc: Any, start_block: int, end_block: int, deadline: float,
                          workers: int = 6, get_range: Callable[..., list] = _get_logs_range) -> dict[str, int]:
    by_addr = {addr: name for name, addr in PROXIES.items()}
    txs: dict[str, set[str]] = {name: set() for name in PROXIES}
    chunks = [(a, min(end_block, a + CHUNK_BLOCKS - 1)) for a in range(start_block, end_block + 1, CHUNK_BLOCKS)]
    addrs = list(PROXIES.values())
    with ThreadPoolExecutor(workers) as ex:
        for logs in ex.map(lambda c: get_range(rpc, addrs, c[0], c[1], deadline), chunks):
            for lg in logs:
                name = by_addr.get(str(lg.get("address", "")).lower())
                if name:
                    txs[name].add(str(lg["transactionHash"]).lower())
    return {name: len(s) for name, s in txs.items()}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dashboard", default=str(REPO / "public/data/dashboard.json"))
    ap.add_argument("--out", default=str(REPO / "data/internal/scheme_coverage.json"))
    ap.add_argument("--max-seconds", type=float, default=900)
    args = ap.parse_args(argv)

    from src.indexer import RpcClient

    dash = json.loads(Path(args.dashboard).read_text(encoding="utf-8"))
    meta, totals = dash["meta"], dash["totals"]
    lo, hi = int(meta["window_start_block"]), int(meta["latest_block"])
    t0 = time.monotonic()
    rpc = RpcClient([PUBLIC_RPC], timeout=90)
    counts = fetch_proxy_tx_counts(rpc, lo, hi, deadline=t0 + args.max_seconds)
    fetch = {"rpc": PUBLIC_RPC, "chunk_blocks": CHUNK_BLOCKS, "seconds": round(time.monotonic() - t0, 1),
             **rpc.get_stats()}
    result = build_result(meta, totals, counts, fetch)

    # Payments whose seller is the upto refund proxy (scripts/refund_proxy_check.py).
    from refund_proxy_check import check_window, publish

    result["refund_proxy"] = check_window(rpc, meta, deadline=t0 + args.max_seconds)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(summary_line(result) + f" [{fetch['seconds']}s]", flush=True)
    info = upto_info_line(result)
    if info:
        print(info, flush=True)
    warn = warning_line(result)
    if warn:
        print(warn, flush=True)
    publish(result["refund_proxy"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
