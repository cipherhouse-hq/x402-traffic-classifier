# Daily refresh: RPC calls, cuts and a route with published limits (item 1047, 2026-12-24)

Nothing here resumes the refresh. The workflow stays disabled; no provider was changed and no RPC endpoint was called.

## Calls per run

From the code and the Actions log of run 51201659214 (2026-12-22 23:49 UTC). Block-header calls and part of the fleet and funding scans are not logged, so "before" is a floor.

| Method / stage | Before | After the cuts below (estimate) |
| --- | ---: | ---: |
| `eth_getCode` + `eth_getTransactionCount` (2,335 addresses each) | 4,670 | ~770 (7-day cache) or ~250 (30-day) |
| `eth_getTransactionByHash` | 1,473 (5,419 the day before) | same |
| `eth_getTransactionReceipt` | ~300 | same |
| `eth_getLogs`: settlement windows | 2 | 2 |
| `eth_getLogs`: funding outgoing / candidate checks | 37 + 367 | same |
| `eth_getLogs`: funding incoming | 540 | ~280 |
| `eth_getLogs`: fleet pair history | at least 540 | ~18 per query group |
| `eth_getLogs`: refund-proxy check | ~260 | ~9 |
| **Total** | **at least 8,200** | **about 3,300 (7-day cache), about 60% less** |

Closed-month backfill runs only when a month is missing and is not in this table.

## The cuts, and what published figures lose

1. **Cache code and nonce per address** (refresh new addresses daily, the rest every 7 days). Recent snapshots had 10 to 47 new classifiable addresses a day. Loss: wallet type and nonce can be up to 7 days old; nonce is a classifier input (thresholds 0, 2, 5, 25), so a label can change up to 7 days late.
2. **Cache fleet pair history**, fetch only new finalized blocks. No loss.
3. **Align funding chunks to a fixed block grid**, so returning payers share requests. No loss.
4. **Run the refund-proxy check on new blocks only.** No loss if the earlier result is kept.
5. A lower request rate spreads calls out but does not cut them, and PublicNode publishes no number to stay under.

None of these is implemented.

## Options (web pages read 2026-12-24)

| Option | Published limit | Account / cost | Terms | Fits? |
| --- | --- | --- | --- | --- |
| PublicNode (current) | none | none | [scripted use allowed](https://publicnode.com/terms), 429 at an unpublished limit | No evidence |
| [AWS Public Blockchain Data, Base by SonarX](https://registry.opendata.aws/aws-public-blockchain/) (Parquet on S3) | [S3: at least 5,500 GET/s per prefix](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html) | none | open data, anonymous access; licence link on the registry is the MIT-0 sample-code licence, no separate data licence seen | Yes for logs, about 150 files a day. No `eth_getCode`. Data ends 8 days back |
| [Alchemy free](https://www.alchemy.com/docs/reference/pricing-plans.md) | 30M CU a month, 300 CU/s; `eth_getCode` and nonce 20 CU each | account needed (the site's report code already targets Alchemy) | [terms](https://www.alchemy.com/policies/terms): use through their API; no spreading over accounts | Code/nonce only: ~15k CU a day, under 2% of the month. `eth_getLogs` is [capped at 10 blocks](https://www.alchemy.com/docs/chains/base/base-api-endpoints/eth-get-logs), unusable for logs |
| [Tenderly public gateway](https://docs.tenderly.co/node-rpc/overview) | 20 TU/s and 1 GB of responses per day per IP; 3,000 results per `eth_getLogs` | none | terms page answered 429, not read, not retried | Not shown: the 1 GB and 3,000-result caps are doubtful for the wide log scans, and GitHub runner IPs are shared |
| [SQD public Portal](https://docs.sqd.dev/en/portal/evm/overview) | 20 requests per 10 s | none | [development and evaluation only](https://sqd.dev/pricing/); commercial use from $99 a month | No |
| [mainnet.base.org](https://docs.base.org/base-chain/quickstart/connecting-to-base) | no number; "not suitable for production" | none | [personal, non-commercial](https://docs.base.org/terms-of-service) | No |
| [dRPC free](https://drpc.org/docs/howitworks/ratelimiting) | 25 RPS, batches of 3, 10,000 logs | account for the 50M CU tier | not read | Not evaluated further |

## Recommended route (a proposal, not a switch)

**AWS dataset for all log reads, Alchemy free for code and nonce of new or expired addresses.**

- The dataset's `logs` table has block number, timestamp, transaction hash, sender and target, address, data and topics, so settlements, funding links, fleet history and the refund check can be read from it.
- Cost: the published window would end about 8 days before the build (2026-12-16 data appeared 2026-12-24 04:05 UTC; 2026-12-14 appeared 12-22).
- Volume: the `logs` table is about 4 to 5 GB a day for all of Base; a 30-day first load is about 140 GB, then one day per run.
- Needs a new reader. Not yet shown: completeness. Before any publish, rebuild 2026-11-23..2026-12-16 from it and compare with the 2026-12-23 snapshot.
- Alchemy's free allowance is shared with whatever else uses that account.

If the 8-day lag or the rewrite is not acceptable, no route was found with published limits that runs the current pipeline unchanged.

## Bug fixed on this branch

`RpcClient.batch` now ends the run on a missing or null reply. Addresses that are not read are stored with `wallet_type` and `non_x402_tx_count` null. In the 2026-12-23 snapshot, 1,898 rows carry a default `eoa`, including 179 `operator_test` rows. Published files were not rewritten.

Left as is: a null reply to a single (non-batch) `eth_getLogs` is still read as no logs. The in-browser lookup was not reviewed.
