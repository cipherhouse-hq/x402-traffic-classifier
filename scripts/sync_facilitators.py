"""Sync known Base mainnet x402 facilitator addresses from public open-source registry.

Source: Merit-Systems/x402scan (https://github.com/Merit-Systems/x402scan)
Path:   packages/external/facilitators/src/facilitators/*.ts

Each facilitator file lists EVM relayer/signer addresses used to submit EIP-3009
transferWithAuthorization / receiveWithAuthorization settlements on Base mainnet.
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO = "Merit-Systems/x402scan"
BRANCH = "main"
BASE_RAW = f"https://raw.githubusercontent.com/{REPO}/{BRANCH}/packages/external/facilitators/src/facilitators"

FACILITATOR_FILES = [
    "coinbase",
    "payai",
    "dexter",
    "daydreams",
    "thirdweb",
    "x402rs",
    "aurracloud",
    "corbits",
    "openx402",
    "virtuals",
    "heurist",
    "meridian",
    "primer",
    "openfacilitator",
    "relai",
    "bitrefill",
    "mogami",
    "questflow",
    "ultravioletadao",
    "anyspend",
    "polymer",
    "openmid",
    "x402jobs",
    "cascade",
    "fluxa",
    "brave",
    "obol",
    "codenut",
    "treasure",
    "xecho",
    "402104",
    "threews",
    "figment",
]

DISPLAY_NAMES = {
    "coinbase": "Coinbase CDP",
    "payai": "PayAI",
    "dexter": "Dexter",
    "daydreams": "Daydreams",
    "thirdweb": "thirdweb",
    "x402rs": "x402.rs",
    "aurracloud": "AurraCloud",
    "corbits": "Corbits",
    "openx402": "OpenX402",
    "virtuals": "Virtuals",
    "heurist": "Heurist",
    "meridian": "Meridian",
    "primer": "Primer",
    "openfacilitator": "OpenFacilitator",
    "relai": "RelAI",
    "bitrefill": "Bitrefill",
    "mogami": "Mogami",
    "questflow": "Questflow",
    "ultravioletadao": "Ultravioleta DAO",
    "anyspend": "AnySpend",
    "polymer": "Polymer",
    "openmid": "OpenMid",
    "x402jobs": "x402.jobs",
    "cascade": "Cascade",
    "fluxa": "FluxA",
    "brave": "Brave",
    "obol": "Obol",
    "codenut": "CodeNut",
    "treasure": "Treasure",
    "xecho": "xEcho",
    "402104": "402104",
    "threews": "3WS",
    "figment": "Figment",
}

ADDR_RE = re.compile(r"0x[a-fA-F0-9]{40}")


def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "cipherhouse-x402-classifier/1.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.read().decode("utf-8")


def sync(output_path: Path) -> dict:
    facilitators = []
    address_to_facilitator: dict[str, str] = {}

    for slug in FACILITATOR_FILES:
        url = f"{BASE_RAW}/{slug}.ts"
        try:
            text = fetch_text(url)
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                raise  # refused: stop here and keep the existing registry
            continue
        except Exception:
            continue
        raw_addrs = ADDR_RE.findall(text)
        unique_addrs = list(dict.fromkeys(a.lower() for a in raw_addrs))
        if not unique_addrs:
            continue
        name = DISPLAY_NAMES.get(slug, slug)
        facilitators.append(
            {
                "id": slug,
                "name": name,
                "source_url": f"https://github.com/{REPO}/blob/{BRANCH}/packages/external/facilitators/src/facilitators/{slug}.ts",
                "addresses": unique_addrs,
            }
        )
        for addr in unique_addrs:
            address_to_facilitator[addr] = name

    payload = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "network": "base-mainnet",
        "chain_id": 8453,
        "usdc_contract": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        "methodology": (
            "Facilitator EOA/relayer addresses are sourced from the public open-source "
            "Merit-Systems/x402scan facilitator registry on GitHub. Each settlement transaction "
            "must emit USDC EIP-3009 AuthorizationUsed and be submitted (tx.from) or routed "
            "(tx.to) by one of these registered x402 facilitator addresses."
        ),
        "facilitator_count": len(facilitators),
        "address_count": len(address_to_facilitator),
        "facilitators": facilitators,
        "address_map": address_to_facilitator,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return payload


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    result = sync(root / "data" / "facilitators.json")
    print(f"Synced {result['facilitator_count']} facilitators ({result['address_count']} addresses)")
