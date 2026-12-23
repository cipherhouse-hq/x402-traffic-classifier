"""Request policy for the refresh: pace under provider limits, never push past a refusal.

A refused request (403, 429, rate or size limit, challenge page) is never retried or sent anywhere
else; it stops the run, so the previous data stays published. Only a timeout or a dropped connection
is retried, once, against the same endpoint.
"""
from __future__ import annotations

import http.client
import re
import ssl
import threading
import time

# The free public endpoints publish no numeric limit, so these are deliberately low.
REQUEST_INTERVAL_SECONDS = 0.5  # at most 2 HTTP requests per second per host
CALLS_PER_SECOND = 40.0  # a JSON-RPC batch counts as one call per item
# Tenderly publishes 20 TU/s per IP for its keyless gateway, each batch item counted, 1 to 4 TU
# for the reads used here: https://docs.tenderly.co/node-rpc/overview#public-endpoint-limits
HOST_CALLS_PER_SECOND = {"base.gateway.tenderly.co": 5.0}

REFUSAL_STATUS = (403, 429)
REFUSAL_CODES = (403, 429, -32005)
REFUSAL_RE = re.compile(
    r"rate.?limit|limit(ed)?\b|capacity|exceed|too many|more than|forbidden|captcha|challenge"
    r"|archive requests require|\b429\b|\b403\b",
    re.IGNORECASE,
)
# TimeoutError covers socket timeouts; ConnectionError covers reset, aborted and RemoteDisconnected.
TRANSIENT_ERRORS = (TimeoutError, ConnectionError, http.client.IncompleteRead, ssl.SSLEOFError)


class RpcError(RuntimeError):
    """A request that ends the run. Nothing may catch this to try again."""


class RpcRefused(RpcError):
    """The provider said no."""


_lock = threading.Lock()
_next_at: dict[str, float] = {}
_stopped: dict[str, str] = {}


def reset() -> None:
    with _lock:
        _next_at.clear()
        _stopped.clear()


def check_open(host: str) -> None:
    """Raise, without sending, once a host has refused or failed in this process."""
    why = _stopped.get(host)
    if why:
        raise RpcRefused(f"{host} not contacted again in this run: {why}")


def pace(host: str, calls: int = 1, deadline: float | None = None) -> None:
    check_open(host)
    cost = max(REQUEST_INTERVAL_SECONDS, calls / HOST_CALLS_PER_SECOND.get(host, CALLS_PER_SECOND) if REQUEST_INTERVAL_SECONDS else 0.0)
    with _lock:
        now = time.monotonic()
        start = max(now, _next_at.get(host, 0.0))
        if deadline is not None and start >= deadline:
            raise RuntimeError("RPC deadline exceeded while pacing")
        _next_at[host] = start + cost
    if start > now:
        time.sleep(start - now)
    check_open(host)  # another worker may have been refused while this one waited


def stop(host: str, why: str, refused: bool) -> RpcError:
    """Close the host, log the reason where the run log shows it, and return the error to raise."""
    with _lock:
        first = host not in _stopped
        _stopped.setdefault(host, why)
    kind = "REFUSED" if refused else "FAILED"
    if first:
        print(f"::error title=RPC {kind}::{host}: {why} (not retried elsewhere; nothing is published)", flush=True)
    return (RpcRefused if refused else RpcError)(f"RPC {kind} by {host}: {why}")
