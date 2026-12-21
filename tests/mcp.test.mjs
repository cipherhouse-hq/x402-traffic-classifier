import test from "node:test";
import assert from "node:assert/strict";
import { onRequest as mcp, TOOLS, LATEST_PROTOCOL } from "../functions/mcp.js";
import { onRequestGet as wellKnown } from "../functions/.well-known/x402.js";
import { openApiDocument } from "../src/openapi.mjs";
import { terms } from "../src/report-payment.mjs";
import { TOPIC_AUTHORIZATION_USED } from "../public/lookup/settlements.js";
import { PAYMENT_HOSTS } from "../src/payment-hosts.mjs";
PAYMENT_HOSTS.push("x402.ratingplay.cc"); // In-process test requests only.

const HOST = "https://x402.ratingplay.cc";
const PREVIEW = "https://mcp-wrapper.cipherhouse-x402-classifier.pages.dev";
const seller = "0x1111111111111111111111111111111111111111";
const missing = "0x3333333333333333333333333333333333333333";
const payer = "0x2222222222222222222222222222222222222222";
const pad = a => "0x" + a.slice(2).padStart(64, "0");

const sellersJson = {
  meta: { start_date: "2026-11-18", end_date: "2026-12-17", window_days: 30, coverage_pct: 1.16,
    heuristic_version: "2.0.0", generated_at: "2026-12-18T00:18:36+00:00" },
  sellers: [{ pay_to: seller, name: "Should Not Appear", distinct_payers: 10, classified_payers: 8, settlements: 40,
    first_seen: "2026-11-20T00:00:00+00:00", last_seen: "2026-12-16T00:00:00+00:00",
    payer_counts: { human: 1, agent: 2, script: 3, operator_test: 2, insufficient_data: 2 } }],
};

function assets() {
  return { fetch: async req => new URL(req.url).pathname === "/data/sellers.json"
    ? Response.json(sellersJson) : new Response("nf", { status: 404 }) };
}

function metricsKv() {
  const puts = [];
  return { puts, put: async (k, v, o) => puts.push({ k, v, o }), get: async () => null };
}

function call(origin, msg, { env = {}, headers = {}, waits = [] } = {}) {
  const request = new Request(origin + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: typeof msg === "string" ? msg : JSON.stringify(msg),
  });
  return mcp({ request, env, waitUntil: p => waits.push(p) });
}

const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

test("initialize negotiates the protocol version and lists the tools capability", async () => {
  const res = await call(PREVIEW, rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.id, 1);
  assert.equal(body.result.protocolVersion, "2025-06-18");
  assert.ok(body.result.capabilities.tools);
  assert.equal(body.result.serverInfo.name, "cipherhouse-x402-classifier");
  const unknown = await (await call(PREVIEW, rpc(2, "initialize", { protocolVersion: "1999-01-01" }))).json();
  assert.equal(unknown.result.protocolVersion, LATEST_PROTOCOL);
});

test("notifications get 202 with no body; ping answers; GET is 405", async () => {
  const n = await call(PREVIEW, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(n.status, 202);
  assert.equal(await n.text(), "");
  assert.deepEqual((await (await call(PREVIEW, rpc(3, "ping"))).json()).result, {});
  const get = await mcp({ request: new Request(PREVIEW + "/mcp"), env: {} });
  assert.equal(get.status, 405);
});

test("bad JSON-RPC input gets proper errors", async () => {
  assert.equal((await (await call(PREVIEW, "{nope")).json()).error.code, -32700);
  assert.equal((await (await call(PREVIEW, { id: 1, method: "ping" })).json()).error.code, -32600);
  assert.equal((await (await call(PREVIEW, [rpc(1, "ping")])).json()).error.code, -32600);
  assert.equal((await (await call(PREVIEW, rpc(4, "resources/list"))).json()).error.code, -32601);
  assert.equal((await (await call(PREVIEW, rpc(5, "tools/call", { name: "nope", arguments: {} }))).json()).error.code, -32602);
  assert.equal((await (await call(PREVIEW, rpc(6, "tools/call", { arguments: {} }))).json()).error.code, -32602);
});

test("tools/list: two read-only tools with schemas, no hype words", async () => {
  const body = await (await call(HOST, rpc(7, "tools/list"))).json();
  assert.deepEqual(body.result.tools.map(t => t.name), ["lookup_seller", "seller_report"]);
  for (const t of body.result.tools) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.deepEqual(t.inputSchema.required, ["address"]);
    assert.doesNotMatch(t.description, /powerful|seamless|cutting-edge|revolutionary|unlock|game.?changer/i);
  }
  assert.deepEqual(body.result.tools, TOOLS);
});

