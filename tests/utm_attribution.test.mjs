import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "../functions/_middleware.js";
import { onRequestGet as metrics } from "../functions/api/metrics.js";
import { PROD_HOST } from "../functions/_middleware.js";
import { attribution } from "../src/report-metrics.mjs";

const HUMAN = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
  "sec-fetch-mode": "navigate",
  "accept-language": "en-US,en;q=0.9",
};
const BOT = { "user-agent": "cipherhouse-selftest-bot" };
const host = "https://" + PROD_HOST;

function makeKv() {
  const store = new Map();
  const keys = [];
  return {
    keys,
    get: async (k) => store.get(k) ?? null,
    put: async (k, v, opts = {}) => {
      store.set(k, v);
      if (k.startsWith("report:")) keys.push({ name: k, metadata: opts.metadata });
    },
    list: async ({ prefix } = {}) => ({
      keys: prefix ? keys.filter((x) => x.name.startsWith(prefix)) : keys,
      list_complete: true,
    }),
  };
}

async function visit(env, query, headers) {
  const jobs = [];
  await onRequest({
    request: new Request(host + "/" + query, { headers }),
    env,
    next: async () => new Response("ok", { headers: { "content-type": "text/plain" } }),
    waitUntil: (p) => jobs.push(p),
  });
  await Promise.all(jobs);
}

async function body(env) {
  return (await metrics({ request: new Request(host + "/api/metrics"), env })).json();
}

test("attribution: src only, utm only, both, garbage utm_source", () => {
  assert.deepEqual(attribution(host + "/?src=home"), { src: "home" });
  assert.deepEqual(
    attribution(host + "/?utm_source=Dev.To&utm_medium=directory&utm_campaign=x402-classifier"),
    { src: "dev.to", medium: "directory", campaign: "x402-classifier" },
  );
  assert.equal(attribution(host + "/?src=home&utm_source=dev.to&utm_medium=directory").src, "home");
  assert.equal(attribution(host + "/?utm_source=" + encodeURIComponent("<script>x</script>")).src, "other");
  assert.equal(attribution(host + "/?utm_source=" + "a".repeat(41)).src, "other");
  assert.equal(attribution(host + "/?utm_source=a_b").src, "other");
  assert.equal(attribution(host + "/").src, "direct");
});

test("landings count per source with medium/campaign dimensions; bots stay separate", async () => {
  const kv = makeKv();
  const env = { METRICS_KV: kv };
  await visit(env, "?src=home", HUMAN);
  await visit(env, "?utm_source=theresanaiforthat.com&utm_medium=directory&utm_campaign=x402-classifier", HUMAN);
  await visit(env, "?src=newsletter&utm_source=dev.to&utm_medium=directory", HUMAN);
  await visit(env, "?utm_source=" + encodeURIComponent("bad source!"), HUMAN);
  await visit(env, "?utm_source=cipherhouse-selftest&utm_medium=test", BOT);
  await visit(env, "", HUMAN); // unattributed visit: counter only, no landing event

  const b = await body(env);
  const u = b.utm_landings_utc;
  assert.equal(u.window_days, 30);
  assert.deepEqual(u.by_source.home, { human: 1, bot: 0 });
  assert.deepEqual(u.by_source["theresanaiforthat.com"], { human: 1, bot: 0 });
  assert.deepEqual(u.by_source.newsletter, { human: 1, bot: 0 });
  assert.equal(u.by_source["dev.to"], undefined);
  assert.deepEqual(u.by_source.other, { human: 1, bot: 0 });
  assert.deepEqual(u.by_source["cipherhouse-selftest"], { human: 0, bot: 1 });
  assert.deepEqual(u.by_medium.directory, { human: 2, bot: 0 });
  assert.deepEqual(u.by_medium.test, { human: 0, bot: 1 });
  assert.deepEqual(u.by_campaign["x402-classifier"], { human: 1, bot: 0 });
  assert.equal(u.directory.human, 2);
  assert.deepEqual(u.directory.by_source.newsletter, { human: 1, bot: 0 });
  assert.equal(b.landing_human, 4);
  assert.equal(b.landing_bot, 1);
  assert.equal(b.visits_human, 5);
  assert.equal(b.visits_bot, 1);

  // Per-date per-src rows keep their shape, gain a zero-filled "landing" stage.
  const rows = b.seller_report_utc.filter((r) => r.src === "cipherhouse-selftest");
  assert.equal(rows.length, 30);
  assert.deepEqual(rows[0].landing, { human: 0, bot: 0 });
  assert.deepEqual(rows.at(-1).landing, { human: 0, bot: 1 });
  assert.deepEqual(rows.at(-1).lookup, { human: 0, bot: 0 });
});

test("preview hosts never write landings", async () => {
  const kv = makeKv();
  const jobs = [];
  await onRequest({
    request: new Request("https://abc.cipherhouse-x402-classifier.pages.dev/?utm_source=dev.to", { headers: HUMAN }),
    env: { METRICS_KV: kv },
    next: async () => new Response("ok"),
    waitUntil: (p) => jobs.push(p),
  });
  await Promise.all(jobs);
  assert.equal(kv.keys.length, 0);
});
