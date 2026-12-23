import {
  CHUNK_BLOCKS,
  LOG_BATCH_CHUNKS,
  TX_BATCH_SIZE,
  PROFILE_BATCH_SIZE,
  MAX_TRACE_BLOCKS,
  MAX_SETTLEMENTS,
  DEFAULT_LOOKBACK_BLOCKS,
  TOPIC_TRANSFER,
  padAddressTopic,
  normalizeAddress,
  parseTransferLog,
  verifyTransfers,
  buildScanReport,
  BATCH_ESCROW,
} from "../public/lookup/settlements.js";
import {
  HEURISTIC_VERSION,
  USDC_BASE,
  ZERO_ADDRESS,
  HIGH_NONCE_FUNDER_CUTOFF,
} from "../public/lookup/classifier.js";
import { validReport } from "./report-offer.mjs";
import { MAX_PAYERS, reportRows, trendReady } from "../public/live-report.js";
import { ScanRpc, transferFromAlchemy } from "./scan-rpc.mjs";

export function scanKey(address, to) {
  return ["verified", HEURISTIC_VERSION, address, to - DEFAULT_LOOKBACK_BLOCKS + 1, to].join(":");
}

// A timeout, drop or 5xx is sent once more; a refusal ends the scan. A transient failure
// keeps the last saved scan state and hands back a fresh cursor, so the client's
// poll loop resumes the same scan instead of losing every step done so far.
export const TRANSIENT_SCAN_ERRORS = new Set(["RATE_LIMITED", "TIMEOUT", "NETWORK_ERROR", "INCOMPLETE"]);
export const MAX_SCAN_RETRIES = 36;
const SEND_FAILURES = new Set(["RATE_LIMITED", "TIMEOUT", "NETWORK_ERROR"]);
export const TRACE_STEP_CHUNKS = 2;
// Alchemy trace step: one transfer page per address, at most 16 addresses (1,920 CU) per step,
// which keeps a step under the free plan's ~3,000 CU per 10 seconds and 50 subrequests.
export const ALCHEMY_TRACE_ADDRESSES = 16;
// Alchemy steps: 60 transactions (+ up to 60 receipts, 2,400 CU) and 50 payer profiles (2,000 CU).
export const ALCHEMY_TX_PER_STEP = 60;
export const ALCHEMY_PROFILES_PER_STEP = 50;
// Transfers come from Alchemy's index, which can be a few seconds behind the chain. After this many
// misses in a row the scan reads the logs of the public endpoints instead.
const INDEX_LAG_BLOCKS = 50, INDEX_LAG_MS = 3000;
const MAX_INDEX_MISSES = 3;
const profileBatch = (state) => state.profileBatch || PROFILE_BATCH_SIZE;
const FUNDER_NONCE_BATCH_SIZE = 50;

function scanProgress(to, state) {
  if (!state.phase) {
    return {
      done: Math.max(0, Math.min(DEFAULT_LOOKBACK_BLOCKS, to - state.next)),
      total: DEFAULT_LOOKBACK_BLOCKS,
      phase: "logs",
    };
  }
  const payerCount = state.payers?.length || 0;
  const profileSteps = Math.max(1, Math.ceil(payerCount / profileBatch(state)));
  const traceSteps = Math.max(1, Math.ceil((state.traceTotalChunks || 1) / TRACE_STEP_CHUNKS));
  const phaseTotal = profileSteps + traceSteps + 1;
  const profilesDone = Math.min(
    profileSteps,
    Math.ceil(Object.keys(state.profiles || {}).length / profileBatch(state))
  );
  const traceDone = Math.min(
    traceSteps,
    Math.ceil((state.traceDoneChunks || 0) / TRACE_STEP_CHUNKS)
  );
  const phaseDone = Math.min(
    phaseTotal,
    profilesDone + traceDone + (state.phase === "funders" ? 1 : 0)
  );
  return {
    done: DEFAULT_LOOKBACK_BLOCKS,
    total: DEFAULT_LOOKBACK_BLOCKS,
    phase: "payers",
    phaseDone,
    phaseTotal,
    payers: payerCount,
  };
}

