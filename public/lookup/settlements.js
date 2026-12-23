import { liveReport } from "../live-report.js";
import {
  ALL_CLASSES,
  HIGH_NONCE_FUNDER_CUTOFF,
  MAX_PAYTO_OUTGOING_RECIPIENTS,
  USDC_BASE,
  ZERO_ADDRESS,
  classifyPayer,
  computeTopPayerStats,
  evaluateOperatorTest,
  extractPayerFeatures,
} from "./classifier.js";
import { FACILITATOR_MAP, SHARED_PAYTO_ADDRESSES } from "./registry.js";

export const DEFAULT_RPC_URL = "https://base-rpc.publicnode.com";
export const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const TOPIC_AUTHORIZATION_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";

// x402 upto scheme: x402UptoPermit2Proxy emits Settled() / SettledWithPermit() after Permit2 moves USDC.
// Same rule as src/log_parser.py extract_upto_transfer_from_receipt.
export const UPTO_PERMIT2_PROXY = "0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002";
export const TOPIC_UPTO_SETTLED = "0x97088ec3606cfe8cc112180570d03fcde05f9b8e1bfef8e27784eaf5dd5691b6";
export const TOPIC_UPTO_SETTLED_WITH_PERMIT = "0xde5b89d10fc800c459329c382fabfcad0be0ed7e5328e01fae04e507b09ef5d8";
const UPTO_SETTLED_TOPICS = new Set([TOPIC_UPTO_SETTLED, TOPIC_UPTO_SETTLED_WITH_PERMIT]);

// x402 batch-settlement contracts (x402-foundation/x402 contracts/evm), same list as src/log_parser.py.
// Deposits go buyer -> collector -> escrow; the escrow pays sellers and refunds buyers. None of them is a
// buyer or a seller, and a refund from escrow is not wallet funding.
export const BATCH_ESCROW = "0x4020074e9df2ce1dee5a9c1b5c3f541d02a10003";
export const BATCH_SETTLEMENT_ADDRESSES = new Set([
  BATCH_ESCROW,
  "0x4020806089470a89826cb9fb1f4059150b550004",
  "0x4020425faf3b746c082c2f942b4e5159887b0005",
]);

export const EIP3009_SELECTORS = {
  "0xe3ee160e": "transferWithAuthorization",
  "0xcf092995": "transferWithAuthorization_bytes",
  "0xef55bec6": "receiveWithAuthorization",
  "0x88b7ab63": "receiveWithAuthorization_bytes",
};

export const CHUNK_BLOCKS = 50000;
export const LOG_BATCH_CHUNKS = 15;
export const TX_BATCH_SIZE = 150;
export const PROFILE_BATCH_SIZE = 75;
export const MAX_TRACE_BLOCKS = 1500000; // ~3.5 days at 0.2s/block for bounded operator-test funding trace
export const LOOKBACK_DAYS = 30;
export const BLOCKS_PER_DAY = 432000; // Base 0.2s blocks
export const DEFAULT_LOOKBACK_BLOCKS = LOOKBACK_DAYS * BLOCKS_PER_DAY;
export const MAX_SETTLEMENTS = 5000;
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export class LookupError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isValidBaseAddress(raw) {
  return typeof raw === "string" && /^0x[a-fA-F0-9]{40}$/.test(raw.trim());
}

export function normalizeAddress(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  if (s.startsWith("0x")) s = s.slice(2);
  if (s.length === 64) s = s.slice(-40);
  if (s.length !== 40 || !/^[a-f0-9]{40}$/.test(s)) return "";
  return "0x" + s;
}

export function padAddressTopic(addr) {
  const clean = normalizeAddress(addr).slice(2);
  return "0x" + "0".repeat(24) + clean;
}

export function decodeEip3009Calldata(txInput) {
  if (!txInput || typeof txInput !== "string" || !txInput.startsWith("0x")) return null;
  const selector = txInput.slice(0, 10).toLowerCase();
  const method = EIP3009_SELECTORS[selector];
  if (!method) return null;
  const hexBody = txInput.slice(10);
  if (hexBody.length < 192) return null;
  const payer = normalizeAddress("0x" + hexBody.slice(0, 64));
  const payTo = normalizeAddress("0x" + hexBody.slice(64, 128));
  const rawValue = BigInt("0x" + hexBody.slice(128, 192));
  if (!payer || !payTo) return null;
  return {
    method,
    payer,
    pay_to: payTo,
    amount_usdc: Number(rawValue) / 1_000_000,
  };
}

export function matchFacilitator(txFrom, txTo, facilitatorMap = FACILITATOR_MAP) {
  const frm = normalizeAddress(txFrom);
  if (frm && facilitatorMap[frm]) return { name: facilitatorMap[frm], address: frm };
  const to = normalizeAddress(txTo);
  if (to && facilitatorMap[to]) return { name: facilitatorMap[to], address: to };
  return null;
}

