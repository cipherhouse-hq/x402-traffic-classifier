import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "../functions/api/x402/seller-report.js";
import { onRequestGet as wellKnown } from "../functions/.well-known/x402.js";
import { onRequest as middleware } from "../functions/_middleware.js";
import { onRequestGet as openapi } from "../functions/openapi.json.js";
import { openApiDocument } from "../src/openapi.mjs";
import { SCAN_NOTE } from "../src/x402-seller-report.mjs";
import { terms } from "../src/report-payment.mjs";
import { validReport } from "../src/report-offer.mjs";
import { scanKey } from "../src/report-scan.mjs";
import { DEFAULT_LOOKBACK_BLOCKS, TOPIC_AUTHORIZATION_USED } from "../public/lookup/settlements.js";
import { sales } from "../src/report-payment.mjs";
sales.closed = false; // The paid flow; tests/paid_report_closed.test.mjs covers the closed state.

const HOST = "https://x402.ratingplay.cc";
const PATH = "/api/x402/seller-report";
const addr = "0x1111111111111111111111111111111111111111";
const payer = "0x2222222222222222222222222222222222222222";
const to = DEFAULT_LOOKBACK_BLOCKS;
const pad = a => "0x" + a.slice(2).padStart(64, "0");

function makeReport() {
  const firstDay = Math.floor((Date.now() - 16 * 86400 * 1000) / 86400000) * 86400;
  const daily = {};
  for (let i = 0; i < 15; i++) {
    daily[new Date((firstDay + i * 86400) * 1000).toISOString().slice(0, 10)] =
      { human: 2, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 };
  }
  return {
    complete: true, pay_to: addr, version: "2.1.0", payments: 30, payers: 10,
    from: to - DEFAULT_LOOKBACK_BLOCKS + 1, to, generated: Date.now(),
    first: firstDay, last: firstDay + 14 * 86400,
    funding: { exchange: 30, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    funding_payers: { exchange: 10, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    payer_counts: { human: 10, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 },
    daily,
  };
}

function kv(entries = {}) {
  const m = new Map(Object.entries(entries));
  return { m, get: async (k, type) => (m.has(k) ? (type === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null),
    put: async (k, v) => m.set(k, v) };
}

// Minimal D1 stand-in for report_orders / report_claims.
function d1() {
  const orders = [], claims = [];
  const stmt = (sql, args) => ({
    async run() {
      if (sql.startsWith("INSERT OR IGNORE INTO report_orders")) {
        const [authorization_id, report_id, recovery, snapshot] = args;
        if (orders.some(o => o.authorization_id === authorization_id || o.recovery === recovery)) return { meta: { changes: 0 } };
        orders.push({ authorization_id, report_id, recovery, snapshot, tx_hash: null });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("UPDATE report_orders SET tx_hash")) {
        const o = orders.find(o => o.authorization_id === args[1]);
        if (o && (!sql.includes("IS NULL") || !o.tx_hash)) o.tx_hash = args[0];
        return { meta: { changes: o ? 1 : 0 } };
      }
      if (sql.startsWith("INSERT OR IGNORE INTO report_claims")) {
        const [tx_hash, report_id, authorization_id, token, snapshot] = args;
        if (claims.some(c => c.tx_hash === tx_hash || c.authorization_id === authorization_id)) return { meta: { changes: 0 } };
        claims.push({ tx_hash, report_id, authorization_id, token, snapshot });
        return { meta: { changes: 1 } };
      }
      throw Error("unexpected sql " + sql);
    },
    async first() {
      if (sql.includes("FROM report_orders")) return orders.find(o => o.recovery === args[0] && o.report_id === args[1]) || null;
      if (sql.includes("FROM report_claims")) {
        const c = claims.find(c => c.authorization_id === args[0] && c.report_id === args[1]);
        return c ? { token: c.token } : null;
      }
      throw Error("unexpected sql " + sql);
    },
  });
  return { orders, claims, prepare: sql => ({ bind: (...args) => stmt(sql, args) }) };
}

function readyEnv() {
  const report = makeReport();
  assert.equal(validReport(report, addr), true);
  return {
    SELLER_REPORTS: kv({ ["latest:" + addr]: String(to), [scanKey(addr, to)]: JSON.stringify(report) }),
    REPORT_CLAIMS: d1(),
  };
}

const get = (url, headers = {}, env = {}) => onRequest({ request: new Request(url, { headers }), env, waitUntil() {} });

function authorization(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { from: payer, to: terms.payTo, value: "1000000", validAfter: String(now - 60),
    validBefore: String(now + 240), nonce: "0x" + "ab".repeat(32), ...overrides };
}
const sig = "0x" + "cd".repeat(65);
const v1Header = (auth = authorization()) => btoa(JSON.stringify({
  x402Version: 1, scheme: "exact", network: "base", payload: { signature: sig, authorization: auth } }));

// A challenge carries only x402 fields: never the report, its link or its daily data.
function assertNoContent(text) {
  const body = JSON.parse(text);
  assert.deepEqual(Object.keys(body).sort(), ["accepts", "error", "x402Version"]);
  assert.doesNotMatch(text, /"\d{4}-\d{2}-\d{2}"|token=/);
}

function isFieldDef(v) {
  return typeof v === "string" || (v && typeof v === "object" && !Array.isArray(v));
}

test("unpaid probe returns a spec-shaped 402 with v1 body and v2 PAYMENT-REQUIRED header", async () => {
  const res = await get(HOST + PATH);
  assert.equal(res.status, 402);
  assert.match(res.headers.get("Content-Type"), /^application\/json/);
  const body = await res.json();
  assert.equal(body.x402Version, 1);
  assert.equal(typeof body.error, "string");
  assert.equal(body.accepts.length, 1);
  const a = body.accepts[0];
  assert.deepEqual(Object.keys(a).sort(), ["asset", "description", "extra", "maxAmountRequired", "maxTimeoutSeconds",
    "mimeType", "network", "outputSchema", "payTo", "resource", "scheme"]);
  assert.equal(a.scheme, "exact");
  assert.equal(a.network, "base");
  assert.equal(a.maxAmountRequired, "1000000");
  assert.equal(a.maxAmountRequired, terms.amount);
  assert.equal(a.resource, HOST + PATH);
  assert.equal(a.mimeType, "application/json");
  assert.equal(a.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(a.asset.toLowerCase(), terms.asset);
  assert.equal(a.payTo.toLowerCase(), terms.payTo);
  assert.equal(a.maxTimeoutSeconds, 300);
  assert.deepEqual(a.extra, { name: "USD Coin", version: "2" });
  assert.ok(a.description.length > 20);
  // x402scan outputSchemaV1: input is an http request structure with FieldDef maps.
  assert.equal(a.outputSchema.input.type, "http");
  assert.equal(a.outputSchema.input.method, "GET");
  assert.ok(Object.values(a.outputSchema.input.queryParams).every(isFieldDef));
  assert.equal(a.outputSchema.input.queryParams.address.required, true);
  assert.equal(typeof a.outputSchema.output, "object");

  const v2 = JSON.parse(atob(res.headers.get("PAYMENT-REQUIRED")));
  assert.equal(v2.x402Version, 2);
  assert.equal(v2.resource.url, HOST + PATH);
  assert.deepEqual(v2.accepts, [terms]);
  assert.equal(v2.accepts[0].amount, "1000000");
  assert.equal(v2.accepts[0].network, "eip155:8453");
  const q = v2.extensions.bazaar.schema.properties.input.properties.queryParams;
  assert.deepEqual(q.required, ["address"]);
  assert.equal(v2.extensions.bazaar.info.input.method, "GET");
});

test("resource URL follows the requested host and includes the address", async () => {
  for (const host of [HOST, "https://cipherhouse-x402-classifier.pages.dev", "https://abc12345.cipherhouse-x402-classifier.pages.dev"]) {
    const res = await get(host + PATH + "?address=" + addr.toUpperCase().replace("0X", "0x"));
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.accepts[0].resource, host + PATH + "?address=" + addr);
    assert.equal(JSON.parse(atob(res.headers.get("PAYMENT-REQUIRED"))).resource.url, host + PATH + "?address=" + addr);
  }
});

test("no payment, no content: unpaid request with a ready report returns only the challenge", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("network must not be used"); });
  const res = await get(HOST + PATH + "?address=" + addr, {}, readyEnv());
  assert.equal(res.status, 402);
  const text = await res.text();
  assertNoContent(text);
  assert.equal(res.headers.get("X-PAYMENT-RESPONSE"), null);
  assert.equal(fetch.mock.callCount(), 0);
});

