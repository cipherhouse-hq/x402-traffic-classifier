// The lookup page while paid reports are closed: nothing is shown or scanned, unless a payment is unfinished.
import test from "node:test";
import assert from "node:assert/strict";
const address = "0x" + "a".repeat(40);
const daily = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`2026-12-${String(i + 1).padStart(2, "0")}`,
  { human: 0, agent: 0, script: 30, operator_test: 0, insufficient_data: 0 }]));
const scan = { unique_payers: 5, settlements_count: 420, truncated: false, scanned_to_block: 9, report: { complete: true, daily, to: 9 } };
const step = { hidden: true, onclick: null, innerHTML: "", textContent: "", replaceChildren() { this.innerHTML = ""; },
  querySelector(q) { return q === "a" && this.innerHTML.includes("<a ") ? {} : null; } };
const saved = new Map();
globalThis.document = { getElementById: id => id === "sellerStep" ? step : null };
globalThis.location = { search: "", hostname: "x402.ratingplay.cc" };
Object.defineProperty(globalThis, "localStorage", { value: { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k) } });
const calls = [];
globalThis.fetch = async (url, init) => { calls.push([url, init]); return new Response(url.includes("event=offer") ? "" : '<p>Your report is ready. <a href="/report?address=x">View report</a></p>'); };
const { resumePayment, updateOffer } = await import("../public/seller-step.js");

test("no unfinished payment: the step stays hidden and the server returns no offer", async () => {
  await updateOffer(address, scan);
  assert.equal(step.hidden, true);
  assert.equal(step.innerHTML, "");
  assert.equal(calls.length, 1);
  assert.match(calls.pop()[0], /event=offer/);
});

test("an unfinished payment in this browser is checked and its report shown, without paying", async () => {
  saved.set("seller-payment:" + address, JSON.stringify({ payment: "signed", to: 9 }));
  await resumePayment(address);
  await updateOffer(address, scan);
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /event=start/);
  assert.equal(calls[0][1].headers["PAYMENT-SIGNATURE"], "signed");
  assert.equal(step.hidden, false);
  assert.match(step.innerHTML, /View report/);
  assert.equal(saved.size, 1);
  step.onclick({target:{matches: selector => selector === "a"}});
  assert.equal(saved.size, 0);
});
