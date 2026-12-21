import test from "node:test";
import assert from "node:assert/strict";
import { ineligibleReason } from "../public/live-report.js";
import { onRequestPost as lookupEvent } from "../functions/api/lookup-event.js";
import { onRequestPost as sellerReport } from "../functions/api/seller-report.js";
import { onRequestGet as metrics } from "../functions/api/metrics.js";
import { scanKey } from "../src/report-scan.mjs";
import { PROD_HOST } from "../functions/_middleware.js";
import { DEFAULT_LOOKBACK_BLOCKS } from "../public/lookup/settlements.js";
import { PAYMENT_HOSTS } from "../src/payment-hosts.mjs";
PAYMENT_HOSTS.push("x402.ratingplay.cc"); // In-process test requests only.

const HUMAN_HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
  "sec-fetch-mode": "cors",
  "accept-language": "en-US,en;q=0.9",
};
const BOT_HEADERS = { "user-agent": "curl/8.5.0" };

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

test("ineligibleReason distinguishes over_cap, inactive, and eligible/transient errors", () => {
  assert.equal(ineligibleReason({ truncated: true, settlements_count: 5000 }), "over_cap");
  assert.equal(ineligibleReason({ settlements_count: 20, report: { complete: true, daily: { "2026-12-01": { human: 20, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 } } } }), "inactive");
  const fullDaily = Object.fromEntries(
    Array.from({ length: 14 }, (_, i) => [
      `2026-12-${String(i + 1).padStart(2, "0")}`,
      { human: 2, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 },
    ])
  );
  assert.equal(ineligibleReason({ settlements_count: 28, report: { complete: true, daily: fullDaily } }), "");
  assert.equal(ineligibleReason(null, { code: "RATE_LIMITED" }), "");
  assert.equal(ineligibleReason({ settlements_count: 0 }), "");
});

test("lookup-event and seller-report track not_eligible reasons by src and human/bot, zero-filled in /api/metrics", async () => {
  const kv = makeKv();
  const host = "https://" + PROD_HOST;
  const env = { METRICS_KV: kv };

  const fire = async (path, headers) => {
    const jobs = [];
    const res = await lookupEvent({
      request: new Request(host + path, { method: "POST", headers }),
      env,
      waitUntil: (p) => jobs.push(p),
    });
    assert.equal(res.status, 204);
    await Promise.all(jobs);
  };

  await fire("/api/lookup-event?src=sellers&reason=over_cap", HUMAN_HEADERS);
  await fire("/api/lookup-event?src=sellers&reason=over_cap", BOT_HEADERS);
  await fire("/api/lookup-event?src=home&reason=inactive", HUMAN_HEADERS);
  await fire("/api/lookup-event?src=home&reason=bogus", HUMAN_HEADERS);

  // Simulate server-side over_payers (unique_payers > 300) at end of phase 1 -> 409 + tracked metric
  const address = "0x" + "a".repeat(40);
  const to = DEFAULT_LOOKBACK_BLOCKS;
  const cursor = "11111111-1111-1111-1111-111111111111";
  const settlements = Array.from({ length: 301 }, (_, i) => ({
    payer: "0x" + (i + 1).toString(16).padStart(40, "0"),
    block_number: to - i,
    timestamp: 1765000000 - i,
  }));
  const sellerStore = new Map([
    [
      "pending:" + cursor,
      JSON.stringify({
        key: scanKey(address, to),
        head: true,
        recent: true,
        next: 0,
        count: 301,
        queue: [],
        wallets: settlements.map(s => s.payer),
        settlements: settlements.map((s,i) => [i,s.block_number,s.timestamp,1,"test"]),
        funders: [],
        retries: 0,
      }),
    ],
  ]);
  const SELLER_REPORTS = {
    get: async (k, type) => {
      const v = sellerStore.get(k);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    put: async (k, v) => sellerStore.set(k, v),
  };
  const reportJobs = [];
  const res409 = await sellerReport({
    request: new Request(
      `${host}/api/seller-report?address=${address}&to=${to}&event=offer&cursor=${cursor}&src=sellers`,
      { method: "POST", headers: HUMAN_HEADERS }
    ),
    env: { METRICS_KV: kv, SELLER_REPORTS, REPORT_CLAIMS: {} },
    waitUntil: (p) => reportJobs.push(p),
  });
  assert.equal(res409.status, 409);
  assert.deepEqual(await res409.json(), { reason: "over_payers" });
  await Promise.all(reportJobs);

  // Verify no wallet addresses were stored in METRICS_KV
  assert.doesNotMatch(JSON.stringify(kv.keys), /0x[a-f0-9]{40}/i);

  const metricsRes = await metrics({
    request: new Request(host + "/api/metrics"),
    env,
  });
  assert.equal(metricsRes.status, 200);
  const body = await metricsRes.json();

  assert.equal(body.lookup_human, 0, "reason events must not double-count lookup_human");
  assert.equal(body.lookup_bot, 0, "reason events must not double-count lookup_bot");
  assert.equal(body.not_eligible_over_cap_human, 1);
  assert.equal(body.not_eligible_over_cap_bot, 1);
  assert.equal(body.not_eligible_over_payers_human, 1);
  assert.equal(body.not_eligible_over_payers_bot, 0);
  assert.equal(body.not_eligible_inactive_human, 1);
  assert.equal(body.not_eligible_inactive_bot, 0);

  const sellersRows = body.seller_report_utc.filter((r) => r.src === "sellers");
  assert.equal(sellersRows.length, 30);
  assert.deepEqual(sellersRows[0].not_eligible_over_cap, { human: 0, bot: 0 });
  assert.deepEqual(sellersRows[0].not_eligible_over_payers, { human: 0, bot: 0 });
  assert.deepEqual(sellersRows[0].not_eligible_inactive, { human: 0, bot: 0 });
  assert.deepEqual(sellersRows.at(-1).not_eligible_over_cap, { human: 1, bot: 1 });
  assert.deepEqual(sellersRows.at(-1).not_eligible_over_payers, { human: 1, bot: 0 });

  const homeRows = body.seller_report_utc.filter((r) => r.src === "home");
  assert.equal(homeRows.length, 30);
  assert.deepEqual(homeRows.at(-1).not_eligible_inactive, { human: 1, bot: 0 });
});