test("malformed, expired or wrong-amount payments are refused without contacting the facilitator", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("network must not be used"); });
  const env = readyEnv();
  const bad = [
    { "X-PAYMENT": "not-base64" },
    { "X-PAYMENT": v1Header(authorization({ value: "999999" })) },
    { "X-PAYMENT": v1Header(authorization({ to: payer })) },
    { "X-PAYMENT": v1Header(authorization({ validBefore: String(Math.floor(Date.now() / 1000) - 1) })) },
    { "PAYMENT-SIGNATURE": v1Header() },
  ];
  for (const headers of bad) {
    const res = await get(HOST + PATH + "?address=" + addr, headers, env);
    assert.equal(res.status, 402);
    assertNoContent(await res.text());
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(env.REPORT_CLAIMS.orders.length, 0);
});

test("a recovery key without an order gets the challenge, not the report", async () => {
  const res = await get(HOST + PATH + "?address=" + addr, { "X-Report-Recovery": crypto.randomUUID() }, readyEnv());
  assert.equal(res.status, 402);
  assertNoContent(await res.text());
});

test("facilitator rejection never settles and never returns the report", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(String(url));
    return Response.json({ isValid: false, invalidReason: "insufficient_funds" });
  });
  const env = readyEnv();
  const res = await get(HOST + PATH + "?address=" + addr, { "X-PAYMENT": v1Header() }, env);
  assert.equal(res.status, 402);
  assertNoContent(await res.text());
  assert.deepEqual(calls, ["https://facilitator.payai.network/verify"]);
  assert.equal(env.REPORT_CLAIMS.claims.length, 0);
});

