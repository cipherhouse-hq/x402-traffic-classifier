import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { d1Store, CHUNK } from "../src/d1-store.mjs";
import { metricsStore, reportStore } from "../src/stores.mjs";
import { incrementCounter } from "../functions/_middleware.js";
import { onRequestGet as getMetrics } from "../functions/api/metrics.js";

// Minimal D1 stand-in on node:sqlite: prepare/bind/all/first/run and transactional batch.
export function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(new URL("../scripts/kv-store.sql", import.meta.url), "utf8"));
  let writes = 0;
  const stmt = (text, args = []) => ({
    text, args,
    bind: (...a) => stmt(text, a),
    async all() { return { results: sql.prepare(text).all(...args) }; },
    async first() { return sql.prepare(text).get(...args) ?? null; },
    async run() { writes += Number(sql.prepare(text).run(...args).changes); return { success: true }; },
  });
  return {
    prepare: text => stmt(text),
    async batch(list) {
      // Synchronous like D1: no other statement can interleave inside the transaction.
      sql.exec("BEGIN");
      try {
        for (const s of list) writes += Number(sql.prepare(s.text).run(...s.args).changes);
        sql.exec("COMMIT");
      } catch (e) { sql.exec("ROLLBACK"); throw e; }
    },
    get writes() { return writes; },
    sql,
  };
}

