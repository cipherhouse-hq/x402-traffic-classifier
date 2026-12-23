import test from "node:test";
import assert from "node:assert/strict";
import { pacer, MAX_QUEUE_MS } from "../src/alchemy-pace.mjs";
import { ScanRpc } from "../src/scan-rpc.mjs";
import { fakeD1 } from "./fake-d1.mjs";

// Alchemy's documented free limit as a token bucket, on a virtual clock. No request leaves the test.
function plan() {
  let clock = 1_000_000, level = 3000, last = clock, refused = 0, sent = 0;
  const fetchFn = async (url, init) => {
    const calls = [].concat(JSON.parse(init.body));
    const cost = calls.reduce((sum, c) => sum + (c.method === "eth_blockNumber" ? 10 : 20), 0);
    level = Math.min(3000, level + (clock - last) * 0.3);
    last = clock;
    if (cost > level) { refused++; return new Response("", { status: 429 }); }
    level -= cost;
    sent += cost;
    const rows = calls.map(c => ({ jsonrpc: "2.0", id: c.id, result: "0x1" }));
    return Response.json(Array.isArray(JSON.parse(init.body)) ? rows : rows[0]);
  };
  return { fetchFn, now: () => clock, sleep: async ms => { clock += ms; }, stats: () => ({ refused, sent }) };
}
const calls = (method, n) => Array.from({ length: n }, () => [method, []]);

test("a full scan's steps, back to back and from two scans, stay under the documented limit", async () => {
  for (const env of [{ REPORT_CLAIMS: fakeD1() }, {}]) {
    const p = plan();
    const scan = () => new ScanRpc("https://alchemy.test", { fetchFn: p.fetchFn, pace: pacer(env, p) });
    const a = scan(), b = scan();
    for (let step = 0; step < 17; step++) {
      for (const rpc of [a, b]) {
        await rpc.batch(calls("eth_getTransactionByHash", 60));
        await rpc.batch(calls("eth_getTransactionReceipt", 60));
      }
    }
    await a.batch(calls("eth_getCode", 100));
    assert.deepEqual(p.stats(), { refused: 0, sent: 17 * 4 * 1200 + 2000 });
  }
});

test("without pacing the same steps are refused, as on the live scan", async () => {
  const p = plan();
  const rpc = new ScanRpc("https://alchemy.test", { fetchFn: p.fetchFn });
  await assert.rejects(async () => {
    for (let step = 0; step < 17; step++) await rpc.batch(calls("eth_getTransactionByHash", 60));
  }, { code: "REFUSED" });
});

test("a full queue books nothing and sends nothing", async () => {
  const db = fakeD1(), now = () => 5_000_000, waits = [];
  const book = pacer({ REPORT_CLAIMS: db }, { now, sleep: async ms => waits.push(ms) });
  for (let i = 0; i <= MAX_QUEUE_MS / 8000; i++) await book(2000);
  const before = db.sql.prepare("SELECT value FROM kv_store WHERE key = 'alchemy'").get().value;
  await assert.rejects(book(2000), { code: "INCOMPLETE" });
  assert.equal(db.sql.prepare("SELECT value FROM kv_store WHERE key = 'alchemy'").get().value, before);
});