export function hasAuthorizationUsedForPayer(receipt, expectedPayer, usdcAddress = USDC_BASE) {
  if (!receipt || !Array.isArray(receipt.logs)) return false;
  const targetUsdc = normalizeAddress(usdcAddress);
  const targetPayer = normalizeAddress(expectedPayer);
  for (const log of receipt.logs) {
    if (normalizeAddress(log.address) !== targetUsdc) continue;
    const topics = log.topics || [];
    if (topics.length < 3) continue;
    if (String(topics[0] || "").toLowerCase() !== TOPIC_AUTHORIZATION_USED) continue;
    if (normalizeAddress(topics[1]) === targetPayer) return true;
  }
  return false;
}

const logIndexOf = (log) =>
  typeof log.logIndex === "string" ? parseInt(log.logIndex, 16) : Number(log.logIndex ?? -1);

// Log indexes of USDC Transfer logs settled by the upto proxy in this receipt: for each proxy
// Settled log, the last USDC Transfer before it and after the previous Settled log.
export function uptoSettledTransferLogIndexes(receipt, usdcAddress = USDC_BASE) {
  const out = new Set();
  if (!receipt || !Array.isArray(receipt.logs)) return out;
  if (receipt.status !== undefined && !["0x1", "1", 1].includes(receipt.status)) return out;
  const targetUsdc = normalizeAddress(usdcAddress);
  const logs = [...receipt.logs].sort((a, b) => logIndexOf(a) - logIndexOf(b));
  let candidate = null;
  for (const log of logs) {
    const addr = normalizeAddress(log.address);
    const topics = log.topics || [];
    const topic0 = String(topics[0] || "").toLowerCase();
    if (addr === UPTO_PERMIT2_PROXY && UPTO_SETTLED_TOPICS.has(topic0)) {
      if (candidate !== null) out.add(candidate);
      candidate = null;
    } else if (addr === targetUsdc && topics.length >= 3 && topic0 === TOPIC_TRANSFER) {
      candidate = logIndexOf(log);
    }
  }
  return out;
}

export function parseTransferLog(log, usdcAddress = USDC_BASE) {
  if (!log || normalizeAddress(log.address) !== normalizeAddress(usdcAddress)) return null;
  const topics = log.topics || [];
  if (topics.length < 3 || String(topics[0] || "").toLowerCase() !== TOPIC_TRANSFER) return null;
  const from = normalizeAddress(topics[1]);
  const to = normalizeAddress(topics[2]);
  if (!from || !to) return null;
  const rawVal = BigInt(log.data && log.data !== "0x" ? log.data : "0x0");
  const amountUsdc = Number(rawVal) / 1_000_000;
  const blockNumber = typeof log.blockNumber === "string" ? parseInt(log.blockNumber, 16) : Number(log.blockNumber || 0);
  const blockTimestamp =
    log.blockTimestamp !== undefined && log.blockTimestamp !== null
      ? typeof log.blockTimestamp === "string"
        ? parseInt(log.blockTimestamp, 16)
        : Number(log.blockTimestamp)
      : null;
  return {
    tx_hash: String(log.transactionHash || "").toLowerCase(),
    block_number: blockNumber,
    timestamp: blockTimestamp,
    payer: from,
    pay_to: to,
    amount_usdc: Math.round(amountUsdc * 1_000_000) / 1_000_000,
    log_index: typeof log.logIndex === "string" ? parseInt(log.logIndex, 16) : Number(log.logIndex || 0),
  };
}

