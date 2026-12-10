# Brief: x402 Seller Share Cards, One-Click Share Actions & Share Metrics

## Request
Make CipherHouse x402 seller pages and ranking rows easy to share (per-seller 1200x630 static OG cards + OG/Twitter tags, site-level ranking OG card, accessible "Copy link" and "Copy badge markdown" buttons with `?utm_source=share`, `share_click` and `utm_source=share` landing metrics, plus 390px polish-gate check across the three CipherHouse properties). Requested by coordinator (`task_2f16a413877f`), private preview on branch `preview-share`.

## Mode
Refine (extend existing CipherHouse x402 dashboard, seller ranking, static seller page generator, and Cloudflare Pages metrics worker).

## Audience and moment
Base x402 API sellers, protocol builders, and crypto/agent researchers inspecting a seller's payer mix on `/sellers` or `/seller/<payTo>/` who want to drop a proof link in X, Discord, Telegram, or a GitHub README without screenshotting or hand-editing markdown.

## One message
Share any x402 seller's actual classified payer split from our Base mainnet sample in one click, with a readable social card that states the exact window and sample size.

## Payoff and proof
- **Payoff**: One click copies a tagged seller URL (`?utm_source=share`) or live SVG badge markdown; pasting the URL unfurls a 1200x630 PNG card with that seller's real numbers.
- **Proof (from `public/data/sellers.json`, 2026-12-09)**: e.g., Rank #1 `AX1 Console (Q Verdict)` (`0x7284…299c`) has 1,465 classified payers (of 1,705 distinct) in our 1.17% Base block sample (`Nov 10 – Dec 9, 2026`): 45.1% operator test, 34.4% script, 20.3% agent, 0.1% human. Zero invented numbers, explicit "in our sample" framing.

## Surface and format
- **OG Cards**: 1200×630 PNG, plain typography, existing dark carbon palette (`#141413` bg, `#1B1A18` surface, `#EDEAE2` ink, `#A39E93` muted, class colors `#B2C0CC` human / `#89A35B` agent / `#E0963E` script / `#78ABA7` operator test). No gradients, glow, or emoji. Generated deterministically by `src/seller_pages.py` during daily refresh.
- **Web UI**: `/sellers` ranking table and `/seller/<payTo>/` pages at 1440px and 390px, English, intensity 2/5 (editorial utility / data ledger).

## Mandatories and bans
- Reuse existing `public/styles.css` tokens; no new palette.
- Every seller page change must be produced by `src/seller_pages.py` (never hand-edited HTML) so `daily-refresh.yml` preserves it.
- Do NOT add `cache: pip` to `.github/workflows/daily-refresh.yml`.
- No AI-use disclosure line anywhere; no claims beyond the sample (always say "in our sample").
- Table checks TB1–TB5 (tabular-nums, `<th scope="col">`/`scope="row"`, 390px sticky first column inside `overflow-x: auto`, hairline rules, accessible address copy).
- Preview-only deploy (`--branch preview-share`); never write to production KV from preview hosts; never merge to `main`.

## References
- `src/seller_pages.py` (existing static seller page and SVG badge generator)
- `public/sellers/index.html` and `public/sellers.js` (ranking table)
- `public/styles.css` (existing CipherHouse dark carbon tokens)
- `functions/_middleware.js`, `functions/api/metrics.js`, `functions/api/ranking-click.js` (bot-filtered KV metrics)

## Success check
- `share_clicks_link_human`, `share_clicks_badge_human`, `share_clicks_human`, and `share_landings_human` readable at `/api/metrics` (zero writes on preview host).
- Preview URL returns HTTP 200 with per-seller `og:image`, `og:title`, `og:description`, `twitter:card=summary_large_image`, and both copy buttons; fetching `/seller/<payTo>/og.png` returns HTTP 200 with `image/png`.
- All Python and Node unit tests pass; 1440px and 390px screenshots pass anti-slop gate (G1–G12) and TB1–TB5.

## Assumptions
- Per-seller OG cards live at `public/seller/<payTo>/og.png` (already covered by `git add ... public/seller` in `daily-refresh.yml`), and the ranking OG card lives at `public/sellers/og.png` (added to `git add` in `daily-refresh.yml`).
- Badge markdown links use `?ref=badge&utm_source=share` so existing `badge_clicks_*` tracking and tests remain compatible while also counting `share_landings_*`.
- Classified payer split percentages on cards use `classified_payers` as the denominator (human + agent + script + operator_test = 100%); when `classified_payers == 0`, the card honestly states `0 classified payers in our sample`.

---

# Addendum: Top Payer Share Metric (`preview-top-payer`, 2026-12-10)

## Request
Add `top_payer_share` (and `top_payer`, `top_payer_settlements` in `sellers.json`) to `/sellers/` and the home page (`/`) Top sellers table, with a distribution report in `docs/reports/top-payer-share.md` and a one-sentence method note. Private preview only on branch `preview-top-payer`.

