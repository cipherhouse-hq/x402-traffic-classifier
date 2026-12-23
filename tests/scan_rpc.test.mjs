import test from "node:test";
import assert from "node:assert/strict";
import { ScanRpc, transferFromAlchemy, scanRpc } from "../src/scan-rpc.mjs";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const HASH = "0x" + "ab".repeat(32);

test("Alchemy transfers map to the parseTransferLog shape", () => {
  const tr = transferFromAlchemy({
    blockNum: "0x42fc664", uniqueId: HASH + ":log:101", hash: HASH,
    from: "0x" + "11".repeat(20), to: "0x" + "22".repeat(20),
    rawContract: { value: "0xbb8", address: USDC, decimal: "0x6" },
    metadata: { blockTimestamp: "2026-12-14T08:52:24.000Z" },
  });
  assert.deepEqual(tr, {
    tx_hash: HASH, block_number: 0x42fc664, timestamp: Date.parse("2026-12-14T08:52:24Z") / 1000,
    payer: "0x" + "11".repeat(20), pay_to: "0x" + "22".repeat(20), amount_usdc: 0.003, log_index: 101,
  });
  assert.equal(transferFromAlchemy({ uniqueId: HASH + ":external", rawContract: { address: USDC } }), null);
});

test("a refusal is sent once and never goes to another provider", async () => {
  for (const answer of [() => new Response("", { status: 429 }), () => new Response("", { status: 403 }),
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "limit exceeded" } })]) {
    for (const alchemy of ["https://alchemy.test", null]) {
      const hits = [];
      const rpc = new ScanRpc(alchemy, { fallbackUrls: ["https://public.test", "https://other.test"],
        fetchFn: async url => { hits.push(url); return answer(); } });
      await assert.rejects(rpc.single("eth_blockNumber", []), { code: "REFUSED" });
      assert.deepEqual(hits, [alchemy || "https://public.test"]);
    }
  }
});

test("calls go to Alchemy first and fall back to the public node on a 5xx", async () => {
  const hits = [];
  const fetchFn = async (url, init) => {
    hits.push(url);
    if (url === "https://alchemy.test") return new Response("", { status: 503 });
    const body = JSON.parse(init.body);
    return Response.json({ jsonrpc: "2.0", id: body.id, result: "0x10" });
  };
  const rpc = new ScanRpc("https://alchemy.test", { fallbackUrls: ["https://public.test"], fetchFn });
  assert.equal(await rpc.single("eth_blockNumber", []), "0x10");
  assert.deepEqual(hits, ["https://alchemy.test", "https://public.test"]);
  assert.equal(rpc.fallbacks, 1);
  assert.equal(rpc.cu, 0);
});

test("Alchemy CU is counted per call, batches included", async () => {
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    return Response.json(body.map(c => ({ jsonrpc: "2.0", id: c.id, result: "0x1" })));
  };
  const rpc = new ScanRpc("https://alchemy.test", { fetchFn });
  await rpc.batch([["eth_getTransactionByHash", [HASH]], ["eth_getCode", ["0x" + "11".repeat(20), "latest"]]]);
  assert.equal(rpc.cu, 40);
});

test("scanRpc uses BASE_RPC_URL only when it is an https URL", () => {
  assert.equal(scanRpc({}).alchemy, false);
  assert.equal(scanRpc({ BASE_RPC_URL: "https://x.test/v2/k" }).alchemy, true);
});