export function filterAndBuildSettlements({
  transfers,
  txByHash,
  receiptByHash,
  facilitatorMap = FACILITATOR_MAP,
  usdcAddress = USDC_BASE,
}) {
  const out = [];
  const seen = new Set();
  for (const tr of transfers) {
    if (!tr || tr.amount_usdc <= 0 || !tr.timestamp) continue;
    const tx = txByHash.get(tr.tx_hash);
    if (!tx) continue;
    if (BATCH_SETTLEMENT_ADDRESSES.has(tr.payer) || BATCH_SETTLEMENT_ADDRESSES.has(tr.pay_to)) continue;
    const fac = matchFacilitator(tx.from, tx.to, facilitatorMap);
    if (!fac) continue;

    let method = null;
    let scheme = "eip3009";
    if (normalizeAddress(tx.to) === normalizeAddress(usdcAddress)) {
      const decoded = decodeEip3009Calldata(tx.input);
      if (!decoded || decoded.payer !== tr.payer || decoded.amount_usdc <= 0) continue;
      method = decoded.method;
    } else {
      const receipt = receiptByHash.get(tr.tx_hash);
      if (hasAuthorizationUsedForPayer(receipt, tr.payer, usdcAddress)) {
        method = "proxy_eip3009";
      } else if (tr.payer !== tr.pay_to && uptoSettledTransferLogIndexes(receipt, usdcAddress).has(tr.log_index)) {
        method = "upto_permit2";
        scheme = "upto";
      } else {
        continue;
      }
    }

    const dedupKey = `${tr.tx_hash}:${tr.payer}:${tr.pay_to}:${tr.amount_usdc}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    out.push({
      tx_hash: tr.tx_hash,
      block_number: tr.block_number,
      timestamp: tr.timestamp,
      payer: tr.payer,
      pay_to: tr.pay_to,
      amount_usdc: tr.amount_usdc,
      facilitator: fac.name,
      facilitator_address: fac.address,
      method,
      scheme,
    });
  }
  return out;
}

export function aggregateLookupResult({
  payTo,
  settlements,
  payerProfiles,
  operatorTestMatches,
  truncated = false,
  scannedFromBlock = 0,
  scannedToBlock = 0,
  requestCount = 0,
  elapsedMs = 0,
}) {
  const normPayTo = normalizeAddress(payTo);
  const byPayer = new Map();
  let totalUsdc = 0;
  let firstTs = Infinity;
  let lastTs = 0;
  const coveredHoursSet = new Set();

  for (const s of settlements) {
    totalUsdc += Number(s.amount_usdc || 0);
    if (s.timestamp < firstTs) firstTs = s.timestamp;
    if (s.timestamp > lastTs) lastTs = s.timestamp;
    coveredHoursSet.add(new Date(s.timestamp * 1000).getUTCHours());
    const arr = byPayer.get(s.payer);
    if (arr) arr.push(s);
    else byPayer.set(s.payer, [s]);
  }

  // Full-scan window covers the 24h UTC clock (H = 24), so 24/7 spread (>= 15/24h) does not
  // falsely fire on short sub-24h slices when the 5,000-settlement cap is hit.
  const coveredUtcHours = 24;

  const payerCounts = Object.fromEntries(ALL_CLASSES.map((c) => [c, 0]));
  const settlementCounts = Object.fromEntries(ALL_CLASSES.map((c) => [c, 0]));
  const payerSettlementCounts = {};
  const classifiedPayers = [];

  for (const [payer, list] of byPayer.entries()) {
    const profile = payerProfiles.get(payer) || { code: "0x", nonce: 0 };
    const opMatch = operatorTestMatches.get(payer) || null;
    const features = extractPayerFeatures({
      address: payer,
      settlements: list,
      walletCode: profile.code,
      nonX402TxCount: profile.nonce,
      operatorTestReason: opMatch ? opMatch.reason : null,
      sharedPaytoAddresses: SHARED_PAYTO_ADDRESSES,
    });
    const classified = classifyPayer(features, coveredUtcHours, opMatch ? opMatch.reason : null);
    payerCounts[classified.class] += 1;
    settlementCounts[classified.class] += list.length;
    payerSettlementCounts[payer] = list.length;
    classifiedPayers.push(classified);
  }

  classifiedPayers.sort((a, b) => {
    if (b.payments !== a.payments) return b.payments - a.payments;
    return b.usdc_volume - a.usdc_volume;
  });

  const distinctPayers = classifiedPayers.length;
  const totalSettlements = settlements.length;
  const topStats = computeTopPayerStats(payerSettlementCounts, totalSettlements);
  const classifiedTotal = distinctPayers - payerCounts.insufficient_data;
  const payerSharesAll = {};
  const payerSharesClassified = {};
  for (const c of ALL_CLASSES) {
    payerSharesAll[c] = distinctPayers > 0 ? Math.round((payerCounts[c] / distinctPayers) * 10000) / 10000 : 0;
    if (c !== "insufficient_data") {
      payerSharesClassified[c] =
        classifiedTotal > 0 ? Math.round((payerCounts[c] / classifiedTotal) * 10000) / 10000 : 0;
    }
  }

  return {
    pay_to: normPayTo,
    settlements_count: totalSettlements,
    usdc_total: Math.round(totalUsdc * 1_000_000) / 1_000_000,
    unique_payers: distinctPayers,
    classified_payers: classifiedTotal,
    first_timestamp: firstTs < Infinity ? firstTs : null,
    last_timestamp: lastTs > 0 ? lastTs : null,
    first_date: firstTs < Infinity ? new Date(firstTs * 1000).toISOString().replace(/\.\d{3}Z$/, " UTC") : null,
    last_date: lastTs > 0 ? new Date(lastTs * 1000).toISOString().replace(/\.\d{3}Z$/, " UTC") : null,
    payer_counts: payerCounts,
    settlement_counts: settlementCounts,
    payer_shares_all: payerSharesAll,
    payer_shares_classified: payerSharesClassified,
    ...topStats,
    payers: classifiedPayers,
    truncated,
    scanned_from_block: scannedFromBlock,
    scanned_to_block: scannedToBlock,
    request_count: requestCount,
    elapsed_ms: elapsedMs,
  };
}

export class RpcClient {
  constructor(url = DEFAULT_RPC_URL, fetchFn = null) {
    this.url = url;
    this.fetchFn = fetchFn || ((...args) => globalThis.fetch(...args));
    this.requestCount = 0;
    this.deadline = Date.now() + 300000;
  }

  async post(payload, retries = 3) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) throw new LookupError("TIMEOUT", "Live scan timed out.");
      this.requestCount += 1;
      try {
        const resp = await this.fetchFn(this.url, {
          signal: AbortSignal.timeout(Math.min(remaining, 45000)),
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        // A refusal is never retried: the caller stops and reports it.
        if (resp.status === 429) {
          throw Object.assign(new LookupError("RATE_LIMITED", "Source rate-limited: try again later"), { refused: true });
        }
        if (resp.status >= 500) {
          lastErr = new LookupError("RATE_LIMITED", "Source rate-limited: try again later");
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
            continue;
          }
          throw lastErr;
        }
        if (!resp.ok) {
          throw Object.assign(new LookupError("RPC_ERROR", `Upstream RPC returned HTTP ${resp.status}`), { refused: true });
        }
        let data;
        try {
          data = await resp.json();
        } catch (err) {
          // A whole reply that is not JSON is a challenge or warning page, not a dropped connection.
          if (err.name !== "SyntaxError") throw err;
          throw Object.assign(new LookupError("RPC_ERROR", "Upstream RPC sent a page instead of data."), { refused: true });
        }
        return data;
      } catch (err) {
        if (err.name === "TimeoutError") throw new LookupError("TIMEOUT", "Live scan timed out.");
        if (err instanceof LookupError) {
          lastErr = err;
          if (attempt < retries && err.code === "RATE_LIMITED" && !err.refused) continue;
          throw err;
        }
        lastErr = new LookupError("NETWORK_ERROR", err.message || "Network error");
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          continue;
        }
        throw lastErr;
      }
    }
    throw lastErr || new LookupError("RPC_ERROR", "Upstream RPC failed");
  }

  async single(method, params) {
    const res = await this.post({ jsonrpc: "2.0", id: 1, method, params });
    if (res && res.error) {
      const msg = String(res.error.message || "");
      if (/rate|limit|429/i.test(msg)) throw new LookupError("RATE_LIMITED", "Source rate-limited: try again later");
      throw new LookupError("RPC_ERROR", msg || "RPC error");
    }
    if (res?.result == null) throw new LookupError("INCOMPLETE", "Missing RPC result.");
    return res.result;
  }

  async batch(calls, retryMissing = true) {
    if (!calls.length) return [];
    const payload = calls.map(([method, params], idx) => ({
      jsonrpc: "2.0",
      id: idx + 1,
      method,
      params,
    }));
    const res = await this.post(payload);
    if (!Array.isArray(res)) {
      if (res?.error) {
        const msg = String(res.error.message || "");
        if (/rate|limit|429/i.test(msg)) throw new LookupError("RATE_LIMITED", "Source rate-limited: try again later");
        throw new LookupError("RPC_ERROR", msg);
      }
      throw new LookupError("RPC_ERROR", "Expected JSON-RPC batch array");
    }
    const byId = new Map(res.map((item) => [item.id, item]));
    const missing = [];
    const results = calls.map(([method], idx) => {
      const item = byId.get(idx + 1);
      if (item?.error && /rate|limit|429/i.test(item.error.message)) {
        throw new LookupError("RATE_LIMITED", "Source rate-limited: try again later");
      }
      if (item?.error || item?.result == null || (method === "eth_getLogs" && !Array.isArray(item.result)))
        missing.push(idx);
      return item?.result;
    });
    if (missing.length) {
      if (!retryMissing) throw new LookupError("INCOMPLETE", "Incomplete live scan. Try again later.");
      const retry = await this.batch(missing.map(i => calls[i]), false);
      missing.forEach((index,i) => { results[index] = retry[i]; });
    }
    return results;
  }
}

// Browser-only reads. The server's ScanRpc owns its own provider and retry policy.
class LookupReads extends RpcClient {
  async single(method, params) {
    return (await this.read([[method, params]], false))[0];
  }

  async batch(calls) {
    return this.read(calls, true);
  }

  async read(calls, batch) {
    const incomplete = () => new LookupError("INCOMPLETE", "Incomplete live scan. Try again later.");
    const results = new Array(calls.length);
    let pending = calls.map(([method, params], index) => ({method, params, index}));
    for (let attempt = 0; pending.length && attempt < 3; attempt++) {
      if (attempt) {
        const delay = (400 + Math.random() * 400) * 2 ** (attempt - 1);
        await new Promise(resolve => setTimeout(resolve, Math.min(delay, Math.max(0, this.deadline - Date.now()))));
      }
      // Parallel reads share this client, so one refusal stops the others too.
      if (this.refusal) throw this.refusal;
      const payload = pending.map(({method, params}, i) => ({jsonrpc:"2.0", id:i+1, method, params}));
      let data;
      try {
        data = await super.post(batch ? payload : payload[0], 0);
      } catch (err) {
        if (err.refused) this.refusal = err;
        if (err.refused || err.code === "RPC_ERROR") throw err;
        if (attempt === 2 || Date.now() >= this.deadline) throw incomplete();
        continue;
      }
      if (batch && !Array.isArray(data) && !data?.error) throw incomplete();
      const rows = batch && Array.isArray(data) ? data : [data];
      const byId = new Map();
      for (const row of rows) {
        if (row?.id == null && row?.error) continue;
        if (!Number.isInteger(row?.id) || row.id < 1 || row.id > pending.length || byId.has(row.id)) throw incomplete();
        byId.set(row.id, row);
      }
      const next = [];
      for (const [i, call] of pending.entries()) {
        const row = byId.get(i+1);
        const error = row?.error || data?.error;
        const logs = call.method === "eth_getLogs";
        if (logs && /exceeds max results|too many results|query returned more than/i.test(error?.message)) {
          const [filter] = call.params;
          const from = Number(filter.fromBlock), to = Number(filter.toBlock);
          if (from >= to || attempt === 2) throw incomplete();
          const mid = Math.floor((from + to) / 2);
          for (const [lo, hi] of [[from, mid], [mid + 1, to]]) {
            next.push({...call, params:[{...filter, fromBlock:"0x"+lo.toString(16), toBlock:"0x"+hi.toString(16)}]});
          }
        } else if (error && (error.code === 429 || /rate.?limit|too many requests|limit exceeded|capacity|forbidden|captcha/i.test(error.message))) {
          this.refusal = new LookupError("RATE_LIMITED", "Source rate-limited: try again later");
          throw this.refusal;
        } else if (error || row?.result == null || (logs && !Array.isArray(row.result))) {
          if ([-32600,-32601,-32602].includes(error?.code)) throw incomplete();
          next.push(call);
        } else if (logs) {
          const [filter] = call.params;
          for (const log of row.result) {
            const block = Number(log?.blockNumber);
            if (!Number.isSafeInteger(block) || block < Number(filter.fromBlock) || block > Number(filter.toBlock) || log.removed) throw incomplete();
          }
          results[call.index] = (results[call.index] || []).concat(row.result);
        } else {
          const value = row.result;
          if (call.method === "eth_getTransactionByHash" && (!isValidBaseAddress(value.from) || !isValidBaseAddress(value.to) || typeof value.input !== "string")) throw incomplete();
          if (call.method === "eth_getTransactionReceipt" && !Array.isArray(value.logs)) throw incomplete();
          if (call.method === "eth_getTransactionCount" && !/^0x[0-9a-f]+$/i.test(value)) throw incomplete();
          if (call.method === "eth_getCode" && !/^0x[0-9a-f]*$/i.test(value)) throw incomplete();
          results[call.index] = value;
        }
      }
      pending = next;
      if (pending.length > 1) batch = true;
    }
    if (pending.length) throw incomplete();
    return results;
  }
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function readCache(payTo) {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(`x402_lookup_${payTo}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || Date.now() - parsed.cachedAt > CACHE_TTL_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function writeCache(payTo, data) {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(`x402_lookup_${payTo}`, JSON.stringify({ cachedAt: Date.now(), data }));
  } catch {
    // Ignore storage quota errors
  }
}

// Data only: escrow payouts are sales this scan cannot count (one transfer can cover many buyers), so a
// zero payment count next to them is "not measured", not "no sales".
export function markBatchSettlement(result, transfers) {
  const payouts = transfers.filter((t) => t.payer === BATCH_ESCROW).length;
  if (payouts) {
    result.batch_settlement_payouts = payouts;
    result.coverage = "batch_settlement_not_counted";
  }
  return result;
}

export async function lookupPayToAddress(rawAddress, options = {}) {
  const {
    rpcUrl = DEFAULT_RPC_URL,
    lookbackBlocks = DEFAULT_LOOKBACK_BLOCKS,
    maxSettlements = MAX_SETTLEMENTS,
    onProgress = null,
    skipCache = false,
    fetchFn = null,
  } = options;

  if (!isValidBaseAddress(rawAddress)) {
    throw new LookupError("INVALID_ADDRESS", "Enter a valid Base address (0x followed by 40 hex characters).");
  }
  const payTo = normalizeAddress(rawAddress);
  if (!skipCache && !options.endBlock) {
    const cached = readCache(payTo);
    if (cached?.report?.complete || cached?.truncated) return { ...cached, from_cache: true };
  }

  const t0 = Date.now();
  const rpc = new LookupReads(rpcUrl, fetchFn);
  const emit = (msg, pct = null, extra = {}) => {
    if (typeof onProgress === "function") {
      onProgress({ message: msg, pct, requests: rpc.requestCount, elapsedMs: Date.now() - t0, ...extra });
    }
  };

  emit("Checking latest Base block…", 5);
  const latestHex = await rpc.single("eth_blockNumber", []);
  if (!/^0x[0-9a-f]+$/i.test(latestHex)) throw new LookupError("INCOMPLETE", "Missing block height.");
  const latestBlock = options.endBlock || Number(latestHex);
  if (latestBlock > Number(latestHex)) throw new LookupError("INCOMPLETE", "Future block height.");
  if (!Number.isSafeInteger(latestBlock)) throw new LookupError("INCOMPLETE", "Missing block height.");
  const startBlock = Math.max(0, latestBlock - lookbackBlocks + 1);
  const payToTopic = padAddressTopic(payTo);
  const totalLookback = Math.max(1, latestBlock - startBlock + 1);
  const lookbackDaysLabel = Math.max(1, Math.round(totalLookback / BLOCKS_PER_DAY));

  // Build 50k-block chunks backwards from latestBlock
  const chunks = [];
  for (let to = latestBlock; to >= startBlock; to -= CHUNK_BLOCKS) {
    const from = Math.max(startBlock, to - CHUNK_BLOCKS + 1);
    chunks.push([from, to]);
  }

  const allTransfers = [];
  let runningUsdc = 0;
  const runningPayers = new Set();
  let scannedFromBlock = latestBlock;
  let hitTransferCap = false;

  // Read newest first. Dense sellers can hit the cap in a handful of chunks.
  const seen = new Set();
  let dense = true;
  for (let offset = 0; offset < chunks.length;) {
    const width = dense ? 1 : LOG_BATCH_CHUNKS;
    const group = chunks.slice(offset, offset + width);
    const calls = group.map(([from, to]) => ["eth_getLogs", [{
      address: USDC_BASE, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16),
      topics: [TOPIC_TRANSFER, null, payToTopic],
    }]]);
    const pages = width === 1 ? [await rpc.single(...calls[0])] : await rpc.batch(calls);
    for (const [i, logs] of pages.entries()) {
      scannedFromBlock = group[i][0];
      for (const log of logs) {
        if (!/^0x[0-9a-f]+$/i.test(log.data)) throw new LookupError("INCOMPLETE", "Missing transfer amount.");
        const tr = parseTransferLog(log);
        if (!tr?.timestamp || !/^0x[0-9a-f]{64}$/.test(tr.tx_hash) || tr.pay_to !== payTo || logIndexOf(log) < 0 ||
            !Number.isSafeInteger(logIndexOf(log))) {
          throw new LookupError("INCOMPLETE", "Incomplete transfer details. Try again later.");
        }
        const key = tr.tx_hash + ":" + tr.log_index;
        if (seen.has(key)) continue;
        seen.add(key);
        allTransfers.push(tr);
        runningUsdc += tr.amount_usdc;
        runningPayers.add(tr.payer);
      }
      if (allTransfers.length >= maxSettlements) {
        hitTransferCap = true;
        break;
      }
    }
    dense = pages.at(-1).length >= 500;
    offset += group.length;
    const scanned = latestBlock - scannedFromBlock + 1;
    const scannedDays = Math.floor(scanned / BLOCKS_PER_DAY);
    const pct = Math.max(5, Math.floor(95 * scanned / totalLookback));
    emit(`Checked ${scanned.toLocaleString()} of ${totalLookback.toLocaleString()} blocks`, pct, {
      scannedDays, totalDays: lookbackDaysLabel,
      partial: { transfersCount: allTransfers.length, usdcSoFar: runningUsdc, uniquePayersSoFar: runningPayers.size },
    });
    if (hitTransferCap) break;
  }

  // Sort newest-first and cap at maxSettlements before tx lookups
  allTransfers.sort((a, b) => {
    if (b.block_number !== a.block_number) return b.block_number - a.block_number;
    return b.log_index - a.log_index;
  });
  const cappedTransfers = allTransfers.slice(0, maxSettlements);
  if (hitTransferCap) scannedFromBlock = cappedTransfers.at(-1).block_number;

  if (cappedTransfers.length === 0) {
    const emptyResult = aggregateLookupResult({
      payTo,
      settlements: [],
      payerProfiles: new Map(),
      operatorTestMatches: new Map(),
      truncated: false,
      scannedFromBlock,
      scannedToBlock: latestBlock,
      requestCount: rpc.requestCount,
      elapsedMs: Date.now() - t0,
    });
    if (!options.endBlock) writeCache(payTo, emptyResult);
    return emptyResult;
  }

  const settlements = await verifyTransfers(cappedTransfers, rpc, emit);
  if (settlements.length === 0) {
    if (hitTransferCap) throw new LookupError("INCOMPLETE", "Transfer limit reached. The scan could not verify this address.");
    const emptyResult = markBatchSettlement(aggregateLookupResult({
      payTo,
      settlements: [],
      payerProfiles: new Map(),
      operatorTestMatches: new Map(),
      truncated: false,
      scannedFromBlock,
      scannedToBlock: latestBlock,
      requestCount: rpc.requestCount,
      elapsedMs: Date.now() - t0,
    }), allTransfers);
    if (!options.endBlock) writeCache(payTo, emptyResult);
    return emptyResult;
  }

  const result = await finishScan({payTo, settlements, rpc, allTransfers, latestBlock, scannedFromBlock,
    startBlock, hitTransferCap, maxSettlements, t0, emit});
  markBatchSettlement(result, allTransfers);
  if (!options.endBlock) writeCache(payTo, result);
  return result;
}

