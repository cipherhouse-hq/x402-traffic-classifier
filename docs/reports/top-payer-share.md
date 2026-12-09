# Top Payer Share Distribution (`preview-top-payer`, 2026-12-09)

Computed from the rolling 30-day Base mainnet x402 sample (`2026-11-10` to `2026-12-09`, 84,444 verified facilitator settlements across 60 stratified 500s block-timestamp windows; `generated_at: 2026-12-09T16:39:49+00:00`).

## Metric definition

For each seller (`payTo`), `top_payer_share` is:

$$\text{top\_payer\_share} = \frac{\text{settlements from single largest payer address in 30d window}}{\text{all settlements for that seller in 30d window}}$$

Operator-test payers are included in both numerator and denominator, consistent with the ranking's existing `settlements` and `returning_payers_share` basis.

## Distribution summary

| Population | n | Min | Median | Max | > 50% | > 80% | > 95% |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Ranked sellers (top 25 displayed on `/sellers/`) | 25 | 0.14% | 15.05% | 63.64% | 2 | 0 | 0 |
| Ranked sellers (identified/named subset) | 14 | 0.14% | 28.82% | 63.64% | 1 | 0 | 0 |
| All observed sellers with ≥ 2 distinct payers | 289 | 0.14% | 50.00% | 99.86% | 101 | 39 | 10 |

## Visual flag decision

**No visual flag added.** Among the 25 ranked sellers (`≥ 5` distinct payers), the median top-payer share is 15.05%, the maximum is 63.64%, only 2 sellers exceed 50% (one at 50.62% and one at 63.64%), and 0 exceed 80% or 95%. In the broader `≥ 2` payer population, the median is 50.00% simply because 2–4 payer sellers are already excluded from `/sellers/` by the 5-payer floor. Adding a cut-off badge on `/sellers/` would either never fire (`> 80%`) or add noise at a soft boundary (`> 50%`), so the right-aligned percentage and shortened top-payer address are shown directly without a flag.

## Ranked sellers (`public/data/sellers.json`, n = 25)