test("lookup_seller found: counts, shares, window, method version and src=mcp links; counted as mcp bot", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json(sellersJson));
  const kv = metricsKv(), waits = [];
  const env = { ASSETS: assets(), METRICS_KV: kv };
  const body = await (await call(HOST, rpc(8, "tools/call", { name: "lookup_seller", arguments: { address: seller.toUpperCase().replace("0X", "0x") } }),
    { env, waits, headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/120.0", "Sec-Fetch-Mode": "cors", "Accept-Language": "en" } })).json();
  await Promise.all(waits);
  const r = body.result;
  assert.equal(r.isError, undefined);
  const s = r.structuredContent;
  assert.equal(s.found, true);
  assert.equal(s.address, seller);
  assert.equal(s.payers, 10);
  assert.equal(s.payments, 40);
  assert.deepEqual(s.payer_counts, { human: 1, agent: 2, script: 3, operator_test: 2, insufficient: 2 });
  assert.deepEqual(s.payer_shares, { human: "10.0%", agent: "20.0%", script: "30.0%", operator_test: "20.0%", insufficient: "20.0%" });
  assert.equal(s.window.start_date, "2026-11-18");
  assert.equal(s.window.end_date, "2026-12-17");
  assert.equal(s.method_version, "2.0.0");
  assert.equal(s.links.lookup_url, HOST + "/lookup/" + seller + "/?src=mcp");
  assert.match(s.links.paid_report_url, /\?src=mcp/);
  assert.doesNotMatch(JSON.stringify(r), /Should Not Appear/);
  assert.match(r.content[0].text, /10 payers, 40 payments/);
  assert.equal(kv.puts.length, 1);
  assert.deepEqual({ ...kv.puts[0].o.metadata, date: 0 }, { date: 0, src: "mcp", stage: "lookup", kind: "bot" });
});

test("lookup_seller not found is a clear non-error result", async () => {
  const body = await (await call(PREVIEW, rpc(9, "tools/call", { name: "lookup_seller", arguments: { address: missing } }),
    { env: { ASSETS: assets() } })).json();
  assert.equal(body.result.isError, undefined);
  assert.equal(body.result.structuredContent.found, false);
  assert.match(body.result.content[0].text, /0x3{40} is not in our 30-day seller list .*may still have traffic/);
});

test("lookup_seller bad address is a tool error, nothing counted", async () => {
  const kv = metricsKv();
  for (const address of ["0x123", "", 42, "1111111111111111111111111111111111111111zz"]) {
    const body = await (await call(PREVIEW, rpc(10, "tools/call", { name: "lookup_seller", arguments: { address } }),
      { env: { ASSETS: assets(), METRICS_KV: kv } })).json();
    assert.equal(body.result.isError, true);
    assert.equal(body.result.structuredContent.error, "invalid_address");
  }
  assert.equal(kv.puts.length, 0);
});

test("seller_report unpaid returns the route's x402 v2 challenge as an MCP payment error", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("network must not be used"); });
  const res = await call(HOST, rpc(11, "tools/call", { name: "seller_report", arguments: { address: seller } }), { env: await readyEnv(seller) });
  assert.equal(res.status, 200);
  const header = JSON.parse(atob(res.headers.get("PAYMENT-REQUIRED")));
  const body = await res.json();
  const r = body.result;
  assert.equal(r.isError, true);
  assert.deepEqual(r.structuredContent, header);
  assert.deepEqual(JSON.parse(r.content[0].text), header);
  assert.equal(header.x402Version, 2);
  assert.match(header.accepts[0].extra.reportId, /^[0-9a-f]{64}$/);
  assert.deepEqual(header.accepts, [{ ...terms, extra: { ...terms.extra, reportId: header.accepts[0].extra.reportId } }]);
  assert.equal(header.accepts[0].amount, "1000000");
  assert.equal(header.accepts[0].network, "eip155:8453");
  assert.equal(header.resource.url, HOST + "/api/x402/seller-report?address=" + seller);
  assert.equal(fetch.mock.callCount(), 0);
});

import { readyEnv } from "./report-fixture.mjs";

function v2Payment(resourceUrl) {
  const now = Math.floor(Date.now() / 1000);
  return {
    x402Version: 2, resource: { url: resourceUrl }, accepted: { ...terms },
    payload: { signature: "0x" + "cd".repeat(65), authorization: { from: payer, to: terms.payTo, value: "1000000",
      validAfter: String(now - 60), validBefore: String(now + 240), nonce: "0x" + "ab".repeat(32) } },
  };
}

function mockChain(t) {
  const tx = "0x" + "ef".repeat(32), blockHash = "0x" + "01".repeat(32);
  const facilitator = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const data = JSON.parse(init.body);
    if (String(url).startsWith("https://facilitator.payai.network/")) {
      facilitator.push({ url: String(url), data });
      return Response.json(String(url).endsWith("/verify") ? { isValid: true, payer }
        : { success: true, network: "eip155:8453", transaction: tx, payer });
    }
    const results = {
      eth_getTransactionReceipt: { transactionHash: tx, status: "0x1", blockHash, blockNumber: "0x64", logs: [
        { address: terms.asset, topics: [TOPIC_AUTHORIZATION_USED, pad(payer), "0x" + "ab".repeat(32)] },
        { address: terms.asset, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(payer), pad(terms.payTo)], logIndex: "0x1", data: "0xf4240" },
      ] },
      eth_blockNumber: "0x6a",
      eth_getBlockByNumber: { hash: blockHash },
    };
    return Response.json(data.map(({ id, method }) => ({ id, result: results[method] })));
  });
  return { tx, facilitator };
}

