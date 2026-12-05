# Funding-Source Clustering Experiment — Base x402 Payer Addresses (2026-12-05)

## Purpose

One seed phrase or operator can control many Base payer addresses. This standalone experiment tests whether clustering sampled x402 payer addresses by a common funding source materially changes the headline **script / agent / human** shares from the rolling 30-day dataset (`public/data/payers.json`, `n = 1,286` payer addresses, `607` classified).

**Page decision:** **Keep off the live page.** Only `24.1%` (`310 / 1,286`) of sampled payer addresses received an inbound USDC transfer inside the 30-day scan window, and native ETH inbound traces are unavailable via keyless public Base RPC. The result is a useful directional sanity check, not a complete operator count.

---

## Method

1. **Input:** All `1,286` unique payer addresses (`607` classified: `452` script, `144` agent, `11` human; `679` `insufficient_data`) from `public/data/payers.json` (Base mainnet rolling 30-day sample, data as of `2026-12-04 12:57:13 UTC`).
2. **Funding-source lookup:** Scanned Base mainnet USDC (`0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`) `Transfer(from, to, value)` logs across the full 30-day window (`blocks 64,994,678–66,290,678`, `1,296,000` blocks, 52 batched `eth_getLogs` calls via public Base RPC). For each payer address with at least one inbound USDC transfer in the window, we took the earliest inbound `(blockNumber, logIndex)` sender as its funding source.
   - *Why USDC only:* Public keyless Base explorer APIs (Blockscout v1/v2 returned `403`, Routescan returned `chain not supported`) and keyless RPC do not provide per-address native ETH history. Because x402 EIP-3009 payments are gasless for the payer, many x402 payer addresses are funded primarily in USDC.
3. **Two clustering definitions:**
   - **Raw (all shared funders):** Group any payer addresses sharing the same earliest inbound USDC funder.
   - **Filtered (likely operator EOAs only):** Exclude `14` smart-contract funders (DEX routers, bridges, vaults detected via `eth_getCode`) and `2` high-nonce EOAs (`nonce >= 50,000`, exchange/custodian hot wallets), leaving `19` shared EOA funders. Unmatched or excluded-funder addresses remain singletons.
4. **Cluster class assignment:** Each cluster is assigned the dominant behavioural class among its classified member addresses, weighted by settlement count (clusters with only `insufficient_data` members stay `insufficient_data`).

---

## Results

### Coverage (30-day inbound USDC lookback)
- **All sampled payer addresses:** `310 / 1,286` matched (`24.1%`)
- **Classified payer addresses:** `157 / 607` matched (`25.9%`)
- **Shared funders found (≥ 2 funded payer addresses):** `35` total (`14` contracts, `2` high-nonce EOAs ≥ 50k nonce, `19` likely operator EOAs)

### Address Count vs. Cluster Count & Class Shares (Classified Denominator)

| Basis | Count | Reduction | Script | Agent | Human | Multi-addr clusters (pure / mixed) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline (payer addresses)** | **607** | — | **74.5%** (452) | **23.7%** (144) | **1.8%** (11) | — |
| **Filtered operator-EOA clusters** | **580** | **-4.4%** | **74.3%** (431) | **23.8%** (138) | **1.9%** (11) | 4 (3 pure / 1 mixed) |
| **Raw all-funder clusters** | **554** | **-8.7%** | **74.4%** (412) | **24.0%** (133) | **1.6%** (9) | 12 (8 pure / 4 mixed) |

### All Sampled Payer Addresses (`n = 1,286`, including `insufficient_data`)

| Basis | Count | Reduction | Script | Agent | Human | Insufficient data | Multi-addr clusters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline (payer addresses)** | **1,286** | — | 35.2% (452) | 11.2% (144) | 0.9% (11) | 52.8% (679) | — |
| **Filtered operator-EOA clusters** | **1,207** | **-6.1%** | 35.7% (431) | 11.4% (138) | 0.9% (11) | 52.0% (627) | 19 (18 pure / 1 mixed) |
| **Raw all-funder clusters** | **1,153** | **-10.3%** | 35.7% (412) | 11.5% (133) | 0.8% (9) | 52.0% (599) | 35 (31 pure / 4 mixed) |

### Notable Multi-Address Funders Observed
- `0xc4fa13abd72e205b5dcaa606eac2d59d6ebe6a3c` (EOA, nonce `1,677`): funded **22** sampled payer addresses (`9` script, `13` insufficient data — 100% script among classified).
- `0x23d137182e9debfe42ceed9f07f2fa7d8460d224` (EOA, nonce `15,430`): funded **18** sampled payer addresses (`6` agent, `5` script, `7` insufficient data — likely a shared dispenser or multi-strategy operator).
- `0xefdad66353151378b7ac779205aec7eb3dcc391e` (EOA, nonce `173`): funded **9** sampled payer addresses (`8` script, `1` insufficient data — classic single-operator script fleet).
- `0x8a6d71e260a02d3975cbcbea0a873ca9a4d3cbfa` (contract): funded **14** sampled payer addresses (`7` script, `2` human, `5` insufficient data — shared contract/bridge/router, excluded from operator-EOA filter).

---

## Confidence & Limitations

- **Confidence in directional takeaway (that headline shares are not distorted by a single funding-tree anomaly): Medium.** Among the `25.9%` of classified addresses with visible 30-day USDC funding, multi-address operator fleets definitely exist (reducing counts by `4.4%–8.7%` classified and `6.1%–10.3%` overall), and `18/19` filtered multi-address clusters are class-pure. Yet the classified shares barely move (`Script 74.5% → 74.3%–74.4%`, `Agent 23.7% → 23.8%–24.0%`, `Human 1.8% → 1.6%–1.9%`), because multi-address operators appear across both script and agent cohorts.
- **Confidence in absolute cluster count as true operator count: Low.** Three major blind spots remain:
  1. **Pre-window funding (`75.9%` unmatched):** Most sampled payer addresses held USDC prior to the 30-day window and remain unclustered singletons here.
  2. **No native ETH funding trace:** Keyless public Base RPC does not index inbound ETH transfers; operators who fund gas from one EOA and bridge USDC separately are missed.
  3. **Shared infrastructure ambiguity:** High-nonce EOAs (`nonce 15k+`, e.g., `0x23d1…d224`) may be custodial/app dispensers rather than a single customer.
- **Recommendation:** Do **not** publish cluster counts on the dashboard until full-history USDC + ETH funding indexing and an explicit CEX/bridge exclusion list are available. Instead, state plainly on the UI that counts are **payer addresses**, not people or companies (now live on `preview-dir-b`).