// The state before the last one stays, so a step whose answer was lost can be asked for again.
async function saveCursor(store, state, progress) {
  const next = crypto.randomUUID(), old = state.previous;
  state.previous = state.cursor;
  state.cursor = next;
  await store.put("pending:" + next, JSON.stringify(state), { expirationTtl: 600 });
  if (old) await store.put("pending:" + old, "", { expirationTtl: 60 });
  return progress ? { cursor: next, ...progress } : { cursor: next };
}

// One step of the scan. Returns a cursor for the next one, the finished report, or the reason why this
// seller cannot have one. Only opaque continuation IDs leave the server, and the raw inputs expire.
export async function advance(store, payTo, to, cursor, rpc = new ScanRpc(null)) {
  const key = scanKey(payTo, to);
  const startBlock = to - DEFAULT_LOOKBACK_BLOCKS + 1;
  // `wallets` are the senders of every transfer to the seller. The other lists name them by position:
  // `queue` holds transfers still to be checked, `settlements` the x402 payments among them. Kept
  // short, because the state is read and written again in every step.
  const fresh = source => ({ key, source, head: false, next: to, count: 0, wallets: [], queue: [], held: [], settlements: [], retries: 0 });
  let state, text;
  if (cursor) {
    if (!/^[a-f0-9-]{36}$/.test(cursor)) return null;
    text = await store.get("pending:" + cursor);
    state = text && JSON.parse(text);
    if (state?.key !== key) return null;
  } else {
    if (startBlock < 0) return null;
    state = fresh(rpc.alchemy ? "index" : "logs");
    text = JSON.stringify(state);
  }
  // Failures in a row on the current step; a step that succeeds saves 0.
  state.drops = 0;
  try {
    return await step(store, payTo, to, startBlock, state, rpc);
  } catch (error) {
    if (error?.code === "REFUSED" || (!TRANSIENT_SCAN_ERRORS.has(error?.code) && !error?.index)) throw error;
    let resume = JSON.parse(text);
    const retries = (resume.retries || 0) + 1;
    if (retries > MAX_SCAN_RETRIES) throw error;
    if (SEND_FAILURES.has(error.code) && (resume.drops = (resume.drops || 0) + 1) > 1) throw error;
    if (error.index && !error.busy && (resume.misses = (resume.misses || 0) + 1) >= MAX_INDEX_MISSES) {
      if (resume.phase) Object.assign(resume, { source: "logs" }, traceRange(resume, "logs"));
      else resume = { ...fresh("logs"), cursor: resume.cursor, previous: resume.previous };
    }
    resume.retries = retries;
    return saveCursor(store, resume, scanProgress(to, resume));
  }
}

// The funding trace covers the last MAX_TRACE_BLOCKS before the newest payment.
function traceRange({ traceStart, traceEnd, payers }, source) {
  return {
    traceNext: traceEnd,
    traceTotalChunks: source === "index"
      ? TRACE_STEP_CHUNKS * Math.ceil((payers.length + 1) / ALCHEMY_TRACE_ADDRESSES)
      : Math.max(1, Math.ceil((traceEnd - traceStart + 1) / CHUNK_BLOCKS)),
    traceIndex: 0,
    traceDoneChunks: 0,
    tracePageKey: null,
    payToFunded: [],
    payerFunders: {},
  };
}

const toRow = (tr, wallet) => [tr.tx_hash, tr.log_index, tr.block_number, tr.timestamp, wallet, tr.amount_usdc];
const newestFirst = (a, b) => b[2] - a[2] || b[1] - a[1];

