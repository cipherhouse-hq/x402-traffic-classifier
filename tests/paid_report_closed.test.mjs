// When the allowlist is empty: no challenge, no facilitator call, no button. A paid order still finishes.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { onRequest as agentRoute } from "../functions/api/x402/seller-report.js";
import { onRequestGet as webProbe, onRequestPost as webRoute } from "../functions/api/seller-report.js";
import { onRequest as mcp } from "../functions/mcp.js";
import { onRequestGet as wellKnown } from "../functions/.well-known/x402.js";
import { onRequestGet as wellKnownJson } from "../functions/.well-known/x402.json.js";
import { onRequestGet as openapi } from "../functions/openapi.json.js";
import { CLOSED_MESSAGE, digest, terms } from "../src/report-payment.mjs";
import { PAYMENT_HOSTS, paymentsOpenAt } from "../src/payment-hosts.mjs";
import { seal } from "../src/report-store.mjs";
import { validReport } from "../src/report-offer.mjs";
import { scanKey } from "../src/report-scan.mjs";
import { DEFAULT_LOOKBACK_BLOCKS } from "../public/lookup/settlements.js";

const HOSTS = ["https://x402.ratingplay.cc", "https://cipherhouse-x402-classifier.pages.dev",
  "https://abc12345.cipherhouse-x402-classifier.pages.dev"];
const addr = "0x" + "1".repeat(40), payer = "0x" + "2".repeat(40), to = DEFAULT_LOOKBACK_BLOCKS;
const KEY = "1".repeat(64);
const firstDay = Math.floor(Date.now() / 86400000 - 16) * 86400;
const report = {
  complete: true, pay_to: addr, version: "2.1.0", payments: 30, payers: 10, from: 1, to, generated: Date.now(),
  first: firstDay, last: firstDay + 14 * 86400,
  funding: { exchange: 30, bridge: 0, seller: 0, other: 0, not_traced: 0 },
  funding_payers: { exchange: 10, bridge: 0, seller: 0, other: 0, not_traced: 0 },
  payer_counts: { human: 10, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 },
  daily: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [new Date((firstDay + i * 86400) * 1000).toISOString().slice(0, 10),
    { human: 2, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 }])),
};
const now = Math.floor(Date.now() / 1000);
const payload = { signature: "0x" + "cd".repeat(65), authorization: { from: payer, to: terms.payTo, value: terms.amount,
  validAfter: String(now - 60), validBefore: String(now + 240), nonce: "0x" + "ab".repeat(32) } };
const v1 = btoa(JSON.stringify({ x402Version: 1, scheme: "exact", network: "base", payload }));
const v2 = btoa(JSON.stringify({ x402Version: 2, accepted: terms, payload }));

