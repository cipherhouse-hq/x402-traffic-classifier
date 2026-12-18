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
} from "../public/lookup/settlements.js";
import {
  HEURISTIC_VERSION,
  USDC_BASE,
  ZERO_ADDRESS,
  HIGH_NONCE_FUNDER_CUTOFF,
} from "../public/lookup/classifier.js";
import { validReport } from "./report-offer.mjs";
import { MAX_PAYERS } from "../public/live-report.js";
import { ScanRpc, transferFromAlchemy } from "./scan-rpc.mjs";

export function scanKey(address, to) {
  return ["verified", HEURISTIC_VERSION, address, to - DEFAULT_LOOKBACK_BLOCKS + 1, to].join(":");
}

// Public RPC rate limits hit Cloudflare egress intermittently. A transient failure
// keeps the last saved scan state and hands back a fresh cursor, so the client's
// poll loop resumes the same scan instead of losing every step done so far.
export const TRANSIENT_SCAN_ERRORS = new Set(["RATE_LIMITED", "TIMEOUT", "NETWORK_ERROR", "INCOMPLETE"]);
export const MAX_SCAN_RETRIES = 36;
export const TRACE_STEP_CHUNKS = 2;
// Alchemy trace step: one transfer page per address, at most 16 addresses (1,920 CU) per step,
// which keeps a step under the free plan's ~3,000 CU per 10 seconds and 50 subrequests.
export const ALCHEMY_TRACE_ADDRESSES = 16;
// Alchemy steps: 60 transactions (+ up to 60 receipts, 2,400 CU) and 50 payer profiles (2,000 CU).
export const ALCHEMY_TX_PER_STEP = 60;
export const ALCHEMY_PROFILES_PER_STEP = 50;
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

async function saveCursor(store, state, progress) {
  const next = crypto.randomUUID();
  await store.put("pending:" + next, JSON.stringify(state), { expirationTtl: 600 });
  return progress ? { cursor: next, ...progress } : { cursor: next };
}

// Only opaque continuation IDs leave the server. Raw inputs expire independently
// of the aggregate cache and cannot be read through the paid-link namespace.
export async function advance(store, payTo, to, cursor, rpc = new ScanRpc(null)) {
  const key = scanKey(payTo, to);
  const startBlock = to - DEFAULT_LOOKBACK_BLOCKS + 1;
  let state;
  if (cursor) {
    if (!/^[a-f0-9-]{36}$/.test(cursor)) return null;
    state = await store.get("pending:" + cursor, "json");
    if (state?.key !== key) return null;
  } else {
    if (startBlock < 0) return null;
    state = { key, head: false, next: to, count: 0, queue: [], settlements: [], funders: [], retries: 0 };
  }
  const snapshot = JSON.stringify(state);
  try {
    return await step(store, payTo, to, startBlock, state, rpc);
  } catch (error) {
    if (!TRANSIENT_SCAN_ERRORS.has(error?.code)) throw error;
    const resume = JSON.parse(snapshot);
    resume.retries = (resume.retries || 0) + 1;
    if (resume.retries > MAX_SCAN_RETRIES) throw error;
    return saveCursor(store, resume, scanProgress(to, resume));
  }
}

