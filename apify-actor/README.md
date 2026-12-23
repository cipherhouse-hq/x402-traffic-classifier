# x402 Payer Classifier (Base)

x402 lets software pay for an API call in USDC. A common claim is that these payments come from AI agents. This Actor checks that claim payer by payer: it reads public x402 settlements on Base mainnet and labels each paying address as **human**, **agent**, **script**, **operator_test**, or **insufficient_data**, with a confidence score and the reasons.

The labels are estimates from public onchain behaviour. They are not identities, and a single address can be mislabelled. Use them for aggregate questions ("what share of x402 volume looks automated?"), not to make claims about a specific person.

## What it reads

- Base native USDC payments settled through EIP-3009 (`transferWithAuthorization` or `receiveWithAuthorization`) on Base mainnet (chain 8453) by x402 facilitators listed in the x402scan registry; the payer is the USDC sender (`Transfer.from` / `authorizer`), not the facilitator that submits the transaction.
- Not counted yet: x402 v2 Permit2 payments, settlements under the usage-based `upto` scheme, and other tokens.
- A rolling 30-day stratified sample of payers.
- Only public chain data. No wallet connection, no private data, no login.

## How a payer is labelled

Six heuristics, each published in the output as a reason string:

1. **Wallet bytecode**: is the payer a smart wallet (`smart_wallet`), EIP-7702 delegated EOA (`eip7702`), or plain EOA (`eoa`)?
2. **Non-x402 activity**: how many ordinary Base transactions the address has outside x402 (its nonce).
3. **Cadence regularity**: how even the gaps between payments are. A median gap of a few seconds over hundreds of calls is not a person.
4. **UTC hour spread**: how many distinct hours of the day the address pays in.
5. **Amount uniformity**: whether every payment is the same micro amount.
6. **payTo diversity**: whether the payer calls one endpoint in a loop or many different services.

Roughly: a **script** loops on one endpoint at machine cadence; an **agent** pays many different services with varied amounts and timing; a **human** pays rarely, at human hours, with an ordinary wallet history; **operator_test** identifies payers funded by a seller's own operator/deployer trace; and **insufficient_data** marks payers with `<= 2` sampled payments.

## Input

| Key | Type | Default | Description |
|---|---|---|---|
| `dataUrl` | `string` | `https://cipherhouse-x402-classifier.pages.dev/data/payers.json` | Public CipherHouse x402 classified payers JSON endpoint. |
| `payerClass` | `string` | `"all"` | Filter by class: `all`, `human`, `agent`, `script`, `operator_test`, or `insufficient_data`. |
| `facilitator` | `string` | `""` | Optional facilitator name filter (case-insensitive substring match against `facilitator` and `facilitators`, e.g. `Coinbase CDP`, `PayAI`). |
| `minPayments` | `integer` | `1` | Minimum number of observed x402 settlements (`>= 1`). |
| `maxItems` | `integer` | `5000` | Maximum number of classified payer rows to push to the dataset (`1` to `50000`). |
| `makeDatasetPublic` | `boolean` | `true` | When `true`, updates the Apify run's default dataset `generalAccess` to `ANYONE_WITH_ID_CAN_READ`. |

Example input:

```json
{
  "dataUrl": "https://cipherhouse-x402-classifier.pages.dev/data/payers.json",
  "payerClass": "all",
  "facilitator": "",
  "minPayments": 1,
  "maxItems": 5000,
  "makeDatasetPublic": true
}
```

## Output (one row per payer)