test("seller_report paid via params._meta[x402/payment]: same verify+settle path, returns the report link", async t => {
  const { tx, facilitator } = mockChain(t);
  const env = await readyEnv(seller), { report } = env;
  const resource = HOST + "/api/x402/seller-report?address=" + seller;
  const body = await (await call(HOST, rpc(12, "tools/call", { name: "seller_report", arguments: { address: seller },
    _meta: { "x402/payment": v2Payment(resource) } }), { env })).json();
  const r = body.result;
  assert.equal(r.isError, undefined);
  assert.deepEqual(facilitator.map(f => f.url.split("/").pop()), ["verify", "settle"]);
  for (const f of facilitator) {
    assert.equal(f.data.x402Version, 2);
    assert.deepEqual(f.data.paymentRequirements, terms);
    assert.equal(f.data.paymentPayload.resource.url, resource);
  }
  assert.match(r.structuredContent.report_url, /^https:\/\/x402\.ratingplay\.cc\/report\?address=0x1{40}&token=[0-9a-f]{64}$/);
  assert.deepEqual(r.structuredContent.report, report);
  assert.deepEqual(r._meta["x402/payment-response"], { success: true, transaction: tx, network: "eip155:8453", payer });
  assert.match(r.content[0].text, /10 payers, 30 payments/);
  assert.equal(env.REPORT_CLAIMS.sql.prepare("SELECT * FROM report_claims").all().length, 1);
});

test("seller_report paid via the HTTP PAYMENT-SIGNATURE header works the same", async t => {
  mockChain(t);
  const env = await readyEnv(seller);
  const header = btoa(JSON.stringify(v2Payment(HOST + "/api/x402/seller-report?address=" + seller)));
  const res = await call(HOST, rpc(13, "tools/call", { name: "seller_report", arguments: { address: seller } }),
    { env, headers: { "PAYMENT-SIGNATURE": header } });
  const body = await res.json();
  assert.ok(body.result.structuredContent.report_url.includes("token="));
  assert.ok(res.headers.get("PAYMENT-RESPONSE"));
});

test("seller_report: payment signed for another resource or rejected by the facilitator is refused", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    if (String(url).endsWith("/verify")) return Response.json({ isValid: false });
    throw Error("settle must not be called");
  });
  const env = await readyEnv(seller);
  const other = await (await call(HOST, rpc(14, "tools/call", { name: "seller_report", arguments: { address: seller },
    _meta: { "x402/payment": v2Payment(HOST + "/api/x402/seller-report?address=" + missing) } }), { env })).json();
  assert.equal(other.result.isError, true);
  assert.equal(other.result.structuredContent.error, "Invalid or expired payment");
  assert.equal(fetch.mock.callCount(), 0);
  const rejected = await (await call(HOST, rpc(15, "tools/call", { name: "seller_report", arguments: { address: seller },
    _meta: { "x402/payment": v2Payment(HOST + "/api/x402/seller-report?address=" + seller) } }), { env })).json();
  assert.equal(rejected.result.structuredContent.error, "Payment rejected by facilitator");
  assert.equal(env.REPORT_CLAIMS.sql.prepare("SELECT * FROM report_claims").all().length, 0);
});

test("seller_report with payment on a preview host is refused before any facilitator call", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("network must not be used"); });
  const body = await (await call(PREVIEW, rpc(16, "tools/call", { name: "seller_report", arguments: { address: seller },
    _meta: { "x402/payment": v2Payment(PREVIEW + "/api/x402/seller-report?address=" + seller) } }))).json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.structuredContent.error, "payments_closed");
  assert.equal(fetch.mock.callCount(), 0);
});

test("discovery: /.well-known/x402 and /openapi.json list the MCP endpoint and keep the paid route", async () => {
  const wk = await (await wellKnown({ request: new Request(HOST + "/.well-known/x402") })).json();
  assert.deepEqual(wk.resources, [HOST + "/api/x402/seller-report"]);
  assert.equal(wk.mcp.url, HOST + "/mcp");
  assert.equal(wk.mcp.transport, "streamable-http");
  const doc = openApiDocument(HOST);
  assert.ok(doc.paths["/api/x402/seller-report"].get["x-payment-info"]);
  assert.deepEqual(doc.paths["/mcp"].post.security, []);
  assert.equal(doc["x-mcp"].url, HOST + "/mcp");
});