async function step(store, payTo, to, startBlock, state, rpc) {
  const key = state.key;
  if (state.head === false) {
    const head = Number(await rpc.single("eth_blockNumber", []));
    if (!Number.isSafeInteger(head) || head < to) return null;
    state.head = true;
    state.recent = head - to < 108000;
  }

  if (!state.phase) {
    if (rpc.alchemy && !state.queue.length && state.next >= startBlock) {
      // One page of up to 1,000 incoming USDC transfers, newest first.
      const page = await rpc.assetTransfers({
        toAddress: payTo, fromBlock: startBlock, toBlock: to, pageKey: state.pageKey,
      });
      const funders = new Set(state.funders);
      for (const t of page.transfers) {
        const tr = transferFromAlchemy(t);
        if (!tr?.timestamp || !tr.tx_hash || tr.pay_to !== payTo || ++state.count >= MAX_SETTLEMENTS) {
          return null;
        }
        state.queue.push(tr);
        funders.add(tr.payer);
        state.next = Math.min(state.next, tr.block_number - 1);
      }
      state.pageKey = page.pageKey;
      if (!page.pageKey) state.next = startBlock - 1;
      state.funders = [...funders];
      state.queue.sort((a, b) => b.block_number - a.block_number || b.log_index - a.log_index);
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
      const funders = new Set(state.funders);
      for (const logs of batches.flat()) {
        for (const log of logs) {
          const tr = parseTransferLog(log);
          if (
            log.removed ||
            !tr?.timestamp ||
            !tr.tx_hash ||
            tr.pay_to !== payTo ||
            ++state.count >= MAX_SETTLEMENTS
          ) {
            return null;
          }
          state.queue.push(tr);
          funders.add(tr.payer);
        }
      }
      state.funders = [...funders];
      state.queue.sort((a, b) => b.block_number - a.block_number || b.log_index - a.log_index);
    }
    if (state.queue.length) {
      // Keep every log of a transaction together for settlement deduplication.
      const hashes = new Set(state.queue.slice(0, rpc.alchemy ? ALCHEMY_TX_PER_STEP : TX_BATCH_SIZE * 2).map((x) => x.tx_hash));
      const group = state.queue.filter((x) => hashes.has(x.tx_hash));
      state.queue = state.queue.filter((x) => !hashes.has(x.tx_hash));
      state.settlements.push(...(await verifyTransfers(group, rpc)));
      return saveCursor(store, state, scanProgress(to, state));
    }
    if (state.next < startBlock) {
      const uniquePayers = [...new Set(state.settlements.map((s) => s.payer))];
      if (!state.settlements.length) return null;
      if (uniquePayers.length > MAX_PAYERS) return { reason: "over_payers" };
      const minSettlementBlock = state.settlements.reduce((m, s) => Math.min(m, s.block_number), to);
      const maxSettlementBlock = state.settlements.reduce((m, s) => Math.max(m, s.block_number), 0);
      const traceStart = Math.max(minSettlementBlock, maxSettlementBlock - MAX_TRACE_BLOCKS + 1);
      state.phase = "profiles";
      state.payers = uniquePayers;
      state.profiles = {};
      state.traceNext = maxSettlementBlock;
      state.traceEnd = maxSettlementBlock;
      state.traceStart = traceStart;
      state.traceTotalChunks = rpc.alchemy
        ? TRACE_STEP_CHUNKS * Math.ceil((uniquePayers.length + 1) / ALCHEMY_TRACE_ADDRESSES)
        : Math.max(1, Math.ceil((maxSettlementBlock - traceStart + 1) / CHUNK_BLOCKS));
      state.traceAlchemy = rpc.alchemy;
      if (rpc.alchemy) state.profileBatch = ALCHEMY_PROFILES_PER_STEP;
      state.traceIndex = 0;
      state.traceDoneChunks = 0;
      state.payToFunded = [];
      state.payerFunders = {};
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

  if (state.phase === "trace" && state.traceAlchemy) {
    if (!rpc.alchemy) throw Object.assign(new Error("Alchemy unavailable"), { code: "RATE_LIMITED" });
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
    const payToFunders = new Set(state.funders.filter((a) => a && a !== ZERO_ADDRESS));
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
      settlements: state.settlements,
      payerProfiles,
      payToFunded,
      payToFunders,
      payerFundersMap,
      excludedFunders: new Set(state.excludedFunders),
      latestBlock: to,
      scannedFromBlock: startBlock,
      startBlock,
    });
    if (!validReport(report, payTo)) return null;
    await store.put(key, JSON.stringify(report));
    return { report, recent: state.recent };
  }

  return null;
}
