// A seller over the payer limit is told so before any report scan, and counted once.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_PAYERS, OVER_PAYERS_MESSAGE, unavailable, ineligibleReason } from "../public/live-report.js";
import { onRequestPost as lookupEvent } from "../functions/api/lookup-event.js";
import { PROD_HOST } from "../functions/_middleware.js";

const address = "0x" + "a".repeat(40);
const daily = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`2026-12-${String(i + 1).padStart(2, "0")}`,
  { human: 0, agent: 0, script: 30, operator_test: 0, insufficient_data: 0 }]));
const scan = (payers, block = 100) => ({ unique_payers: payers, settlements_count: 420, truncated: false,
  scanned_to_block: block, report: { complete: true, daily, to: block } });

// The page's own step module, with the few browser globals it touches.
const writes = [];
const step = { hidden: true, onclick: null, html: "", text: "",
  set innerHTML(v) { this.html = v; writes.push(v); }, get innerHTML() { return this.html; },
  set textContent(v) { this.text = v; this.html = ""; }, get textContent() { return this.text; },
  replaceChildren() { this.html = this.text = ""; }, querySelector: () => null };
globalThis.document = { getElementById: id => id === "sellerStep" ? step : null };
globalThis.location = { search: "?src=sellers", hostname: "localhost" };
const stored = [], calls = [];
const env = { METRICS_KV: { get: async () => null, put: async (k, v, o) => { if (k.startsWith("report:")) stored.push(o.metadata); } } };
let offerResponse = () => new Response("", { status: 409 });
globalThis.fetch = async (url, init) => {
  calls.push(url);
  if (!url.startsWith("/api/lookup-event")) return offerResponse();
  const jobs = [];
  const res = await lookupEvent({ env, waitUntil: p => jobs.push(p), request: new Request("https://" + PROD_HOST + url, {
    ...init, headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
      "sec-fetch-mode": "cors", "accept-language": "en-US" } }) });
  await Promise.all(jobs);
  return res;
};
const { updateOffer, paidStep } = await import("../public/seller-step.js");
paidStep.closed = false; // The paid flow.
const settled = () => new Promise(r => setTimeout(r, 20));

test("300 payers is allowed, 301 is refused", () => {
  assert.equal(MAX_PAYERS, 300);
  assert.equal(unavailable(scan(300)), "");
  assert.equal(ineligibleReason(scan(300)), "");
  assert.equal(unavailable(scan(301)), "Full report unavailable because this seller has more than 300 payers.");
  assert.equal(ineligibleReason(scan(301)), "over_payers");
});

test("301 payers: no report scan, no pay button, counted once per scan", async () => {
  await updateOffer(address, scan(301));
  await updateOffer(address, scan(301)); // the cached result looked up again
  await settled();
  assert.equal(step.textContent, OVER_PAYERS_MESSAGE);
  assert.equal(step.hidden, false);
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, ["/api/lookup-event?src=sellers&reason=over_payers"]);
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0].stage, stored[0].kind, stored[0].src], ["not_eligible_over_payers", "human", "sellers"]);
});

test("300 payers starts the report scan; a server over_payers 409 shows the same text", async () => {
  calls.length = 0;
  offerResponse = () => Response.json({ reason: "over_payers" }, { status: 409 });
  await updateOffer(address, scan(300, 200));
  await settled();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^\/api\/seller-report\?.*event=offer/);
  assert.equal(step.textContent, OVER_PAYERS_MESSAGE);
  assert.doesNotMatch(step.innerHTML, /<button/);
  assert.equal(stored.length, 1, "the server route counts its own 409");
});
