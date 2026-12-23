"""USDC log and transaction parser for Base mainnet x402 settlements.

Two settlement schemes are read:
- eip3009: USDC AuthorizationUsed (transferWithAuthorization / receiveWithAuthorization), direct or via a
  facilitator proxy.
- upto: the x402 upto scheme through x402UptoPermit2Proxy, which emits Settled() / SettledWithPermit() and
  moves USDC with Permit2; payer, payTo and amount come from the USDC Transfer just before that event.
x402 v2 exact-Permit2 (x402ExactPermit2Proxy) is not read.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable

USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"

# keccak256("AuthorizationUsed(address,bytes32)")
TOPIC_AUTHORIZATION_USED = (
    "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5"
)
# keccak256("Transfer(address,address,uint256)")
TOPIC_TRANSFER = (
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
)

# x402UptoPermit2Proxy on Base (x402-foundation/x402 contracts/evm/README.md, Base deployment table)
UPTO_PERMIT2_PROXY = "0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002"
# keccak256("Settled()") / keccak256("SettledWithPermit()"); no indexed args, no data
TOPIC_UPTO_SETTLED = (
    "0x97088ec3606cfe8cc112180570d03fcde05f9b8e1bfef8e27784eaf5dd5691b6"
)
TOPIC_UPTO_SETTLED_WITH_PERMIT = (
    "0xde5b89d10fc800c459329c382fabfcad0be0ed7e5328e01fae04e507b09ef5d8"
)
UPTO_SETTLED_TOPICS = frozenset({TOPIC_UPTO_SETTLED, TOPIC_UPTO_SETTLED_WITH_PERMIT})

# x402 batch-settlement (x402-foundation/x402 contracts/evm). Buyers' deposits go payer -> collector -> escrow,
# and the escrow later pays sellers (Settled) or returns money to buyers (Refunded / WithdrawFinalized).
# None of these contracts is a buyer or a seller, and a refund from escrow is not wallet funding.
BATCH_SETTLEMENT_ADDRESSES = frozenset({
    "0x4020074e9df2ce1dee5a9c1b5c3f541d02a10003",  # x402BatchSettlement (escrow)
    "0x4020806089470a89826cb9fb1f4059150b550004",  # ERC3009DepositCollector
    "0x4020425faf3b746c082c2f942b4e5159887b0005",  # Permit2DepositCollector
})

SCHEME_EIP3009 = "eip3009"
SCHEME_UPTO = "upto"
UPTO_METHOD = "upto_permit2"


def settlement_log_filter(from_b: int, to_b: int, usdc_address: str = USDC_BASE) -> dict[str, Any]:
    """One eth_getLogs filter for both schemes: USDC AuthorizationUsed and upto-proxy Settled events.

    Addresses and topic0 values are each OR-ed; USDC never emits the proxy topics and the proxy never
    emits AuthorizationUsed, so the cross product adds nothing.
    """
    return {
        "address": [usdc_address, UPTO_PERMIT2_PROXY],
        "topics": [[TOPIC_AUTHORIZATION_USED, TOPIC_UPTO_SETTLED, TOPIC_UPTO_SETTLED_WITH_PERMIT]],
        "fromBlock": hex(from_b),
        "toBlock": hex(to_b),
    }


def _version_tuple(version: str | None) -> tuple[int, ...]:
    try:
        return tuple(int(x) for x in str(version or "").split("."))
    except ValueError:
        return ()


def settlement_scope_label(version: str | None) -> str:
    """Footer scope label for a build made with `version`: upto is read from method 2.1.0 on."""
    return "USDC EIP-3009 + upto" if _version_tuple(version) >= (2, 1) else "USDC EIP-3009"


# FiatTokenV2 EIP-3009 function selectors where first 3 ABI args are (address from, address to, uint256 value)
EIP3009_SELECTORS = {
    "0xe3ee160e": "transferWithAuthorization",       # (address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)
    "0xcf092995": "transferWithAuthorization_bytes", # (address,address,uint256,uint256,uint256,bytes32,bytes) - EIP-1271
    "0xef55bec6": "receiveWithAuthorization",        # (address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)
    "0x88b7ab63": "receiveWithAuthorization_bytes",  # (address,address,uint256,uint256,uint256,bytes32,bytes)
}


@dataclass(frozen=True)
class Settlement:
    tx_hash: str
    block_number: int
    timestamp: int
    payer: str
    pay_to: str
    amount_usdc: float
    facilitator: str
    facilitator_address: str
    method: str
    scheme: str = SCHEME_EIP3009


def normalize_address(raw: str | None) -> str:
    if not raw:
        return ""
    s = raw.strip().lower()
    if s.startswith("0x"):
        s = s[2:]
    if len(s) == 64:
        s = s[-40:]
    if len(s) != 40:
        return ""
    return "0x" + s


def parse_authorization_used_log(
    log: dict[str, Any],
    usdc_address: str = USDC_BASE,
) -> dict[str, Any] | None:
    """Extract tx_hash, block_number, optional block_timestamp, authorizer (payer), and nonce.

    Rejects logs emitted by any contract other than native Base USDC (`usdc_address`),
    including legacy USDbC and spoof token contracts.
    """
    if "address" in log:
        if normalize_address(log.get("address")) != normalize_address(usdc_address):
            return None
    topics = log.get("topics") or []
    if len(topics) < 3:
        return None
    if (topics[0] or "").lower() != TOPIC_AUTHORIZATION_USED:
        return None
    authorizer = normalize_address(topics[1])
    if not authorizer:
        return None
    block_raw = log.get("blockNumber", "0x0")
    block_number = int(block_raw, 16) if isinstance(block_raw, str) else int(block_raw)
    ts_raw = log.get("blockTimestamp")
    block_timestamp: int | None = None
    if ts_raw is not None:
        try:
            parsed_ts = int(ts_raw, 16) if isinstance(ts_raw, str) else int(ts_raw)
            if parsed_ts > 0:
                block_timestamp = parsed_ts
        except (TypeError, ValueError):
            block_timestamp = None
    return {
        "tx_hash": (log.get("transactionHash") or "").lower(),
        "block_number": block_number,
        "block_timestamp": block_timestamp,
        "authorizer": authorizer,
        "nonce": (topics[2] or "").lower(),
    }


def _hex_int(raw: Any, default: int = 0) -> int:
    if raw is None:
        return default
    try:
        return int(raw, 16) if isinstance(raw, str) else int(raw)
    except (TypeError, ValueError):
        return default


def parse_upto_settled_log(log: dict[str, Any]) -> dict[str, Any] | None:
    """Extract tx_hash, block_number, optional block_timestamp and log_index from an upto-proxy
    Settled() / SettledWithPermit() log. Payer, payTo and amount come later from the receipt."""
    if normalize_address(log.get("address")) != UPTO_PERMIT2_PROXY:
        return None
    topics = log.get("topics") or []
    if not topics or (topics[0] or "").lower() not in UPTO_SETTLED_TOPICS:
        return None
    ts = _hex_int(log.get("blockTimestamp"))
    return {
        "tx_hash": (log.get("transactionHash") or "").lower(),
        "block_number": _hex_int(log.get("blockNumber", "0x0")),
        "block_timestamp": ts if ts > 0 else None,
        "log_index": _hex_int(log.get("logIndex"), -1),
        "scheme": SCHEME_UPTO,
    }


def parse_settlement_log(log: dict[str, Any], usdc_address: str = USDC_BASE) -> dict[str, Any] | None:
    """Parse a log from settlement_log_filter(): AuthorizationUsed (eip3009) or upto-proxy Settled (upto)."""
    if normalize_address(log.get("address")) == UPTO_PERMIT2_PROXY:
        return parse_upto_settled_log(log)
    return parse_authorization_used_log(log, usdc_address=usdc_address)


def is_upto_event(event: dict[str, Any]) -> bool:
    return event.get("scheme") == SCHEME_UPTO


def extract_upto_transfer_from_receipt(
    receipt: dict[str, Any],
    settled_log_index: int,
    usdc_address: str = USDC_BASE,
) -> tuple[str, str, float] | None:
    """Return (payer, pay_to, amount) for the upto settlement whose Settled log is at settled_log_index.

    The proxy calls Permit2, which moves USDC payer -> payTo, then emits Settled(); so the settlement's
    transfer is the last USDC Transfer before that Settled log and after any earlier upto Settled log in
    the same tx (a wrapper can settle several in one tx). The Settled log must come from the upto proxy.
    """
    target_usdc = normalize_address(usdc_address)
    logs = sorted(receipt.get("logs") or [], key=lambda lg: _hex_int(lg.get("logIndex"), -1))
    found = False
    candidate: tuple[str, str, float] | None = None
    for lg in logs:
        idx = _hex_int(lg.get("logIndex"), -1)
        addr = normalize_address(lg.get("address"))
        topics = lg.get("topics") or []
        topic0 = (topics[0] or "").lower() if topics else ""
        if addr == UPTO_PERMIT2_PROXY and topic0 in UPTO_SETTLED_TOPICS:
            if idx == settled_log_index:
                found = True
                break
            candidate = None  # an earlier settlement claimed the transfers before it
            continue
        if addr == target_usdc and len(topics) >= 3 and topic0 == TOPIC_TRANSFER:
            frm = normalize_address(topics[1])
            to = normalize_address(topics[2])
            if frm and to:
                candidate = (frm, to, _hex_int(lg.get("data") or "0x0") / 1_000_000.0)
    if not found or candidate is None:
        return None
    return candidate


def decode_eip3009_calldata(tx_input: str | None) -> tuple[str, str, str, float] | None:
    """Decode (method, payer, pay_to, amount_usdc) from direct USDC EIP-3009 calldata.

    Returns None if the selector is not a known EIP-3009 transfer/receive function or
    calldata is too short.
    """
    if not tx_input or not tx_input.startswith("0x"):
        return None
    selector = tx_input[:10].lower()
    method = EIP3009_SELECTORS.get(selector)
    if not method:
        return None
    hex_body = tx_input[10:]
    # Need at least 3 x 32-byte ABI words (from, to, value) = 192 hex chars
    if len(hex_body) < 192:
        return None
    payer = normalize_address(hex_body[0:64])
    pay_to = normalize_address(hex_body[64:128])
    raw_value = int(hex_body[128:192], 16)
    if not payer or not pay_to:
        return None
    return (method, payer, pay_to, raw_value / 1_000_000.0)


def extract_usdc_transfer_from_receipt(
    receipt: dict[str, Any],
    expected_payer: str,
    usdc_address: str = USDC_BASE,
) -> tuple[str, str, float] | None:
    """Fallback parser for proxy/batch txs: locate matching USDC Transfer(expected_payer, to, value)."""
    target_usdc = usdc_address.lower()
    target_payer = expected_payer.lower()
    for log in receipt.get("logs") or []:
        if (log.get("address") or "").lower() != target_usdc:
            continue
        topics = log.get("topics") or []
        if len(topics) < 3 or (topics[0] or "").lower() != TOPIC_TRANSFER:
            continue
        frm = normalize_address(topics[1])
        to = normalize_address(topics[2])
        if frm != target_payer or not to:
            continue
        data = log.get("data") or "0x0"
        val = int(data, 16) / 1_000_000.0
        return (frm, to, val)
    return None


def match_facilitator(
    tx_from: str | None,
    tx_to: str | None,
    facilitator_map: dict[str, str],
) -> tuple[str, str] | None:
    """Match a transaction submitter (tx.from) or router (tx.to) against known x402 facilitators."""
    frm = normalize_address(tx_from)
    if frm and frm in facilitator_map:
        return (facilitator_map[frm], frm)
    to = normalize_address(tx_to)
    if to and to in facilitator_map:
        return (facilitator_map[to], to)
    return None


def build_settlement_from_tx(
    auth_event: dict[str, Any],
    tx: dict[str, Any],
    timestamp: int,
    facilitator_map: dict[str, str],
    receipt: dict[str, Any] | None = None,
) -> Settlement | None:
    """Combine a settlement event (AuthorizationUsed or upto Settled), tx object, and optional receipt
    into a Settlement. upto events always need the receipt; without it they return None, so callers
    queue them with the proxy/batch receipt fallback (tx.to is the upto proxy, not USDC)."""
    matched = match_facilitator(tx.get("from"), tx.get("to"), facilitator_map)
    if not matched:
        return None
    facilitator_name, facilitator_addr = matched

    if is_upto_event(auth_event):
        if receipt is None or str(receipt.get("status", "0x1")).lower() not in ("0x1", "1"):
            return None
        transfer = extract_upto_transfer_from_receipt(receipt, int(auth_event.get("log_index", -1)))
        if not transfer:
            return None
        payer, pay_to, amount_usdc = transfer
        if amount_usdc <= 0 or payer == pay_to or BATCH_SETTLEMENT_ADDRESSES & {payer, pay_to}:
            return None
        return Settlement(
            tx_hash=auth_event["tx_hash"],
            block_number=auth_event["block_number"],
            timestamp=timestamp,
            payer=payer,
            pay_to=pay_to,
            amount_usdc=round(amount_usdc, 6),
            facilitator=facilitator_name,
            facilitator_address=facilitator_addr,
            method=UPTO_METHOD,
            scheme=SCHEME_UPTO,
        )

    decoded = decode_eip3009_calldata(tx.get("input"))
    if decoded and normalize_address(tx.get("to")) == USDC_BASE:
        method, payer, pay_to, amount_usdc = decoded
        if payer != auth_event["authorizer"]:
            return None
    elif receipt is not None:
        transfer = extract_usdc_transfer_from_receipt(receipt, auth_event["authorizer"])
        if not transfer:
            return None
        payer, pay_to, amount_usdc = transfer
        method = "proxy_eip3009"
    else:
        return None

    if amount_usdc <= 0 or BATCH_SETTLEMENT_ADDRESSES & {payer, pay_to}:
        return None

    return Settlement(
        tx_hash=auth_event["tx_hash"],
        block_number=auth_event["block_number"],
        timestamp=timestamp,
        payer=payer,
        pay_to=pay_to,
        amount_usdc=round(amount_usdc, 6),
        facilitator=facilitator_name,
        facilitator_address=facilitator_addr,
        method=method,
    )


def deduplicate_settlements(settlements: Iterable[Settlement]) -> list[Settlement]:
    """Deduplicate by (tx_hash, payer, pay_to, amount_usdc) while preserving order."""
    seen: set[tuple[str, str, str, float]] = set()
    out: list[Settlement] = []
    for s in settlements:
        key = (s.tx_hash, s.payer, s.pay_to, s.amount_usdc)
        if key not in seen:
            seen.add(key)
            out.append(s)
    return out
