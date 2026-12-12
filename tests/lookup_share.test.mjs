import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { onRequest as lookupRoute, formatHumanWindowFromTimestamps } from "../functions/lookup/[[path]].js";
import { onRequest as middleware } from "../functions/_middleware.js";
import { onRequestPost as postLookupShareClick } from "../functions/api/lookup-share-click.js";
import { onRequestGet as getMetrics } from "../functions/api/metrics.js";

const root = path.resolve(import.meta.dirname, "..");

function createMockAssets() {
  return {
    async fetch(req) {
      const url = new URL(req.url);
      const rel = url.pathname.replace(/^\/+/, "");
      const filePath = path.join(root, "public", rel);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        return new Response("Not found", { status: 404 });
      }
      const buf = fs.readFileSync(filePath);
      const ct = rel.endsWith(".png")
        ? "image/png"
        : rel.endsWith(".json")
          ? "application/json"
          : "text/html; charset=utf-8";
      return new Response(buf, { status: 200, headers: { "Content-Type": ct } });
    },
  };
}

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
    "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  };
}

test("lookup route handles valid seller address (lowercased), OG tags, and block-timestamp window", async () => {
  const sellersJson = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "sellers.json"), "utf8"));
  const seller = sellersJson.sellers[0];
  const upperMixed = seller.pay_to.toUpperCase().replace("0X", "0x");
  const lower = seller.pay_to.toLowerCase();
  const assets = createMockAssets();

  const resp = await lookupRoute({
    request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${upperMixed}/`),
    env: { ASSETS: assets },
    params: { path: [upperMixed] },
    next: async () => new Response("fallback"),
  });

  assert.equal(resp.status, 200);
  const html = await resp.text();

  // Lowercased canonical and OG image URL
  assert.match(html, new RegExp(`property="og:url" content="https://preview-lookup-share\\.cipherhouse-x402-classifier\\.pages\\.dev/lookup/${lower}/"`));
  assert.match(html, new RegExp(`property="og:image" content="https://preview-lookup-share\\.cipherhouse-x402-classifier\\.pages\\.dev/lookup/${lower}/og\\.png"`));
  assert.match(html, /name="twitter:card" content="summary_large_image"/);

  // Window text matches the share card's 30-day sample UTC window
  const fmtDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const { start_date: startDate, end_date: endDate } = sellersJson.meta;
  const expectedWindow = `30-day sample, ${fmtDay(startDate)} - ${fmtDay(endDate)}, ${endDate.slice(0, 4)} UTC`;
  assert.ok(html.includes(expectedWindow), `Expected HTML to include ${expectedWindow}`);
  assert.doesNotMatch(html, /<section class="data-section" id="sampledSection"[^>]*\bhidden\b/);

  // Seller numbers match sellers.json and no seller name leaks into prose
  assert.ok(html.includes(Number(seller.settlements).toLocaleString("en-US")));
  assert.ok(html.includes(Number(seller.distinct_payers).toLocaleString("en-US")));
  if (seller.name) {
    assert.ok(!html.includes(seller.name), "Lookup page must not leak seller name into prose");
  }
});

test("lookup route handles valid address with no sampled settlements plainly (no zeros dressed up as data)", async () => {
  const noDataAddr = "0x000000000000000000000000000000000000dead";
  const assets = createMockAssets();

  const resp = await lookupRoute({
    request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${noDataAddr}/`),
    env: { ASSETS: assets },
    params: { path: [noDataAddr] },
    next: async () => new Response("fallback"),
  });

  assert.equal(resp.status, 200);
  const html = await resp.text();
  assert.match(html, /No sampled x402 settlements found/);
  assert.match(html, /<section class="data-section" id="sampledSection"[^>]*\bhidden\b/);
  assert.doesNotMatch(html, /<section class="lookup-state lookup-empty" id="sampledEmptyState"[^>]*\bhidden\b/);
});

