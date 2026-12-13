import test from "node:test";
import assert from "node:assert/strict";
import { advance, scanKey, MAX_SCAN_RETRIES } from "../src/report-scan.mjs";
import { lookupPayToAddress, padAddressTopic, TOPIC_TRANSFER, DEFAULT_LOOKBACK_BLOCKS, RpcClient, LookupError } from "../public/lookup/settlements.js";
import { USDC_BASE } from "../public/lookup/classifier.js";
import { FACILITATOR_MAP } from "../public/lookup/registry.js";
import { onRequestPost } from "../functions/api/seller-report.js";

const address = "0x" + "1".repeat(40), payer = "0x" + "2".repeat(40);
const first = Date.parse("2026-01-01T00:00Z") / 1000;
const logs = Array.from({length:60}, (_,i)=>({
  address:USDC_BASE, blockNumber:1+i*216000, blockTimestamp:first+i*43200,
  transactionHash:"0x"+String(i+1).padStart(64,"0"), data:"0x1", logIndex:0,
  topics:[TOPIC_TRANSFER,padAddressTopic(payer),padAddressTopic(address)]
}));
function reply({id,method,params}) {
  let result;
  if (method==="eth_blockNumber") result="0x"+DEFAULT_LOOKBACK_BLOCKS.toString(16);
  if (method==="eth_getLogs") {
    const {fromBlock,toBlock,topics} = params[0];
    result = topics[2] === padAddressTopic(address)
      ? logs.filter(l=>l.blockNumber>=Number(fromBlock)&&l.blockNumber<=Number(toBlock)) : [];
  }
  if (method==="eth_getTransactionByHash") result = {
    from:Object.keys(FACILITATOR_MAP)[0],to:USDC_BASE,
    input:"0xe3ee160e"+padAddressTopic(payer).slice(2)+padAddressTopic(address).slice(2)+"1".padStart(64,"0")
  };
  if (method==="eth_getCode") result="0x";
  if (method==="eth_getTransactionCount") result="0x1";
  return {id,result};
}
// failWhen(n) decides per fetch call; a LookupError thrown by fetch skips the client's backoff sleeps.
function rpc(failWhen = () => null) {
  let n = 0;
  const fn = async (_,options) => {
    const code = failWhen(++n);
    if (code) throw new LookupError(code, code);
    const payload = JSON.parse(options.body);
    return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
  };
  fn.calls = () => n;
  return fn;
}
const memStore = () => {
  const m = new Map();
  return {m, put:async(k,v)=>{m.set(k,v)}, get:async(k,t)=>{const v=m.get(k);return v==null?null:(t==="json"?JSON.parse(v):v)}};
};
async function run(fetchFn, store = memStore()) {
  let cursor = null, polls = 0;
  for (;;) {
    polls++;
    const st = await advance(store, address, DEFAULT_LOOKBACK_BLOCKS, cursor, new RpcClient(undefined, fetchFn));
    if (!st?.cursor) return {st, polls, store};
    cursor = st.cursor;
  }
}

const clean = await run(rpc());

test("rate-limited scan steps resume from saved state and finish with the same report", async () => {
  assert.ok(clean.st?.report, "baseline scan completes");
  // Bursts of 4 failed fetches (beyond the client's own 3 retries) at the head call, mid-logs and in finishScan.
  const flaky = rpc(n => ([1, 9, 30].some(b => n >= b && n < b + 4) ? "RATE_LIMITED" : null));
  const out = await run(flaky);
  assert.ok(out.st?.report, "flaky scan completes");
  assert.ok(out.polls > clean.polls, "transient failures cost extra polls, not the scan");
  const strip = r => ({...r, generated:0});
  assert.deepEqual(strip(out.st.report), strip(clean.st.report));
  assert.ok(out.store.m.has(scanKey(address, DEFAULT_LOOKBACK_BLOCKS)));
});

test("non-transient RPC errors and exhausted retries still fail the scan", async () => {
  await assert.rejects(run(rpc(() => "RPC_ERROR")), e => e.code === "RPC_ERROR");
  await assert.rejects(run(rpc(() => "RATE_LIMITED")), e => e.code === "RATE_LIMITED");
  const store = memStore();
  let cursor = null, polls = 0;
  try {
    for (;;) { polls++; cursor = (await advance(store, address, DEFAULT_LOOKBACK_BLOCKS, cursor, new RpcClient(undefined, rpc(() => "TIMEOUT")))).cursor; }
  } catch (e) { assert.equal(e.code, "TIMEOUT"); }
  assert.equal(polls, MAX_SCAN_RETRIES + 1);
});

test("the offer endpoint answers 202 through rate limits and ends with the tracked 1 USDC button", async t => {
  let n = 0;
  const flaky = rpc(k => (k % 5 === 2 ? "RATE_LIMITED" : null));
  t.mock.method(globalThis, "fetch", async (...a) => flaky(...a));
  const store = memStore();
  const SELLER_REPORTS = {put:store.put, get:async (k,t)=>store.get(k,t||"json")};
  const base = "https://preview-seller-report.cipherhouse-x402-classifier.pages.dev/api/seller-report?address="+address+"&to="+DEFAULT_LOOKBACK_BLOCKS+"&event=offer";
  let res = await onRequestPost({request:new Request(base,{method:"POST"}),env:{SELLER_REPORTS},waitUntil(){}});
  while (res.status === 202 && n++ < 64) {
    const cursor = await res.text();
    res = await onRequestPost({request:new Request(base+"&cursor="+cursor,{method:"POST"}),env:{SELLER_REPORTS},waitUntil(){}});
  }
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<button data-umami-event="seller-report-click">Get the full report \(1 USDC\)<\/button>/);
});
