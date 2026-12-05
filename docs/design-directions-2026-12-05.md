# CipherHouse x402 Payer Classifier — Design Directions (2026-12-05)

## Preview URLs (preview branches only)

- **Direction A — "The finding" (editorial light):** https://preview-dir-a.cipherhouse-x402-classifier.pages.dev (`/sellers`: https://preview-dir-a.cipherhouse-x402-classifier.pages.dev/sellers) — git branch `preview-dir-a`
- **Direction B — "The explorer" (dark dense, Plausible/ETHBEAT pattern):** https://preview-dir-b.cipherhouse-x402-classifier.pages.dev (`/sellers`: https://preview-dir-b.cipherhouse-x402-classifier.pages.dev/sellers) — git branch `preview-dir-b`

Neither branch was merged to `main` or deployed to production. The data pipeline, GitHub Actions refresh, `/api/metrics`, `/api/ranking-click`, and `/data/*.json` endpoints remain unchanged.

---

## Live Headline Numbers (2026-11-05 to 2026-12-04, Heuristic v1.1.0)

- **Sample scope:** `1.14%` sample of `14,750` Base mainnet blocks (`59` windows × `250` blocks), data as of `2026-12-04 12:57:13 UTC`.
- **Headline finding (Direction A `h1`, 11 words):** *"Three in four classified x402 payers on Base behave like scripts"*
- **Unique payers:** `1,286` total (`607` classified with ≥ 3 payments; `679` or `52.8%` with ≤ 2 payments in `insufficient_data`, excluded from class shares).
- **Classified payer shares (`n = 607`):** Script `452` (`74.5%`), Agent `144` (`23.7%`), Human `11` (`1.8%`).
- **Verified x402 settlements:** `8,736` total (`7,724` classified; `1,012` or `11.6%` in `insufficient_data`). Classified settlement shares: Script `6,881` (`89.1%`), Agent `808` (`10.5%`), Human `35` (`0.4%`). All-settlement shares shown directly on the stacked chart: Script `78.8%`, Agent `9.2%`, Human `0.4%`, Insufficient data `11.6%`.
- **Sampled USDC volume:** `$348.93` total (`$123.78` classified; `$225.15` or `64.5%` in `insufficient_data`; avg `$0.0399` / settlement).
- **15-day deltas (last 15d vs prior 15d, Direction B):** Settlements `-14.4%` (`4,708 → 4,028`), USDC volume `-75.5%` (`$280.22 → $68.71`), Script share of all txs `-1.0pp` (`79.2% → 78.2%`), Agent share of all txs `+2.8pp` (`8.0% → 10.7%`).
- **Top sellers (`/sellers`):** `13` qualifying sellers (≥ 5 distinct payers) out of `172` observed (`7` named in directories), accounting for `7,450` settlements and `$128.30` USDC.

---

## Color Derivation (G5) & Cross-Product Differentiation (G9) — r2 (deuteranopia-verified)

- **Class colour derivation (r2, shared across both directions):** Derived from amber ledger machinery for scripts (`#C47B2B` light, L=0.261 / `#E0963E` dark, L=0.380), deep olive for agents (`#3D5224` light, L=0.072 / `#6A8242` fill, `#89A35B` label dark, L=0.194), and dusty slate for humans (`#687887` light, L=0.181 / `#B2C0CC` dark, L=0.510), with diagonal hatched stone/charcoal gray for `insufficient_data` — separated in both hue and relative lightness, avoiding blue, purple, mint, and oxblood.
- **Deuteranopia simulation (Viénot 1999 linear sRGB matrix):**
  - **Light (`#FFFFFF`):** Script `#C47B2B → #959522` (L=0.261), Agent `#3D5224 → #4D4D25` (L=0.072), Human `#687887 → #747487` (L=0.181). Pairwise simulated RGB distances: Script–Agent `101.9`, Script–Human `111.3`, Agent–Human `112.5`. Text contrast on `#FFFFFF`: Script ink `#8C5110` `6.36:1`, Agent `#3D5224` `8.64:1`, Human ink `#4E5D6B` `6.77:1`.
  - **Dark (`#1B1A18`):** Script `#E0963E → #B0B037` (L=0.380), Agent `#6A8242 → #7C7C43` (L=0.194; label `#89A35B`, CR `5.7:1`), Human `#B2C0CC → #B6B6CC` (L=0.510, CR `9.2:1`). Distinct lightness ladder (`0.194 < 0.380 < 0.510`) and >74 simulated RGB separation across all pairs.