// One order already delivered under KEY; any write is a failure.
async function env() {
  const snapshot = JSON.stringify({ report: await seal({ report, payer }, KEY) });
  const recovery = await digest(KEY), kv = { ["latest:" + addr]: String(to), [scanKey(addr, to)]: JSON.stringify(report) };
  return {
    SELLER_REPORTS: { get: async (k, t) => (kv[k] ? (t === "json" ? JSON.parse(kv[k]) : kv[k]) : null), put: async () => {} },
    REPORT_CLAIMS: { prepare: sql => ({ bind: (...a) => ({
      run: async () => { throw Error("write while closed: " + sql); },
      first: async () => a[0] === recovery ? { snapshot, report_id: scanKey(addr, to), delivered: "0x" + "9".repeat(64) + ":0" } : null,
    }) }) },
  };
}
const noNetwork = t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => { calls.push(String(url)); throw Error("network used while closed"); });
  return calls;
};
const assertRefused = async res => {
  assert.equal(res.status, 503);
  for (const h of ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-PAYMENT-RESPONSE"]) assert.equal(res.headers.get(h), null);
  const body = await res.json();
  assert.deepEqual(body, { error: "payments_closed", charged: false, message: CLOSED_MESSAGE });
};

test("sales are closed as shipped; opened on the canonical hosts, only they advertise the price", async t => {
  assert.deepEqual(PAYMENT_HOSTS, []);
  PAYMENT_HOSTS.push(...HOSTS.slice(0, 2).map(host => new URL(host).hostname));
  t.after(() => { PAYMENT_HOSTS.length = 0; });
  for (const host of HOSTS) {
    const result = await agentRoute({ request: new Request(host + "/api/x402/seller-report"), env: await env() });
    assert.equal(paymentsOpenAt(host), host !== HOSTS[2]);
    if (host === HOSTS[2]) await assertRefused(result);
    else {
      assert.equal(result.status, 402);
      const challenge = JSON.parse(atob(result.headers.get("PAYMENT-REQUIRED")));
      assert.equal(new URL(challenge.resource.url).origin, host);
      assert.equal(challenge.accepts[0].amount, "1000000");
      assert.ok(challenge.extensions.bazaar);
    }
  }
  assert.equal(CLOSED_MESSAGE, "Paid reports are closed for now. Do not send a payment.");
  const page = readFileSync(new URL("../public/lookup/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(page, /cost 1 USDC/);
  assert.doesNotMatch(page, /Paid reports are closed/);
});

test.describe("emergency closure", () => {
const shipped = [...PAYMENT_HOSTS];
beforeEach(() => { PAYMENT_HOSTS.length = 0; });
afterEach(() => { PAYMENT_HOSTS.splice(0, PAYMENT_HOSTS.length, ...shipped); });

test("agent route: probes, signed payments and unknown keys are refused on production and deployment hosts", async t => {
  const calls = noNetwork(t);
  assert.equal(validReport(report, addr), true);
  for (const host of HOSTS) for (const q of ["", "?address=" + addr, "?address=" + addr + "&to=" + to, "?address=bad"])
    for (const headers of [{}, { "X-PAYMENT": v1 }, { "PAYMENT-SIGNATURE": v2 }, { "PAYMENT-SIGNATURE": v2, "X-Report-Recovery": KEY }])
      await assertRefused(await agentRoute({ request: new Request(host + "/api/x402/seller-report" + q, { headers }), env: await env(), waitUntil() {} }));
  await assertRefused(await agentRoute({ request: new Request(HOSTS[0] + "/api/x402/seller-report?address=" + addr,
    { headers: { "X-Report-Recovery": KEY.replace("1", "9") } }), env: await env(), waitUntil() {} }));
  assert.deepEqual(calls, []);
});

test("web route: start is refused, the offer is empty and runs no scan", async t => {
  const calls = noNetwork(t);
  const post = async (host, event, headers = {}) => webRoute({ env: await env(), waitUntil() {},
    request: new Request(`${host}/api/seller-report?address=${addr}&to=${to}&event=${event}`, { method: "POST", headers }) });
  for (const host of HOSTS) {
    for (const headers of [{}, { "PAYMENT-SIGNATURE": v2 }, { "X-PAYMENT": v1 }, { "PAYMENT-SIGNATURE": v2, "X-Report-Recovery": KEY }])
      await assertRefused(await post(host, "start", headers));
    const res = await post(host, "offer");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  }
  assert.equal((await post(HOSTS[0], "simulate")).status, 503);
  assert.deepEqual(calls, []);
});

test("older address: a directory probe by GET or a bare POST gets the closed answer", async t => {
  const calls = noNetwork(t);
  await assertRefused(await webProbe({ request: new Request(HOSTS[0] + "/api/seller-report") }));
  for (const q of ["", "?address=" + addr, "?address=bad&event=start"])
    await assertRefused(await webRoute({ env: await env(), waitUntil() {}, request: new Request(HOSTS[0] + "/api/seller-report" + q, { method: "POST" }) }));
  assert.deepEqual(calls, []);
});

test("an order that was already paid still gets its report on every route", async t => {
  const calls = noNetwork(t);
  const headers = { "X-Report-Recovery": KEY };
  const a = await agentRoute({ request: new Request(HOSTS[0] + "/api/x402/seller-report?address=" + addr + "&to=" + to, { headers }), env: await env(), waitUntil() {} });
  assert.equal(a.status, 200);
  assert.equal((await a.json()).report.payments, 30);
  const w = await webRoute({ env: await env(), waitUntil() {}, request: new Request(`${HOSTS[0]}/api/seller-report?address=${addr}&to=${to}&event=status`, { method: "POST", headers }) });
  assert.equal(w.status, 200);
  assert.match(await w.text(), /View report/);
  const m = await (await rpc("tools/call", { name: "seller_report", arguments: { address: addr, to }, _meta: { "cipherhouse/recovery": KEY } })).json();
  assert.equal(m.result.structuredContent.report.payments, 30);
  assert.deepEqual(calls, []);
});

async function rpc(method, params, headers = {}) {
  return mcp({ env: await env(), waitUntil: p => p, request: new Request(HOSTS[0] + "/mcp", { method: "POST",
    headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }) });
}

test("MCP: only the free tool is listed, and the paid tool answers closed with or without a payment", async t => {
  const calls = noNetwork(t);
  const list = await (await rpc("tools/list")).json();
  assert.deepEqual(list.result.tools.map(x => x.name), ["lookup_seller"]);
  const init = await (await rpc("initialize", {})).json();
  assert.doesNotMatch(init.result.instructions, /USDC|seller_report/);
  for (const _meta of [undefined, { "x402/payment": v2 }, { "x402/payment": v1 }]) {
    const res = await rpc("tools/call", { name: "seller_report", arguments: { address: addr }, _meta });
    assert.equal(res.headers.get("PAYMENT-REQUIRED"), null);
    const { result } = await res.json();
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, CLOSED_MESSAGE);
    assert.equal(result.structuredContent.accepts, undefined);
  }
  assert.deepEqual(calls, []);
});

test("discovery files carry no paid entry, price or pay-to address", async () => {
  for (const handler of [wellKnown, wellKnownJson, openapi]) {
    const text = await (await handler({ request: new Request(HOSTS[0] + "/") })).text();
    assert.doesNotMatch(text, new RegExp(terms.payTo, "i"));
    assert.doesNotMatch(text, /x-payment-info|maxAmountRequired|1 USDC|x402\/seller-report|seller_report/);
    assert.match(text, /lookup_seller/);
  }
  assert.deepEqual((await (await wellKnown({ request: new Request(HOSTS[0] + "/") })).json()).resources, []);
});
});