test("invalid address with a payment is a 400; missing report is a 409 before any payment call", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    assert.doesNotMatch(String(url), /facilitator/);
    throw Error("network must not be used");
  });
  const bad = await get(HOST + PATH + "?address=0x123", { "X-PAYMENT": v1Header() }, readyEnv());
  assert.equal(bad.status, 400);
  assert.match(bad.headers.get("Content-Type"), /application\/json/);
  const missing = await get(HOST + PATH + "?address=" + payer, { "X-PAYMENT": v1Header() },
    { SELLER_REPORTS: kv(), REPORT_CLAIMS: d1() });
  assert.equal(missing.status, 409);
  const body409 = await missing.json();
  assert.equal(body409.error, "report_not_ready");
  assert.equal(body409.charged, false);
  assert.match(body409.message, /no payment was taken/i);
  // RPC unavailable: the free URL still names every step, with a placeholder block.
  assert.equal(body409.scan.url, HOST + "/api/seller-report?address=" + payer + "&to=<current Base block>&event=offer");
  const preview = await get("https://abc12345.cipherhouse-x402-classifier.pages.dev" + PATH + "?address=" + addr,
    { "X-PAYMENT": v1Header() }, readyEnv());
  assert.equal(preview.status, 503);
  assert.ok(fetch.mock.calls.every(c => String(c.arguments[0]).startsWith("https://base-rpc.publicnode.com")));
});

