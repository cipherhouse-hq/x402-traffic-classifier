# Method v2 Preview Report (`preview-methods`)

- **Preview URL (private branch only)**: https://preview-methods.cipherhouse-x402-classifier.pages.dev (deployment: https://ea3d050f.cipherhouse-x402-classifier.pages.dev)
- **Branch**: `preview-methods` (branched from `origin/main`; `main` untouched and not pushed)
- **Method version**: `Method v2, Dec 2026: adds operator-test bucket, dependent-call proxy, and timing/amount/payTo variance` (`HEURISTIC_VERSION = "2.0.0"`)
- **Operator-test funding scope**: Qualifying sellers with >= 5 distinct payers (13 sellers, 1,029 payers checked in rolling 30d; cached incrementally in `.cache/funder_cache.json`, timeboxed per run for free-tier GitHub Actions).
- **High-fan-out funder exclusion**: Excludes CEX hot wallets, bridges, faucets, and rewards distributors across all 3 operator-test rules (`nonce >= 50,000`, `> 20` unrelated funded payers, `> 3` qualifying sellers funded, or `> 500` total outgoing USDC recipients).
- **Operator-test color (non-blue, deuteranopia-checked)**: Muted teal-grey `#5B8E8A` fill / `#78ABA7` ink (`L = 0.234`; WCAG contrast 4.99:1 fill / 7.18:1 ink on `#141413`; Vienot deuteranopia CIELAB `ΔE` = 67.7 vs script, 37.5 vs agent, 22.5 vs human, 14.9 vs hatched insufficient_data).
- **Tests**: 31/31 Python unit tests + 4/4 Node tests passing.
- **Screenshots (1440 & 390 fold, bot UA `CipherHouse-AuditBot/2.0`)**:
  - `docs/screenshots/methods-v2/home-1440.png`
  - `docs/screenshots/methods-v2/home-390.png`
  - `docs/screenshots/methods-v2/sellers-1440.png`
  - `docs/screenshots/methods-v2/sellers-390.png`

---

## 1. June & August Operator-Test Sanity Check (Forensics + Before/After)

### What drove the initial 2026-06 (52.1%) and 2026-08 (31.2%) figures?
Auditing `.cache/funder_cache.json` and Base mainnet bytecode/nonces for the matched June and August sellers surfaced three distinct sources:

1. **`0x589a2314a2e05f45e40c4823da3ba58d421db3d8` (EOA, `nonce = 4,155`, 41 total outgoing USDC recipients) — genuine self-funded loop (inactive in rolling 30d):**
   - **Rule**: `direct_payto_funder` (`payTo` sent USDC directly to its own payer wallets, which then settled back to `0x589a2314...` hundreds of times).
   - **Example funding tx hashes (`0x589a2314... -> payer`, `$18.6381` USDC refills)**:
     - `0x168a676752c0fc25b14f873204af80f2de27bed266f844dbf1b3a83e93b54f65` (block `58905406`, to `0x2743c911a0f71e2d8dc7f2f8d8bc57c00f6d34c3`)
     - `0x3607ae54cf8d5dc0eebf745c935178631fda23b167e2d2424732c726449bc0b2` (block `58905420`, to `0x256f1449145660f61994addb426c49d9fbdf5159`)
     - `0xff312133e32d7c9a0b38af7e7308bed5e5bc380cfbde5fc50e8169f372be0182` (block `58916529`, to `0x2743c911a0f71e2d8dc7f2f8d8bc57c00f6d34c3`)
   - **Example settlement tx hashes (`payer -> 0x589a2314...`)**:
     - `0x662fc0f84a877f9cc8b1382dbffc1542ee01cc7bacf11ee1ebe6d0db2778679d`
     - `0x42d4e3a5dab3b46abfa7a514fc9239f99a15f5c8abc7afbc364962404f52716d`
     - `0x46bb10d66a18d233b78a482ec0486783a616fde41313f5f0ac7de92672e6c521`
   - Because `0x589a2314...` stopped running this loop after August 2026, it does not appear in the rolling 30-day window.