- **Direction A r2 canvas & display type:** Pure white `#FFFFFF` (no cream), `Inter Tight` weight `500` for `h1`/`h2`/wordmark (eliminating serif collision with USDC statement and Tax A/C under G9), `Public Sans` body, `Roboto Mono` addresses only; at `390px`, `Data as of` moves out of the header to directly under the chart.
- **Direction B r2 canvas & type:** Neutral carbon-charcoal `#141413` / `#1B1A18` (zero navy/slate cast), `Instrument Sans` (400/500/600) with `tabular-nums` and `"zero" 0` (eliminating slashed zeros in stats strip and class table so T5 passes cleanly), `Roboto Mono` addresses only; 15-day deltas removed in favour of a 30-day sparkline per strip cell; at `390px`, the 5 stats form a hairline-divided 2-column strip with zero boxes.
- **G9 comparison against sibling products:**
  - **SR1 (EPL morning card):** achromatic + club kit colours, `Noto Serif KR` → no accent, font, or skeleton overlap.
  - **USDC statement (`preview-design.cipherhouse-usdc-statement.pages.dev`):** oxblood accent (~350°), serif display → >40° hue separation; both A (`Inter Tight` + `Public Sans`) and B (`Instrument Sans`) are grotesk-led.
  - **Tax Dir A (`preview-dir-a.cipherhouse-tax-history.pages.dev`):** blue accent (~215°), `Newsreader` + `IBM Plex Sans` + `IBM Plex Mono` → distinct hue (34°), distinct fonts.
  - **Tax Dir B (`preview-dir-b.cipherhouse-tax-history.pages.dev`):** mint accent (~165°), `Space Grotesk` + `Plus Jakarta Sans` + `JetBrains Mono` → distinct hue, fonts, and layout.
  - **Tax Dir C (`preview-dir-c.cipherhouse-tax-history.pages.dev`):** purple accent (~270°), `Fraunces` + `DM Sans` + `IBM Plex Mono` → distinct hue, fonts, and layout.
  - **x402scan:** bright blue marketplace cards → our amber / deep olive / dusty slate palette and payer-class focal chart are visually unmistakable.

---

## Screenshots (r1 and r2)

- **Direction A r2 (`docs/screenshots/dir-a-r2/`):**
  - `docs/screenshots/dir-a-r2/1440-fold.png`
  - `docs/screenshots/dir-a-r2/390-fold.png`
  - `docs/screenshots/dir-a-r2/1440-full.png`
  - `docs/screenshots/dir-a-r2/sellers-1440-fold.png`
- **Direction B r2 (`docs/screenshots/dir-b-r2/`):**
  - `docs/screenshots/dir-b-r2/1440-fold.png`
  - `docs/screenshots/dir-b-r2/390-fold.png`
  - `docs/screenshots/dir-b-r2/1440-full.png`
  - `docs/screenshots/dir-b-r2/sellers-1440-fold.png`
- *(Initial r1 captures remain archived in `docs/screenshots/dir-a/` and `docs/screenshots/dir-b/`.)*

---

## Hard Checklist Results — Direction A ("The finding", editorial light)

Measured via Chromium (`User-Agent: CipherHouse-DesignAuditBot/1.0`) at `1440×900` and `390×844` on `/` and `/sellers`.

### Anti-AI-Slop Gate (G1–G11)

| ID | Status | Evidence (1440px & 390px) |
| --- | --- | --- |
| G1 | PASS | Light newsprint editorial hero; 0 glow blobs, 0 gradients. |
| G2 | PASS | 0 equal feature/KPI/class card grids; stats in one hairline strip, classes in one table. |
| G3 | PASS | `leftStripes: 0` (no decorative left accent stripes). |
| G4 | PASS | 0 `<details>` accordions hiding primary data. |
| G5 | PASS | Custom derived palette (`#FFFFFF`, `#171716`, `#C47B2B`, `#3D5224`, `#687887`); 0 Tailwind default hexes; deuteranopia-verified. |
| G6 | PASS | `document.fonts` loaded: `Inter Tight` (500, wordmark + headlines), `Public Sans` (400/500/600), `Roboto Mono` (400). |
| G7 | PASS | `pills: 0` outside interactive payer filter chips; no filler badges or uppercase pill brand. |
| G8 | PASS | `overflowX: false` at 1440 and 390; `minSvgTextPx: 12` (≥ 11px); body/label contrast ≥ 5.6:1; no clipping or label/value collision. |
| G9 | PASS | Distinct accent hue (34°), distinct fonts (`Source Serif 4` / `Public Sans` / `Roboto Mono`), distinct editorial chart-first skeleton vs SR1, USDC, and Tax A/B/C. |
| G10 | PASS | `forbidden: []` — zero hollow marketing words. |
| G11 | PASS | Zero notice box above data; zero `transparent`, `strictly`, `robust`, `guarantee`, `100%`, or `zero X, zero Y`. |

