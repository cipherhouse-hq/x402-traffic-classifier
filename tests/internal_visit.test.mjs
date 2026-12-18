import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { onRequest, visitKind, PROD_HOST } from "../functions/_middleware.js";
import { onRequestGet as metrics } from "../functions/api/metrics.js";
import { onRequestPost as lookupEvent } from "../functions/api/lookup-event.js";
import { onRequestPost as lookupSubmit } from "../functions/api/lookup-submit.js";
import { onRequestPost as lookupShareClick } from "../functions/api/lookup-share-click.js";
import { onRequestPost as shareClick } from "../functions/api/share-click.js";
import { onRequestPost as rankingClick } from "../functions/api/ranking-click.js";
import { onRequestGet as sampleReport } from "../functions/report/sample.js";
import { track } from "../src/report-metrics.mjs";

const HUMAN = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
  "sec-fetch-mode": "navigate",
  "accept-language": "en-US,en;q=0.9",
};
const BOT = { "user-agent": "cipherhouse-selftest-bot" };
const COOKIE = { ...HUMAN, cookie: "a=1; ch_internal=1" };
const base = "https://" + PROD_HOST;
const A = "0x" + "1".repeat(40);

function makeEnv() {
  const store = new Map(), events = [];
  return {
    store, events,
    ASSETS: { fetch: async () => new Response("{}", { status: 404 }) },
    METRICS_KV: {
      get: async k => store.get(k) ?? null,
      put: async (k, v, o = {}) => (o.metadata ? events.push({ name: k, metadata: o.metadata }) : store.set(k, v)),
      list: async ({ prefix }) => ({ keys: events.filter(e => e.name.startsWith(prefix)), list_complete: true }),
    },
  };
}

async function run(env, handler, path, headers, method = "GET") {
  const jobs = [];
  const response = await handler({
    request: new Request(base + path, { method, headers }),
    env,
    next: async () => new Response("ok", { headers: { "content-type": "text/plain", "cache-control": "public, max-age=60" } }),
    waitUntil: p => jobs.push(p),
  });
  await Promise.all(jobs);
  return response;
}

const marked = path => path + (path.includes("?") ? "&" : "?") + "src=internal";

// [handler, path, method, counter names: human => bot, internal]
const counter = (name, human = name + "_human") => [human, name + "_bot", name + "_internal"];
const share = counter("share_landings");
const CASES = [
  [onRequest, "/", "GET", [counter("visits")]],
  [onRequest, "/?utm_source=share", "GET", [counter("visits"), share]],
  [onRequest, "/sellers", "GET", [counter("ranking_views", "ranking_views")]],
  [onRequest, "/sellers?utm_source=share", "GET", [counter("ranking_views", "ranking_views"), share]],
  [onRequest, "/weekly/2026-50/?utm_source=share", "GET", [counter("weekly_views"), share]],
  [onRequest, `/seller/${A}/?ref=badge&utm_source=share`, "GET", [counter("seller_page_views"), counter("badge_clicks"), share]],
  [onRequest, `/lookup/${A}/`, "GET", [counter("lookup_share_landings")]],
  [onRequest, `/badge/${A}.svg`, "GET", [counter("badge_loads")]],
  // Preview-style JSON path: the GitHub fetch is not needed to count it.
  [onRequest, "/data/sellers.json", "GET", [counter("json_fetches")]],
  [lookupEvent, "/api/lookup-event", "POST", [counter("lookup")]],
  [lookupSubmit, "/api/lookup-submit?entry=home", "POST", [counter("lookup_submit_home")]],
  [lookupSubmit, "/api/lookup-submit?entry=ranking", "POST", [counter("lookup_submit_ranking")]],
  [lookupSubmit, "/api/lookup-submit?entry=seller", "POST", [counter("lookup_submit_seller")]],
  [lookupShareClick, "/api/lookup-share-click", "POST", [counter("lookup_share_clicks")]],
  [shareClick, "/api/share-click?type=link", "POST", [counter("share_clicks_link")]],
  [shareClick, "/api/share-click?type=badge", "POST", [counter("share_clicks_badge")]],
  [rankingClick, "/api/ranking-click", "POST", [counter("ranking_outbound_clicks", "ranking_outbound_clicks")]],
];

