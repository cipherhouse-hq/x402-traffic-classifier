// Finds out on the chain what happened to a signed USDC payment (EIP-3009). The answer follows from
// the authorization itself (payer and nonce), so it can be found at any time after the payment.
// Our own endpoint is asked first; a public one only after a timeout, a dropped connection or a 5xx.
// A refusal (403, 429, a limit or challenge answer) ends the lookup: no retry, no other endpoint, and
// nothing is sent for REFUSAL_PAUSE_MS. The order stays stored and is looked up again on the next request.
import { terms } from "./report-payment.mjs";
import { TOPIC_AUTHORIZATION_USED, TOPIC_TRANSFER } from "../public/lookup/settlements.js";

export const PUBLIC_RPC_URLS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org", "https://1rpc.io/base"];
export const REFUSAL_PAUSE_MS = 60_000;
const REFUSAL = /rate.?limit|too many requests|limit exceeded|capacity|compute units|forbidden/i;
class Refused extends Error {}
const refuses = error => !!error && ([429, 403, -32005].includes(error.code) || REFUSAL.test(String(error.message || "")));
// Nobody else calls settle while an earlier call may still be running.
export const SETTLE_LEASE_MS = 35_000;
const TIMEOUT_MS = 3000;
const LOOKUP_DELAYS_MS = [1000, 2000, 3000, 4000];
const CONFIRMATIONS = 3;
const ALCHEMY_LOG_BLOCKS = 10; // Alchemy Free refuses more in one eth_getLogs.
const PUBLIC_LOG_BLOCKS = 49_999;
// A public log search starts this long before the order was stored. Base makes at most 5 blocks a second.
const CLOCK_MARGIN_SEC = 600;
const BLOCKS_PER_SEC = 5;
const RECEIPTS_AT_ONCE = 12;
const MAX_RECEIPTS = 48;
const PROBES_PER_ROUND = 11;
const MAX_ROUNDS = 8;
// An expired authorization is only written off once the chain is clearly past it.
const EXPIRY_MARGIN_SEC = 60;
const AUTHORIZATION_CANCELED = "0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81";
const AUTHORIZATION_STATE = "0xe94a0102"; // authorizationState(address,bytes32)

const lower = value => String(value ?? "").toLowerCase();
const hex = n => "0x" + n.toString(16);
const topicOf = address => "0x" + address.slice(2).padStart(64, "0");
const isAlchemy = url => /alchemy\.com/i.test(url);
const HASH = /^0x[0-9a-f]{64}$/;
const isUsed = state => {
  if (!/^0x0*[01]$/.test(state)) throw new Error("Invalid authorization state");
  return BigInt(state) === 1n;
};