2. **`0x17cd53c04d707ef0dd615ef56c633f02915a7905` (Keyring Agent — EIP-7702, `nonce = 71,469`, `13,498` outgoing USDC recipients) — high-fan-out distributor (NOW EXCLUDED):**
   - **Rule**: `direct_payto_funder` (7 txs in June, 10 txs in August; e.g. `0xd93d04148506c8858bbd7d99dbc9b4d699cd1369eddd4470872e7211ff118d82`, `0x0480975e2f7c785044b3ad8bcc2fa24b969c7470406200cba4044326f432328d`).
   - Because `excluded_funders` was previously applied only to Rules 2 and 3, this high-fan-out rewards/faucet distributor (`nonce = 71,469`, 13,498 recipients) was not filtered on Rule 1. We updated `src/funding.py` to exclude high-fan-out funders (`nonce >= 50,000`, `> 20` unrelated funded payers, or `> 500` outgoing recipients) across **all three rules** and recomputed.

3. **`0xf732ea490c5766071785a2310523f7fa2cebb829` (Pocket Network Agent, EOA `nonce = 1`) via intermediary `0xc4fa13abd72e205b5dcaa606eac2d59d6ebe6a3c` (EOA, `nonce = 1,677`) — genuine single-seller operator funder:**
   - **Rule**: `single_seller_first_hop` (`0xf732ea49... -> 0xc4fa13ab... -> payers` who paid *only* `0xf732ea49...`, zero unrelated sellers; ~15–20 payers/month, ~19–31 txs/month).
   - **Example settlement tx hashes**:
     - `0xbc5df4dbc9d14a32c239916fc341905214e89248e4938e512e4218dcd1b95fd4`
     - `0x193dc900e4063bcddf784970fb1047b36ced77ca151c4e58a61c1b5f9b51246b`
     - `0x2480b4386d4e4547931c7d0decc8f4ded5bdcde3df9705f8b64d407bd272f055`

### Monthly Trend: Before vs After High-Fan-Out Exclusion (All 7 Months Under Method v2)

| Month | Before filter (`operator_test` txs / % all / payers) | After filter (`operator_test` txs / % all / payers) | Total txs | Script % | Agent % |
|---|---:|---:|---:|---:|---:|
| 2026-06 | 1,726 (52.1%, 13p) | **31 (1.6%, 20p)** | 1,972 | 65.4% | 9.5% |
| 2026-07 | 7 (0.3%, 7p) | **26 (1.1%, 15p)** | 2,343 | 56.8% | 9.4% |
| 2026-08 | 1,207 (31.2%, 14p) | **19 (0.8%, 13p)** | 2,395 | 49.8% | 15.5% |
| 2026-09 | 10 (0.4%, 10p) | **24 (1.3%, 16p)** | 1,849 | 66.9% | 6.9% |
| 2026-10 | 42 (2.5%, 28p) | **23 (1.1%, 15p)** | 2,175 | 63.7% | 7.8% |
| 2026-11 | 5 (0.2%, 4p) | **0 (0.0%, 0p)** | 2,271 | 63.7% | 9.4% |
| 2026-12* | 7 (0.3%, 1p) | **7 (0.3%, 1p)** | 2,741 | 68.2% | 12.1% |

---

## 2. Overall Class Split (Rolling 30d: Before v1 vs After v2)