test("409 names the exact free scan URL with the current block, and how to know it is done", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "https://base-rpc.publicnode.com");
    assert.equal(JSON.parse(init.body).method, "eth_blockNumber");
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0x431b2a0" });
  });
  const res = await get(HOST + PATH + "?address=" + payer, { "X-PAYMENT": v1Header() }, { SELLER_REPORTS: kv(), REPORT_CLAIMS: d1() });
  assert.equal(res.status, 409);
  const { scan, charged } = await res.json();
  assert.equal(charged, false);
  const block = String(0x431b2a0);
  assert.deepEqual({ method: scan.method, url: scan.url }, { method: "POST",
    url: HOST + "/api/seller-report?address=" + payer + "&to=" + block + "&event=offer" });
  assert.match(scan.repeat, /202/);
  assert.match(scan.repeat, /&cursor=/);
  assert.equal(scan.done, "200: report ready. Retry the paid call at " + HOST + PATH + "?address=" + payer + "&to=" + block);
  assert.match(scan.not_eligible, /^409/);
  assert.equal(fetch.mock.callCount(), 1);
  // An explicit &to= is echoed without an RPC call.
  const pinned = await get(HOST + PATH + "?address=" + payer + "&to=123456789", { "X-PAYMENT": v1Header() },
    { SELLER_REPORTS: kv(), REPORT_CLAIMS: d1() });
  assert.match((await pinned.json()).scan.url, /&to=123456789&event=offer$/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("402 description and discovery files carry the same free-scan note", async () => {
  const body = await (await get(HOST + PATH)).json();
  assert.ok(body.accepts[0].description.includes(SCAN_NOTE));
  const wk = await (await wellKnown({ request: new Request(HOST + "/.well-known/x402.json") })).json();
  assert.equal(wk.instructions, SCAN_NOTE);
  assert.ok(wk.endpoints[0].description.includes(SCAN_NOTE));
  const doc = openApiDocument(HOST);
  assert.ok(doc.paths[PATH].get.description.includes(SCAN_NOTE));
});

test("settled and confirmed v1 payment returns the report JSON with X-PAYMENT-RESPONSE", async t => {
  const tx = "0x" + "ef".repeat(32), blockHash = "0x" + "01".repeat(32), nonce = authorization().nonce;
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const data = JSON.parse(init.body);
    if (String(url).startsWith("https://facilitator.payai.network/")) {
      bodies.push(data);
      return Response.json(String(url).endsWith("/verify") ? { isValid: true, payer }
        : { success: true, network: "base", transaction: tx, payer });
    }
    const result = {
      eth_getTransactionReceipt: { transactionHash: tx, status: "0x1", blockHash, blockNumber: "0x64", logs: [
        { address: terms.asset, topics: [TOPIC_AUTHORIZATION_USED, pad(payer), nonce] },
        { address: terms.asset, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(payer), pad(terms.payTo)], data: "0xf4240" },
      ] },
      eth_blockNumber: "0x6a",
      eth_getBlockByNumber: { hash: blockHash },
    }[data.method];
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  const env = readyEnv();
  const res = await get(HOST + PATH + "?address=" + addr, { "X-PAYMENT": v1Header() }, env);
  assert.equal(res.status, 200);
  assert.equal(bodies.length, 2);
  for (const b of bodies) {
    assert.equal(b.x402Version, 1);
    assert.equal(b.paymentRequirements.network, "base");
    assert.equal(b.paymentRequirements.maxAmountRequired, "1000000");
    assert.equal(b.paymentRequirements.resource, HOST + PATH + "?address=" + addr);
  }
  const body = await res.json();
  assert.equal(body.address, addr);
  assert.deepEqual(body.report, JSON.parse(env.SELLER_REPORTS.m.get(scanKey(addr, to))));
  assert.match(body.report_url, /^https:\/\/x402\.ratingplay\.cc\/report\?address=0x1{40}&token=[0-9a-f]{64}$/);
  const settlement = JSON.parse(atob(res.headers.get("X-PAYMENT-RESPONSE")));
  assert.deepEqual(settlement, { success: true, transaction: tx, network: "base", payer });
  assert.equal(env.REPORT_CLAIMS.claims.length, 1);
});

