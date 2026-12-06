# Base Denim (200 ms) Timing Audit & Correction Report

**Date:** 2026-12-06  
**Branch:** `preview-ledger` (stacked on `origin/main` `a091aaf`)  
**Dataset timestamp:** `2026-12-06T06:11:21+00:00` (latest Base block `66,733,781`, observed block time `0.200 s/block` = `5.00 blocks/s`)

---

## 1. Plain Summary of What the Live Site Showed Since the Denim Upgrade

Base mainnet transitioned from **2.000 s/block** to **0.200 s/block (5 blocks/s)** on **5 November 2026 at 18:00:01 UTC (block `53,556,127`)**:

| Block | Unix timestamp | UTC time | Interval |
| --- | --- | --- | --- |
| `53,556,125` | `1793901597` | `2026-11-05 17:59:57 UTC` | 2.0 s |
| `53,556,126` | `1793901599` | `2026-11-05 17:59:59 UTC` | 2.0 s (last 2 s block) |
| `53,556,127` | `1793901601` | `2026-11-05 18:00:01 UTC` | 0.2 s (first 200 ms block; blocks `53,556,127`–`53,556,131` all carry `1793901601`) |
| `53,556,132` | `1793901602` | `2026-11-05 18:00:02 UTC` | 0.2 s |

Because the dashboard launched on **3 December 2026** (28 days after the upgrade) while `src/indexer.py` and `src/monthly.py` still assumed 2-second blocks (`BLOCKS_PER_DAY = 43,200`, `BLOCKS_PER_HOUR = 1,800`, 250-block windows, and `est_ts = latest_ts - (latest_block - bn) * 2`), **every "30-day" figure published on the live site before 6 December 2026 actually covered about 3 real days**, not 30:

- The 30-day rolling span (`30 × 43,200 = 1,296,000` blocks) was only **3.0 real days** at 432,000 blocks/day.
- Each 250-block sampling window was **50 seconds** instead of 500 seconds (true time coverage **~0.11%** of 30 days, not the reported `1.14%`).
- Every derived settlement timestamp and inter-payment interval was stretched **10×** (e.g., a real 6-second dependent-call burst was computed as 60 seconds and missed the 12-second window; `dependent_call_fired_payers` was artificially depressed to `2` instead of `117`).
- The funding trace lookback (`7 × 43,200 = 302,400` blocks) only looked back **16.8 hours** before the window start instead of 7 days.

All timestamps, stratified windows, daily/monthly buckets, and funding lookbacks are now resolved directly from block headers (`log.blockTimestamp` with batched `eth_getBlockByNumber` fallback and a `BlockTimeIndex` secant/binary-search resolver).

---

## 2. Before vs After Class Split (Rolling 30-Day Sample)

| Metric | Before (pre-fix, ~3 real days, `656595b`) | After (corrected 30 real days, `preview-ledger`) | Delta |
| --- | --- | --- | --- |
| Sampled span | 14,750 blocks (~0.11% of 30 d) | 147,559 blocks / 29,500 s (**1.14%** true 30 d) | 10× true coverage |
| Unique payers | 1,222 (542 classified) | 4,203 (2,438 classified) | +244% payers |
| Sampled settlements | 8,676 (7,711 classified) | 79,459 (77,421 classified) | +816% payments |
| Sampled USDC volume | $192.97 | $6,871.66 | +3,461% volume |
| Dependent-call burst payers | 2 | 117 | +58× |
| **Script** (classified payers / payments) | 71.03% / 87.26% | **76.50% / 76.05%** | +5.47 pp / -11.21 pp |
| **Agent** (classified payers / payments) | 26.38% / 12.10% | **17.10% / 8.90%** | -9.28 pp / -3.20 pp |
| **Operator test** (classified payers / payments) | 0.18% / 0.13% | **3.53% / 14.74%** | +3.35 pp / +14.61 pp |
| **Human** (classified payers / payments) | 2.40% / 0.51% | **2.87% / 0.31%** | +0.47 pp / -0.20 pp |
| **Insufficient data** (all payers) | 55.65% | **41.99%** | -13.66 pp |

---

## 3. Audit of Operator-Test Jump (0.13% → 14.74% of Classified Payments)

In the corrected 30-day sample, **86 payers** accounting for **11,411 payments ($183.54 USDC, 14.74% of classified payments)** matched the operator-test funding rules (up from 1 payer / 10 payments in the broken 3-day / 16.8-hour-lookback snapshot).