| Class | Before v1 (payers / % cls) | After v2 (payers / % cls) | Before v1 (txs / % cls) | After v2 (txs / % cls) |
|---|---:|---:|---:|---:|
| **Operator test** | 0 (0.0%) | 1 (0.2%) | 0 (0.0%) | 10 (0.1%) |
| **Script** | 404 (72.8%) | 385 (71.0%) | 7,045 (89.1%) | 6,729 (87.3%) |
| **Agent** | 139 (25.1%) | 143 (26.4%) | 817 (10.3%) | 933 (12.1%) |
| **Human** | 12 (2.2%) | 13 (2.4%) | 43 (0.5%) | 39 (0.5%) |
| **Insufficient data** (% of all) | 681 (55.1% all) | 680 (55.6% all) | 966 (10.9% all) | 965 (11.1% all) |
| **Total** | 1,236 (555 cls) | 1,222 (542 cls) | 8,871 (7,905 cls) | 8,676 (7,711 cls) |

---

## 3. Top 13 Sellers (Before v1 vs After v2, with Returning Addresses)

| # | Seller | Payers | Txs | Moved to Operator test (txs / payers) | Script tx share (v1 -> v2) | Returning addresses (2+ UTC days) |
|---:|---|---:|---:|---:|---:|---:|
| 1 | `0x9c955c40` | 462 | 1,106 | 0 / 0 | 58.8% -> 57.6% | 271 (58.7%) |
| 2 | AX1 Console (Q Verdict) | 459 | 4,872 | 0 / 0 | 85.9% -> 82.9% | 309 (67.3%) |
| 3 | Clash of Coins | 256 | 381 | 0 / 0 | 30.4% -> 17.6% | 94 (36.7%) |
| 4 | `0xcc1984e7` | 22 | 24 | 0 / 0 | 0.0% -> 0.0% | 0 (0.0%) |
| 5 | `0x29a57013` | 18 | 166 | 0 / 0 | 96.9% -> 96.4% | 4 (22.2%) |
| 6 | Pocket Network Agent | 13 | 20 | 0 / 0 | 41.9% -> 30.0% | 0 (0.0%) |
| 7 | BlockRun | 11 | 64 | 0 / 0 | 75.8% -> 85.9% | 2 (18.2%) |
| 8 | api.loyalspark.online | 10 | 10 | 0 / 0 | 0.0% -> 0.0% | 0 (0.0%) |
| 9 | `0x47d3394c` | 9 | 15 | 0 / 0 | 37.5% -> 40.0% | 4 (44.4%) |
| 10 | `0xa9dd7cc9` | 7 | 205 | 0 / 0 | 99.5% -> 98.5% | 5 (71.4%) |
| 11 | StableEnrich | 6 | 34 | **8 / 1** | **67.7% -> 35.3%** | 3 (50.0%) |
| 12 | Exa | 5 | 84 | 0 / 0 | 97.4% -> 98.8% | 1 (20.0%) |
| 13 | web.cyberwarex.com | 5 | 7 | 0 / 0 | 0.0% -> 42.9% | 0 (0.0%) |

---

## 4. Hard Checks (T / L / C / G / P) — Bot UA (`CipherHouse-AuditBot/2.0`)

- **T (Typography)**: PASS — Strict 5-size scale (`12px, 13px, 15px, 22px, 28px`), `Instrument Sans`, `body 15px`, `h1 28px`, tabular-nums.
- **L (Layout)**: PASS — Zero horizontal overflow (`scrollWidth === innerWidth`) at 1440px and 390px on `/` and `/sellers`.
- **C (Color)**: PASS — Carbon-charcoal canvas (`#141413`), non-blue muted teal-grey `operator_test` (`#5B8E8A` fill / `#78ABA7` ink; WCAG AA 4.99:1 fill / AAA 7.18:1 ink; Vienot deuteranopia min `ΔE = 14.9` vs hatched charcoal, `22.5` vs human, `37.5` vs agent, `67.7` vs script).
- **G (Graphics)**: PASS — 20 SVGs on `/`, 14 SVGs on `/sellers`, muted teal-grey `operator_test` rendered cleanly across charts, badges, and seller bars.
- **P (Performance / Runtime)**: PASS — Zero console errors, zero page errors, zero `>= 400` requests.