function kvMock(seed = {}) {
  const map = new Map(Object.entries(seed));
  let puts = 0;
  return {
    map,
    get puts() { return puts; },
    async get(k, type) { const v = map.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { puts++; map.set(k, String(v)); },
    async delete(k) { map.delete(k); },
    async list() { return { keys: [...map.keys()].map(name => ({ name })), list_complete: true }; },
  };
}

test("d1Store reads legacy KV until a key is written to D1, then never touches KV", async () => {
  const legacy = kvMock({ visits_human: "41" });
  const store = d1Store(fakeD1(), "metrics", legacy);
  assert.equal(await store.get("visits_human"), "41");
  await incrementCounter(store, "visits_human");
  assert.equal(await store.get("visits_human"), "42");
  assert.equal(legacy.puts, 0);
  assert.equal(legacy.map.get("visits_human"), "41");
});

test("d1Store honours TTL, json reads, deletes with tombstones and long values", async () => {
  let clock = 1_000_000;
  const legacy = kvMock({ gone: "old" });
  const store = d1Store(fakeD1(), "reports", legacy, { now: () => clock, random: () => 1 });
  await store.put("pending:a", JSON.stringify({ x: 1 }), { expirationTtl: 600 });
  assert.deepEqual(await store.get("pending:a", "json"), { x: 1 });
  clock += 601_000;
  assert.equal(await store.get("pending:a"), null);
  await store.delete("gone");
  assert.equal(await store.get("gone"), null);
  const big = "y".repeat(CHUNK * 2 + 17);
  await store.put("big", big);
  assert.equal(await store.get("big"), big);
  await store.put("big", "small");
  assert.equal(await store.get("big"), "small");
});

test("d1Store list pages by prefix with metadata", async () => {
  const store = d1Store(fakeD1(), "metrics");
  for (let i = 0; i < 5; i++) await store.put("ref:" + i, "1", { metadata: { i } });
  await store.put("report:x", "1", { metadata: { s: 1 } });
  const first = await store.list({ prefix: "ref:", limit: 3 });
  assert.equal(first.keys.length, 3);
  assert.equal(first.list_complete, false);
  const rest = await store.list({ prefix: "ref:", cursor: first.cursor, limit: 3 });
  assert.deepEqual(rest.keys.map(k => k.metadata.i), [3, 4]);
  assert.equal(rest.list_complete, true);
});

test("production metrics go to D1, not KV, and /api/metrics keeps its shape", async () => {
  const db = fakeD1();
  const legacy = kvMock({ visits_human: "7" });
  const env = { REPORT_CLAIMS: db, METRICS_KV: legacy };
  const headers = new Headers({ "user-agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36",
    "accept-language": "en", "sec-fetch-mode": "navigate", referer: "https://news.ycombinator.com/" });
  const request = new Request("https://x402.ratingplay.cc/?utm_source=hn", { headers });
  const { onRequest } = await import("../functions/_middleware.js");
  const pending = [];
  await onRequest({ request, env, next: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    waitUntil: p => pending.push(p) });
  await Promise.all(pending);
  assert.equal(legacy.puts, 0);
  assert.ok(db.writes > 0);
  const body = await (await getMetrics({ request: new Request("https://x402.ratingplay.cc/api/metrics"), env })).json();
  assert.equal(body.visits_human, 8);
  assert.equal(body.storage, "d1");
  assert.equal(body.utm_landings_utc.by_source.hn.human, 1);
  assert.equal(body.referer_landings_utc.by_host["news.ycombinator.com"].human, 1);
  const kvBody = await (await getMetrics({ request: new Request("https://x402.ratingplay.cc/api/metrics"), env: { METRICS_KV: kvMock() } })).json();
  assert.deepEqual(Object.keys(body).sort(), Object.keys(kvBody).sort());
});

test("stores fall back to KV when no D1 binding is present", () => {
  const kv = kvMock();
  assert.equal(metricsStore({ METRICS_KV: kv }), kv);
  assert.equal(reportStore({ SELLER_REPORTS: kv, REPORT_CLAIMS: {} }), kv);
  assert.equal(reportStore({ SELLER_REPORTS: kv, REPORT_CLAIMS: fakeD1() }).backend, "d1");
});

// Counts every statement /api/metrics runs. D1 Free allows 50 per invocation.
test("/api/metrics reads all counters in one query; KV fallback only for human and bot keys", async () => {
  const db = fakeD1();
  let queries = 0;
  const counted = { ...db, prepare: text => {
    const wrap = s => ({ ...s, bind: (...a) => wrap(s.bind(...a)), all: () => { queries++; return s.all(); } });
    return wrap(db.prepare(text));
  } };
  const legacy = kvMock({ visits_human: "7", visits_bot: "9", lookup_human: "3", visits_internal: "99" });
  const read = [];
  const kv = { ...legacy, get: k => { read.push(k); return legacy.get(k); } };
  const store = d1Store(db, "metrics");
  await store.put("visits_bot", "12");
  await store.put("lookup_human", "5", { expirationTtl: -1 });
  await store.put("weekly_views_internal", "4");
  db.sql.prepare("UPDATE kv_store SET expires_at = 1 WHERE key = 'lookup_human'").run();
  const get = async () => (await getMetrics({ request: new Request("https://x402.ratingplay.cc/api/metrics"),
    env: { REPORT_CLAIMS: counted, METRICS_KV: kv } })).json();
  const body = await get();
  assert.equal(queries, 3); // counters, report: page, ref: page
  assert.deepEqual([body.visits_human, body.visits_bot, body.lookup_human, body.internal.visits, body.internal.weekly_views],
    [7, 12, 0, 0, 4]);
  assert.ok(read.length > 0 && read.every(k => !k.endsWith("_internal")));
  assert.ok(!read.includes("visits_bot") && !read.includes("lookup_human"));

  const insert = db.sql.prepare("INSERT INTO kv_store (ns, key, part, value) VALUES ('metrics', ?, 0, '1')");
  for (let i = 0; i < 1500; i++) insert.run("ref:" + i);
  queries = 0;
  await get();
  assert.equal(queries, 4); // one more list page per 1,000 rows
});

test("d1Store getMany matches get, across the parameter limit", async () => {
  const store = d1Store(fakeD1(), "metrics", kvMock({ k7: "old" }));
  await store.put("k0", "a");
  await store.put("k150", "y".repeat(CHUNK + 1));
  await store.delete("k3");
  const keys = Array.from({ length: 201 }, (_, i) => "k" + i);
  assert.deepEqual(await store.getMany(keys), await Promise.all(keys.map(k => store.get(k))));
});