| Rank | Seller | `pay_to` | Distinct payers | Settlements | `top_payer` | Top payer settlements | `top_payer_share` |
| ---: | --- | --- | ---: | ---: | --- | ---: | ---: |
| 1 | AX1 Console (Q Verdict) | `0x7284d41b5b852f2bd4c99bdf95043d84452d299c` | 1,706 | 47,607 | `0x2d6bc27090d69be879779a9422433f0e0453f06d` | 2,463 | 5.17% |
| 2 | (unnamed) | `0x9c955c40dc98fce89a133f402ffbf94070e6e299` | 733 | 5,690 | `0x1a3d3e4afa81592a122cdbb10203ae00edb38673` | 17 | 0.30% |
| 3 | Keyring Agent | `0x17cd53c04d707ef0dd615ef56c633f02915a7905` | 712 | 712 | `0x00f6b1977c5b7decd6818998aea9bab189d5c132` | 1 | 0.14% |
| 4 | Clash of Coins | `0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d` | 654 | 3,005 | `0x00ba48a527e2984cefe993a6fe8734e62490f569` | 16 | 0.53% |
| 5 | (unnamed) | `0xcc1984e79726e7a0ae2b9df2ac9e79fb4983930e` | 120 | 444 | `0xef4c4d5345a7ae2b8ba864343055abbc4a6cfef9` | 18 | 4.05% |
| 6 | BlockRun | `0xe9030014f5dae217d0a152f02a043567b16c1abf` | 55 | 834 | `0x30a6cb9170bf5dbb9e92614b1bf26a33920a641e` | 346 | 41.49% |
| 7 | Pocket Network Agent | `0xf732ea490c5766071785a2310523f7fa2cebb829` | 48 | 1,318 | `0xb915d66f1d030302f99ff2bab29f6c2445ff431c` | 98 | 7.44% |
| 8 | api.loyalspark.online | `0x40a8cdd6a10ec1a8cb3dfb2834675e7a2cf4ad8b` | 37 | 62 | `0x82cef1cdc34d65cf690235dc24e823a6585a6f86` | 10 | 16.13% |
| 9 | (unnamed) | `0xa9dd7cc9cbf0e05551332209289f04be36bc2315` | 37 | 2,811 | `0x9ad25abbfeaad2cae60180a889ca107b2ac0776c` | 502 | 17.86% |
| 10 | api-xpay.com | `0x589a2314a2e05f45e40c4823da3ba58d421db3d8` | 25 | 8,677 | `0xd88568c97b4b203e36a4bbf123e154d4507dd8c3` | 1,023 | 11.79% |
| 11 | (unnamed) | `0x0e8370637d78d93f0781a62fa3e0b78a8dcc0fd9` | 25 | 25 | `0x00d61f7fd14bd5213cb4e9c908c799c9f0ea2084` | 1 | 4.00% |
| 12 | (unnamed) | `0x159be9e316bc5fac8ce05aec4eaae46e8f8a4908` | 24 | 44 | `0x17d38086121b654c02dfc8de1fa9e15fea312255` | 2 | 4.55% |
| 13 | (unnamed) | `0x7697d53c3b8afa641794ac4cb56ed375798a0502` | 23 | 26 | `0x75005faacc2af488fd9c583eb6a9bf0ef1ea7d27` | 2 | 7.69% |
| 14 | (unnamed) | `0x47d3394c7234714e4b9e9b74827c12be847f9dda` | 22 | 217 | `0xec7ad0baad17c88f5daae99e6a7731b2145f05e8` | 22 | 10.14% |
| 15 | api.nansen.ai | `0x93053f1e7a5efeda532fe69cbbe43cbec3a0f13f` | 21 | 114 | `0x61139de852a77ea7e1afe9c45785dd04ef9a2d0b` | 40 | 35.09% |
| 16 | StableEnrich | `0x325bdf6f7efab24a2210c48c1b64cab2eae1d430` | 21 | 420 | `0xd97c63d0503b506b63cae11128cc09d7c1220093` | 150 | 35.71% |
| 17 | pro-api.coingecko.com | `0x110cdbba7fe6434ec4ce3464cc523942ad6fb784` | 21 | 44 | `0xcbeae84765128ae0e2f7db575d3e737e2483e712` | 12 | 27.27% |
| 18 | Exa | `0x6d6e695b09861467c7d462f5aaf31cf3540b9192` | 18 | 297 | `0x000000000040f45bb6722481915df68fd8c4e5cb` | 189 | 63.64% |
| 19 | (unnamed) | `0x7fd590191d67c804128329ab998aa365b8a2ee9d` | 18 | 18 | `0x0d82a1468dd6c8dc8e56bba3af96a8205bc2ab69` | 1 | 5.56% |
| 20 | glim.sh | `0xc751344ee09b5159160173f77d4a1169bcd386a1` | 16 | 168 | `0xf6c78a7dde04d54380f330063c987ea969268cc3` | 51 | 30.36% |
| 21 | (unnamed) | `0x1f81da453901d15296c1710af83e0bc0371d39f1` | 14 | 93 | `0x2cf9151aa64e2a2aacc7e9e65f3061bec487073f` | 14 | 15.05% |
| 22 | (unnamed) | `0x7d2ceb7a0e0c39a3d0f7b5b491659fde4bb7bcfe` | 13 | 53 | `0x812c6ace1aa1d2f40b7ecb85029456f6a2605001` | 14 | 26.42% |
| 23 | x402.ottoai.services | `0x0e84ddedaae6a779c462c22a59f301ec31b6b808` | 13 | 31 | `0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8` | 11 | 35.48% |
| 24 | (unnamed) | `0x29a57013bbf3fdbe2ccd6d3612fd45fd7ef27984` | 12 | 401 | `0x66fac64dd850bc5e4fad4a3c4208706417278346` | 203 | 50.62% |
| 25 | energy.halowerk.com | `0x2880edfff13100677bf97a3cbdf3bc34771c4e5e` | 12 | 276 | `0x7406ca907cf8fd39a6ecfffa8e1be71c103fdb83` | 113 | 40.94% |