| Field | Type | Meaning |
|---|---|---|
| `address` | `string` | Payer wallet address on Base mainnet |
| `class` | `string` | `human`, `agent`, `script`, `operator_test`, or `insufficient_data` |
| `confidence` | `number \| null` | Classification confidence from `0` to `1` (`0` for `insufficient_data`) |
| `payments` | `integer \| null` | Sampled x402 USDC payments in the 30-day window |
| `usdc_volume` | `number \| null` | Total USDC paid across sampled x402 settlements in the window |
| `first_seen` | `string \| null` | First observed x402 settlement timestamp (ISO 8601 UTC) |
| `last_seen` | `string \| null` | Last observed x402 settlement timestamp (ISO 8601 UTC) |
| `facilitator` | `string \| null` | Primary facilitator that settled the payments |
| `facilitators` | `array` | All facilitators that settled this payer's payments |
| `wallet_type` | `string \| null` | `eoa`, `eip7702`, or `smart_wallet` |
| `non_x402_tx_count` | `integer \| null` | Count of ordinary non-x402 Base transactions (nonce) |
| `unique_pay_to` | `integer \| null` | Number of distinct recipient (`payTo`) addresses paid |
| `distinct_utc_hours` | `integer \| null` | Number of distinct UTC hours active in the sample |
| `median_amount_usdc` | `number \| null` | Median USDC amount per x402 payment |
| `top_pay_to` | `string \| null` | Most frequently paid recipient (`payTo`) address |
| `reasons` | `array` | Heuristic finding strings behind the label |
| `window_start` | `string \| null` | Sampling window start date (`YYYY-MM-DD`) from metadata |
| `window_end` | `string \| null` | Sampling window end date (`YYYY-MM-DD`) from metadata |
| `heuristic_version` | `string \| null` | Classification heuristic version from metadata |
| `disclaimer` | `string` | Fixed disclaimer noting heuristic onchain estimation only |

Example output row (from the live `payers.json` snapshot):

```json
{
  "address": "0x0c073e8266a02d734274fc51b3952c6ed63eb964",
  "class": "script",
  "confidence": 0.66,
  "payments": 2713,
  "usdc_volume": 51.4295,
  "first_seen": "2026-11-12T15:00:20+00:00",
  "last_seen": "2026-12-10T03:08:20+00:00",
  "facilitator": "Coinbase CDP",
  "facilitators": ["Coinbase CDP"],
  "wallet_type": "eoa",
  "non_x402_tx_count": 10,
  "unique_pay_to": 2,
  "distinct_utc_hours": 8,
  "median_amount_usdc": 0.0185,
  "top_pay_to": "0x7284d41b5b852f2bd4c99bdf95043d84452d299c",
  "reasons": [
    "Moderate non-x402 Base activity (nonce 10)",
    "Rapid automated burst (median gap 4s)",
    "Uniform micropayments (uniformity=1.00, median=$0.0185)",
    "Pays across 2 distinct endpoints",
    "24/7 operation (8/8 sampled UTC hours, 100%)"
  ],
  "window_start": "2026-11-12",
  "window_end": "2026-12-11",
  "heuristic_version": "2.0.0",
  "disclaimer": "Heuristic classification from public Base onchain data only; not real-world identity."
}
```

## What the live sample shows

Daily updates of the live dataset are paused; the latest file is at `https://cipherhouse-x402-classifier.pages.dev/data/payers.json`. In the `2026-12-11` snapshot (`generated_at`: `2026-12-11T03:23:23+00:00`, 30-day window `2026-11-12` to `2026-12-11`, heuristic `2.0.0`):

- **Total payers**: 4,286 (83,553 sampled payments, 6,532.26 USDC).
- **Classified payers**: 2,661 (computed as total payers minus `insufficient_data`: `4,286 - 1,625 = 2,661`).

Class breakdown:

- `script`: 1,302 payers made 36,024 payments (43.1%) and paid 4,066.89 USDC (62.3%).
- `operator_test`: 950 payers made 39,022 payments (46.7%) and paid 729.50 USDC (11.2%).
- `agent`: 393 payers made 6,584 payments (7.9%) and paid 447.29 USDC (6.8%).
- `human`: 16 payers made 78 payments (0.1%) and paid 614.49 USDC (9.4%).
- `insufficient_data`: 1,625 payers (`<= 2` sampled payments) made 1,845 payments (2.2%) and paid 674.09 USDC (10.3%).

Browse it on the live dashboard: https://cipherhouse-x402-classifier.pages.dev
Raw sample dataset: https://api.apify.com/v2/datasets/L8blNfFu15vGTZAJe/items?format=json&clean=true

## Pricing

Pay per result: $0.50 per 1,000 classified payers. A full 30-day run is about $0.70.

## Limits

- Base mainnet native USDC EIP-3009 settlements only, and only facilitators in the x402scan registry. Not counted yet: x402 v2 Permit2 payments, settlements under the usage-based `upto` scheme, and other tokens.
- The sample is stratified, not a full census.
- Heuristics can be fooled on purpose (a script can randomise timing). Treat confidence below about 0.6 as unknown.
- Not financial advice, not an identity service.

## Citing

If you use the numbers, please cite "CipherHouse x402 payer classifier" with the window dates and link the dashboard, so readers can check the method.

Built by CipherHouse.