test("lookup route returns 404 HTML for invalid address without crashing", async () => {
  const assets = createMockAssets();
  for (const bad of [["not-an-address"], ["0x1234"], ["0x7284d41b5b852f2bd4c99bdf95043d84452d299c", "extra"]]) {
    const resp = await lookupRoute({
      request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${bad.join("/")}/`),
      env: { ASSETS: assets },
      params: { path: bad },
      next: async () => new Response("fallback"),
    });
    assert.equal(resp.status, 404);
    const html = await resp.text();
    assert.match(html, /404 — Invalid Base address/);
  }
});

test("lookup OG image serves static seller card when present and dynamic 1200x630 PNG for no-data addresses", async () => {
  const sellersJson = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "sellers.json"), "utf8"));
  const sellerAddr = sellersJson.sellers[0].pay_to.toLowerCase();
  const noDataAddr = "0x000000000000000000000000000000000000dead";
  const assets = createMockAssets();

  const staticResp = await lookupRoute({
    request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${sellerAddr}/og.png`),
    env: { ASSETS: assets },
    params: { path: [sellerAddr, "og.png"] },
    next: async () => new Response("fallback"),
  });
  assert.equal(staticResp.status, 200);
  assert.equal(staticResp.headers.get("content-type"), "image/png");
  const staticBuf = new Uint8Array(await staticResp.arrayBuffer());
  assert.equal(staticBuf[0], 137);
  assert.equal(staticBuf[1], 80);

  const dynamicResp = await lookupRoute({
    request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${noDataAddr}/og.png`),
    env: { ASSETS: assets },
    params: { path: [noDataAddr, "og.png"] },
    next: async () => new Response("fallback"),
  });
  assert.equal(dynamicResp.status, 200);
  assert.equal(dynamicResp.headers.get("content-type"), "image/png");
  const dynBuf = new Uint8Array(await dynamicResp.arrayBuffer());
  assert.equal(dynBuf[0], 137);
  assert.equal(dynBuf[1], 80);
  const view = new DataView(dynBuf.buffer);
  assert.equal(view.getUint32(16, false), 1200);
  assert.equal(view.getUint32(20, false), 630);
});

test("formatHumanWindowFromTimestamps formats UTC block timestamps without block-number arithmetic", () => {
  const firstTs = Math.floor(Date.parse("2026-11-12T03:00:01Z") / 1000);
  const lastTs = Math.floor(Date.parse("2026-12-10T15:08:17Z") / 1000);
  const { windowText } = formatHumanWindowFromTimestamps(firstTs, lastTs);
  assert.equal(windowText, "12 Nov – 10 Dec 2026, 29 days");

  const shortFirst = Math.floor(Date.parse("2026-12-10T01:15:00Z") / 1000);
  const shortLast = Math.floor(Date.parse("2026-12-10T02:45:00Z") / 1000);
  const shortWin = formatHumanWindowFromTimestamps(shortFirst, shortLast);
  assert.equal(shortWin.windowText, "10 Dec 2026, 01:15–02:45 UTC (1.5 hr)");
});

test("lookup_share_clicks_human and lookup_share_landings_human filter bots, ignore same-site nav, and isolate preview hosts", async () => {
  const kv = createMockKv();
  const pending = [];
  const waitUntil = (p) => pending.push(p);
  const next = async () => new Response("ok", { status: 200 });

  const addr = "0x7284d41b5b852f2bd4c99bdf95043d84452d299c";
  const prod = "https://cipherhouse-x402-classifier.pages.dev";
  const preview = "https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev";

  // 1. Human landing from shared link (cross-site / utm_source=share) -> counted
  await middleware({
    request: new Request(`${prod}/lookup/${addr}/?utm_source=share`, {
      method: "GET",
      headers: humanHeaders({ "Sec-Fetch-Site": "cross-site" }),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 2. Human same-site navigation without utm_source=share -> NOT counted as share landing
  await middleware({
    request: new Request(`${prod}/lookup/${addr}/`, {
      method: "GET",
      headers: humanHeaders({ "Sec-Fetch-Site": "same-origin", Referer: `${prod}/lookup/` }),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 3. Bot landing on /lookup/<addr>/ -> counted as bot, NOT human
  await middleware({
    request: new Request(`${prod}/lookup/${addr}/`, {
      method: "GET",
      headers: botHeaders(),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 4. Preview landing -> must NOT write to KV
  await middleware({
    request: new Request(`${preview}/lookup/${addr}/?utm_source=share`, {
      method: "GET",
      headers: humanHeaders({ "Sec-Fetch-Site": "cross-site" }),
    }),
    env: { METRICS_KV: kv },
    next,
    waitUntil,
  });

  // 5. Human click on /api/lookup-share-click -> counted
  const clickHumanResp = await postLookupShareClick({
    request: new Request(`${prod}/api/lookup-share-click`, {
      method: "POST",
      headers: humanHeaders({ "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "empty" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(clickHumanResp.status, 204);

  // 6. Bot click on /api/lookup-share-click -> counted as bot
  await postLookupShareClick({
    request: new Request(`${prod}/api/lookup-share-click`, {
      method: "POST",
      headers: botHeaders(),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });

  // 7. Preview click on /api/lookup-share-click -> must NOT write to KV
  await postLookupShareClick({
    request: new Request(`${preview}/api/lookup-share-click`, {
      method: "POST",
      headers: humanHeaders({ "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "empty" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });

  await Promise.all(pending);

  const metricsResp = await getMetrics({
    request: new Request(`${prod}/api/metrics`),
    env: { METRICS_KV: kv },
  });
  assert.equal(metricsResp.status, 200);
  const metrics = await metricsResp.json();
  assert.equal(metrics.lookup_share_landings_human, 1);
  assert.equal(metrics.lookup_share_landings_bot, 1);
  assert.equal(metrics.lookup_share_clicks_human, 1);
  assert.equal(metrics.lookup_share_clicks_bot, 1);
});

test("every class share on /lookup/<payTo>/ 30-day sample equals the share card (round half up)", async () => {
  const pyOut = execFileSync(
    "python",
    [
      "-c",
      "import json; from pathlib import Path; from src.seller_pages import compute_distinct_split; sellers = json.loads(Path('public/data/sellers.json').read_text(encoding='utf-8'))['sellers']; print(json.dumps({s['pay_to'].lower(): compute_distinct_split(s)['pct_labels'] for s in sellers}))",
    ],
    { cwd: root, encoding: "utf8" },
  );
  const cardSplits = JSON.parse(pyOut);
  const assets = createMockAssets();
  const labels = [
    ["operator_test", "Operator test"],
    ["script", "Script"],
    ["agent", "Agent"],
    ["human", "Human"],
    ["insufficient_data", "Insufficient data"],
  ];

  for (const [payTo, expected] of Object.entries(cardSplits)) {
    const resp = await lookupRoute({
      request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${payTo}/`),
      env: { ASSETS: assets },
      params: { path: [payTo] },
      next: async () => new Response("fallback"),
    });
    assert.equal(resp.status, 200);
    const html = await resp.text();
    const gridMatch = html.match(/<div class="lookup-mix-rows" id="sampledMixGrid">([\s\S]*?)<\/main>/);
    assert.ok(gridMatch, `sampledMixGrid missing for ${payTo}`);
    const gridHtml = gridMatch[1];

    for (const [cls, displayLabel] of labels) {
      const rowRe = new RegExp(
        `${displayLabel}</span>\\s*<span class="lookup-mix-count num">[^<]+</span>\\s*<span class="lookup-mix-share num">([^<]+)</span>`,
      );
      const m = gridHtml.match(rowRe);
      assert.ok(m, `Missing row for ${cls} (${displayLabel}) on ${payTo}`);
      assert.equal(m[1], expected[cls], `${payTo} ${cls}: page ${m[1]} !== card ${expected[cls]}`);
    }
  }
});