export async function verifyTransfers(cappedTransfers, rpc, emit = () => {}) {
  // Batch fetch transactions to verify facilitator + EIP-3009
  const uniqueTxHashes = [...new Set(cappedTransfers.map((t) => t.tx_hash))];
  emit(`Verifying ${uniqueTxHashes.length.toLocaleString()} transactions…`, 96);
  const txBatches = [];
  for (let i = 0; i < uniqueTxHashes.length; i += TX_BATCH_SIZE) {
    txBatches.push(uniqueTxHashes.slice(i, i + TX_BATCH_SIZE));
  }
  const txByHash = new Map();
  await runPool(txBatches, 2, async (batch) => {
    const results = await rpc.batch(batch.map((h) => ["eth_getTransactionByHash", [h]]));
    for (let i = 0; i < batch.length; i += 1) {
      if (results[i]) txByHash.set(batch[i], results[i]);
    }
  });

  // Identify proxy candidates needing receipts
  const proxyHashes = [];
  for (const h of uniqueTxHashes) {
    const tx = txByHash.get(h);
    if (!tx) continue;
    if (!matchFacilitator(tx.from, tx.to)) continue;
    if (normalizeAddress(tx.to) !== USDC_BASE) {
      proxyHashes.push(h);
    }
  }

  const receiptByHash = new Map();
  if (proxyHashes.length > 0) {
    emit(`Checking ${proxyHashes.length.toLocaleString()} proxy settlement receipts…`, 97);
    const rcptBatches = [];
    for (let i = 0; i < proxyHashes.length; i += TX_BATCH_SIZE) {
      rcptBatches.push(proxyHashes.slice(i, i + TX_BATCH_SIZE));
    }
    await runPool(rcptBatches, 2, async (batch) => {
      const results = await rpc.batch(batch.map((h) => ["eth_getTransactionReceipt", [h]]));
      for (let i = 0; i < batch.length; i += 1) {
        if (results[i]) receiptByHash.set(batch[i], results[i]);
      }
    });
  }

  return filterAndBuildSettlements({
    transfers: cappedTransfers,
    txByHash,
    receiptByHash,
  });

}

