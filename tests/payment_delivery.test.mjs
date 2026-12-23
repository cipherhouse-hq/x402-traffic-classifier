import test from "node:test";
import assert from "node:assert/strict";
import { address, baseChain, payer, rpc, to } from "./base-chain.mjs";
import { fakeD1 } from "./fake-d1.mjs";
import { readyEnv } from "./report-fixture.mjs";
import { onRequest as agent } from "../functions/api/x402/seller-report.js";
import { onRequestPost as web } from "../functions/api/seller-report.js";
import { onRequest as mcp } from "../functions/mcp.js";
import { onRequestGet as view } from "../functions/report.js";
import { signPayment } from "../public/report-wallet.js";
import { PAYMENT_HOSTS } from "../src/payment-hosts.mjs";
import { PUBLIC_RPC_URLS, waitForPayment } from "../src/payment-chain.mjs";
import { terms } from "../src/report-payment.mjs";
import { reportStore } from "../src/stores.mjs";
import { findReport } from "../src/report-store.mjs";
import { scanKey } from "../src/report-scan.mjs";

const host = "x402.ratingplay.cc", origin = "https://" + host;
const query = "?address=" + address + "&to=" + to;

const pauseOver = env => env.REPORT_CLAIMS.sql.exec("DELETE FROM kv_store WHERE key = 'chain-refused'");

async function setup(t, route, mode, scan = false) {
  const env = scan ? { REPORT_CLAIMS: fakeD1() } : await readyEnv(address);
  const db = env.REPORT_CLAIMS;
  env.BASE_RPC_URL = rpc;
  env.ASSETS = { fetch: () => new Response("<html><main>") };
  const chain = baseChain(mode);
  t.mock.method(globalThis, "fetch", chain.fetch);
  PAYMENT_HOSTS.push(host);
  t.after(() => { PAYMENT_HOSTS.length = 0; db.sql.close(); });
  const budgets = [];
  async function call(signature, event = "start") {
    const headers = signature ? { "PAYMENT-SIGNATURE": signature } : {};
    const jobs = [], before = db.queries;
    const request = route === web ? new Request(origin + "/api/seller-report" + query + "&event=" + event, { method: "POST", headers })
      : route === agent ? new Request(origin + "/api/x402/seller-report" + query, { headers })
      : new Request(origin + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "seller_report", arguments: { address, to } } }) });
    const response = await route({ request, env, waitUntil: job => jobs.push(job) });
    await Promise.all(jobs);
    budgets.push(db.queries - before);
    return response;
  }
  if (scan) {
    let event = "offer", response;
    for (let n = 0; n < 30; n++) {
      response = await call(null, event);
      if (response.status !== 202) break;
      event = "offer&cursor=" + await response.text();
    }
    assert.equal(response.status, 200);
    assert.match(await response.text(), /1\.5 million Base blocks.*3\.47 days.*200 ms/);
    assert.deepEqual(chain.ranges, [1500000, 1500000]);
    env.report = (await findReport(reportStore(env), address, to)).report;
    assert.equal(env.report.payments, 60);
    assert.equal(chain.settlements, 0);
  }
  const response = await call();
  const challenge = JSON.parse(atob(response.headers.get("PAYMENT-REQUIRED")));
  assert.match(challenge.accepts[0].extra.reportId, /^[0-9a-f]{64}$/);
  let signed;
  const signature = await signPayment(challenge, { request: async ({ method, params }) => {
    if (method === "eth_requestAccounts") return [payer];
    if (method === "eth_chainId") return "0x2105";
    assert.equal(method, "eth_signTypedData_v4");
    const typed = JSON.parse(params[1]);
    assert.equal(typed.primaryType, "TransferWithAuthorization");
    assert.equal(typed.domain.verifyingContract, terms.asset);
    signed = { payer, nonce: typed.message.nonce };
    return "0x" + "12".repeat(65);
  } });
  chain.beforeSettle = () => {
    chain.saved = db.sql.prepare("SELECT * FROM report_orders").get();
    // Even immediate expiry of every unpaid offer must not affect delivery.
    db.sql.exec("DELETE FROM kv_store WHERE ns = 'reports'");
  };
  return { chain, env, db, budgets, signed, pay: () => call(signature) };
}