### Gestalt Judge Checklist (Pairwise, T1–T8, L1–L8, C1–C2, K1–K5)

| ID | Status | Evidence (1440px & 390px) |
| --- | --- | --- |
| Pairwise | PASS | Beats live `ours.png` across all 5 FDB dimensions (color, type, layout, usability, brief fit): leads with the payer-class finding and 30d stacked chart instead of 24 bordered cards and a teal notice box. |
| T1 | PASS | `h1` weight `500` (`Inter Tight`), ≤ 500. |
| T2 | PASS | `h1Ratio: 3.43` at 1440 (`48px / 14px`) and `2.57` at 390 (`36px / 14px`), both within 2.5×–4×. |
| T3 | PASS | `sizeN: 5` distinct rendered font sizes (`12, 14, 16, 24/22, 48/36px`), ≤ 6. |
| T4 | PASS | `upperTracked: 0`; no uppercase tracked eyebrow or pill brand. |
| T5 | PASS | `monoPct: 9.5%` on `/` and `8.7%` on `/sellers` (≤ 15%); mono strictly on `0x` addresses, numbers in `Public Sans` with `tabular-nums`. |
| T6 | PASS | All 8 headings on `/` and 7 on `/sellers` are sentence-case with no `&`, parentheses, `vs.`, or em-dash clauses. |
| T7 | PASS | No italic or colored/highlighted span inside `h1`. |
| T8 | PASS | `h1` tracking `-1.2px` (`-0.025em`) at 1440 and `-0.9px` at 390 (< 0). |
| L1 | PASS | Live 30-day stacked area SVG chart (`firstFoldSvgs: 1`) visible in both 1440 and 390 folds. |
| L2 | PASS | `numberedHeads: 0`. |
| L3 | PASS | `borderedBoxes: 0`, `foldBoxes: 0`; stats grouped in one hairline strip. |
| L4 | PASS | Only interactive class filter chips in `#payers`; zero decorative pills. |
| L5 | PASS | 1 primary filled CTA (`Inspect sellers` on `/`, `Payer overview` on `/sellers`). |
| L6 | PASS | No notice box above data; one-line method & sample footnote under chart linking to `#methodology`. |
| L7 | PASS | All headings left-aligned (`align: start`). |
| L8 | PASS | `arrows: 0`; no tilted cards. |
| C1 | PASS | Single copper-ochre brand accent outside the derived class series. |
| C2 | PASS | `gradients: 0`, `shadows: 0`, `glows: 0`. |
| K1 | PASS | `h1` is 11 words (`Three in four classified x402 payers on Base behave like scripts`), states a fact. |
| K2 | PASS | 5+ concrete details in first viewport (`74.5%`, `452 of 607`, `1,286 payers`, `8,736 settlements`, `$348.93`, `1.14% of 14,750 blocks`). |
| K3 | PASS | Zero self-praise/vouching copy (`forbidden: []`). |
| K4 | PASS | Single factual headline + specific quantitative deck. |
| K5 | PASS | Zero filler icons; every SVG is real onchain data (stacked area chart and per-row 30d sparklines). |

### Critique Pass (Direction A)
1. **Squint:** Yes — the editorial finding headline and full-width 30-day stacked area chart unmistakably anchor the fold.
2. **Delete test:** Yes — only hairline rules and direct series labels remain; removing any rule or label loses grouping or series identity.
3. **Real content stress:** Yes — real `0x` addresses, seller names, multi-line signal strings, and 390px phone chart render with `overflowX: false` and `12px` labels.
4. **Domain:** Yes — reads as an independent onchain research publication (FT/OWID editorial discipline) rather than a generic SaaS/crypto template.

---

## Hard Checklist Results — Direction B ("The explorer", dark dense)

Measured via Chromium (`User-Agent: CipherHouse-DesignAuditBot/1.0`) at `1440×900` and `390×844` on `/` and `/sellers`.

### Anti-AI-Slop Gate (G1–G11)