export function buildScanReport({
  payTo,
  settlements,
  payerProfiles,
  payToFunded,
  payToFunders,
  payerFundersMap,
  excludedFunders,
  latestBlock,
  scannedFromBlock,
  startBlock,
  hitTransferCap = false,
  maxSettlements = MAX_SETTLEMENTS,
  requestCount = 0,
  elapsedMs = 0,
}) {
  const uniquePayers = [...new Set(settlements.map((s) => s.payer))];
  const excluded = new Set(excludedFunders);
  if (payToFunded.size > MAX_PAYTO_OUTGOING_RECIPIENTS) {
    excluded.add(payTo);
  }
  const realFunders = (set) => new Set([...set].filter((a) => !BATCH_SETTLEMENT_ADDRESSES.has(a)));
  payToFunders = realFunders(payToFunders);
  payerFundersMap = new Map([...payerFundersMap].map(([payer, set]) => [payer, realFunders(set)]));
  const payToFundersMap = new Map([[payTo, payToFunders]]);
  const payToFundedMap = new Map([[payTo, payToFunded]]);
  const operatorTestMatches = new Map();
  for (const payer of uniquePayers) {
    const match = evaluateOperatorTest({
      payer,
      paidPayTos: new Set([payTo]),
      payerFunders: payerFundersMap.get(payer) || new Set(),
      payToFundersMap,
      payToFundedMap,
      excludedFunders: [...excluded],
    });
    if (match) operatorTestMatches.set(payer, match);
  }

  const result = aggregateLookupResult({
    payTo,
    settlements,
    payerProfiles,
    operatorTestMatches,
    truncated: hitTransferCap || settlements.length >= maxSettlements,
    scannedFromBlock,
    scannedToBlock: latestBlock,
    requestCount,
    elapsedMs,
  });
  if (scannedFromBlock === startBlock && !result.truncated) {
    result.report = liveReport(result, settlements, {
      operatorTestMatches,
      payerFundersMap,
      excludedFunders: excluded,
      payerProfiles,
    });
  }
  return result;
}