### Top `payTo` Addresses Driving Operator Test

Two sellers account for **9,792 of 11,411 (85.8%)** of all `operator_test` payments:

| Seller (`payTo`) | Matched payers | Payments | Share of `operator_test` txs | USDC | Matched rule & funder evidence | `payTo` / funder fan-out & nonce |
| --- | --- | --- | --- | --- | --- | --- |
| `0x589a2314a2e05f45e40c4823da3ba58d421db3d8` (`api-xpay.com`) | 26 | 8,736 | 76.6% | $143.63 | **Direct payTo funding**: `payTo` sent USDC directly to all 26 payers; all 26 payers pay **only** `0x589a23…b3d8` (`unique_pay_to = 1` for 26/26). | `payTo` nonce = `4,215`, outgoing recipients = `143` (well below 50k nonce / 500 recipient caps; not a CEX or facilitator). |
| `0xf732ea490c5766071785a2310523f7fa2cebb829` (`Pocket Network Agent`) | 28 | 1,056 | 9.3% | $5.28 | **Single-seller first-hop**: `payTo` funded intermediary `0xc4fa13abd72e205b5dcaa606eac2d59d6ebe6a3c`, which funded all 28 payers; all 28 payers pay **only** `0xf732ea…b829` (`unique_pay_to = 1` for 28/28). | `payTo` nonce = `1`, outgoing recipients = `2`; intermediary nonce = `1,677`, `0` unrelated payers funded outside Pocket. |
| Remaining 13 `payTo`s (`0x9fb365…`, `0xc22f9c…`, `0x963686…`, `0x2880ed…`, `0xc67d94…`, `0xd5f848…`, etc.) | 32 | 1,619 | 14.2% | $34.63 | Direct payTo funding or single-seller first-hop intermediary loops. | Low-nonce, low-fan-out operator wallets (except one 1-tx `$0.001` payer on `0x3c0820…` via intermediary `0xddc6cc…33f7`, 0.001% of classified payments). |

### Example On-Chain Transaction Hashes

- **`api-xpay.com` direct funding (`0x589a23…b3d8 → 0xd88568…d8c3`, `15.187399 USDC`, block `63,162,469`):**  
  `0x4f9ab7e053d53e8a4d7a990ed8c37df3d3c1944d742415f51425f8ed6fbab48f`
- **`api-xpay.com` x402 settlement (`0xd88568…d8c3 → 0x589a23…b3d8`, `0.005 USDC`, block `62,737,155`):**  
  `0x987513e78d5bcf12d50431bfd8b44a2f162325fb34a7dc3c9421228a52289b3e`
- **`Pocket Network Agent` hop-1 funding (`0xf732ea…b829 → 0xc4fa13…6a3c`, `500.0 USDC`, block `64,510,164`):**  
  `0x50e39136bb2ce401fdcaa19049b3463cbb062ac4f10a050bc19d87826a792a7b`
- **`Pocket Network Agent` hop-2 funding (`0xc4fa13…6a3c → 0xb915d6…431c`, `1.085 USDC`, block `66,666,961`):**  
  `0xdde20001d6f1122acbf542e89800a3f1fdb0d3c45aea8ec4ec64a2ecdaade255`
- **`Pocket Network Agent` x402 settlement (`0xb915d6…431c → 0xf732ea…b829`, `0.005 USDC`, block `54,096,657`):**  
  `0x50ba7816e20923dcd490d521f99ab31b3ca2e569e091b041bb19399c6aded531`

### High-Fan-Out Filter Verification

Confirmed applied across all **60 qualifying sellers / 3,765 scope payers**:
- `2` high-nonce addresses (`nonce >= 50,000`) were excluded: `0x17cd53c04d707ef0dd615ef56c633f02915a7905` (`nonce = 71,469`) and `0x3c0820e2dabd5feae1fd03b78079dee15c7f83d8` (`nonce = 57,120`).
- Zero exchange hot wallets, bridges, or x402 facilitators slipped through. The jump from 0.13% to 14.74% is genuine self-funded closed-loop traffic that was previously missed because the 3-day / 16.8-hour-lookback window cut off the funding transfers.

---

## 4. Monthly History (Jun–Dec 2026) — Recomputed with Block-Header Timestamps

All 7 months in `data/monthly_history.json` (`2026-06` through `2026-12*`) were recomputed using `BlockTimeIndex` and real block-header timestamps (`timestamp_source: "block_header"`).

