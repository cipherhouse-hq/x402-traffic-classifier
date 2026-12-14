import test from "node:test";
import assert from "node:assert/strict";
import { onRequest as middleware } from "../functions/_middleware.js";
import { onRequestGet as getMetrics } from "../functions/api/metrics.js";
import { onRequestPost as postRankingClick } from "../functions/api/ranking-click.js";
import { onRequestPost as postShareClick } from "../functions/api/share-click.js";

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

  // Verify only counter keys (plus value-less referer-host landing events) were written (no click targets, no user data)
  const refKeys = [...kv.store.keys()].filter((k) => k.startsWith("ref:"));
  for (const k of refKeys) assert.equal(kv.store.get(k), "1");
  assert.deepEqual([...kv.store.keys()].filter((k) => !k.startsWith("ref:")).sort(), [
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

test("badge loads (human/proxy/bot), seller page views, and badge clicks respect bot filter and preview isolation", async () => {
  const kv = createMockKv();
  const pending = [];
  const waitUntil = (p) => pending.push(p);
  const next = async () =>
    new Response("ok", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });

  const addr = "0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d";
  const prod = "https://cipherhouse-x402-classifier.pages.dev";
  const preview = "https://preview-seller-badge.cipherhouse-x402-classifier.pages.dev";

  // 1. Badge load from direct human browser
  await middleware({
    request: new Request(`${prod}/badge/${addr}.svg`, {
      method: "GET",
      headers: humanHeaders({ "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors" }),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 2. Badge load from GitHub Camo proxy -> counted as proxy, NOT human
  await middleware({
    request: new Request(`${prod}/badge/${addr}.svg`, {
      method: "GET",
      headers: { "User-Agent": "github-camo (2c4e3f9a)" },
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 3. Badge load from curl bot
  await middleware({
    request: new Request(`${prod}/badge/${addr}.svg`, {
      method: "GET",
      headers: { "User-Agent": "curl/8.4.0" },
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 4. Seller page view with ref=badge (human -> increments both seller_page_views_human and badge_clicks_human)
  await middleware({
    request: new Request(`${prod}/seller/${addr}/?ref=badge`, {
      method: "GET",
      headers: humanHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 5. Seller page view with ref=badge (bot)
  await middleware({
    request: new Request(`${prod}/seller/${addr}/?ref=badge`, {
      method: "GET",
      headers: botHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 6. Preview host requests MUST NOT increment any KV counter
  await middleware({
    request: new Request(`${preview}/badge/${addr}.svg`, {
      method: "GET",
      headers: humanHeaders({ "Sec-Fetch-Dest": "image" }),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });
  await middleware({
    request: new Request(`${preview}/seller/${addr}/?ref=badge`, {
      method: "GET",
      headers: humanHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });
  await postRankingClick({
    request: new Request(`${preview}/api/ranking-click`, {
      method: "POST",
      headers: humanHeaders(),
      body: "",
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });

  await Promise.all(pending);

  const metricsResp = await getMetrics({
    request: new Request(`${prod}/api/metrics`),
    env: { METRICS_KV: kv },
  });
  const metrics = await metricsResp.json();

  assert.equal(metrics.badge_loads_human, 1);
  assert.equal(metrics.badge_loads_proxy, 1);
  assert.equal(metrics.badge_loads_bot, 1);
  assert.equal(metrics.seller_page_views_human, 1);
  assert.equal(metrics.seller_page_views_bot, 1);
  assert.equal(metrics.badge_clicks_human, 1);
  assert.equal(metrics.badge_clicks_bot, 1);
  assert.equal(metrics.ranking_outbound_clicks, 0);
  assert.equal(metrics.metrics_env, "production");

  const previewMetricsResp = await getMetrics({
    request: new Request(`${preview}/api/metrics`),
    env: { METRICS_KV: kv },
  });
  const previewMetrics = await previewMetricsResp.json();
  assert.equal(previewMetrics.metrics_env, "preview-readonly");
});

test("weekly_views_human and weekly_views_bot respect bot filter and preview isolation", async () => {
  const kv = createMockKv();
  const pending = [];
  const waitUntil = (p) => pending.push(p);
  const next = async () =>
    new Response("<html><body>weekly</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });

  const prod = "https://cipherhouse-x402-classifier.pages.dev";
  const preview = "https://preview-weekly.cipherhouse-x402-classifier.pages.dev";

  // Production human visits: index + specific week
  await middleware({
    request: new Request(`${prod}/weekly/`, { method: "GET", headers: humanHeaders() }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });
  await middleware({
    request: new Request(`${prod}/weekly/2026-49/`, { method: "GET", headers: humanHeaders() }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // Production bot visit
  await middleware({
    request: new Request(`${prod}/weekly/2026-49/`, { method: "GET", headers: botHeaders() }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // Data JSON & chart PNG should not increment weekly_views_human
  await middleware({
    request: new Request(`${prod}/weekly/2026-49/data.json`, { method: "GET", headers: humanHeaders() }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });
  await middleware({
    request: new Request(`${prod}/weekly/2026-49/chart.png`, { method: "GET", headers: humanHeaders() }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // Preview host human visit must NOT write KV
  await middleware({
    request: new Request(`${preview}/weekly/2026-49/`, { method: "GET", headers: humanHeaders() }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  await Promise.all(pending);

  const metricsResp = await getMetrics({
    request: new Request(`${prod}/api/metrics`),
    env: { METRICS_KV: kv },
  });
  const metrics = await metricsResp.json();
  assert.equal(metrics.weekly_views_human, 2);
  assert.equal(metrics.weekly_views_bot, 1);
});

test("share_click (link|badge) and utm_source=share landings respect bot filter and preview isolation", async () => {
  const kv = createMockKv();
  const pending = [];
  const waitUntil = (p) => pending.push(p);
  const next = async () =>
    new Response("<html><body>seller</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });

  const prod = "https://cipherhouse-x402-classifier.pages.dev";
  const preview = "https://preview-share.cipherhouse-x402-classifier.pages.dev";
  const addr = "0x7284d41b5b852f2bd4c99bdf95043d84452d299c";

  // 1. Human share_click link & badge
  const rLinkHuman = await postShareClick({
    request: new Request(`${prod}/api/share-click`, {
      method: "POST",
      headers: humanHeaders({ "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }),
      body: JSON.stringify({ type: "link" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(rLinkHuman.status, 204);

  const rBadgeHuman = await postShareClick({
    request: new Request(`${prod}/api/share-click`, {
      method: "POST",
      headers: humanHeaders({ "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }),
      body: JSON.stringify({ type: "badge" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(rBadgeHuman.status, 204);

  // 2. Bot share_click link & badge
  const rLinkBot = await postShareClick({
    request: new Request(`${prod}/api/share-click`, {
      method: "POST",
      headers: botHeaders(),
      body: JSON.stringify({ type: "link" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(rLinkBot.status, 204);

  const rBadgeBot = await postShareClick({
    request: new Request(`${prod}/api/share-click?type=badge`, {
      method: "POST",
      headers: botHeaders(),
      body: "",
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(rBadgeBot.status, 204);

  // 3. Invalid share type returns 400 and does not write KV
  const rInvalid = await postShareClick({
    request: new Request(`${prod}/api/share-click`, {
      method: "POST",
      headers: humanHeaders(),
      body: JSON.stringify({ type: "other" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(rInvalid.status, 400);

  // 4. utm_source=share landings (human on seller page + ranking page, bot on seller page)
  await middleware({
    request: new Request(`${prod}/seller/${addr}/?utm_source=share`, {
      method: "GET",
      headers: humanHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });
  await middleware({
    request: new Request(`${prod}/sellers?utm_source=share`, {
      method: "GET",
      headers: humanHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });
  await middleware({
    request: new Request(`${prod}/seller/${addr}/?ref=badge&utm_source=share`, {
      method: "GET",
      headers: botHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 5. Preview host MUST NOT write any KV counter
  await postShareClick({
    request: new Request(`${preview}/api/share-click`, {
      method: "POST",
      headers: humanHeaders(),
      body: JSON.stringify({ type: "link" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  await middleware({
    request: new Request(`${preview}/seller/${addr}/?utm_source=share`, {
      method: "GET",
      headers: humanHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  await Promise.all(pending);

  const metricsResp = await getMetrics({
    request: new Request(`${prod}/api/metrics`),
    env: { METRICS_KV: kv },
  });
  const metrics = await metricsResp.json();

  assert.equal(metrics.share_clicks_link_human, 1);
  assert.equal(metrics.share_clicks_link_bot, 1);
  assert.equal(metrics.share_clicks_badge_human, 1);
  assert.equal(metrics.share_clicks_badge_bot, 1);
  assert.equal(metrics.share_clicks_human, 2);
  assert.equal(metrics.share_clicks_bot, 2);
  assert.equal(metrics.share_landings_human, 2);
  assert.equal(metrics.share_landings_bot, 1);
  assert.equal(metrics.badge_clicks_bot, 1);
});