for (const [name, route, mode] of [
  ["browser scan", web, "success"], ["x402", agent, "timeout"], ["MCP", mcp, "5xx"],
  ["x402", agent, "pending"], ["MCP", mcp, "nonce"], ["x402", agent, "index-lag"],
]) test(name + " / " + mode + " / Alchemy alone, lost client response and repeat", async t => {
  const { chain, env, db, budgets, signed, pay } = await setup(t, route, mode, route === web);
  const lost = await pay();
  assert.equal(lost.status, 200);
  await lost.body.cancel();
  const saved = chain.saved;
  assert.equal(saved.report_id, scanKey(address, to));
  assert.ok(JSON.parse(saved.snapshot).report);
  assert.doesNotMatch(saved.snapshot, /"daily"|payer_counts/);
  const repeat = await pay();
  assert.equal(repeat.status, 200);
  assert.equal(JSON.parse(atob(repeat.headers.get("PAYMENT-RESPONSE"))).transaction, chain.tx);
  let url;
  if (route === web) {
    url = new URL((await repeat.text()).match(/href="([^"]+)"/)[1].replace("&amp;", "&"), origin);
  } else {
    const data = await repeat.json();
    const body = route === mcp ? data.result.structuredContent : data;
    assert.deepEqual(body.report, env.report);
    url = new URL(body.report_url);
  }
  assert.equal((await view({ env, request: new Request(url) })).status, 200);
  url.searchParams.set("address", payer);
  assert.equal((await view({ env, request: new Request(url) })).status, 404);
  assert.equal(chain.verifies, 1);
  assert.equal(chain.settlements, 1);
  assert.deepEqual(chain.publicCalls, []);
  assert.ok(Math.max(...budgets) < 20);
  assert.equal(db.sql.prepare("SELECT count(*) AS n FROM report_claims").get().n, 1);
  const paid = db.sql.prepare("SELECT metadata FROM kv_store WHERE key LIKE 'report:paid:%'").all();
  assert.equal(paid.length, 1);
  assert.equal(JSON.parse(paid[0].metadata).stage, "paid");
  if (route === mcp) assert.equal(JSON.parse(paid[0].metadata).src, "mcp");
  if (!["success", "pending"].includes(mode)) {
    assert.ok(chain.calls.includes("alchemy_getAssetTransfers"));
    assert.equal(chain.callData, "0xe94a0102" + payer.slice(2).padStart(64, "0") + signed.nonce.slice(2));
  }
  if (mode === "index-lag") assert.ok(chain.logSpan <= 10);
});

test("a public RPC's 429 while Alchemy is down ends the lookup, and the same signature recovers after closure", async t => {
  const { pay, chain, env } = await setup(t, agent, "offline");
  const unknown = await pay();
  assert.equal(unknown.status, 503);
  assert.equal(unknown.headers.has("PAYMENT-REQUIRED"), false);
  assert.equal((await unknown.json()).error, "settlement_unconfirmed");
  assert.deepEqual(chain.publicCalls, PUBLIC_RPC_URLS.slice(0, 1));
  PAYMENT_HOSTS.length = 0;
  pauseOver(env);
  chain.offline = false;
  assert.equal((await pay()).status, 200);
  assert.equal(chain.settlements, 1);
});

const REFUSALS = {
  "429": () => new Response("", { status: 429 }),
  "403": () => new Response("", { status: 403 }),
  "limit answer": () => Response.json([{ jsonrpc: "2.0", id: 0, error: { code: -32005, message: "limit exceeded" } }]),
  "challenge page": () => new Response("<html>captcha</html>"),
};

for (const [name, refusal] of Object.entries(REFUSALS)) for (const [routeName, route] of [["web", web], ["x402", agent], ["MCP", mcp]]) {
  test(routeName + ": a " + name + " after settlement is not retried or rerouted, and the paid order is delivered later", async t => {
    const { chain, env, db, pay } = await setup(t, route, "success");
    const settled = chain.beforeSettle;
    chain.beforeSettle = () => { settled(); chain.refuse = refusal; chain.ownRequests = 0; };
    await (await pay()).body?.cancel();
    assert.equal(chain.settlements, 1);
    assert.equal(chain.ownRequests, 1);
    // Sent again while the pause lasts: nothing reaches any provider.
    await (await pay()).body?.cancel();
    assert.equal(chain.ownRequests, 1);
    assert.deepEqual(chain.publicCalls, []);
    // The order waits, with what the hourly undelivered-order check reads.
    const order = JSON.parse(db.sql.prepare("SELECT snapshot FROM report_orders").get().snapshot);
    assert.ok(order.settleAt);
    assert.equal(db.sql.prepare("SELECT count(*) AS n FROM report_claims").get().n, 0);
    chain.refuse = null;
    pauseOver(env);
    assert.equal((await pay()).status, 200);
    assert.equal(chain.settlements, 1);
    assert.equal(db.sql.prepare("SELECT count(*) AS n FROM report_claims").get().n, 1);
  });
}

