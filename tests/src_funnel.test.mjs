import test from "node:test";
import assert from "node:assert/strict";
import { onRequest, PROD_HOST } from "../functions/_middleware.js";
import { onRequestGet as metrics } from "../functions/api/metrics.js";
import { onRequestPost as lookupEvent } from "../functions/api/lookup-event.js";
import { onRequestPost as lookupSubmit } from "../functions/api/lookup-submit.js";
import { arrivalTag } from "../public/lookup-entry.js";

const HUMAN = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
  "sec-fetch-mode": "cors",
  "accept-language": "en-US,en;q=0.9",
};
const BOT = { "user-agent": "curl/8.0 check" };
const host = "https://" + PROD_HOST;
const ADDR = "0x" + "a".repeat(40);

test("second_lookup and sample_lookup count per src, apart from our visits and bots", async () => {
  const store = new Map();
  const env = { METRICS_KV: {
    get: async k => store.get(k)?.value ?? null,
    put: async (k, value, o = {}) => { store.set(k, { value, metadata: o.metadata }); },
    list: async ({ prefix }) => ({ list_complete: true,
      keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })) }),
  } };
  const call = async (handler, path, headers = HUMAN, method = "POST") => {
    const jobs = [];
    await handler({ request: new Request(host + path, { method, headers }), env, waitUntil: p => jobs.push(p),
      next: async () => new Response("ok", { headers: { "content-type": "text/html" } }) });
    await Promise.all(jobs);
  };
  for (const src of ["bluesky-prefill", "lookup-post"]) {
    await call(onRequest, `/lookup/${ADDR}/?src=${src}`, HUMAN, "GET");
    await call(lookupEvent, `/api/lookup-event?src=${src}`); // prefill auto-run
    await call(lookupEvent, `/api/lookup-event?src=${src}&second=1`);
    await call(lookupSubmit, `/api/lookup-submit?entry=seller&from=sample&src=${src}`);
    await call(lookupSubmit, `/api/lookup-submit?entry=sample&src=${src}`);
  }
  const marked = { ...HUMAN, cookie: "ch_internal=1" };
  for (const [headers, extra] of [[HUMAN, "src=internal"], [marked, "src=bluesky-prefill"], [BOT, "src=bluesky-prefill"]]) {
    await call(lookupEvent, `/api/lookup-event?${extra}&second=1`, headers);
    await call(lookupSubmit, `/api/lookup-submit?entry=seller&from=sample&${extra}`, headers);
  }
  const b = await (await metrics({ request: new Request(host + "/api/metrics"), env })).json();
  const today = src => b.seller_report_utc.filter(r => r.src === src).at(-1);
  for (const src of ["bluesky-prefill", "lookup-post"]) {
    assert.equal(today(src).landing.human, 1);
    assert.equal(today(src).lookup.human, 1);
    assert.equal(today(src).second_lookup.human, 1);
    assert.equal(today(src).sample_lookup.human, 2);
  }
  assert.deepEqual([b.second_lookup_human, b.second_lookup_bot, b.sample_lookup_human, b.sample_lookup_bot], [2, 1, 4, 1]);
  assert.equal(b.internal.stages_30d_utc.second_lookup, 2);
  assert.equal(b.internal.stages_30d_utc.sample_lookup, 2);
  assert.equal(b.lookup_human, 2);
  assert.equal(b.lookup_submit_seller_human, 2);
});

test("the arrival tag comes from this page, else a same-site referrer", () => {
  assert.equal(arrivalTag(host + "/seller/x/?demo=home", host + "/?src=bluesky-prefill"), "&src=bluesky-prefill");
  assert.equal(arrivalTag(host + "/seller/x/?utm_source=a.b", ""), "&utm_source=a.b");
  assert.equal(arrivalTag(host + "/seller/x/", "https://other.example/?src=z"), "");
});
