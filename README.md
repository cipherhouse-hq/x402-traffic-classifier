# CipherHouse x402 Traffic Classifier (Base Mainnet)

Public onchain analytics and open-source indexer classifying Base mainnet x402 USDC payers into `human`, `agent`, and `script` cohorts from strictly public data — [Open live dashboard](https://cipherhouse-x402-classifier.pages.dev/).

- **Live Dashboard:** [cipherhouse-x402-classifier.pages.dev](https://cipherhouse-x402-classifier.pages.dev/)
- **CipherHouse Hub:** [cipherhouse-hq.github.io](https://cipherhouse-hq.github.io/)
- **Summary JSON:** [dashboard.json](https://cipherhouse-x402-classifier.pages.dev/data/dashboard.json)
- **Full Classified Payer Dataset:** [payers.json](https://cipherhouse-x402-classifier.pages.dev/data/payers.json)
- **Bot-Filtered Traffic Metrics:** [/api/metrics](https://cipherhouse-x402-classifier.pages.dev/api/metrics)

![x402 Base Payer Classifier overview](.github/screenshots/dashboard-overview.png)

![Cohort breakdown and 30-day daily trend](.github/screenshots/cohort-daily-trend.png)

## Automated Daily Refresh

Datasets in `public/data/` are refreshed daily at **19:17 UTC (04:17 KST)** via GitHub Actions ([`.github/workflows/daily-refresh.yml`](.github/workflows/daily-refresh.yml)) using free public Base JSON-RPC endpoints and incremental block-window caching. The live Cloudflare Pages dashboard reads the latest committed JSON directly from this repository.

## Data & Facilitator Attribution

1. **Protocol Target:** Base Mainnet (`eip155:8453`) USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) EIP-3009 `transferWithAuthorization` / `receiveWithAuthorization` settlements (`AuthorizationUsed(address,bytes32)`). From method 2.1.0 (18 Dec 2026) also x402 `upto` settlements through the Permit2 upto proxy `0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002` (`Settled()` / `SettledWithPermit()`; payer, payTo and amount from the USDC `Transfer` just before it). x402 v2 exact-Permit2 is not counted.
2. **Facilitator Registry (`data/facilitators.json`):** Sourced reproducibly from the open-source [`Merit-Systems/x402scan`](https://github.com/Merit-Systems/x402scan) facilitator registry (`packages/external/facilitators/src/facilitators/*.ts`), covering 31 x402 facilitators (Coinbase CDP, PayAI, FluxA, Ultravioleta DAO, thirdweb, Dexter, Daydreams, x402.rs, and others — 129 relayer addresses total).
3. **Rolling 30-Day Stratified Indexer (`src/indexer.py`):** Queries keyless public Base RPC endpoints (`https://base-rpc.publicnode.com`, `https://mainnet.base.org`, `https://base.drpc.org`, `https://1rpc.io/base`) with retry/backoff across deterministic block-grid daily windows rotating through UTC hours, decodes direct EIP-3009 calldata (with receipt `Transfer` fallback for proxy/batch relayers), and enriches every unique payer via `eth_getCode` and `eth_getTransactionCount`.

## Heuristic Classification (`src/classifier.py`)

> **Important:** Labels (`human`, `agent`, `script`) are transparent behavioral heuristics — **never** real-world identities. Payers with **≤ 2 sampled payments** are labeled `insufficient_data` and excluded from `human / agent / script` share calculations.

Six public onchain signals are combined additively with sample-size-damped confidence calibration (35%–95%):

1. **Wallet bytecode (`eth_getCode`):** EOA vs EIP-7702 delegated EOA (`0xef0100...`) vs Smart Contract Wallet.
2. **Non-x402 Base activity (`eth_getTransactionCount`):** Because x402 facilitators sponsor gas for EIP-3009 settlements, x402 payments do not increment the payer's Base nonce — making nonce a clean proxy for general-purpose human activity vs dedicated x402 agent/script wallets.
3. **Inter-payment cadence & regularity:** Coefficient of variation (CV) and median interval between payments.
4. **Sample-scaled UTC hour-of-day spread:** Waking-hour clustering vs 24/7 operation, scaled dynamically to the number of distinct UTC hours covered by the sample.
5. **Amount uniformity & ticket size:** Repeated fixed micropayments vs varied API call pricing vs larger human purchases.
6. **Counterparty (`payTo`) diversity:** Single-endpoint hammering (script) vs multi-endpoint API consumption (agent).

## Local Usage & Tests

```bash
# Refresh facilitator registry from Merit-Systems/x402scan
npm run sync:facilitators

# Regenerate and validate public/data/dashboard.json & public/data/payers.json (incremental cache)
npm run refresh

# Run Python & Node unit tests (log parsing, heuristics, bot filter, freshness)
npm test
```

## Apify Actor (`apify-actor/`)

An optional Apify actor wrapper (`apify-actor/`) fetches the latest classified payer dataset, supports filtering by `payerClass`, `facilitator`, and `minPayments`, and outputs structured dataset rows (`address`, `class`, `confidence`, `payments`, `usdc_volume`, `first_seen`, `last_seen`, `facilitator`, plus behavioral signals).

## License

Released under the [MIT License](LICENSE). Built by [CipherHouse](https://cipherhouse-hq.github.io/).