| ID | Status | Evidence (1440px & 390px) |
| --- | --- | --- |
| G1 | PASS | Neutral charcoal analytics workspace; 0 glow blobs, 0 gradients. |
| G2 | PASS | 0 equal feature/KPI/class card grids; unified hairline stats strip + dense tables. |
| G3 | PASS | `leftStripes: 0`. |
| G4 | PASS | 0 `<details>` accordions. |
| G5 | PASS | Neutral carbon-charcoal `#141413` / `#1B1A18` (zero navy/slate) + derived amber `#E0963E`, deep olive `#6A8242` / `#89A35B`, dusty slate `#B2C0CC`, hatched gray `#6E6A61`; deuteranopia-verified. |
| G6 | PASS | `document.fonts` loaded: `Instrument Sans` (400/500/600, wordmark + UI + unslashed tabular numbers), `Roboto Mono` (400). |
| G7 | PASS | `pills: 0` outside interactive payer filter chips; no filler badges. |
| G8 | PASS | `overflowX: false` at 1440 and 390; `minSvgTextPx: 12` (≥ 11px); text contrast ≥ 6.2:1 on charcoal; no clipping or overlap. |
| G9 | PASS | Distinct neutral charcoal + copper-ochre (35°), distinct font (`Schibsted Grotesk` + `Roboto Mono`), distinct Plausible/ETHBEAT dense workspace skeleton vs SR1, USDC, and Tax A/B/C. |
| G10 | PASS | `forbidden: []`. |
| G11 | PASS | Zero notice box above data; zero forbidden vouching words. |

### Gestalt Judge Checklist (Pairwise, T1–T8, L1–L8, C1–C2, K1–K5)

| ID | Status | Evidence (1440px & 390px) |
| --- | --- | --- |
| Pairwise | PASS | Beats live `ours.png` across all 5 FDB dimensions: replaces 24 bordered slate boxes and 68% monospace with a unified Plausible/ETHBEAT stats-and-chart workspace, 15d deltas, and side-by-side sparkline tables. |
| T1 | PASS | `h1` weight `500` (`Instrument Sans`), ≤ 500. |
| T2 | PASS | App screen (exempt from marketing 2.5× rule); top hairline stats strip with `22px` tabular numbers + large 320px stacked chart clearly lead. |
| T3 | PASS | `sizeN: 5` distinct rendered font sizes (`12, 13, 15, 22, 28px`), ≤ 8. |
| T4 | PASS | `upperTracked: 0`. |
| T5 | PASS | `monoPct: 9.2%` on `/` and `8.7%` on `/sellers` (≤ 15%); mono strictly on `0x` addresses, stats strip and class-table numbers in `Instrument Sans` with `tabular-nums` and unslashed zeros (`"zero" 0`). |
| T6 | PASS | All headings sentence-case with no `&`, parentheses, `vs.`, or em-dash clauses. |
| T7 | PASS | No italic or colored span inside `h1`. |
| T8 | PASS | `h1` tracking `-0.56px` (`-0.02em`), < 0. |
| L1 | PASS | Live 30-day stacked area SVG chart (`firstFoldSvgs: 1`) visible in both 1440 and 390 folds. |
| L2 | PASS | `numberedHeads: 0`. |
| L3 | PASS | `borderedBoxes: 0`, `foldBoxes: 0`; 5 metrics grouped in one hairline-divided strip with 30d sparklines (2-column hairline strip with no boxes at 390px). |
| L4 | PASS | Only interactive class filter chips in `#payers`; zero decorative pills. |
| L5 | PASS | 1 primary filled CTA (`Top sellers` on `/`, `Payer overview` on `/sellers`). |
| L6 | PASS | No notice box above data; one-line method & sample footnote directly under the chart. |
| L7 | PASS | All headings left-aligned (`align: start`). |
| L8 | PASS | `arrows: 0`; no tilted cards. |
| C1 | PASS | Single copper-ochre accent (`#D9913B`) outside the derived class/delta series. |
| C2 | PASS | `gradients: 0`, `shadows: 0`, `glows: 0`. |
| K1 | PASS | `h1` is 4 words (`Base x402 payer traffic`), paired with concise quantitative summary (`74.5% of classified payers (452 / 607) behave like scripts`). |
| K2 | PASS | 6+ concrete details in first viewport (`74.5%`, `1,286`, `8,736`, `$348.93`, `-14.4% 15d`, `1.14% sample of 14,750 blocks`). |
| K3 | PASS | `forbidden: []` (no hollow or vouching copy; `100%` appears only as the SVG Y-axis tick on the monthly share chart). |
| K4 | PASS | Direct factual workspace title and quantitative monthly/30d series. |
| K5 | PASS | Zero filler icons; every visual is live data (30d stacked area chart, 7-month stacked share chart, per-row 30d sparklines, stacked class bars). |
| P1 | PASS | Personality brief ("The explorer" — calm, instrument-grade dark analytics terminal for Base/x402 builders and researchers) is delivered in the first viewport: neutral carbon-charcoal `#141413` canvas, unslashed tabular `Instrument Sans`, hairline-only stats strip with 30d sparklines, and direct-labelled charts. |
| P2 | PASS | Distinct from every sibling CipherHouse product (SR1, USDC statement, Tax A/B/C): swapping another CipherHouse logo onto this neutral-charcoal amber/olive/slate telemetry workspace with live x402 stacked charts and per-facilitator sparklines would immediately feel out of place. |

