import test from "node:test";
import assert from "node:assert/strict";
import { isProdHost, isPreviewHost, onRequest } from "../functions/_middleware.js";
import { onRequestPost as sellerReportPost } from "../functions/api/seller-report.js";
import { validReport } from "../src/report-offer.mjs";
import { scanKey } from "../src/report-scan.mjs";
import { DEFAULT_LOOKBACK_BLOCKS } from "../public/lookup/settlements.js";
import { sales } from "../src/report-payment.mjs";
sales.closed = false; // The paid flow; tests/paid_report_closed.test.mjs covers the closed state.

const kvMock = () => {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      const entry = store.get(key);
      if (!entry) return null;
      return type === "json" ? JSON.parse(entry.value) : entry.value;
    },
    async put(key, value, opts) {
      store.set(key, { value, metadata: opts?.metadata });
    },
    async list({ prefix = "" } = {}) {
      const keys = [];
      for (const [name, { metadata }] of store.entries()) {
        if (name.startsWith(prefix)) keys.push({ name, metadata });
      }
      return { keys, list_complete: true };
    },
  };
};

test("isProdHost and isPreviewHost recognize both custom host and root pages.dev", () => {
  assert.equal(isProdHost("https://x402.ratingplay.cc/"), true);
  assert.equal(isProdHost("https://cipherhouse-x402-classifier.pages.dev/"), true);
  assert.equal(isProdHost("https://abc123.cipherhouse-x402-classifier.pages.dev/"), false);
  assert.equal(isPreviewHost("https://x402.ratingplay.cc/"), false);
  assert.equal(isPreviewHost("https://cipherhouse-x402-classifier.pages.dev/"), false);
  assert.equal(isPreviewHost("https://abc123.cipherhouse-x402-classifier.pages.dev/"), true);
});

test("middleware adds X-Robots-Tag: noindex on *.pages.dev and omits it on x402.ratingplay.cc", async () => {
  const next = async () => new Response("<html></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const kv = kvMock();
  const customRes = await onRequest({
    request: new Request("https://x402.ratingplay.cc/?utm_source=cipherhouse-selftest", {
      headers: { "user-agent": "curl/8.0" },
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil: (p) => p,
  });
  assert.equal(customRes.headers.get("X-Robots-Tag"), null);
  assert.ok(kv.store.size > 0);

  const pagesRes = await onRequest({
    request: new Request("https://cipherhouse-x402-classifier.pages.dev/"),
    env: { METRICS_KV: kvMock() },
    next,
    waitUntil: (p) => p,
  });
  assert.equal(pagesRes.headers.get("X-Robots-Tag"), "noindex");
});

test("seller-report live pay step returns 402 with resource.url matching x402.ratingplay.cc", async () => {
  const addr = "0x1111111111111111111111111111111111111111";
  const to = DEFAULT_LOOKBACK_BLOCKS;
  const from = to - DEFAULT_LOOKBACK_BLOCKS + 1;
  const firstDay = Math.floor((Date.now() - 16 * 86400 * 1000) / 86400000) * 86400;
  const daily = {};
  for (let i = 0; i < 15; i++) {
    const d = new Date((firstDay + i * 86400) * 1000).toISOString().slice(0, 10);
    daily[d] = { human: 2, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 };
  }
  const report = {
    complete: true,
    pay_to: addr,
    version: "2.1.0",
    payments: 30,
    payers: 10,
    from,
    to,
    generated: Date.now(),
    first: firstDay,
    last: firstDay + 14 * 86400,
    funding: { exchange: 30, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    funding_payers: { exchange: 10, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    payer_counts: { human: 10, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 },
    daily,
  };
  assert.equal(validReport(report, addr), true);

  const store = kvMock();
  await store.put(scanKey(addr, to), JSON.stringify(report));
  const res = await sellerReportPost({
    request: new Request(`https://x402.ratingplay.cc/api/seller-report?address=${addr}&to=${to}&event=start`, {
      method: "POST",
    }),
    env: { SELLER_REPORTS: store, REPORT_CLAIMS: {} },
    waitUntil: (p) => p,
  });
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.equal(body.resource.url, `https://x402.ratingplay.cc/api/seller-report?address=${addr}&to=${to}&event=start`);
});