export async function finishScan({payTo, settlements, rpc, allTransfers, latestBlock, scannedFromBlock,
  startBlock, hitTransferCap = false, maxSettlements = MAX_SETTLEMENTS, t0 = Date.now(), emit = () => {}}) {
  const payToTopic = padAddressTopic(payTo);
  const blockTag = "0x" + latestBlock.toString(16);
  // Fetch payer wallet bytecode + non-x402 nonce
  const uniquePayers = [...new Set(settlements.map((s) => s.payer))];
  emit(`Inspecting ${uniquePayers.length.toLocaleString()} unique payers…`, 98);
  const payerProfiles = new Map();
  const profileBatches = [];
  for (let i = 0; i < uniquePayers.length; i += PROFILE_BATCH_SIZE) {
    profileBatches.push(uniquePayers.slice(i, i + PROFILE_BATCH_SIZE));
  }
  await runPool(profileBatches, 2, async (batch) => {
    const calls = [];
    for (const p of batch) {
      calls.push(["eth_getCode", [p, blockTag]]);
      calls.push(["eth_getTransactionCount", [p, blockTag]]);
    }
    const results = await rpc.batch(calls);
    for (let i = 0; i < batch.length; i += 1) {
      const code = results[i * 2] || "0x";
      const nonceHex = results[i * 2 + 1] || "0x0";
      payerProfiles.set(batch[i], {
        code,
        nonce: parseInt(nonceHex, 16) || 0,
      });
    }
  });

  // Bounded operator-test funding trace over the latest MAX_TRACE_BLOCKS of the settlement window
  const minSettlementBlock = settlements.reduce((m, s) => Math.min(m, s.block_number), latestBlock);
  const maxSettlementBlock = settlements.reduce((m, s) => Math.max(m, s.block_number), 0);
  const traceStartBlock = Math.max(minSettlementBlock, maxSettlementBlock - MAX_TRACE_BLOCKS + 1);
  const traceChunks = [];
  for (let to = maxSettlementBlock; to >= traceStartBlock; to -= CHUNK_BLOCKS) {
    traceChunks.push([Math.max(traceStartBlock, to - CHUNK_BLOCKS + 1), to]);
  }
  const traceGroups = [];
  for (let i = 0; i < traceChunks.length; i += 5) {
    traceGroups.push(traceChunks.slice(i, i + 5));
  }

  emit("Running bounded operator-test funding trace…", 99);
  const payToFunded = new Set();
  // Reuse already-scanned incoming USDC transfers to payTo (zero extra RPC calls)
  const payToFunders = new Set(allTransfers.map((t) => t.payer).filter((a) => a && a !== ZERO_ADDRESS));
  const payerFundersMap = new Map(uniquePayers.map((p) => [p, new Set()]));

  const payerTopicBatches = [];
  for (let i = 0; i < uniquePayers.length; i += 300) {
    payerTopicBatches.push(uniquePayers.slice(i, i + 300).map(padAddressTopic));
  }

  // Batch payTo outgoing + payers incoming together in 5-chunk groups
  await runPool(traceGroups, 2, async (grp) => {
    const calls = [];
    for (const [f, t] of grp) {
      calls.push([
        "eth_getLogs",
        [{ address: USDC_BASE, fromBlock: "0x" + f.toString(16), toBlock: "0x" + t.toString(16), topics: [TOPIC_TRANSFER, payToTopic] }],
      ]);
      for (const topicAddrs of payerTopicBatches) {
        calls.push([
          "eth_getLogs",
          [{ address: USDC_BASE, fromBlock: "0x" + f.toString(16), toBlock: "0x" + t.toString(16), topics: [TOPIC_TRANSFER, null, topicAddrs] }],
        ]);
      }
    }
    const stride = 1 + payerTopicBatches.length;
    const res = await rpc.batch(calls);
    for (let g = 0; g < grp.length; g += 1) {
      const outLogs = res[g * stride] || [];
      for (const l of outLogs) {
        const to = normalizeAddress(l.topics?.[2]);
        if (to) payToFunded.add(to);
      }
      for (let b = 0; b < payerTopicBatches.length; b += 1) {
        const inLogs = res[g * stride + 1 + b] || [];
        for (const l of inLogs) {
          const frm = normalizeAddress(l.topics?.[1]);
          const to = normalizeAddress(l.topics?.[2]);
          if (frm && to && payerFundersMap.has(to)) {
            payerFundersMap.get(to).add(frm);
          }
        }
      }
    }
  });

  // Exclude high-nonce CEX/router candidate shared funders + high-fanout payTo
  const excludedFunders = new Set();
  if (payToFunded.size > MAX_PAYTO_OUTGOING_RECIPIENTS) {
    excludedFunders.add(payTo);
  }
  const candidateShared = new Set();
  for (const funders of payerFundersMap.values()) {
    for (const f of funders) {
      if (payToFunders.has(f) || payToFunded.has(f)) {
        candidateShared.add(f);
      }
    }
  }
  if (candidateShared.size > 0) {
    const candList = [...candidateShared];
    const nonceBatches = [];
    for (let i = 0; i < candList.length; i += 50) {
      nonceBatches.push(candList.slice(i, i + 50));
    }
    await runPool(nonceBatches, 4, async (batch) => {
      const results = await rpc.batch(batch.map((a) => ["eth_getTransactionCount", [a, blockTag]]));
      for (let i = 0; i < batch.length; i += 1) {
        const nonce = parseInt(results[i] || "0x0", 16) || 0;
        if (nonce >= HIGH_NONCE_FUNDER_CUTOFF) excludedFunders.add(batch[i]);
      }
    });
  }

  return buildScanReport({
    payTo,
    settlements,
    payerProfiles,
    payToFunded,
    payToFunders,
    payerFundersMap,
    excludedFunders,
    latestBlock,
    scannedFromBlock,
    startBlock,
    hitTransferCap,
    maxSettlements,
    requestCount: rpc.requestCount,
    elapsedMs: Date.now() - t0,
  });
}