test("every class share on /seller/<payTo>/ page table and bar equals the share card for all 25 sellers", () => {
  const pyOut = execFileSync(
    "python",
    [
      "-c",
      "import json; from pathlib import Path; from src.seller_pages import compute_distinct_split; sellers = json.loads(Path('public/data/sellers.json').read_text(encoding='utf-8'))['sellers']; print(json.dumps({s['pay_to'].lower(): compute_distinct_split(s)['pct_labels'] for s in sellers}))",
    ],
    { cwd: root, encoding: "utf8" },
  );
  const cardSplits = JSON.parse(pyOut);
  const sellerLabels = [
    ["operator_test", "Operator test"],
    ["script", "Script-like"],
    ["agent", "Agent-like"],
    ["human", "Human-like"],
    ["insufficient_data", "Insufficient data"],
  ];

  const entries = Object.entries(cardSplits);
  assert.equal(entries.length, 25);

  for (const [payTo, expected] of entries) {
    const htmlPath = path.join(root, "public", "seller", payTo, "index.html");
    const html = fs.readFileSync(htmlPath, "utf8");
    for (const [cls, displayLabel] of sellerLabels) {
      const tableRe = new RegExp(
        `<span class="swatch swatch-${cls}"></span>${displayLabel}</span></th>\\s*<td class="num" data-label="Payer addresses">[^<]+<span class="muted-pct">\\(([^)]+)\\)</span></td>`,
      );
      const tm = html.match(tableRe);
      assert.ok(tm, `Missing seller table row for ${cls} (${displayLabel}) on ${payTo}`);
      assert.equal(tm[1], expected[cls], `${payTo} ${cls} table: ${tm[1]} !== card ${expected[cls]}`);

      const barRe = new RegExp(
        `<span class="mix-seg-${cls}"[^>]*title="${displayLabel}: ([^"]+)"`,
      );
      const bm = html.match(barRe);
      assert.ok(bm, `Missing seller bar segment for ${cls} (${displayLabel}) on ${payTo}`);
      assert.equal(bm[1], expected[cls], `${payTo} ${cls} bar: ${bm[1]} !== card ${expected[cls]}`);
    }
  }
});

