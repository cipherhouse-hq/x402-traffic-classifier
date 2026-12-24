import test from "node:test";
import assert from "node:assert/strict";

import { onRequestPost as lookupSubmit } from "../functions/api/lookup-submit.js";
import { onRequestGet as metricsGet } from "../functions/api/metrics.js";
import {
  INVALID_ADDR_MSG,
  isValidBaseAddress,
  normalizeAddress,
  resolveLookupSubmission,
} from "../public/lookup-entry.js";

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
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    ...extra,
  };
}

function botHeaders() {
  return {
    "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    Accept: "*/*",
  };
}

test("address validation accepts 0x + 40 hex and rejects malformed inputs", () => {
  const validMixed = "  0x7284D41b5b852f2bd4c99bdf95043d84452d299C ";
  assert.equal(isValidBaseAddress(validMixed), true);
  assert.equal(normalizeAddress(validMixed), "0x7284d41b5b852f2bd4c99bdf95043d84452d299c");

  for (const bad of [
    "",
    "   ",
    "7284d41b5b852f2bd4c99bdf95043d84452d299c",
    "0x1234",
    "0x7284d41b5b852f2bd4c99bdf95043d84452d299c00",
    "0xzzzzd41b5b852f2bd4c99bdf95043d84452d299c",
  ]) {
    assert.equal(isValidBaseAddress(bad), false, `expected invalid: ${JSON.stringify(bad)}`);
    const res = resolveLookupSubmission(bad);
    assert.equal(res.ok, false);
    assert.equal(res.error, INVALID_ADDR_MSG);
  }
});

test("resolveLookupSubmission builds lowercased /lookup/<payTo>/ navigation target", () => {
  const res = resolveLookupSubmission(" 0x7284D41B5B852F2BD4C99BDF95043D84452D299C ");
  assert.deepEqual(res, {
    ok: true,
    address: "0x7284d41b5b852f2bd4c99bdf95043d84452d299c",
    url: "/lookup/0x7284d41b5b852f2bd4c99bdf95043d84452d299c/",
  });
});

test("lookup-submit increments only the matching entry counter, filters bots, and ignores preview hosts", async () => {
  const kv = createMockKv();
  const pending = [];
  const waitUntil = (p) => pending.push(p);
  const prod = "https://cipherhouse-x402-classifier.pages.dev";
  const preview = "https://preview-lookup-entry.cipherhouse-x402-classifier.pages.dev";

  // 1. Human submits from home, ranking, and seller (one each -> ranking x2)
  for (const entry of ["home", "ranking", "ranking", "seller"]) {
    const resp = await lookupSubmit({
      request: new Request(`${prod}/api/lookup-submit?entry=${entry}`, {
        method: "POST",
        headers: humanHeaders(),
      }),
      env: { METRICS_KV: kv },
      waitUntil,
    });
    assert.equal(resp.status, 204);
  }

  // 2. Bot submits from seller -> increments only lookup_submit_seller_bot
  const botResp = await lookupSubmit({
    request: new Request(`${prod}/api/lookup-submit`, {
      method: "POST",
      headers: { ...botHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "seller" }),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(botResp.status, 204);

  // 3. Preview host submits -> must NOT write to KV
  for (const entry of ["home", "ranking", "seller"]) {
    const prevResp = await lookupSubmit({
      request: new Request(`${preview}/api/lookup-submit?entry=${entry}`, {
        method: "POST",
        headers: humanHeaders(),
      }),
      env: { METRICS_KV: kv },
      waitUntil,
    });
    assert.equal(prevResp.status, 204);
  }

  // 4. Invalid entry -> 400 and no KV write
  const badResp = await lookupSubmit({
    request: new Request(`${prod}/api/lookup-submit?entry=other`, {
      method: "POST",
      headers: humanHeaders(),
    }),
    env: { METRICS_KV: kv },
    waitUntil,
  });
  assert.equal(badResp.status, 400);

  await Promise.all(pending);

  const metricsResp = await metricsGet({
    request: new Request(`${prod}/api/metrics`),
    env: { METRICS_KV: kv },
  });
  const metrics = await metricsResp.json();
  assert.equal(metrics.lookup_submit_home_human, 1);
  assert.equal(metrics.lookup_submit_home_bot, 0);
  assert.equal(metrics.lookup_submit_ranking_human, 2);
  assert.equal(metrics.lookup_submit_ranking_bot, 0);
  assert.equal(metrics.lookup_submit_seller_human, 1);
  assert.equal(metrics.lookup_submit_seller_bot, 1);
});

test("a sample-seller lookup is counted per page and leaves lookup_human alone", async () => {
  const { onRequestPost: lookupEvent } = await import("../functions/api/lookup-event.js");
  const kv = createMockKv();
  const env = { METRICS_KV: kv };
  const post = (query, headers) => lookupEvent({
    env, request: new Request("https://x402.ratingplay.cc/api/lookup-event" + query, { method: "POST", headers }), waitUntil() {},
  });
  await post("?src=direct&demo=sample", humanHeaders());
  await post("?src=direct&demo=sellers", botHeaders());
  const body = await (await metricsGet({ env, request: new Request("https://x402.ratingplay.cc/api/metrics") })).json();
  assert.equal(body.lookup_demo_sample_human, 1);
  assert.equal(body.lookup_demo_sellers_bot, 1);
  assert.equal(body.lookup_human, 0);
});

test("the home sample button points at a seller page that exists", async () => {
  const { readFile } = await import("node:fs/promises");
  const home = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const [, address] = home.match(/href="\/seller\/(0x[a-f0-9]{40})\/\?demo=home"/);
  await readFile(new URL(`../public/seller/${address}/index.html`, import.meta.url));
});