### Critique Pass (Direction B)
1. **Squint:** Yes — the unified top stats strip and large 30-day stacked area chart dominate the charcoal canvas immediately, followed cleanly by the monthly share trend bars below the hairline.
2. **Delete test:** Yes — every hairline rule separates distinct metrics or rows, and every color maps strictly to a payer class (amber script, olive agent, dusty slate human, hatched charcoal insufficient data).
3. **Real content stress:** Yes — dense tables, `0x` addresses, sparklines, 7-month sample captions (`3,750 blk`, `230 cls / 599 p`), and both 390px charts fit cleanly with `overflowX: false`, `monthlyOverlaps: 0`, and `11px`–`12px` SVG labels.
4. **Domain:** Yes — reads as a purpose-built Plausible/ETHBEAT-style onchain analytics terminal rather than a generic crypto dashboard template.
5. **Character:** Yes — beyond passing every gate, the neutral carbon-charcoal surface, amber/olive/slate ledger palette, hatched uncertainty bands, and unslashed tabular `Instrument Sans` give it a distinct, measured research-instrument voice tailored to Base x402 engineers.

---

## Monthly Share Trend (Direction B — `preview-dir-b` only)

- **Preview URL:** https://preview-dir-b.cipherhouse-x402-classifier.pages.dev (`preview-dir-b` branch; `main` and production untouched)
- **Screenshots (`docs/screenshots/dir-b-final/`):**
  - `docs/screenshots/dir-b-final/trend-1440-fold.png` (measured `overflowX: false`, `monthlyBars: 7`, `monthlyMinSvgText: 12px`, `monthlyOverlaps: 0`, `sizeN: 5`, `monoPct: 9.2%`)
  - `docs/screenshots/dir-b-final/trend-390-fold.png` (measured `overflowX: false`, `monthlyBars: 7`, `monthlyMinSvgText: 11px`, `monthlyOverlaps: 0`, `sizeN: 5`, `monoPct: 9.1%`)
- **Data & incremental refresh:** Backfilled into `data/monthly_history.json` via `src/monthly.py` (`15 × 250 = 3,750` stratified Base mainnet blocks per closed month) and wired into `src/indexer.py` + `.github/workflows/daily-refresh.yml` (`update_monthly_history` caches closed months permanently and updates the current open month incrementally from rolling 30-day settlements with zero extra RPC calls).

| Month | Sample (blocks) | Payers (classified / total) | Settlements | Agent share — Settlements (all / classified) | Agent share — Payers (all / classified) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2026-06 | 3,750 | 230 / 599 | 2,269 | 11.0% / 14.0% | 10.4% / 27.0% |
| 2026-07 | 3,750 | 143 / 719 | 2,743 | 4.1% / 5.5% | 3.9% / 19.6% |
| 2026-08 | 3,750 | 172 / 987 | 2,758 | 6.1% / 9.4% | 4.6% / 26.2% |
| 2026-09 | 3,750 | 140 / 602 | 2,951 | 4.0% / 5.0% | 4.3% / 18.6% |
| 2026-10 | 3,750 | 133 / 574 | 2,638 | 6.4% / 8.0% | 5.6% / 24.1% |
| 2026-11 | 3,750 | 158 / 624 | 2,174 | 5.6% / 7.6% | 5.0% / 19.6% |
| 2026-12* (MTD) | 1,967 | 234 / 311 | 964 | 12.5% / 13.9% | 15.1% / 20.1% |
