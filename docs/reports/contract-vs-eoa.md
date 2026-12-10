# Contract vs. EOA Measurement (30-Day Sample Payers)

- **Snapshot**: `public/data/payers.json` (4,328 distinct payers)
- **RPC Block**: Base mainnet block `68442830` (`0x4145ace`), queried read-only via `eth_getCode` (cached outside `public/` at `.cache/payer_code_cache.json`)
- **Rule**: No label changes, no UI changes, and not wired in as a classifier signal.

## Counts by Class

| Class | Total | EOA (`0x`) | EIP-7702 (`0xef0100...`) | Contract | EOA % |
| --- | ---: | ---: | ---: | ---: | ---: |
| `human` | 68 | 66 | 1 | 1 | 97.1% |
| `agent` | 438 | 427 | 9 | 2 | 97.5% |
| `script` | 1,890 | 1,872 | 17 | 1 | 99.0% |
| `operator_test` | 46 | 44 | 2 | 0 | 95.7% |
| `insufficient_data` | 1,886 | 1,847 | 31 | 8 | 97.9% |
| **Total** | **4,328** | **4,256** | **60** | **12** | **98.3%** |

## Smart-Account & Delegation Patterns Observed

- **EIP-7702 delegated EOAs (60)**: concentrated in two delegation targets — `0x7702cb554e6bfb442cb743a7df23154544a7176c` (28) and `0x63c0c19a282a1b52b07dd5a65b58948a07dae32b` (26), plus 6 across 4 other targets (`0xbb4f7d5418cd8dadb61bb95561179e517572cbcd` ×2, `0x77021100bd87b7008e5e1989d0eb38555d0d0000` ×2, `0x69007702764179f14f51cdce752f4f775d74e139` ×1, `0x545e31a0b1ba2e65a0de21cf3c0f974d6192a412` ×1).
- **Contract accounts (12)**: 8 share a 61-byte ERC-1967 delegatecall proxy (`0x363d3d373d3d363d7f360894a13ba1a3210667c8...`), 3 share a 133-byte ERC-1967 proxy (`0x60806040527f360894a13ba1a3210667c828492d...`), and 1 is a 171-byte proxy/wallet (`0x608060405273ffffffffffffffffffffffffffff...`).

## Verdict

**Does it separate `script` / `agent` / `human`?** No — plain EOAs account for 97.1%–99.0% of every behavioral class, so `eth_getCode` (EOA vs. EIP-7702 vs. contract) has virtually no discriminative power between human, agent, and script payers.
