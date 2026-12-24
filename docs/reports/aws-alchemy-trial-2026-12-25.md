# Private trial: AWS Base dataset + Alchemy free (item 1047, 2026-12-25)

**Recommendation: do not turn the current refresh back on.** The new route reproduces the headline figures, but it exists only as a throwaway harness, and it needs either the owner's approval for an 8-day delay notice or a gap fill that has not been tested.

Nothing was published, deployed, enabled or added to GitHub secrets.

## Signup

No signup was needed: the browser profile was already signed in to an Alchemy free-plan account. One new app, `x402-refresh-trial` (Base), was created for this trial. Its key is in a local file outside the repository. No card, CAPTCHA or identity step appeared.

The [terms](https://www.alchemy.com/policies/terms) read on 2026-12-24 contain no ban on AI-agent signup or scripted API use, and no separate acceptable-use policy was found. One point for the owner: section 2.1 limits use to "your internal business purposes", and this site publishes figures derived from the data.

## How the trial was run

- Window and head block as published: snapshot `6911dcf` (generated 2026-12-23T00:20Z, 2026-11-23..2026-12-22, block 73965234).
- Sampled windows: 48 from the dataset, 12 (2026-12-17..22) from Alchemy. Wallet code and nonce from Alchemy at block 73965234.
- Funding transfers: dataset only, 2026-11-21..2026-12-16. **Alchemy free cannot fill 2026-12-17..22 with `eth_getLogs`, so those six days have no funding data.**
- Funder cache: empty. The published run used a cache that accumulates links across earlier daily runs.
- Seller directory: remote lookup off.
- Alchemy use: about 740,000 compute units over all attempts (2.5% of the monthly 30M). No 429 and no warning.
- S3 downloads were truncated several times (`Response body length doesn't match`). Those network errors were retried; refusals would have stopped the run.

## Comparison

| Figure | Published | Trial | Difference |
| --- | ---: | ---: | ---: |
| Payments | 92,530 | 92,530 | 0 |
| `upto` settlements | 278 | 278 | 0 |
| Payers | 4,233 | 4,231 | -2 |
| USDC volume | 10,892.56 | 10,891.14 | -1.42 |
| Classified payers | 2,514 | 2,509 | -5 |
| script | 1,673 | 1,675 | +2 |
| agent | 140 | 144 | +4 |
| human | 19 | 19 | 0 |
| operator_test | 682 | 671 | -11 |
| insufficient_data | 1,719 | 1,722 | +3 |
| Agent payments | 2,209 | 2,433 | +224 |
| Script payments | 53,193 | 54,409 | +1,216 |
| operator_test payments | 35,092 | 33,649 | -1,443 |
| Sellers observed | 1,358 | 1,357 | -1 |
| Ranked sellers (same 25, same order) | 25 | 25 | 0 |
| Sellers with a directory name | 15 | 7 | -8 |
| Payers with a funder caveat | 1,391 | 1,263 | -128 |

Every other difference falls into these groups. Daily, monthly, facilitator, top-recipient, sample-payer and seller-report values move with them.

| Difference | Size | Cause |
| --- | --- | --- |
| `wallet_type` `eoa` and nonce 0 become null | 1,896 payers | Intended: the bug fix on this branch. Those addresses were never read. All addresses that were read have the same wallet type; one other nonce differs |
| Classes change | 13 payers: operator_test to insufficient_data 5, to script 4, to agent 2; script to agent 2 | Missing funding links: no data for 12-17..22 and no accumulated cache. The trial cannot split the two |
| Funder caveat lost or smaller counts | 128 payers lost it | Mostly the empty cache: for the largest funder, 82 payers lost the caveat and only 1 has a link in the trial's transfers |
| Payment counts per payer and per day | 74 payers, mostly by 1 (one +15); totals unchanged | Likely window edges: the first window block is 61008126, published 61008125. Differences also appear on days read from Alchemy, so the dataset is not the only source of them |
| 2 payers missing | 1 and 2 payments, both insufficient_data | Same as the line above |
| Raw logs scanned | +6 authorization, +1 upto | Same as above |
| Seller names, URLs | 8 sellers | Harness: remote directory lookup was off |
| `generated_at` | | Expected |

## Dataset gaps and defects

- 2026-12-01 was loaded twice (432,000 duplicate block rows; log and transaction files duplicated). A reader must de-duplicate.
- After de-duplication: no block gaps, and 81,601 of 81,601 settlement transactions present.
- On 2026-12-24 the data ended at 2026-12-16: an 8-day lag.

## Ways around the 8-day lag (none tested)

The usual pattern is bulk history from the dataset and the recent tail from RPC or a query service ([Goldsky on hybrid backfills](https://goldsky.com/blog/making-historical-blockchain-backfills-faster)). No write-up doing this with the AWS dataset was found.

Sampled windows are not the problem: 2 new windows a day cost about 100,000 compute units on Alchemy (about 3M a month) if replies are cached. The problem is funding transfers for 8 days (about 3.46M blocks).

| Option for the tail | Calls | Published limit | Fits? |
| --- | --- | --- | --- |
| Alchemy `eth_getLogs` | 345,600 per query group, about 20.7M units | [10-block range on free](https://www.alchemy.com/docs/chains/base/base-api-endpoints/eth-get-logs) | No |
| Alchemy `alchemy_getAssetTransfers` | about 4,000 a day (one per address, more with paging); about 480,000 units | [120 units a call](https://www.alchemy.com/docs/reference/compute-unit-costs), [30M a month](https://www.alchemy.com/docs/reference/pricing-plans.md) | On paper: about 18M a month with windows. Paging for busy addresses unknown |
| dRPC free `eth_getLogs` | about 104,000 for 8 days, about 13,000 for each new day if cached | [25 requests/s](https://drpc.org/docs/howitworks/ratelimiting); 100-block range in [a competitor's test](https://chainstack.com/learn/compare/free-ethereum-rpc/) | On rate only. Unit cost, range on Base and terms not checked |
| Coinbase CDP SQL API | roughly 50 a refresh (50,000 rows each), 1,500 a month | [1,000 free a month, then $0.0083; 2/s](https://docs.cdp.coinbase.com/data/sql-api/welcome) | About $4 a month. Needs an account; terms page answered 403 and is unread |
| No fill: end the window 8 days back | 0 | | Yes, with a delay notice (owner approval) |

## What turning it on would take

1. Owner decides on the 8-day notice. Without a tested gap fill, this is the only route shown to work.
2. Write a real dataset reader in the repository (date partitions, de-duplication, per-day checkpoints, on-disk lookups). The harness needed about 3.6 GB of memory and several hours for a 30-day first load on one PC; a daily run reads one new day. Runner time and disk are not measured.
3. Keep the funder cache across runs.
4. Run the reader privately again on a window the dataset covers completely, with the cache, before any publish.

With the window inside the dataset, Alchemy is needed only for code and nonce: a full refresh of 2,335 addresses was 6,382 calls (about 128,000 units), about 3.8M a month if repeated daily.