test("every counter: unmarked counts human, marked (param or cookie) counts internal, bot stays bot", async t => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 503 });
  t.after(() => { globalThis.fetch = realFetch; });
  for (const [handler, path, method, names] of CASES) {
    for (const [url, headers, slot] of [
      [path, HUMAN, 0], [path, BOT, 1], [marked(path), HUMAN, 2], [path, COOKIE, 2],
      [marked(path), BOT, 1], [path, { ...BOT, cookie: "ch_internal=1" }, 1],
    ]) {
      const env = makeEnv();
      await run(env, handler, url, headers, method);
      assert.deepEqual([...env.store].sort(), names.map(n => [n[slot], "1"]).sort(), `${url} slot ${slot}`);
    }
  }
});

test("funnel, landing and referer numbers exclude internal; /api/metrics shows it apart", async () => {
  const env = makeEnv();
  const stages = ["lookup", "report_view", "pay_started", "paid", "sample_report_views", "sample_to_lookup",
    "not_eligible_over_cap", "not_eligible_over_payers", "not_eligible_inactive", "landing"];
  const before = await (await run(env, metrics, "/api/metrics", {})).json();
  for (const stage of stages) await run(env, ctx => track(ctx, stage), "/x", COOKIE);
  await run(env, onRequest, "/?src=internal", HUMAN);
  await run(env, onRequest, "/sellers?utm_source=dev.to", COOKIE);
  // Page-fired events: sample report view and not-eligible beacon.
  await run(env, sampleReport, "/report/sample/", { ...COOKIE });
  await run(env, lookupEvent, "/api/lookup-event?src=direct&reason=over_cap", COOKIE, "POST");
  assert.ok(env.events.every(e => e.metadata.kind === "internal"));
  const after = await (await run(env, metrics, "/api/metrics", {})).json();
  const { internal, ...rest } = after;
  const { internal: _, ...restBefore } = before;
  assert.deepEqual(rest, restBefore);
  assert.equal(internal.visits, 1);
  assert.equal(internal.ranking_views, 1);
  assert.equal(internal.stages_30d_utc.sample_report_views, 2);
  assert.equal(internal.stages_30d_utc.not_eligible_over_cap, 2);
  assert.equal(internal.stages_30d_utc.landing, 3);

  await run(env, sampleReport, "/report/sample/", HUMAN);
  const human = await (await run(env, metrics, "/api/metrics", {})).json();
  assert.equal(human.sample_report_views_human, 1);
});

test("forced bot callers (MCP) stay bot", async () => {
  const env = makeEnv();
  await run(env, ctx => track(ctx, "lookup", { src: "mcp", kind: "bot" }), "/mcp?src=internal", COOKIE);
  assert.equal(env.events[0].metadata.kind, "bot");
});

test("follow-up click: the cookie from ?src=internal marks a page without the parameter", async () => {
  const env = makeEnv();
  const first = await run(env, onRequest, "/?src=internal", HUMAN);
  const set = first.headers.get("set-cookie");
  assert.equal(set, "ch_internal=1; Path=/; Secure; SameSite=Lax");
  assert.equal(first.headers.get("cache-control"), "private, no-store");
  await run(env, onRequest, "/sellers", { ...HUMAN, cookie: set.split(";")[0] });
  assert.equal(env.store.get("ranking_views_internal"), "1");
  assert.equal(env.store.get("ranking_views"), undefined);
});

test("unmarked visitors get no cookie and unchanged cache headers", async () => {
  for (const path of ["/", "/?src=sample", "/?utm_source=internal", "/sellers", `/badge/${A}.svg`]) {
    for (const headers of [HUMAN, BOT, COOKIE]) {
      const res = await run(makeEnv(), onRequest, path, headers);
      assert.equal(res.headers.get("set-cookie"), null);
      assert.equal(res.headers.get("cache-control"), "public, max-age=60");
    }
  }
  assert.equal(visitKind(new Request(base + "/", { headers: { ...HUMAN, cookie: "xch_internal=1; ch_internal=10" } })), "human");
});

test("buy-filter sends nothing to Umami for a marked visit", () => {
  const send = (cookie, search) => {
    const window = { addEventListener() {} };
    vm.runInNewContext(readFileSync(new URL("../public/buy-filter.js", import.meta.url), "utf8"), {
      window, document: { cookie, referrer: "" }, location: { search, hostname: PROD_HOST, pathname: "/" },
      navigator: { userAgent: HUMAN["user-agent"], language: "en" }, URL, URLSearchParams,
    });
    return window.buyIntentFilter("event", { url: "/" });
  };
  assert.ok(send("", ""));
  assert.equal(send("ch_internal=1", ""), false);
  assert.equal(send("", "?src=internal"), false);
});
