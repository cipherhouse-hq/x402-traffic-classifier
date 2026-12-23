# CipherHouse x402 Traffic Classifier (Base Mainnet)

Public onchain analytics and open-source indexer classifying Base mainnet x402 USDC payers into `human`, `agent`, and `script` cohorts from strictly public data — [Open live dashboard](https://cipherhouse-x402-classifier.pages.dev/).

- **Live Dashboard:** [cipherhouse-x402-classifier.pages.dev](https://cipherhouse-x402-classifier.pages.dev/)
- **CipherHouse Hub:** [cipherhouse-hq.github.io](https://cipherhouse-hq.github.io/)
- **Summary JSON:** [dashboard.json](https://cipherhouse-x402-classifier.pages.dev/data/dashboard.json)
- **Full Classified Payer Dataset:** [payers.json](https://cipherhouse-x402-classifier.pages.dev/data/payers.json)
- **Python script for x402 sellers:** [count who pays your endpoint](#count-who-pays-your-endpoint)
- **Bot-Filtered Traffic Metrics:** [/api/metrics](https://cipherhouse-x402-classifier.pages.dev/api/metrics)

![x402 Base Payer Classifier overview](.github/screenshots/dashboard-overview.png)

![Cohort breakdown and 30-day daily trend](.github/screenshots/cohort-daily-trend.png)

## Data Refresh (paused)

Daily updates are paused: the GitHub Actions workflow ([`.github/workflows/daily-refresh.yml`](.github/workflows/daily-refresh.yml)) is disabled, and the datasets in `public/data/` were last generated on 23 Dec 2026 (UTC). The workflow uses free public Base JSON-RPC endpoints and incremental block-window caching. The live Cloudflare Pages dashboard reads the latest committed JSON directly from this repository.

## Data & Facilitator Attribution

1. **Protocol Target:** Base Mainnet (`eip155:8453`) USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) EIP-3009 `transferWithAuthorization` / `receiveWithAuthorization` settlements (`AuthorizationUsed(address,bytes32)`). From method 2.1.0 (18 Dec 2026) also x402 `upto` settlements through the Permit2 upto proxy `0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002` (`Settled()` / `SettledWithPermit()`; payer, payTo and amount from the USDC `Transfer` just before it). x402 v2 exact-Permit2 is not counted.
2. **Facilitator Registry (`data/facilitators.json`):** Sourced reproducibly from the open-source [`Merit-Systems/x402scan`](https://github.com/Merit-Systems/x402scan) facilitator registry (`packages/external/facilitators/src/facilitators/*.ts`), covering 31 x402 facilitators (Coinbase CDP, PayAI, FluxA, Ultravioleta DAO, thirdweb, Dexter, Daydreams, x402.rs, and others — 129 relayer addresses total).
3. **Rolling 30-Day Stratified Indexer (`src/indexer.py`):** Queries one keyless public Base RPC endpoint (`https://base-rpc.publicnode.com`), paced; a refused request stops the run and the previous data stays, and only a timeout or dropped connection is retried once. It reads deterministic block-grid daily windows rotating through UTC hours, decodes direct EIP-3009 calldata (with receipt `Transfer` fallback for proxy/batch relayers), and enriches every unique payer via `eth_getCode` and `eth_getTransactionCount`.

## Heuristic Classification (`src/classifier.py`)

> **Important:** Labels (`human`, `agent`, `script`) are transparent behavioral heuristics — **never** real-world identities. Payers with **≤ 2 sampled payments** are labeled `insufficient_data` and excluded from `human / agent / script` share calculations.

Six public onchain signals are combined additively with sample-size-damped confidence calibration (35%–95%):

1. **Wallet bytecode (`eth_getCode`):** EOA vs EIP-7702 delegated EOA (`0xef0100...`) vs Smart Contract Wallet.
2. **Non-x402 Base activity (`eth_getTransactionCount`):** Because x402 facilitators sponsor gas for EIP-3009 settlements, x402 payments do not increment the payer's Base nonce — making nonce a clean proxy for general-purpose human activity vs dedicated x402 agent/script wallets.
3. **Inter-payment cadence & regularity:** Coefficient of variation (CV) and median interval between payments.
4. **Sample-scaled UTC hour-of-day spread:** Waking-hour clustering vs 24/7 operation, scaled dynamically to the number of distinct UTC hours covered by the sample.
5. **Amount uniformity & ticket size:** Repeated fixed micropayments vs varied API call pricing vs larger human purchases.
6. **Counterparty (`payTo`) diversity:** Single-endpoint hammering (script) vs multi-endpoint API consumption (agent).

## Count who pays your endpoint

If you sell behind x402 on Base, you can count your own buyers from public data. An x402 `exact` payment in USDC lands onchain as a plain `Transfer` from the buyer's wallet to your payTo. The facilitator sends the transaction, but `from` in the log is still the payer. This script pulls every USDC transfer to one address and groups them by sender. Python 3, no packages, no API key.

Save it as `count_payers.py`:

```python
import json, sys, time, collections, datetime as dt, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

RPC = "https://base-rpc.publicnode.com"
USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
CHUNK = 9000  # blocks per eth_getLogs call

def rpc(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    req = urllib.request.Request(RPC, body.encode(), {
        "Content-Type": "application/json", "User-Agent": "Mozilla/5.0"})
    for attempt in range(2):  # one retry, only for a timeout or a dropped connection
        time.sleep(0.5)  # stay gentle on a free endpoint
        try:
            res = json.load(urllib.request.urlopen(req, timeout=20))
            break
        except urllib.error.HTTPError as e:  # 403, 429 and other answers: stop, do not ask again
            sys.exit(f"HTTP {e.code} on {method}; stopping")
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if attempt or not isinstance(getattr(e, "reason", e), (TimeoutError, ConnectionError)):
                sys.exit(f"{method} failed: {e}")
    if res.get("result") is None:
        sys.exit(f"{method} refused or failed: {res.get('error')}")  # a skipped chunk means a wrong count
    return res["result"]

def block_time(n):
    return int(rpc("eth_getBlockByNumber", [hex(n), False])["timestamp"], 16)

def first_block_at(ts, lo, hi):  # binary search on real timestamps
    while lo < hi:
        mid = (lo + hi) // 2
        if block_time(mid) < ts:
            lo = mid + 1
        else:
            hi = mid
    return lo

def utc(day):
    return int(dt.datetime.fromisoformat(day).replace(tzinfo=dt.timezone.utc).timestamp())

pay_to, start_day, days = sys.argv[1].lower(), sys.argv[2], int(sys.argv[3])
head = int(rpc("eth_blockNumber", []), 16)
assert utc(start_day) + days * 86400 <= block_time(head), "window is not over yet"
# one boundary per UTC midnight, so each transfer gets a date without one more call
lo = head
while block_time(lo) > utc(start_day):  # walk back; far enough back is a paid archive request
    lo -= 500_000
bounds = [first_block_at(utc(start_day), lo, head)]
for i in range(1, days + 1):
    bounds.append(first_block_at(utc(start_day) + i * 86400, bounds[-1], head))
start, end = bounds[0], bounds[-1] - 1
print(f"blocks {start}..{end}, {days * 86400 / (end - start + 1):.2f} s per block")

def logs(a):
    time.sleep(1)  # 5 workers x 1 s: under 5 calls a second
    return rpc("eth_getLogs", [{
        "fromBlock": hex(a), "toBlock": hex(min(a + CHUNK - 1, end)), "address": USDC,
        "topics": [TRANSFER, None, "0x" + "0" * 24 + pay_to[2:]]}])

with ThreadPoolExecutor(5) as pool:
    chunks = list(pool.map(logs, range(start, end + 1, CHUNK)))

wallets = collections.defaultdict(list)
for log in (x for c in chunks for x in c):
    day = sum(int(log["blockNumber"], 16) >= b for b in bounds)
    wallets["0x" + log["topics"][1][26:]].append((day, int(log["data"], 16) / 1e6))

print(f"{len(chunks)} chunks, {sum(map(len, wallets.values()))} transfers, {len(wallets)} wallets")
shape = collections.Counter(
    (len(v), len({d for d, _ in v}), tuple(sorted({a for _, a in v}))) for v in wallets.values())
print("wallets  payments  days  amounts (USDC)")
for (n, d, amounts), k in shape.most_common(8):
    print(f"{k:7}  {n:8}  {d:4}  {', '.join(map(str, amounts[:4]))}")
```

Pass your payTo, a UTC start date and a number of days. The last day has to be over.

```shell
python count_payers.py 0xYourPayTo YYYY-MM-DD 30
```

The table groups wallets that behave the same way: how many wallets, payments per wallet, distinct days they paid on, and the amounts they used (the first four). It doesn't print addresses; they are the keys of `wallets` if you need them.

Two things we got wrong before this version. We turned "30 days" into a block count at 2 seconds per block, but blocks were 0.2 seconds apart, so we had read about 3 days. The script now looks up each UTC midnight by timestamp. We also trusted a sample of blocks, which made regular buyers look like one-time ones. This reads every block in the window, and it exits as soon as an RPC call is refused or fails, because a skipped chunk gives you a smaller number that looks fine.

RPC limits we hit on 19 Dec 2026:

- `base-rpc.publicnode.com` took `eth_getLogs` ranges up to 50,000 blocks and refused 100,000. The script uses 9,000.
- It served a block 13.5 million back and answered 403 (archive, needs a token) for one 15 million back. Free history ends somewhere between 31 and 35 days ago, so count a month soon after it ends.
- `mainnet.base.org` answered all six test `eth_getLogs` calls with 429.

A 30-day run is about 1,440 log calls and takes a few minutes.

What it can't tell you: a USDC transfer sent by hand lands in the same list as an x402 payment, a proxy or router in the path can hide the real buyer, and one person can run many wallets.

For a quick look without running anything, the [seller payer lookup](https://x402.ratingplay.cc/lookup/?src=gh-countpayers) takes a payTo and scans its recent settlements in your browser. Read-only, no wallet connection.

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

## Manual deploy

Order: merge, push, then deploy from the origin branch (`origin/main`).

1. Merge your work into `main` and push it.
2. In Git Bash, on a clean checkout of `origin/main`: `bash scripts/deploy.sh`

`scripts/predeploy-check.sh` refuses any tree that is not the pushed `origin/main` head, because the refresh workflow (paused for now) deploys `main` and would undo anything else. One deployer at a time.