test("top-payer share on /lookup/<payTo>/ 30-day sample equals top_payer_settlements / settlements (round half up) for all 25 sellers", async () => {
  const sellersPayload = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "sellers.json"), "utf8"));
  const sellers = sellersPayload.sellers || [];
  assert.equal(sellers.length, 25);
  const assets = createMockAssets();

  for (const s of sellers) {
    const payTo = String(s.pay_to || "").toLowerCase();
    const total = Number(s.settlements || 0);
    const top = Number(s.top_payer_settlements || 0);
    const tenths = total > 0 ? Math.floor((top * 1000 + Math.floor(total / 2)) / total) : 0;
    const expected = `${(tenths / 10).toFixed(1)}%`;

    const resp = await lookupRoute({
      request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${payTo}/`),
      env: { ASSETS: assets },
      params: { path: [payTo] },
      next: async () => new Response("fallback"),
    });
    assert.equal(resp.status, 200);
    const html = await resp.text();
    const m = html.match(/id="sampledKpiTopShare">([^<]+)</);
    assert.ok(m, `sampledKpiTopShare missing for ${payTo}`);
    assert.equal(m[1], expected, `${payTo} top_payer_share: ${m[1]} !== ${expected} (${top}/${total})`);
  }
});

function loadInlineShareFormatter(file) {
  const src = fs.readFileSync(path.join(root, "public", file), "utf8");
  const m = src.match(/const fmtShareRoundHalfUp = (\([^)]*\) => \{[\s\S]*?\n  \});/);
  assert.ok(m, `fmtShareRoundHalfUp not found in ${file}`);
  return new Function(`return ${m[1]};`)();
}

test("top-payer share is identical on /sellers/, homepage, /seller/<payTo>/ and /lookup/<payTo>/ for all 25 sellers", async () => {
  const sellersPayload = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "sellers.json"), "utf8"));
  const sellers = sellersPayload.sellers || [];
  assert.equal(sellers.length, 25);
  const assets = createMockAssets();
  const sellersFmt = loadInlineShareFormatter("sellers.js");
  const appFmt = loadInlineShareFormatter("app.js");

  const sellersJs = fs.readFileSync(path.join(root, "public", "sellers.js"), "utf8");
  assert.match(sellersJs, /fmtShareRoundHalfUp\(topPayerSettlements, Number\(s\.settlements \|\| 0\), 1\)/);
  const appJs = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  assert.match(appJs, /fmtShareRoundHalfUp\(seller\.top_payer_settlements, seller\.settlements\)/);

  for (const s of sellers) {
    const payTo = String(s.pay_to || "").toLowerCase();
    const total = Number(s.settlements || 0);
    const top = Number(s.top_payer_settlements || 0);
    const tenths = Math.floor((top * 1000 + Math.floor(total / 2)) / total);
    const expected = `${(tenths / 10).toFixed(1)}%`;

    assert.equal(sellersFmt(top, total, 1), expected, `/sellers/ ${payTo}`);
    assert.equal(appFmt(top, total), expected, `homepage ${payTo}`);

    const sellerHtml = fs.readFileSync(path.join(root, "public", "seller", payTo, "index.html"), "utf8");
    const sm = sellerHtml.match(/id="sellerTopPayerShare">([^<]+)</);
    assert.ok(sm, `sellerTopPayerShare missing for ${payTo}`);
    assert.equal(sm[1], expected, `/seller/ ${payTo}`);

    const resp = await lookupRoute({
      request: new Request(`https://preview-lookup-share.cipherhouse-x402-classifier.pages.dev/lookup/${payTo}/`),
      env: { ASSETS: assets },
      params: { path: [payTo] },
      next: async () => new Response("fallback"),
    });
    const lm = (await resp.text()).match(/id="sampledKpiTopShare">([^<]+)</);
    assert.equal(lm && lm[1], expected, `/lookup/ ${payTo}`);
  }
});