async function step(store, payTo, to, startBlock, state, rpc) {
  const key = state.key;
  if (state.head === false) {
    const head = Number(await rpc.single("eth_blockNumber", []));
    // The node that answers can be a moment behind the one that named the block.
    if (head < to && to - head < INDEX_LAG_BLOCKS) throw Object.assign(new Error("Block not reached yet"), { code: "INCOMPLETE" });
    if (!Number.isSafeInteger(head) || head < to) return null;
    if (state.source === "index" && head - to < INDEX_LAG_BLOCKS) await new Promise(r => setTimeout(r, INDEX_LAG_MS));
    state.head = true;
    state.recent = head - to < 108000;
  }

  if (!state.phase) {
    // Adds transfers to the queue. False when the seller has too many for one report.
    const enqueue = (transfers) => {
      const known = new Map(state.wallets.map((wallet, i) => [wallet, i]));
      for (const tr of transfers) {
        if (!tr?.timestamp || !tr.tx_hash || tr.pay_to !== payTo) throw Object.assign(new Error("Incomplete transfer"), { code: "INCOMPLETE" });
        if (++state.count >= MAX_SETTLEMENTS) return false;
        if (tr.payer === BATCH_ESCROW) state.batchPayouts = (state.batchPayouts || 0) + 1;
        if (!known.has(tr.payer)) {
          known.set(tr.payer, state.wallets.length);
          state.wallets.push(tr.payer);
        }
        state.queue.push(toRow(tr, known.get(tr.payer)));
      }
      state.queue.sort(newestFirst);
      return true;
    };
    if (state.source === "index" && !state.queue.length && state.next >= startBlock) {
      // One page of up to 1,000 incoming USDC transfers, newest first.
      const page = await rpc.assetTransfers({
        toAddress: payTo, fromBlock: startBlock, toBlock: to, pageKey: state.pageKey,
      });
      state.misses = 0;
      state.queue = state.held;
      state.held = [];
      if (!enqueue(page.transfers.map(transferFromAlchemy))) return { reason: "over_cap" };
      state.pageKey = page.pageKey;
      if (page.pageKey && state.queue.length) {
        // The last block may go on in the next page.
        const last = state.queue.at(-1)[2];
        state.held = state.queue.filter((x) => x[2] === last);
        state.queue = state.queue.filter((x) => x[2] !== last);
        state.next = last - 1;
        if (!state.queue.length) return saveCursor(store, state, scanProgress(to, state));
      } else if (!page.pageKey) state.next = startBlock - 1;
    } else if (!state.queue.length && state.next >= startBlock) {
      const calls = [];
      while (state.next >= startBlock && calls.length < LOG_BATCH_CHUNKS * 2) {
        const from = Math.max(startBlock, state.next - CHUNK_BLOCKS + 1);
        calls.push([
          "eth_getLogs",
          [{
            address: USDC_BASE,
            topics: [TOPIC_TRANSFER, null, padAddressTopic(payTo)],
            fromBlock: "0x" + from.toString(16),
            toBlock: "0x" + state.next.toString(16),
          }],
        ]);
        state.next = from - 1;
      }
      const batches = await Promise.all([
        rpc.batch(calls.slice(0, LOG_BATCH_CHUNKS)),
        rpc.batch(calls.slice(LOG_BATCH_CHUNKS)),
      ]);
      const logs = batches.flat(2);
      if (!enqueue(logs.map((log) => (log.removed ? null : parseTransferLog(log))))) return { reason: "over_cap" };
    }
    if (state.queue.length) {
      // Keep every log of a transaction together for settlement deduplication.
      const hashes = new Set(state.queue.slice(0, rpc.alchemy ? ALCHEMY_TX_PER_STEP : TX_BATCH_SIZE * 2).map((x) => x[0]));
      const group = state.queue.filter((x) => hashes.has(x[0])).map(([tx_hash, log_index, block_number, timestamp, wallet, amount_usdc]) =>
        ({ tx_hash, log_index, block_number, timestamp, payer: state.wallets[wallet], pay_to: payTo, amount_usdc }));
      state.queue = state.queue.filter((x) => !hashes.has(x[0]));
      for (const s of await verifyTransfers(group, rpc)) {
        state.settlements.push([state.wallets.indexOf(s.payer), s.block_number, s.timestamp, s.amount_usdc, s.facilitator]);
      }
      if (new Set(state.settlements.map((s) => s[0])).size > MAX_PAYERS) return { reason: "over_payers" };
      return saveCursor(store, state, scanProgress(to, state));
    }
    if (state.next < startBlock) {
      if (!state.settlements.length) {
        return { reason: "no_payments", ...(state.batchPayouts && { batch_settlement_payouts: state.batchPayouts }) };
      }
      const minSettlementBlock = state.settlements.reduce((m, s) => Math.min(m, s[1]), to);
      state.phase = "profiles";
      state.payers = [...new Set(state.settlements.map((s) => state.wallets[s[0]]))];
      if (state.payers.length > MAX_PAYERS) return { reason: "over_payers" };
      state.profiles = {};
      state.traceEnd = state.settlements.reduce((m, s) => Math.max(m, s[1]), 0);
      state.traceStart = Math.max(minSettlementBlock, state.traceEnd - MAX_TRACE_BLOCKS + 1);
      Object.assign(state, traceRange(state, state.source));
      if (rpc.alchemy) state.profileBatch = ALCHEMY_PROFILES_PER_STEP;
      state.excludedFunders = [];
      state.fundersChecked = 0;
    } else {
      return saveCursor(store, state, scanProgress(to, state));
    }
  }

  const blockTag = "0x" + to.toString(16);

  if (state.phase === "profiles") {
    const remaining = state.payers.filter((p) => !state.profiles[p]);
    const batch = remaining.slice(0, profileBatch(state));
    if (batch.length) {
      const calls = [];
      for (const p of batch) {
        calls.push(["eth_getCode", [p, blockTag]]);
        calls.push(["eth_getTransactionCount", [p, blockTag]]);
      }
      const results = await rpc.batch(calls);
      for (let i = 0; i < batch.length; i += 1) {
        state.profiles[batch[i]] = {
          code: results[i * 2] || "0x",
          nonce: parseInt(results[i * 2 + 1] || "0x0", 16) || 0,
        };
      }
    }
    if (Object.keys(state.profiles).length >= state.payers.length) {
      state.phase = "trace";
    }
    return saveCursor(store, state, scanProgress(to, state));
  }

  if (state.phase === "trace" && state.source === "index") {
    // Address 0 is payTo (outgoing transfers); the rest are payers (incoming transfers).
    // Every page of every address is read; one step makes at most ALCHEMY_TRACE_ADDRESSES calls.
    const addresses = [payTo, ...state.payers];
    const range = { fromBlock: state.traceStart, toBlock: state.traceEnd };
    const payToFunded = new Set(state.payToFunded);
    for (let calls = 0; calls < ALCHEMY_TRACE_ADDRESSES && state.traceIndex < addresses.length; calls += 1) {
      const address = addresses[state.traceIndex];
      const outgoing = state.traceIndex === 0;
      const page = await rpc.assetTransfers({
        ...range, ...(outgoing ? { fromAddress: address } : { toAddress: address }), pageKey: state.tracePageKey,
      });
      for (const t of page.transfers) {
        const frm = normalizeAddress(t.from);
        const dst = normalizeAddress(t.to);
        if (outgoing) {
          if (dst) payToFunded.add(dst);
        } else if (frm && dst === address) {
          const list = state.payerFunders[dst] || (state.payerFunders[dst] = []);
          if (!list.includes(frm)) list.push(frm);
        }
      }
      state.tracePageKey = page.pageKey;
      if (!page.pageKey) state.traceIndex += 1;
    }
    state.misses = 0;
    state.payToFunded = [...payToFunded];
    state.traceDoneChunks = Math.min(state.traceTotalChunks - (state.traceIndex < addresses.length ? 1 : 0),
      (state.traceDoneChunks || 0) + TRACE_STEP_CHUNKS);
    if (state.traceIndex >= addresses.length) state.phase = "funders";
    return saveCursor(store, state, scanProgress(to, state));
  }

  if (state.phase === "trace") {
    const chunks = [];
    while (state.traceNext >= state.traceStart && chunks.length < TRACE_STEP_CHUNKS) {
      const from = Math.max(state.traceStart, state.traceNext - CHUNK_BLOCKS + 1);
      chunks.push([from, state.traceNext]);
      state.traceNext = from - 1;
    }
    if (chunks.length) {
      const payToTopic = padAddressTopic(payTo);
      const payerTopics = state.payers.map(padAddressTopic);
      const calls = [];
      for (const [f, t] of chunks) {
        calls.push([
          "eth_getLogs",
          [{
            address: USDC_BASE,
            fromBlock: "0x" + f.toString(16),
            toBlock: "0x" + t.toString(16),
            topics: [TOPIC_TRANSFER, payToTopic],
          }],
        ]);
        calls.push([
          "eth_getLogs",
          [{
            address: USDC_BASE,
            fromBlock: "0x" + f.toString(16),
            toBlock: "0x" + t.toString(16),
            topics: [TOPIC_TRANSFER, null, payerTopics],
          }],
        ]);
      }
      const res = await rpc.batch(calls);
      const payToFunded = new Set(state.payToFunded);
      const payerSet = new Set(state.payers);
      for (let g = 0; g < chunks.length; g += 1) {
        for (const l of res[g * 2] || []) {
          const dst = normalizeAddress(l.topics?.[2]);
          if (dst) payToFunded.add(dst);
        }
        for (const l of res[g * 2 + 1] || []) {
          const frm = normalizeAddress(l.topics?.[1]);
          const dst = normalizeAddress(l.topics?.[2]);
          if (frm && dst && payerSet.has(dst)) {
            const list = state.payerFunders[dst] || (state.payerFunders[dst] = []);
            if (!list.includes(frm)) list.push(frm);
          }
        }
      }
      state.payToFunded = [...payToFunded];
      state.traceDoneChunks = (state.traceDoneChunks || 0) + chunks.length;
    }
    if (state.traceNext < state.traceStart) {
      state.phase = "funders";
    }
    return saveCursor(store, state, scanProgress(to, state));
  }

  if (state.phase === "funders") {
    const payToFunders = new Set(state.wallets.filter((a) => a !== ZERO_ADDRESS));
    const payToFunded = new Set(state.payToFunded);
    const candidateSet = new Set();
    for (const list of Object.values(state.payerFunders)) {
      for (const f of list) {
        if (payToFunders.has(f) || payToFunded.has(f)) candidateSet.add(f);
      }
    }
    const candidates = [...candidateSet].sort();
    if (state.fundersChecked < candidates.length) {
      const batch = candidates.slice(state.fundersChecked, state.fundersChecked + FUNDER_NONCE_BATCH_SIZE);
      const results = await rpc.batch(batch.map((a) => ["eth_getTransactionCount", [a, blockTag]]));
      const excluded = new Set(state.excludedFunders);
      for (let i = 0; i < batch.length; i += 1) {
        const nonce = parseInt(results[i] || "0x0", 16) || 0;
        if (nonce >= HIGH_NONCE_FUNDER_CUTOFF) excluded.add(batch[i]);
      }
      state.excludedFunders = [...excluded];
      state.fundersChecked += batch.length;
      if (state.fundersChecked < candidates.length) {
        return saveCursor(store, state, scanProgress(to, state));
      }
    }

    const payerProfiles = new Map(Object.entries(state.profiles));
    const payerFundersMap = new Map(
      state.payers.map((p) => [p, new Set(state.payerFunders[p] || [])])
    );
    const { report } = buildScanReport({
      payTo,
      settlements: state.settlements.map(([wallet, block_number, timestamp, amount_usdc, facilitator]) =>
        ({ payer: state.wallets[wallet], pay_to: payTo, block_number, timestamp, amount_usdc, facilitator })),
      payerProfiles,
      payToFunded,
      payToFunders,
      payerFundersMap,
      excludedFunders: new Set(state.excludedFunders),
      latestBlock: to,
      scannedFromBlock: startBlock,
      startBlock,
    });
    if (report && !trendReady(reportRows(report))) return { reason: "inactive" };
    if (!validReport(report, payTo)) return null;
    return { report, recent: state.recent };
  }

  return null;
}
