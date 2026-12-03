# CipherHouse x402 Traffic Classifier (Base Mainnet)

Public onchain analytics answering **"who actually pays through x402 on Base?"** using strictly public Base mainnet data (zero private keys, zero paid APIs, zero offchain identity linkage).

## Live Dashboard & Endpoints
- **Dashboard:** `https://cipherhouse-x402-classifier.pages.dev`
- **Summary JSON:** `https://cipherhouse-x402-classifier.pages.dev/data/dashboard.json`
- **Full Classified Payer Dataset:** `https://cipherhouse-x402-classifier.pages.dev/data/payers.json`
- **Bot-Filtered Traffic Metrics:** `https://cipherhouse-x402-classifier.pages.dev/api/metrics`

## Data & Facilitator Attribution
1. **Protocol Target:** Base Mainnet (`eip155:8453`) USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) EIP-3009 `transferWithAuthorization` / `receiveWithAuthorization` settlements (`AuthorizationUsed(address,bytes32)`).
2. **Facilitator Registry (`data/facilitators.json`):** Sourced reproducibly from the public open-source [`Merit-Systems/x402scan`](https://github.com/Merit-Systems/x402scan) facilitator registry (`packages/external/facilitators/src/facilitators/*.ts`), covering 31 x402 facilitators (Coinbase CDP, PayAI, FluxA, Ultravioleta DAO, thirdweb, Dexter, Daydreams, x402.rs, and others — 129 relayer addresses total).
3. **Rolling 30-Day Stratified Indexer (`src/indexer.py`):** Queries keyless public Base RPC (`https://base-rpc.publicnode.com` with fallback to `https://mainnet.base.org`) across deterministic stratified daily windows rotating across all 24 UTC hours, decodes direct EIP-3009 calldata (with receipt `Transfer` fallback for proxy/batch relayers), and enriches every unique payer via `eth_getCode` and `eth_getTransactionCount`.

## Heuristic Classification (`src/classifier.py`)
> **Important:** Labels (`human`, `agent`, `script`) are transparent behavioral heuristics — **never** real-world identities.

Six public onchain signals are combined additively with sample-size-damped confidence calibration (35%–95%):
1. **Wallet bytecode (`eth_getCode`):** EOA vs EIP-7702 delegated EOA (`0xef0100...`) vs Smart Contract Wallet.
2. **Non-x402 Base activity (`eth_getTransactionCount`):** Because x402 facilitators sponsor gas for EIP-3009 settlements, x402 payments do not increment the payer's Base nonce — making nonce a clean proxy for general-purpose human activity vs dedicated x402 agent/script wallets.
3. **Inter-payment cadence & regularity:** Coefficient of variation (CV) and median interval between payments.
4. **UTC hour-of-day spread:** Waking-hour clustering vs 24/7 operation.
5. **Amount uniformity & ticket size:** Repeated fixed micropayments vs varied API call pricing vs larger human purchases.
6. **Counterparty (`payTo`) diversity:** Single-endpoint hammering (script) vs multi-endpoint API consumption (agent).

## Refreshing Data & Running Tests
```bash
# Refresh facilitator registry from Merit-Systems/x402scan
npm run sync:facilitators

# Regenerate public/data/dashboard.json & public/data/payers.json (rolling 30 days)
npm run index

# Run unit tests (log parsing & classification heuristics)
npm test

# Deploy to Cloudflare Pages
npm run deploy
```

## Apify Actor (`apify-actor/`)
The private CipherHouse Apify actor `x402-base-payer-classification` fetches the latest classified payer dataset, supports filtering by `payerClass`, `facilitator`, and `minPayments`, and outputs structured dataset rows (`address`, `class`, `confidence`, `payments`, `usdc_volume`, `first_seen`, `last_seen`, `facilitator`, plus behavioral signals).
