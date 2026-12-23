import test from "node:test";
import assert from "node:assert/strict";
import { address, to } from "./base-chain.mjs";
import { fakeD1 } from "./fake-d1.mjs";
import { onRequestPost as web } from "../functions/api/seller-report.js";
import { onRequest as agent } from "../functions/api/x402/seller-report.js";
import { PAYMENT_HOSTS } from "../src/payment-hosts.mjs";

PAYMENT_HOSTS.push("x402.ratingplay.cc"); // In-process test requests only.

// The scan runs before any charge: a refused one leaves no report, so no order can be opened or settled.
test("a refused scan is sent once and nothing can be charged for it", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => { calls.push(String(url)); return new Response("", { status: 429 }); });
  const env = { REPORT_CLAIMS: fakeD1() };
  const origin = "https://x402.ratingplay.cc", query = "?address=" + address + "&to=" + to;
  const offer = await web({ env, waitUntil() {},
    request: new Request(origin + "/api/seller-report" + query + "&event=offer", { method: "POST" }) });
  assert.equal(offer.status, 429);
  assert.equal(offer.headers.get("X-Scan-Error"), "REFUSED");
  assert.equal(calls.length, 1);

  const paid = await agent({ env, waitUntil() {}, request: new Request(origin + "/api/x402/seller-report" + query,
    { headers: { "PAYMENT-SIGNATURE": btoa(JSON.stringify({ x402Version: 2, payload: { signature: "0x" + "1".repeat(130),
      authorization: { from: "0x" + "3".repeat(40), to: "0x" + "4".repeat(40), value: "1000000", validAfter: "0",
        validBefore: "9999999999", nonce: "0x" + "5".repeat(64) } } })) } }) });
  assert.ok([402, 409].includes(paid.status), String(paid.status));
  assert.equal(env.REPORT_CLAIMS.sql.prepare("SELECT COUNT(*) n FROM report_orders").get().n, 0);
  assert.equal(calls.filter(u => /verify|settle/.test(u)).length, 0);
});
