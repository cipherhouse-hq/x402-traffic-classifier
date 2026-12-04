import test from "node:test";
import assert from "node:assert/strict";
import { onRequest as middleware } from "../functions/_middleware.js";
import { onRequestGet as getMetrics } from "../functions/api/metrics.js";
import { onRequestPost as postRankingClick } from "../functions/api/ranking-click.js";

function createMockKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
  };
}

function humanHeaders(extra = {}) {
  return {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
    ...extra,
  };
}

function botHeaders() {
  return {
    "User-Agent": "CipherHouse-Audit-Bot/1.0",
  };
}

test("ranking_views and ranking_outbound_clicks respect bot filter and store counts only", async () => {
  const kv = createMockKv();
  const pending = [];
  const waitUntil = (p) => pending.push(p);

  // Stub next() to avoid remote HTML/fetch side effects in unit tests
  const next = async () =>
    new Response("<html><body>ok</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });

  // 1. Human view of /sellers
  await middleware({
    request: new Request("https://cipherhouse-x402-classifier.pages.dev/sellers", {
      method: "GET",
      headers: humanHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 2. Bot view of /sellers
  await middleware({
    request: new Request("https://cipherhouse-x402-classifier.pages.dev/sellers", {
      method: "GET",
      headers: botHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 3. Human sendBeacon click on /api/ranking-click
  const clickHumanResp = await postRankingClick({
    request: new Request("https://cipherhouse-x402-classifier.pages.dev/api/ranking-click", {
      method: "POST",
      headers: humanHeaders({ "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "empty" }),
      body: "",
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(clickHumanResp.status, 204);

  // 4. Bot click on /api/ranking-click
  const clickBotResp = await postRankingClick({
    request: new Request("https://cipherhouse-x402-classifier.pages.dev/api/ranking-click", {
      method: "POST",
      headers: botHeaders(),
      body: "",
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(clickBotResp.status, 204);

  await Promise.all(pending);

  // Verify only counter keys were written (no click targets, no user data)
  assert.deepEqual([...kv.store.keys()].sort(), [
    "ranking_outbound_clicks",
    "ranking_outbound_clicks_bot",
    "ranking_views",
    "ranking_views_bot",
  ]);

  // Verify /api/metrics returns all expected fields
  const metricsResp = await getMetrics({ env: { METRICS_KV: kv } });
  assert.equal(metricsResp.status, 200);
  const metrics = await metricsResp.json();
  assert.equal(metrics.ranking_views, 1);
  assert.equal(metrics.ranking_views_bot, 1);
  assert.equal(metrics.ranking_outbound_clicks, 1);
  assert.equal(metrics.ranking_outbound_clicks_bot, 1);
  assert.equal(metrics.storage, "kv");
});