Previously, `sample_historical_month` computed `latest_block - (latest_ts - start_ts) // 2` on a 200 ms chain, which mapped **all six closed months (`2026-06`–`2026-11`) into November–December 2026** (0.00% true coverage of the labeled Jun–Oct months; each 3,750-block sample was only 750 s = 0.03% of a month despite reporting `0.28–0.29%`).

| Month | Before: reported cov. | Before: true coverage of labeled month | After: blocks / seconds sampled | After: true time coverage | After: settlements (unique payers) |
| --- | --- | --- | --- | --- | --- |
| `2026-06` | 0.29% (3,750 blocks) | **0.00%** (sampled Nov 2026 blocks) | 316 blocks / 602 s (15 × 40 s archive) | **0.02%** | 2,860 (190) |
| `2026-07` | 0.28% (3,750 blocks) | **0.00%** (sampled Nov 2026 blocks) | 316 blocks / 602 s (15 × 40 s archive) | **0.02%** | 2,253 (218) |
| `2026-08` | 0.28% (3,750 blocks) | **0.00%** (sampled Nov 2026 blocks) | 316 blocks / 602 s (15 × 40 s archive) | **0.02%** | 1,614 (232) |
| `2026-09` | 0.29% (3,750 blocks) | **0.00%** (sampled Nov 2026 blocks) | 316 blocks / 602 s (15 × 40 s archive) | **0.02%** | 397 (163) |
| `2026-10` | 0.28% (3,750 blocks) | **0.00%** (sampled Nov 2026 blocks) | 316 blocks / 602 s (15 × 40 s archive) | **0.02%** | 1,119 (260) |
| `2026-11` | 0.29% (3,750 blocks) | **~0.03%** (750 s of late Nov/Dec) | 12,314 blocks / 2,998 s (15 × 200 s, spans Denim upgrade) | **0.12%** | 7,847 (1,454) |
| `2026-12*` | 1.15% (2,500 blocks) | **~0.11%** (500 s of Dec MTD) | 27,511 blocks / 5,500 s (MTD rolling) | **1.21%** | 16,201 (1,526) |

---

## 5. Verification of Public Claims for Growth

| # | Claim | Verdict | Details & Corrected Figure |
| --- | --- | --- | --- |
| 1 | `"884 / 883 payments from one wallet"` (pending r/BASE draft) | **Changed** | Exact `884 / 883` counts came from a pre-fix 3-day snapshot. Single-wallet dominance is even stronger in the corrected 30-day sample: the top single-wallet-dominated sellers are `0x8d38d6…b120` with **1,462 / 1,464 (99.9%)** payments from one wallet (`0x6c571a…496e`) and `0x44adc7…4700` with **1,193 / 1,193 (100.0%)** from one wallet (`0x52af3e…b768`). The highest-volume single payer overall is `0x0c073e…b964` with **2,120** payments (to AX1 Console). |
| 2 | `"465 routes"` | **Not checkable on-chain** | HTTP routes/endpoints do not appear on-chain — only `payTo` receiving addresses appear, and shared house addresses collapse many endpoints onto one `payTo`. If referring to distinct observed `payTo` addresses (`total_sellers_observed`), the corrected 30-day sample observes **1,100 distinct `payTo` addresses** (up from `210` in the pre-fix 3-day sample). |
| 3 | Original r/BASE post: `"a month of x402 payments, about 91% scripts"` | **Changed** | That snapshot (`9b2b2a6` / `4f37adc`, `91.1%`–`91.9%` script payments) was taken on **3 Dec 2026 — 28 days *after* the 5 Nov 2026 Denim upgrade**, so it covered **~3 real days**, not a month. Corrected 30-day figure (Nov 7 – Dec 6, 2026, Method v2): **76.05%** of classified payments are `script` (**76.50%** of classified payer addresses), plus **14.74%** `operator_test` (**90.79%** combined non-agent/non-human payments), **8.90%** `agent`, and **0.31%** `human`. |
| 4 | `"72.8% to 71.0% script, 25.1% to 26.4% agent"` | **Changed** | Those figures came from the `preview-shared` comparison on the pre-fix **3-day sample** (`656595b`, 5 Dec 2026). Corrected 30-day figure: **76.50% script / 17.10% agent / 3.53% operator test / 2.87% human** of classified payer addresses. |
