import { RpcClient, CHUNK_BLOCKS, LOG_BATCH_CHUNKS, TX_BATCH_SIZE, MAX_SETTLEMENTS,
  DEFAULT_LOOKBACK_BLOCKS, TOPIC_TRANSFER, padAddressTopic, parseTransferLog,
  verifyTransfers, finishScan } from "../public/lookup/settlements.js";
import { HEURISTIC_VERSION, USDC_BASE } from "../public/lookup/classifier.js";
import { validReport } from "./report-offer.mjs";

export function scanKey(address,to) {
  return ["verified", HEURISTIC_VERSION, address, to-DEFAULT_LOOKBACK_BLOCKS+1, to].join(":");
}

// Only opaque continuation IDs leave the server. Raw inputs expire independently
// of the aggregate cache and cannot be read through the paid-link namespace.
export async function advance(store, payTo, to, cursor, rpc = new RpcClient()) {
  const key = scanKey(payTo,to);
  const startBlock = to-DEFAULT_LOOKBACK_BLOCKS+1;
  let state;
  if (cursor) {
    if (!/^[a-f0-9-]{36}$/.test(cursor)) return null;
    state = await store.get("pending:"+cursor,"json");
    if (state?.key !== key) return null;
  } else {
    const head = Number(await rpc.single("eth_blockNumber",[]));
    if (!Number.isSafeInteger(head) || head < to || startBlock < 0) return null;
    state = {key,recent:head-to<108000,next:to,count:0,queue:[],settlements:[],funders:[]};
  }
  if (!state.queue.length && state.next>=startBlock) {
    const calls = [];
    while (state.next>=startBlock && calls.length<LOG_BATCH_CHUNKS*2) {
      const from = Math.max(startBlock,state.next-CHUNK_BLOCKS+1);
      calls.push(["eth_getLogs",[{address:USDC_BASE,topics:[TOPIC_TRANSFER,null,padAddressTopic(payTo)],
        fromBlock:"0x"+from.toString(16),toBlock:"0x"+state.next.toString(16)}]]);
      state.next=from-1;
    }
    const batches = await Promise.all([rpc.batch(calls.slice(0,LOG_BATCH_CHUNKS)),rpc.batch(calls.slice(LOG_BATCH_CHUNKS))]);
    const funders = new Set(state.funders);
    for (const logs of batches.flat()) for (const log of logs) {
      const tr = parseTransferLog(log);
      if (log.removed || !tr?.timestamp || !tr.tx_hash || tr.pay_to!==payTo ||
          ++state.count>=MAX_SETTLEMENTS) return null;
      state.queue.push(tr);
      funders.add(tr.payer);
    }
    state.funders = [...funders];
    state.queue.sort((a,b)=>b.block_number-a.block_number || b.log_index-a.log_index);
  }
  if (state.queue.length) {
    // Keep every log of a transaction together for settlement deduplication.
    const hashes = new Set(state.queue.slice(0,TX_BATCH_SIZE*2).map(x=>x.tx_hash));
    const group = state.queue.filter(x=>hashes.has(x.tx_hash));
    state.queue = state.queue.filter(x=>!hashes.has(x.tx_hash));
    state.settlements.push(...await verifyTransfers(group,rpc));
  } else if (state.next<startBlock) {
    if (!state.settlements.length || new Set(state.settlements.map(s=>s.payer)).size>300) return null;
    const {report} = await finishScan({payTo,settlements:state.settlements,rpc,
      allTransfers:state.funders.map(payer=>({payer})),latestBlock:to,scannedFromBlock:startBlock,startBlock});
    if (!validReport(report,payTo)) return null;
    await store.put(key,JSON.stringify(report));
    return {report,recent:state.recent};
  }
  const next = crypto.randomUUID();
  await store.put("pending:"+next,JSON.stringify(state),{expirationTtl:600});
  return {cursor:next};
}
