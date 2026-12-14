import test from "node:test";
import assert from "node:assert/strict";
import { onRequest, PROD_HOST } from "../functions/_middleware.js";
import { onRequestGet as metrics } from "../functions/api/metrics.js";
import { refererHost, refererLandings, MAX_REFERER_HOSTS_PER_DAY } from "../src/report-metrics.mjs";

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
      if (opts.metadata) keys.push({ name: k, metadata: opts.metadata });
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

const req = (referer) => new Request(host + "/", { headers: referer ? { referer } : {} });

test("refererHost: none, own host, external with path/query, www stripping, garbage", () => {
  assert.equal(refererHost(req()), "(direct)");
  assert.equal(refererHost(req(host + "/sellers")), "(internal)");
  assert.equal(refererHost(req("https://abc123.cipherhouse-x402-classifier.pages.dev/")), "(internal)");
  assert.equal(refererHost(req("https://x402.ratingplay.cc/a")), "(internal)");
  assert.equal(refererHost(req("https://AlternativeTo.net/software/x?y=1#z")), "alternativeto.net");
  assert.equal(refererHost(req("https://www.cipherhouse-selftest.example/path?x=1")), "cipherhouse-selftest.example");
  assert.equal(refererHost(req("not a url")), "other");
  assert.equal(refererHost(req("https://localhost/")), "other");
});

test("landings count by referer host with human/bot split, independent of utm", async () => {
  const kv = makeKv();
  const env = { METRICS_KV: kv };
  await visit(env, "", HUMAN);
  await visit(env, "sellers", { ...HUMAN, referer: host + "/" });
  await visit(env, "?utm_source=dev.to&utm_medium=directory", { ...HUMAN, referer: "https://www.alternativeto.net/software/x?q=1" });
  await visit(env, "", { ...BOT, referer: "https://www.cipherhouse-selftest.example/path?x=1" });

  const b = await (await metrics({ request: new Request(host + "/api/metrics"), env })).json();
  const r = b.referer_landings_utc;
  assert.equal(r.window_days, 30);
  assert.equal(r.daily.length, 30);
  assert.deepEqual(r.daily[0], { date: r.daily[0].date, direct: { human: 0, bot: 0 }, internal: { human: 0, bot: 0 }, by_host: {} });
  assert.deepEqual(r.direct, { human: 1, bot: 0 });
  assert.deepEqual(r.internal, { human: 1, bot: 0 });
  assert.deepEqual(r.by_host["alternativeto.net"], { human: 1, bot: 0 });
  assert.deepEqual(r.by_host["cipherhouse-selftest.example"], { human: 0, bot: 1 });
  assert.deepEqual(r.daily.at(-1).by_host["cipherhouse-selftest.example"], { human: 0, bot: 1 });
  // The utm landing also counted in its own view.
  assert.deepEqual(b.utm_landings_utc.by_source["dev.to"], { human: 1, bot: 0 });
  assert.doesNotMatch(JSON.stringify(kv.keys), /software|q=1|path/);
});

test("more than 200 hosts in a day overflow into other", async () => {
  const kv = makeKv();
  const date = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < MAX_REFERER_HOSTS_PER_DAY + 5; i++)
    await kv.put("ref:" + i, "1", { metadata: { date, host: `site${i}.example`, kind: "human" } });
  const r = await refererLandings(kv);
  assert.equal(Object.keys(r.daily.at(-1).by_host).length, MAX_REFERER_HOSTS_PER_DAY + 1);
  assert.deepEqual(r.by_host.other, { human: 5, bot: 0 });
});
