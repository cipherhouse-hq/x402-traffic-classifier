import test from "node:test";
import assert from "node:assert/strict";
import { onRequest, PROD_HOST } from "../functions/_middleware.js";
import { onRequestGet as metrics } from "../functions/api/metrics.js";

const HUMAN = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
  "sec-fetch-mode": "navigate",
  "accept-language": "en-US,en;q=0.9",
};
const host = "https://" + PROD_HOST;

test("plain /lookup/ tagged landings count per source, apart from landing and our own visits", async () => {
  const keys = [];
  const env = { METRICS_KV: {
    get: async () => null,
    put: async (name, _v, opts = {}) => { keys.push({ name, metadata: opts.metadata }); },
    list: async ({ prefix }) => ({ keys: keys.filter(k => k.name.startsWith(prefix)), list_complete: true }),
  } };
  const visit = async (path, headers) => {
    const jobs = [];
    await onRequest({ request: new Request(host + path, { headers }), env,
      next: async () => new Response("ok", { headers: { "content-type": "text/html" } }),
      waitUntil: p => jobs.push(p) });
    await Promise.all(jobs);
  };
  await visit("/lookup/?src=count-payers", HUMAN);
  await visit("/lookup/?src=count-payers", { "user-agent": "curl/8.0 check" });
  await visit("/lookup/", HUMAN);
  await visit("/lookup/?src=internal", HUMAN);
  await visit("/lookup/?src=qa", { ...HUMAN, cookie: "ch_internal=1" });

  const b = await (await metrics({ request: new Request(host + "/api/metrics"), env })).json();
  const rows = b.seller_report_utc.filter(r => r.src === "count-payers");
  assert.equal(rows.length, 30);
  assert.deepEqual(rows.at(-1).lookup_landing, { human: 1, bot: 1 });
  assert.deepEqual(rows[0].lookup_landing, { human: 0, bot: 0 });
  assert.equal(b.lookup_landing_human, 1);
  assert.equal(b.lookup_landing_bot, 1);
  assert.equal(b.internal.stages_30d_utc.lookup_landing, 2);
  assert.equal(b.landing_human + b.landing_bot, 0);
  assert.deepEqual(b.utm_landings_utc.by_source, {});
});