test("/.well-known/x402 serves JSON listing the route on the requested host", async () => {
  const res = await wellKnown({ request: new Request(HOST + "/.well-known/x402") });
  assert.match(res.headers.get("Content-Type"), /application\/json/);
  const body = await res.json();
  assert.equal(body.version, 1);
  assert.deepEqual(body.resources, [HOST + PATH]);
});

test("middleware keeps noindex on pages.dev for the x402 route", async () => {
  const next = async () => get("https://cipherhouse-x402-classifier.pages.dev" + PATH);
  const res = await middleware({ request: new Request("https://cipherhouse-x402-classifier.pages.dev" + PATH),
    env: {}, next, waitUntil() {} });
  assert.equal(res.status, 402);
  assert.equal(res.headers.get("X-Robots-Tag"), "noindex");
  assert.ok(res.headers.get("PAYMENT-REQUIRED"));
  const custom = await middleware({ request: new Request(HOST + PATH), env: {}, next: () => get(HOST + PATH), waitUntil() {} });
  assert.equal(custom.headers.get("X-Robots-Tag"), null);
});

test("/openapi.json is OpenAPI 3.1 with x402scan's required fields and x-payment-info", async () => {
  const res = await openapi({ request: new Request(HOST + "/openapi.json") });
  assert.match(res.headers.get("Content-Type"), /^application\/json/);
  const doc = await res.json();
  assert.match(doc.openapi, /^3\.1\./);
  for (const k of ["title", "version", "x-guidance"]) assert.equal(typeof doc.info[k], "string");
  const op = doc.paths[PATH].get;
  assert.deepEqual(op["x-payment-info"].price, { mode: "fixed", currency: "USD", amount: "1.000000" });
  assert.deepEqual(op["x-payment-info"].protocols, [{ x402: {} }]);
  assert.equal(op["x-payment-info"].payTo, "0x9bf9be52795B16B15984Cb031bA26A8718a05737");
  assert.equal(op["x-payment-info"].asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.ok(op.responses[402]);
  assert.ok(op.responses[409]);
  assert.equal(op.parameters.find(p => p.name === "address").required, true);
  assert.ok(op.responses[200].content["application/json"].schema.properties.report);
  assert.deepEqual(doc.paths["/api/seller-report"].post.security, []);
  assert.equal(doc.servers[0].url, HOST);
});

test("unknown /api/* and *.json paths get a JSON 404; real routes and pages pass through", async () => {
  const html = async () => new Response("<html></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
  const json = async () => Response.json({ ok: true });
  const run = (path, next, method = "GET") => middleware({ request: new Request(HOST + path, { method }), env: {}, next, waitUntil() {} });
  for (const path of ["/api/nope", "/api/x402/other", "/foo.json", "/data/missing.json", "/api/lookup-event"]) {
    const res = await run(path, html);
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get("Content-Type"), /application\/json/);
    assert.deepEqual(await res.json(), { error: "not_found", path });
  }
  for (const path of ["/lookup/", "/lookup/0x1111111111111111111111111111111111111111/", "/report/sample"]) assert.equal((await run(path, html)).status, 200, path);
  for (const path of ["/api/metrics", "/openapi.json", "/.well-known/x402.json", "/weekly/2026-50/data.json"])
    assert.equal((await run(path, json)).status, 200, path);
  // POST routes that answer with HTML (the seller step) are untouched.
  assert.equal((await run("/api/seller-report", html, "POST")).status, 200);
});
