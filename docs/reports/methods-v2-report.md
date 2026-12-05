# Method v2 Preview Report (`preview-methods`)

- **Preview URL (private branch only)**: https://preview-methods.cipherhouse-x402-classifier.pages.dev (deployment: https://89564f49.cipherhouse-x402-classifier.pages.dev)
- **Branch**: `preview-methods` (branched from `origin/main`; `main` untouched and not pushed)
- **Method version**: `Method v2, Dec 2026: adds operator-test bucket, dependent-call proxy, and timing/amount/payTo variance` (`HEURISTIC_VERSION = "2.0.0"`)
- **Operator-test funding scope**: Qualifying sellers with >= 5 distinct payers (13 sellers, 1,029 payers checked in rolling 30d; cached incrementally in `.cache/funder_cache.json` and timeboxed per run for free-tier GitHub Actions).
- **Tests**: 30/30 Python unit tests + 4/4 Node tests passing.
- **Screenshots (1440 & 390 fold, bot UA)**:
  - `docs/screenshots/methods-v2/home-1440.png`
  - `docs/screenshots/methods-v2/home-390.png`
  - `docs/screenshots/methods-v2/sellers-1440.png`
  - `docs/screenshots/methods-v2/sellers-390.png`

## Overall Class Split (Rolling 30d: Before v1 vs After v2)

| Class | Before v1 (payers / % cls) | After v2 (payers / % cls) | Before v1 (txs / % cls) | After v2 (txs / % cls) |
|---|---:|---:|---:|---:|
| **Operator test** | 0 (0.0%) | 1 (0.2%) | 0 (0.0%) | 10 (0.1%) |
| **Script** | 404 (72.8%) | 385 (71.0%) | 7,045 (89.1%) | 6,729 (87.3%) |
| **Agent** | 139 (25.1%) | 143 (26.4%) | 817 (10.3%) | 933 (12.1%) |
| **Human** | 12 (2.2%) | 13 (2.4%) | 43 (0.5%) | 39 (0.5%) |
| **Insufficient data** (% of all) | 681 (55.1% all) | 680 (55.6% all) | 966 (10.9% all) | 965 (11.1% all) |
| **Total** | 1,236 (555 cls) | 1,222 (542 cls) | 8,871 (7,905 cls) | 8,676 (7,711 cls) |

*Note: v1 baseline was snapshotted at `2026-12-05 13:09 UTC` (1,236 payers / 8,871 txs) and v2 at `2026-12-05 18:15 UTC` (1,222 payers / 8,676 txs). Dependent-call proxy fired on 2 payers; timing/amount/payTo variance + operator-test moved script share down -1.8pp (payers and txs) and raised agent share +1.3pp payers / +1.8pp txs.*

## Monthly Trend (All 7 Months Re-classified Under Method v2)

| Month | Total txs | Operator test | Script | Agent | Human | Insufficient |
|---|---:|---:|---:|---:|---:|---:|
| 2026-06 | 3,310 | 1,726 (52.1%) | 28.3% | 5.5% | 1.1% | 13.0% |
| 2026-07 | 2,394 | 7 (0.3%) | 61.5% | 5.1% | 2.3% | 30.8% |
| 2026-08 | 3,869 | 1,207 (31.2%) | 27.2% | 7.2% | 0.5% | 33.9% |
| 2026-09 | 2,849 | 10 (0.4%) | 70.7% | 7.5% | 3.5% | 18.0% |
| 2026-10 | 1,679 | 42 (2.5%) | 53.8% | 9.7% | 1.2% | 32.8% |
| 2026-11 | 2,414 | 5 (0.2%) | 60.4% | 11.4% | 2.8% | 25.2% |
| 2026-12* | 2,741 | 7 (0.3%) | 68.2% | 12.1% | 0.1% | 19.4% |

## Top 13 Sellers (Before v1 vs After v2)

| # | Seller | Payers | Txs | Moved to Operator test (txs / payers) | Script tx share (v1 -> v2) | Returning payers (2+ UTC days) |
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

## Hard Checks (T / L / C / G / P) — Bot UA (`CipherHouse-AuditBot/2.0`)

- **T (Typography)**: PASS — Strict 5-size scale (`12px, 13px, 15px, 22px, 28px`), `Instrument Sans`, `body 15px`, `h1 28px`, tabular-nums on all numeric columns.
- **L (Layout)**: PASS — Zero horizontal overflow (`scrollWidth === innerWidth`) at 1440px and 390px on `/` and `/sellers`.
- **C (Color)**: PASS — Carbon-charcoal canvas (`#141413`), new steel-blue `operator_test` (`#5B8EC9` fill / `#7AA8DC` ink, WCAG AA 5.41:1 / 6.7:1, deuteranopia CIELAB min ΔE = 37.9 vs all existing classes).
- **G (Graphics)**: PASS — 20 SVGs on `/`, 14 SVGs on `/sellers`, `operator_test` segments rendered cleanly in daily, monthly (June 52.1%, Aug 31.2%), class summary, and seller bars.
- **P (Performance / Runtime)**: PASS — Zero console errors, zero page errors, zero >=400 requests; preview `_middleware.js` serves bundled v2 JSON without overwriting with `main`'s v1 JSON.