## One message & proof
Show how much of each seller's 30-day settlement volume in our Base mainnet sample comes from its single largest payer address, with a direct BaseScan link and one-click copy, while stating clearly that one operator can control many addresses (so this is a lower bound on concentration).

## Surface & constraints
- **Surfaces**: `/sellers/` leaderboard table (`Top payer share` column) and `/` Top sellers overview table (`Top payer share` column), reusing existing `public/styles.css` dark carbon tokens (`--bg`, `--ink`, `--ink-muted`, `--hairline`).
- **Hard checks**: TB1–TB5 (tabular-nums right-aligned, `<th scope="col">` / `<th scope="row">`, 390px sticky first column inside `overflow-x: auto`, hairline rules + desktop hover, short address `0x1234…abcd` with accessible copy button) and design gate G1–G16 at 1440px and 390px.
- **No invented cut-off**: Flag threshold (if any) is derived from the observed distribution in `docs/reports/top-payer-share.md`, never hardcoded without evidence.

---

# Addendum: Single-PayTo Seller Lookup (`preview-lookup`, 2026-12-10)

## Request
Build a read-only single-payTo lookup page (`/lookup/`) where any Base x402 seller can paste a `payTo` address and inspect who pays it across its recent onchain history (scanning that one address directly rather than the 1.17% block sample), with full classifier parity (`script` / `agent` / `human` / `operator_test` / `insufficient_data`), top-payer share, and bot-filtered lookup metrics. Private preview on branch `preview-lookup`.

## Data Source Investigation ($0 Cost & ToS-Clean)
Tested candidate free data sources on 2026-12-10:
1. **Blockscout (`base.blockscout.com/api/v2/addresses/{addr}/token-transfers`)**: Returns HTTP `403` with `cf-mitigated: challenge` (Cloudflare managed challenge) to automated/cross-origin `fetch()` clients without interactive browser `cf_clearance` cookies, so neither a Cloudflare Pages Function nor a cross-origin browser `fetch()` from `pages.dev` can rely on it.
2. **Routescan (`api.routescan.io/v2/network/mainnet/evm/8453/etherscan/api`)**: Returns `status: "0", message: "chain not supported"` on the free keyless endpoint.
3. **Public Base RPCs (`mainnet.base.org`, `base.drpc.org`, `1rpc.io/base`)**: `eth_getLogs` is restricted to 50–100 blocks or hits immediate `request limit reached`.
4. **`https://base-rpc.publicnode.com` (Selected)**:
   - Keyless, $0 cost, `Access-Control-Allow-Origin: *` (works directly in the browser).
   - Supports `eth_getLogs` up to **50,000 blocks per call** and returns `blockTimestamp` directly on each log (no `eth_getBlockByNumber` needed).
   - Supports JSON-RPC batching (e.g. 5 × 50,000-block `eth_getLogs` = 250,000 blocks/request; 50–100 `eth_getTransactionByHash` / `eth_getCode` / `eth_getTransactionCount` calls per request).

## Architecture, Bounds & Cost Reasoning
- **Client-side execution in the browser**: Avoids Cloudflare Pages Free Plan limits (CPU time, 50 subrequests/request) and keeps server cost at **$0**.
- **Caching**: 6-hour per-address `sessionStorage` cache in the browser so repeat views or reloads do not re-hit RPC.
- **Scan & settlement caps**:
  - Scans backwards from `latest` block up to **30 days** (`12,960,000` blocks at 0.2s/block) using an adaptive chunk strategy (1 × 50k block probe first, then 5 × 50k batched chunks).
  - Hard cap of **5,000 latest settlements** (and 5,000 latest USDC transfers on mega-sellers) with a clear `"Showing the latest N settlements"` note when hit.
- **Settlement verification**: Matches `src/log_parser.py` (facilitator `tx.from`/`tx.to` in `data/facilitators.json` + direct EIP-3009 calldata or proxy `AuthorizationUsed` event in the tx receipt).
- **Bounded operator-test funding trace**: Traces direct `payTo -> payer`, shared funder `F -> payTo` & `F -> payer`, and `payTo -> F -> payer` within the scanned window, excluding `>50,000`-nonce CEX/router funders and `>500`-recipient distributor `payTo`s.

## Surface & Checks
- **Surfaces**: `/lookup/` (`public/lookup/index.html`, `public/lookup/lookup.js`, `public/lookup/classifier.js`), minimal nav link in `public/index.html` and `public/sellers/index.html`, and `lookup_human` / `lookup_bot` in `/api/metrics` + `/api/lookup-event`.
- **Hard checks**: TB1–TB5, design gate G1–G16 at 1440px and 390px, Python-to-JS classifier parity test, and real-address verification (`0x7284d41b5b852f2bd4c99bdf95043d84452d299c` + 2 small non-top-25 sellers).
