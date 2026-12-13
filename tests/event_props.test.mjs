import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const ASSET = "x402-classifier";
const SOURCE = readFileSync(new URL("../public/buy-filter.js", import.meta.url), "utf8");
const ADDR = "0x" + "ab".repeat(20);

function load({ href, referrer = "", language = "en-US", session = new Map(), webdriver = false } = {}) {
  const url = new URL(href);
  const window = { addEventListener() {} };
  const ctx = {
    window,
    location: { href, search: url.search, hostname: url.hostname, pathname: url.pathname },
    document: { referrer },
    navigator: { language, webdriver, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0" },
    sessionStorage: { getItem: k => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)) },
    localStorage: { getItem: () => null, setItem() {} },
    URL, URLSearchParams, JSON, Date,
  };
  vm.runInNewContext(SOURCE, ctx);
  return { send: (payload, type = "event") => window.buyIntentFilter(type, payload), session };
}

test("every event carries asset, channel from utm_source and market", () => {
  const site = load({ href: `https://example.pages.dev/?utm_source=Reddit&address=${ADDR}`, language: "ko-KR" });
  const out = site.send({ name: "statement-start", url: `/?utm_source=Reddit&address=${ADDR}`, referrer: "", title: "t" });
  assert.deepEqual({ ...out.data }, { asset: ASSET, channel: "reddit", market: "ko" });
  assert.equal(out.url, "/");
  const pv = site.send({ url: "/", title: "t" });
  assert.deepEqual({ ...pv.data }, { asset: ASSET, channel: "reddit", market: "ko" });
});

test("channel falls back to referrer host, then direct, and keeps the landing source for the visit", () => {
  const session = new Map();
  load({ href: "https://example.pages.dev/", referrer: "https://www.google.com/search?q=x", session });
  const later = load({ href: "https://example.pages.dev/other", referrer: "https://example.pages.dev/", session });
  assert.equal(later.send({ name: "seller-report-click" }).data.channel, "google.com");
  assert.equal(load({ href: "https://example.pages.dev/" }).send({ name: "x" }).data.channel, "direct");
  assert.equal(load({ href: "https://example.pages.dev/", referrer: "https://example.pages.dev/a" }).send({ name: "x" }).data.channel, "direct");
});

test("no address, query string or full URL in any field", () => {
  const site = load({ href: `https://example.pages.dev/lookup/${ADDR}?utm_source=${ADDR}`, referrer: `https://t.co/x?a=${ADDR}` });
  const out = site.send({ name: "seller-report-click", url: `https://example.pages.dev/lookup/${ADDR}?a=1#h`, referrer: `https://t.co/x?a=${ADDR}`, title: `Lookup ${ADDR}`, data: { format: "csv" } });
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, /0x[0-9a-f]{40}/i);
  assert.doesNotMatch(text, /\?/);
  assert.equal(out.data.format, "csv");
  for (const v of [out.data.asset, out.data.channel, out.data.market]) assert.doesNotMatch(v, /[/:?]/);
});

test("buy-intent filtering is unchanged", () => {
  assert.equal(load({ href: "https://example.pages.dev/", webdriver: true }).send({ name: "statement-start" }), false);
  const site = load({ href: "https://example.pages.dev/" });
  const first = site.send({ name: "usdc-buy-click", data: { product: "a" } });
  assert.equal(first.name, "usdc-buy-click");
  assert.equal(first.data.asset, ASSET);
});

test("every page that loads the tracker also loads /buy-filter.js with buyIntentFilter", () => {
  const roots = ["public", "src", "functions"].map(d => new URL(`../${d}/`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  const files = [];
  const walk = dir => { try { for (const f of readdirSync(dir)) { const p = join(dir, f); statSync(p).isDirectory() ? walk(p) : /\.(html|py|js|mjs)$/.test(f) && files.push(p); } } catch {} };
  roots.forEach(walk);
  let tagged = 0;
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    if (!text.includes("analytics.ratingplay.cc/script.js")) continue;
    tagged++;
    assert.match(text, /data-before-send="buyIntentFilter"/, f);
    assert.match(text, /<script src="\/buy-filter\.js"><\/script>/, f);
  }
  assert.ok(tagged > 0);
});