const endpoints = env => {
  const own = String(env?.BASE_RPC_URL || "").trim();
  return [...(/^https:\/\//.test(own) ? [own] : []), ...PUBLIC_RPC_URLS];
};

// Sends JSON-RPC calls in one request. The results in their order; throws when one is missing.
async function ask(url, calls, fetchFn) {
  const res = await fetchFn(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(calls.map(([method, ...params], id) => ({ jsonrpc: "2.0", id, method, params }))),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 403 || res.status === 429) throw new Refused("HTTP " + res.status);
  if (!res.ok) throw new Error("HTTP " + res.status);
  const body = await res.json().catch(error => {
    throw error.name === "SyntaxError" ? new Refused("A page instead of data") : error;
  });
  const answers = new Map([].concat(body).map(item => [item.id, item]));
  const refused = [...answers.values()].find(item => refuses(item.error));
  if (refused) throw new Refused(String(refused.error.message || refused.error.code));
  return calls.map(([method], id) => {
    const item = answers.get(id);
    if (!item || item.error || item.result === undefined) throw new Error(item?.error?.message || "No answer to " + method);
    return item.result;
  });
}

// The pause is kept with the orders, so every isolate sees it.
async function paused(env) {
  const row = await env.REPORT_CLAIMS?.prepare("SELECT value FROM kv_store WHERE ns = 'rate' AND key = 'chain-refused'").first();
  return Number(row?.value) > Date.now();
}
async function unlessRefused(env, run, otherwise) {
  if (await paused(env)) return otherwise;
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    console.error("Payment lookup refused:", error.message);
    await env.REPORT_CLAIMS?.prepare("INSERT OR REPLACE INTO kv_store (ns, key, part, value) VALUES ('rate', 'chain-refused', 0, ?1)")
      .bind(Date.now() + REFUSAL_PAUSE_MS).run();
    return otherwise;
  }
}

// Asked before money moves: false while our endpoint refuses, so no payment is taken that could not be
// confirmed. Any other failure does not stop a sale.
export function chainOpen(env, fetchFn) {
  return unlessRefused(env, async () => {
    try {
      await ask(endpoints(env)[0], [["eth_blockNumber"]], fetchFn);
    } catch (error) {
      if (error instanceof Refused) throw error;
    }
    return true;
  }, false);
}

// The transfer to us that one signed payment made: USDC writes AuthorizationUsed right before it.
function transferOf(signed, logs) {
  const at = logs.findIndex(log => !log.removed && lower(log.address) === terms.asset &&
    log.topics[0] === TOPIC_AUTHORIZATION_USED && lower(log.topics[1]) === topicOf(signed.payer) && lower(log.topics[2]) === signed.nonce);
  const log = at < 0 ? null : logs[at + 1];
  if (!log || log.removed || lower(log.address) !== terms.asset || log.topics.length !== 3 || log.topics[0] !== TOPIC_TRANSFER ||
      lower(log.topics[1]) !== topicOf(signed.payer) || lower(log.topics[2]) !== topicOf(terms.payTo) ||
      !/^0x[0-9a-f]{1,64}$/i.test(log.data) || !/^0x[0-9a-f]+$/i.test(log.logIndex) || BigInt(log.data) !== BigInt(terms.amount)) return null;
  return { logIndex: Number(log.logIndex) };
}

// paid (with the transfer), pending, or other: the transaction did not pay us with this authorization.
async function readReceipt(txHash, { signed, env, fetchFn }) {
  for (const url of endpoints(env)) {
    try {
      const [receipt, head] = await ask(url, [["eth_getTransactionReceipt", txHash], ["eth_blockNumber"]], fetchFn);
      if (!receipt || lower(receipt.transactionHash) !== txHash || !HASH.test(lower(receipt.blockHash)) ||
          !Number.isSafeInteger(Number(head)) || !Number.isSafeInteger(Number(receipt.blockNumber)) ||
          Number(receipt.blockNumber) < 1 || Number(head) - Number(receipt.blockNumber) + 1 < CONFIRMATIONS)
        return { state: "pending" };
      const [block] = await ask(url, [["eth_getBlockByNumber", receipt.blockNumber, false]], fetchFn);
      if (lower(block?.hash) !== lower(receipt.blockHash)) return { state: "pending" };
      if (receipt.status !== "0x1") return { state: "other" };
      const transfer = transferOf(signed, receipt.logs);
      return transfer ? { state: "paid", payment: { txHash, payer: signed.payer, ...transfer } } : { state: "other" };
    } catch (error) {
      if (error instanceof Refused) throw error;
      console.error("Receipt lookup failed at one endpoint:", error.message);
    }
  }
  return { state: "pending" };
}

// A receipt can be a few seconds behind the settlement.
export function waitForPayment(txHash, options) {
  return unlessRefused(options.env, () => awaitReceipt(txHash, options), { state: "pending", refused: true });
}

async function awaitReceipt(txHash, { signed, env, fetchFn, sleep }) {
  let found = await readReceipt(txHash, { signed, env, fetchFn });
  for (const delay of LOOKUP_DELAYS_MS) {
    if (found.state !== "pending") break;
    await sleep(delay);
    found = await readReceipt(txHash, { signed, env, fetchFn });
  }
  return found;
}

// used (with txHash), unused, dead (canceled or expired unused: it can never be charged), or unknown.
async function readAuthorization({ signed, order, env, fetchFn }) {
  const payerTopic = topicOf(signed.payer);
  const stateAt = block => ["eth_call", { to: terms.asset, data: AUTHORIZATION_STATE + payerTopic.slice(2) + signed.nonce.slice(2) }, block];
  // The one event that spent the nonce, or undefined.
  const readEvent = async (url, fromBlock, toBlock) => {
    const [logs] = await ask(url, [["eth_getLogs", {
      address: terms.asset, fromBlock: hex(fromBlock), toBlock: hex(toBlock),
      topics: [[TOPIC_AUTHORIZATION_USED, AUTHORIZATION_CANCELED], payerTopic, signed.nonce],
    }]], fetchFn);
    const log = logs.find(l => !l.removed);
    return log && (log.topics[0] === TOPIC_AUTHORIZATION_USED ? { state: "used", txHash: lower(log.transactionHash) } : { state: "dead" });
  };
  // The payment is one of the payer's transfers to us. Its receipt names the nonce.
  const findTransfer = async (url, fromBlock) => {
    const [page] = await ask(url, [["alchemy_getAssetTransfers", {
      fromBlock: hex(fromBlock), toBlock: "latest", fromAddress: signed.payer, toAddress: terms.payTo,
      contractAddresses: [terms.asset], category: ["erc20"], excludeZeroValue: true, maxCount: "0x3e8", order: "asc",
    }]], fetchFn);
    const hashes = [...new Set(page.transfers
      .filter(t => lower(t.from) === signed.payer && lower(t.to) === terms.payTo && lower(t.rawContract?.address) === terms.asset)
      .map(t => lower(t.hash)))].slice(0, MAX_RECEIPTS);
    for (let i = 0; i < hashes.length; i += RECEIPTS_AT_ONCE) {
      const some = hashes.slice(i, i + RECEIPTS_AT_ONCE);
      const receipts = await ask(url, some.map(hash => ["eth_getTransactionReceipt", hash]), fetchFn);
      const at = receipts.findIndex(receipt => receipt?.logs?.some(log => lower(log.address) === terms.asset &&
        log.topics[0] === TOPIC_AUTHORIZATION_USED && lower(log.topics[1]) === payerTopic && lower(log.topics[2]) === signed.nonce));
      if (at >= 0) return { state: "used", txHash: some[at] };
    }
    return undefined;
  };
  // Canceled, spent elsewhere, or not in the index yet: the state of the nonce at older blocks leads
  // to the ten blocks that hold the event.
  const findEvent = async (url, fromBlock, toBlock) => {
    let before = fromBlock - 1, after = toBlock;
    for (let round = 0; after - before > ALCHEMY_LOG_BLOCKS && round < MAX_ROUNDS; round += 1) {
      const gap = after - before;
      const probes = [...new Set(Array.from({ length: PROBES_PER_ROUND }, (_, i) =>
        before + (round ? Math.ceil((gap * (i + 1)) / (PROBES_PER_ROUND + 1)) : Math.floor((gap * i) / PROBES_PER_ROUND))))];
      const states = (await ask(url, probes.map(n => stateAt(hex(n))), fetchFn)).map(isUsed);
      const first = states.indexOf(true);
      if (round === 0 && first === 0) return undefined; // Spent before this order.
      if (first >= 0) after = probes[first];
      before = first < 0 ? probes.at(-1) : probes[first - 1] ?? before;
    }
    return after - before > ALCHEMY_LOG_BLOCKS ? undefined : readEvent(url, before + 1, after);
  };

  let used = false;
  for (const url of endpoints(env)) {
    try {
      const [latest, state] = await ask(url, [["eth_getBlockByNumber", "latest", false], stateAt("latest")], fetchFn);
      const chainTs = Number(latest?.timestamp), head = Number(latest?.number);
      if (!Number.isFinite(chainTs) || !Number.isFinite(head)) continue;
      if (!isUsed(state)) {
        if (used) continue;
        if (chainTs < signed.validBefore) return { state: "unused" };
        // Pin both reads to one confirmed block before allowing a fresh payment.
        if (chainTs < signed.validBefore + EXPIRY_MARGIN_SEC) return { state: "unknown" };
        const tag = hex(head - CONFIRMATIONS + 1);
        const [block, confirmed] = await ask(url, [["eth_getBlockByNumber", tag, false], stateAt(tag)], fetchFn);
        if (isUsed(confirmed)) { used = true; continue; }
        return Number(block?.timestamp) >= signed.validBefore + EXPIRY_MARGIN_SEC ? { state: "dead" } : { state: "unknown" };
      }
      used = true;
      // The payment came after the last block of the report it paid for.
      let found;
      if (isAlchemy(url)) {
        found = await findTransfer(url, order.block).catch(error => { if (error instanceof Refused) throw error; }) ??
          await findEvent(url, order.block, head);
      } else {
        const age = Math.max(0, chainTs - Math.floor(order.claimedAt / 1000)) + CLOCK_MARGIN_SEC;
        const fromBlock = Math.max(order.block, head - age * BLOCKS_PER_SEC);
        found = await readEvent(url, fromBlock, Math.min(head, fromBlock + PUBLIC_LOG_BLOCKS));
      }
      if (found) return found;
      // Used, but this endpoint does not show where.
    } catch (error) {
      if (error instanceof Refused) throw error;
      console.error("Payment lookup failed at one endpoint:", error.message);
    }
  }
  return { state: "unknown", used };
}

// What became of a payment that has an order: paid (with `payment`), unused, dead or unknown.
// While another call may still be settling it, or when `wait` is set, an unused authorization is
// looked at again for up to 10 seconds. `ownSettle`: this call made the last settle call and has its
// answer, so nothing is running.
export function findCharge(options) {
  return unlessRefused(options.env, () => searchCharge(options), { state: "unknown", refused: true });
}

async function searchCharge({ signed, order, env, fetchFn, sleep, now, wait = false, ownSettle = false }) {
  // An endpoint that failed is left out for the rest of the search, our own after the second time.
  const failures = new Map(), own = endpoints(env)[0];
  const readFn = async (url, init) => {
    const failed = failures.get(url) ?? 0;
    if (failed >= (url === own ? 2 : 1)) throw new Error("this endpoint failed a moment ago");
    failures.set(url, failed + 1);
    const res = await fetchFn(url, init);
    if (res.ok) failures.set(url, failed);
    return res;
  };
  // A pending hash may be replaced. A missing or unrelated receipt alone cannot rule out payment.
  if (HASH.test(order.txHash)) {
    const receipt = await readReceipt(order.txHash, { signed, env, fetchFn: readFn });
    if (receipt.state === "paid") return receipt;
  }
  let found = null;
  let looks = 0;
  for (let i = 0; !found; i += 1) {
    const read = await readAuthorization({ signed, order, env, fetchFn: readFn });
    const settling = !ownSettle && now() - order.settleAt < SETTLE_LEASE_MS;
    if (read.state === "unused" && (settling || wait) && i < LOOKUP_DELAYS_MS.length) await sleep(LOOKUP_DELAYS_MS[i]);
    // Spent a moment ago, and the block is not on every node yet.
    else if (read.used && (looks += 1) === 1) await sleep(LOOKUP_DELAYS_MS[1]);
    else found = read.state === "unused" && settling && !wait ? { state: "unknown" } : read;
  }
  if (found.state !== "used") return found;
  const receipt = await awaitReceipt(found.txHash, { signed, env, fetchFn: readFn, sleep });
  if (receipt.state === "paid") return receipt;
  // Spent on something else, so nothing was paid to us.
  return { state: receipt.state === "other" ? "dead" : "unknown" };
}
