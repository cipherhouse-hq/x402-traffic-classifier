# x402 Payer Classifier (Base)

x402 lets software pay for an API call in USDC. A common claim is that these payments come from AI agents. This Actor checks that claim payer by payer: it reads public x402 settlements on Base mainnet and labels each paying address as **human**, **agent** or **script**, with a confidence score and the reasons.

The labels are estimates from public onchain behaviour. They are not identities, and a single address can be mislabelled. Use them for aggregate questions ("what share of x402 volume looks automated?"), not to make claims about a specific person.

## What it reads

- EIP-3009 `transferWithAuthorization` USDC settlements on Base mainnet (chain 8453) submitted by x402 facilitators listed in the x402scan registry.
- A rolling 30-day stratified sample of payers.
- Only public chain data. No wallet connection, no private data, no login.

## How a payer is labelled

Six heuristics, each published in the output as a reason string:

1. **Wallet bytecode**: is the payer a contract wallet (smart account) or a plain EOA?
2. **Non-x402 activity**: how many ordinary Base transactions the address has outside x402 (its nonce).
3. **Cadence regularity**: how even the gaps between payments are. A median gap of 18 seconds over hundreds of calls is not a person.
4. **UTC hour spread**: how many distinct hours of the day the address pays in.
5. **Amount uniformity**: whether every payment is the same micro amount.
6. **payTo diversity**: whether the payer calls one endpoint in a loop or many different services.

Roughly: a **script** loops on one endpoint at machine cadence; an **agent** pays many different services with varied amounts and timing; a **human** pays rarely, at human hours, with an ordinary wallet history.

## Output (one row per payer)

| Field | Meaning |
|---|---|
| `address` | payer address |
| `class` | `human`, `agent` or `script` |
| `confidence` | 0 to 1 |
| `payments` | x402 payments in the window |
| `usdc_volume` | USDC paid in the window |
| `first_seen`, `last_seen` | first and last payment (UTC) |
| `facilitator`, `facilitators` | facilitator(s) that settled the payments |
| `wallet_type` | `eoa` or contract |
| `reasons` | the heuristic findings behind the label |

Example row:

```json
{
  "address": "0x0c073e8266a02d734274fc51b3952c6ed63eb964",
  "class": "script",
  "confidence": 0.81,
  "payments": 717,
  "usdc_volume": 13.2645,
  "facilitator": "Coinbase CDP",
  "wallet_type": "eoa",
  "reasons": [
    "Rapid automated burst (median gap 18s)",
    "Uniform micropayments (uniformity=1.00, median=$0.0185)",
    "Single-endpoint loop (717 txs to 1 payTo)"
  ]
}
```

## What the sample shows (as of the 2026-12-03 sample)

As of the 2026-12-03 sample (window 2026-11-03 to 2026-12-02, 1,375 payers):

- 410 payers labelled script made 6,690 of 8,757 payments (76%) and paid 143.6 of 259.6 USDC (55%).
- 110 payers labelled agent made 784 payments (9%).
- 855 payers labelled human made 1,283 payments (15%).

Browse it on the live dashboard: https://cipherhouse-x402-classifier.pages.dev
Raw sample dataset: https://api.apify.com/v2/datasets/L8blNfFu15vGTZAJe/items?format=json&clean=true

## Pricing

Pay per result: $0.50 per 1,000 classified payers. A full 30-day run is about $0.70.

## Limits

- Base mainnet only, and only facilitators in the x402scan registry. Payments settled any other way are not seen.
- The sample is stratified, not a full census.
- Heuristics can be fooled on purpose (a script can randomise timing). Treat confidence below about 0.6 as unknown.
- Not financial advice, not an identity service.

## Citing

If you use the numbers, please cite "CipherHouse x402 payer classifier" with the window dates and link the dashboard, so readers can check the method.

Built by CipherHouse.