test("nothing is charged while our endpoint refuses, and the same signature buys afterwards", async t => {
  const { chain, env, db, pay } = await setup(t, agent, "success");
  chain.refuse = REFUSALS["429"];
  chain.ownRequests = 0;
  for (let i = 0; i < 2; i++) assert.equal((await pay()).status, 503);
  assert.deepEqual([chain.ownRequests, chain.verifies, chain.settlements], [1, 0, 0]);
  assert.equal(db.sql.prepare("SELECT count(*) AS n FROM report_orders").get().n, 0);
  assert.deepEqual(chain.publicCalls, []);
  chain.refuse = null;
  pauseOver(env);
  assert.equal((await pay()).status, 200);
  assert.equal(chain.settlements, 1);
});

test("concurrent submissions claim one order and return one report", async t => {
  const { pay, chain, db } = await setup(t, agent, "success");
  const responses = await Promise.all([pay(), pay()]);
  assert.equal(chain.settlements, 1);
  const reports = await Promise.all(responses.map(r => r.json()));
  assert.ok(reports[0].report_url);
  assert.deepEqual(reports[0], reports[1]);
  assert.equal(db.sql.prepare("SELECT count(*) AS n FROM report_claims").get().n, 1);
});

test("removed, wrong or underpaid logs, failed transactions, short confirmations and reorgs cannot unlock", async t => {
  const { pay, chain, env, signed } = await setup(t, agent, "success");
  await pay();
  const original = chain.receipt;
  const [auth, transfer] = original.logs;
  for (const change of [{ removed: true }, { address: payer }, { data: "0x1" },
    { topics: transfer.topics.slice(0, 2).concat(auth.topics[1]) }]) {
    chain.receipt = { ...original, logs: [auth, { ...transfer, ...change }] };
    assert.equal((await check()).state, "other");
  }
  for (const change of [{ status: "0x0" }, { logs: [transfer] }, { blockNumber: "0x" + (to + 60100).toString(16) },
    { blockHash: chain.tx }]) {
    chain.receipt = { ...original, ...change };
    assert.notEqual((await check()).state, "paid");
  }
  function check() { return waitForPayment(chain.tx, { env, signed, fetchFn: chain.fetch, sleep: async () => {} }); }
});

test("an interrupted delivery rolls back the claim and counter, then recovers from the saved hash", async t => {
  const { db, pay, chain } = await setup(t, agent, "pending");
  db.sql.exec("CREATE TRIGGER interrupt BEFORE INSERT ON kv_store BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  const failed = await pay();
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.has("PAYMENT-REQUIRED"), false);
  const order = db.sql.prepare("SELECT * FROM report_orders").get();
  assert.equal(JSON.parse(order.snapshot).txHash, chain.tx);
  assert.equal(order.tx_hash, null);
  assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM report_claims").get().n, 0);
  db.sql.exec("DROP TRIGGER interrupt");
  chain.calls.length = 0;
  assert.equal((await pay()).status, 200);
  assert.equal(chain.calls[0], "eth_getTransactionReceipt");
  assert.equal(chain.settlements, 1);
  assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM kv_store WHERE key LIKE 'report:paid:%'").get().n, 1);
});

test("failure to persist the encrypted order prevents settlement", async t => {
  const { db, pay, chain } = await setup(t, agent, "success");
  db.sql.exec("CREATE TRIGGER interrupt BEFORE INSERT ON report_orders BEGIN SELECT RAISE(ABORT, 'unavailable'); END");
  assert.equal((await pay()).status, 503);
  assert.equal(chain.settlements, 0);
  assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM report_orders").get().n, 0);
});

test("Workers-compatible manual redirects reject a 307 verify body before settlement", async t => {
  const { pay, chain } = await setup(t, agent, "success");
  const calls = [];
  fetch.mock.mockImplementation(async (url, init) => {
    calls.push([url, init.redirect]);
    return Response.json({ isValid: true, payer }, { status: 307, headers: { Location: "https://invalid.test" } });
  });
  const result = await pay();
  assert.equal(result.status, 503);
  assert.equal(result.headers.has("PAYMENT-REQUIRED"), false);
  assert.deepEqual(calls.filter(([url]) => url.includes("facilitator")), [["https://facilitator.payai.network/verify", "manual"]]);
  assert.equal(chain.settlements, 0);
});

test("a 308 after settlement is reconciled without trusting the redirect body or forwarding payment", async t => {
  const { pay, chain } = await setup(t, agent, "success");
  const redirects = [];
  fetch.mock.mockImplementation(async (url, init) => {
    if (url.endsWith("/verify") || url.endsWith("/settle")) redirects.push(init.redirect);
    const result = await chain.fetch(url, init);
    if (!url.endsWith("/settle")) return result;
    return Response.json(await result.json(), { status: 308, headers: { Location: "https://invalid.test" } });
  });
  assert.equal((await pay()).status, 200);
  assert.deepEqual(redirects, ["manual", "manual"]);
  assert.ok(chain.calls.includes("eth_call"));
  assert.equal(chain.settlements, 1);
});
