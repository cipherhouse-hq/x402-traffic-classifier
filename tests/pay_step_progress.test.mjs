import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  pollOffer,
  createScanEstimator,
  estimateRemainingMinutes,
  formatProgressCopy,
  daysScanned,
  formatDaysScanned,
  formatPhaseCount,
  combinedProgressFraction,
  formatSummaryStatusLine,
  OFFER_ERROR_MESSAGE,
} from "../public/seller-step-progress.js";
import { preview } from "../src/report-offer.mjs";
import { onRequestPost } from "../functions/api/seller-report.js";
import { padAddressTopic, TOPIC_TRANSFER, DEFAULT_LOOKBACK_BLOCKS } from "../public/lookup/settlements.js";
import { USDC_BASE } from "../public/lookup/classifier.js";
import { FACILITATOR_MAP } from "../public/lookup/registry.js";
import { sales } from "../src/report-payment.mjs";
sales.closed = false; // The paid flow; tests/paid_report_closed.test.mjs covers the closed state.

const PAY_STEP_HTML =
  '<h3>Full report for this address</h3>' +
  '<p>Daily payer mix, daily payment counts and where payers\' funds came from, for 1 Jan – 30 Jan 2026, 30 days UTC.</p>' +
  '<p>1 USDC, paid with x402 from your wallet. You get a link that stays and a printable version.</p>' +
  '<button data-umami-event="seller-report-click">Get the full report (1 USDC)</button>';

test("202 cursors update progress text from real block progress and 200 replaces it with the pay step", async () => {
  let clock = 0;
  const total = DEFAULT_LOOKBACK_BLOCKS;
  const seq = [
    { status: 202, body: "00000000-0000-0000-0000-000000000001", headers: { "X-Scan-Done": String(Math.floor(total * 0.2)), "X-Scan-Total": String(total) }, dt: 30_000 },
    { status: 202, body: "00000000-0000-0000-0000-000000000002", headers: { "X-Scan-Done": String(Math.floor(total * 0.5)), "X-Scan-Total": String(total) }, dt: 45_000 },
    { status: 202, body: "00000000-0000-0000-0000-000000000003", headers: { "X-Scan-Done": String(total), "X-Scan-Total": String(total) }, dt: 45_000 },
    { status: 200, body: PAY_STEP_HTML, headers: {}, dt: 5_000 },
  ];
  const extras = [];
  const states = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const outcome = await pollOffer({
    now: () => clock,
    showDelayMs: 0,
    tickMs: 0,
    onState: (s) => states.push(s),
    post: async (extra) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      extras.push(extra);
      const next = seq.shift();
      clock += next.dt;
      inFlight--;
      return new Response(next.body, { status: next.status, headers: next.headers });
    },
  });

  assert.equal(maxInFlight, 1, "strictly one in-flight request at a time");
  assert.deepEqual(extras, [
    "",
    "&cursor=00000000-0000-0000-0000-000000000001",
    "&cursor=00000000-0000-0000-0000-000000000002",
    "&cursor=00000000-0000-0000-0000-000000000003",
  ]);
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.html, PAY_STEP_HTML);

  const scanning = states.filter((s) => s.status === "scanning");
  assert.equal(scanning.length, 3);
  // 1st progress update still uses conservative prior (5 min - 0.5 min = 5 min),
  // 2nd progress update switches to smoothed observed rate (50% done in 75s -> ~2 min),
  // 3rd reaches 100% -> 1 min.
  assert.equal(scanning[0].text, "Scanning 30 days of payments, about 5 minutes. You can leave this tab open.");
  assert.equal(scanning[1].text, "Scanning 30 days of payments, about 2 minutes. You can leave this tab open.");
  assert.equal(scanning[2].text, "Scanning 30 days of payments, about 1 minute. You can leave this tab open.");
  assert.equal(scanning[0].daysText, "6 of 30 days scanned");
  assert.equal(scanning[1].daysText, "15 of 30 days scanned");
  assert.equal(scanning[2].daysText, "30 of 30 days scanned");
  assert.ok(scanning.every((s) => s.minutes >= 1 && !s.text.includes("0 minute")));
  assert.equal(states.at(-1).status, "ready");
  assert.match(states.at(-1).html, /data-umami-event="seller-report-click"/);
});

test("slow uneven 14-minute 202 sequence derives N from smoothed rate, counts down between updates, and never pins or hits 0", async () => {
  const total = DEFAULT_LOOKBACK_BLOCKS;
  const blocksForDays = (d) => Math.round((d / 30) * total);
  const MIN = 60_000;

  // Mirrors real rate-limited seller (0x1f81...39f1): 0 -> 3 -> 7 -> retries -> 10 -> 14 -> 18 -> 22 -> 26 -> 30 days over ~14m.
  const est = createScanEstimator({ startedAt: 0, initialMinutes: 5 });

  // Before 2nd progress update: conservative prior counts down by elapsed time.
  const m0 = est.update({ done: 0, total, now: 0 });
  assert.equal(m0, 5);
  const m1 = est.update({ done: blocksForDays(3), total, now: 1.5 * MIN }); // 1st forward update -> still prior
  assert.equal(m1, 4);
  const m1Tick = est.tick(2.5 * MIN);
  assert.equal(m1Tick, 3);

  // 2nd forward update (7 of 30 days at 3.5 min -> rate ~2 days/min): adopts observed rate (~12 min, not pinned at 15).
  const m2 = est.update({ done: blocksForDays(7), total, now: 3.5 * MIN });
  assert.ok(m2 >= 10 && m2 <= 13, `expected observed rate around 12 min, got ${m2}`);

  // Between updates and during rate-limit retries (done stays at 7 days): counts down smoothly by elapsed time.
  const m2Tick1 = est.tick(4.5 * MIN);
  assert.equal(m2Tick1, m2 - 1);
  const m2Retry = est.update({ done: blocksForDays(7), total, now: 5.4 * MIN });
  assert.equal(m2Retry, m2 - 2);

  // Slight slowdown at 3rd forward update (10 of 30 days at 6.2 min): upward jump capped at +1 minute.
  const m3 = est.update({ done: blocksForDays(10), total, now: 6.2 * MIN });
  assert.ok(m3 <= m2Retry + 1, `upward jump exceeded +1 min: ${m2Retry} -> ${m3}`);

  // Remaining forward updates count down toward 1 minute and never hit 0.
  const later = [
    est.update({ done: blocksForDays(14), total, now: 8.0 * MIN }),
    est.update({ done: blocksForDays(18), total, now: 9.5 * MIN }),
    est.update({ done: blocksForDays(22), total, now: 11.0 * MIN }),
    est.update({ done: blocksForDays(26), total, now: 12.5 * MIN }),
    est.update({ done: blocksForDays(30), total, now: 13.5 * MIN }),
    est.tick(15.0 * MIN),
  ];
  assert.ok(later.every((m) => m >= 1), "never shows 0 while scanning");
  assert.equal(later.at(-1), 1);
  assert.ok(later[0] > later[3] && later[3] >= later[4], `expected downward trend, got ${later.join(", ")}`);

  // True rate collapse (>= 50% drop after stalling >= 2 min) is allowed to revise upward by > 1 min.
  const collapseEst = createScanEstimator({ startedAt: 0, initialMinutes: 5 });
  collapseEst.update({ done: blocksForDays(5), total, now: 1.0 * MIN });
  const fastN = collapseEst.update({ done: blocksForDays(10), total, now: 2.0 * MIN }); // rate 5 days/min -> ~4 min
  assert.ok(fastN <= 5);
  const collapsedN = collapseEst.update({ done: blocksForDays(10), total, now: 7.0 * MIN }); // stalled 5 min, rate dropped > 50%
  assert.ok(collapsedN > fastN + 1, `expected collapse revision > ${fastN + 1}, got ${collapsedN}`);

  // pollOffer ticks down between slow 202 responses and keeps status line + block on the same N.
  let fakeNow = 0;
  const observed = [];
  let calls = 0;
  const outcome = await pollOffer({
    now: () => fakeNow,
    showDelayMs: 0,
    tickMs: 15,
    onState: (s) => observed.push(s),
    post: async () => {
      calls++;
      if (calls === 1) {
        fakeNow = 1.0 * MIN;
        return new Response("00000000-0000-0000-0000-000000000001", {
          status: 202,
          headers: { "X-Scan-Done": String(blocksForDays(3)), "X-Scan-Total": String(total) },
        });
      }
      if (calls === 2) {
        fakeNow = 2.0 * MIN;
        return new Response("00000000-0000-0000-0000-000000000002", {
          status: 202,
          headers: { "X-Scan-Done": String(blocksForDays(6)), "X-Scan-Total": String(total) },
        });
      }
      if (calls === 3) {
        // Simulate 2 minutes passing while waiting on a slow rate-limited 202
        fakeNow = 3.2 * MIN;
        await new Promise((r) => setTimeout(r, 35));
        fakeNow = 4.2 * MIN;
        await new Promise((r) => setTimeout(r, 35));
        return new Response("00000000-0000-0000-0000-000000000003", {
          status: 202,
          headers: { "X-Scan-Done": String(blocksForDays(12)), "X-Scan-Total": String(total) },
        });
      }
      return new Response(PAY_STEP_HTML, { status: 200 });
    },
  });
  assert.equal(outcome.status, "ready");
  const scanEvents = observed.filter((s) => s.status === "scanning");
  // More scanning events than 202 responses proves between-update countdown ticks fired.
  assert.ok(scanEvents.length > 3, `expected between-update countdown ticks, got ${scanEvents.length} events`);
  for (const s of scanEvents) {
    const unit = s.minutes === 1 ? "1 minute" : `${s.minutes} minutes`;
    assert.ok(s.text.includes(`about ${unit}.`));
    const summary = formatSummaryStatusLine(s);
    assert.ok(summary.prefix.includes(`about ${unit}.`), "status line and block use the exact same N");
  }
});

test("days scanned count and summary status line cover scanning, ready, and error states", () => {
  const total = DEFAULT_LOOKBACK_BLOCKS;
  assert.equal(daysScanned({ done: 0, total: 0 }), 0);
  assert.equal(formatDaysScanned({ done: Math.round(total * 0.4), total }), "12 of 30 days scanned");
  assert.equal(formatDaysScanned({ done: total, total }), "30 of 30 days scanned");

  const scanning5 = formatSummaryStatusLine({ status: "scanning", minutes: 5 });
  assert.equal(scanning5.prefix + scanning5.linkText, "Full report: scanning, about 5 minutes. Jump to it ↓");
  assert.equal(scanning5.href, "#sellerStep");
  assert.doesNotMatch(scanning5.prefix + scanning5.linkText, /USDC|price|\$/i);

  const scanning1 = formatSummaryStatusLine({ status: "scanning", minutes: 1 });
  assert.equal(scanning1.prefix + scanning1.linkText, "Full report: scanning, about 1 minute. Jump to it ↓");

  const ready = formatSummaryStatusLine({ status: "ready" });
  assert.equal(ready.prefix + ready.linkText, "Full report ready: 1 USDC. Jump to it ↓");
  assert.equal(ready.href, "#sellerStep");

  assert.equal(formatSummaryStatusLine({ status: "error", code: 503 }), null);
  assert.equal(formatSummaryStatusLine({ status: "error", code: 409 }), null);
  assert.equal(formatSummaryStatusLine(null), null);

  const html = readFileSync(new URL("../public/lookup/index.html", import.meta.url), "utf8");
  const summaryEnd = html.indexOf('aria-label="Latest settlements live scan summary"');
  const statusPos = html.indexOf('id="reportStatusLine"');
  const tablePos = html.indexOf('aria-label="Payers table"');
  assert.ok(summaryEnd > 0 && statusPos > summaryEnd && statusPos < tablePos, "status line sits under summary and above payers table");

  const stepJs = readFileSync(new URL("../public/seller-step.js", import.meta.url), "utf8");
  assert.match(stepJs, /class="scan-status" aria-live="polite"/);
  assert.match(stepJs, /class="scan-count num" aria-live="off"/);

  const css = readFileSync(new URL("../public/seller-report.css", import.meta.url), "utf8");
  assert.match(css, /#sellerStep \.scan-track \{height:4px;width:100%;background:var\(--hairline-strong\)/);
  assert.match(css, /#sellerStep \.scan-fill \{height:100%;width:0;background:var\(--optest\)/);
  assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]*#sellerStep \.scan-fill \{transition:none\}/);
});

test("conservative fallback countdown without headers never shows 0 while scanning", async () => {
  let clock = 0;
  const elapsedSteps = [0, 70_000, 130_000, 250_000, 600_000];
  let idx = 0;
  const states = [];

  const outcome = await pollOffer({
    now: () => clock,
    showDelayMs: 0,
    onState: (s) => states.push(s),
    post: async () => {
      if (idx < elapsedSteps.length) {
        clock = elapsedSteps[idx++];
        return new Response(`00000000-0000-0000-0000-00000000000${idx}`, { status: 202 });
      }
      return new Response(PAY_STEP_HTML, { status: 200 });
    },
  });

  assert.equal(outcome.status, "ready");
  const mins = states.filter((s) => s.status === "scanning").map((s) => s.minutes);
  assert.deepEqual(mins, [5, 4, 3, 1, 1]);
  assert.equal(formatProgressCopy(0), "Scanning 30 days of payments, about 1 minute. You can leave this tab open.");
  assert.equal(estimateRemainingMinutes({ done: 0, total: 0, elapsedMs: 999_999 }), 1);
});

test("503 and 409 paths keep the existing unavailable message", async () => {
  for (const status of [503, 409]) {
    const states = [];
    const outcome = await pollOffer({
      showDelayMs: 0,
      onState: (s) => states.push(s),
      post: async () => new Response("", { status }),
    });
    assert.equal(outcome.status, "error");
    assert.equal(outcome.code, status);
    assert.equal(outcome.message, OFFER_ERROR_MESSAGE);
    assert.deepEqual(states, [{ status: "error", code: status, message: OFFER_ERROR_MESSAGE }]);
  }
});

test("hidden tab interruption waits for visibility and resumes the same cursor with no duplicate scans", async () => {
  let hidden = true;
  let waited = 0;
  let calls = 0;
  const extras = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const outcome = await pollOffer({
    showDelayMs: 0,
    isHidden: () => hidden,
    waitForVisible: async () => {
      waited++;
      hidden = false;
    },
    post: async (extra) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      extras.push(extra);
      calls++;
      try {
        if (calls === 1) return new Response("11111111-1111-1111-1111-111111111111", { status: 202 });
        if (calls === 2) throw new TypeError("Failed to fetch while hidden");
        return new Response(PAY_STEP_HTML, { status: 200 });
      } finally {
        inFlight--;
      }
    },
  });

  assert.equal(maxInFlight, 1);
  assert.equal(waited, 1);
  assert.equal(outcome.status, "ready");
  assert.deepEqual(extras, [
    "",
    "&cursor=11111111-1111-1111-1111-111111111111",
    "&cursor=11111111-1111-1111-1111-111111111111",
  ]);
});

test("instant 200 cached offer does not flash progress state", async () => {
  const states = [];
  const outcome = await pollOffer({
    showDelayMs: 500,
    onState: (s) => states.push(s),
    post: async () => new Response(PAY_STEP_HTML, { status: 200 }),
  });
  assert.equal(outcome.status, "ready");
  assert.deepEqual(states.map((s) => s.status), ["ready"]);
});

test("offer 202 exposes X-Scan-Done and X-Scan-Total headers and preview allowlist includes pay-step-progress", async (t) => {
  assert.equal(preview(new URL("https://pay-step-progress.cipherhouse-x402-classifier.pages.dev/")), true);

  const address = "0x" + "1".repeat(40);
  const payer = "0x" + "2".repeat(40);
  const first = Date.parse("2026-01-01T00:00Z") / 1000;
  const logs = Array.from({ length: 60 }, (_, i) => ({
    address: USDC_BASE,
    blockNumber: 1 + i * 216000,
    blockTimestamp: first + i * 43200,
    transactionHash: "0x" + String(i + 1).padStart(64, "0"),
    data: "0x1",
    logIndex: 0,
    topics: [TOPIC_TRANSFER, padAddressTopic(payer), padAddressTopic(address)],
  }));
  t.mock.method(globalThis, "fetch", async (_, options) => {
    const payload = JSON.parse(options.body);
    const reply = ({ id, method, params }) => {
      let result;
      if (method === "eth_blockNumber") result = "0x" + DEFAULT_LOOKBACK_BLOCKS.toString(16);
      if (method === "eth_getLogs") {
        const { fromBlock, toBlock, topics } = params[0];
        result = topics[2] === padAddressTopic(address)
          ? logs.filter((l) => l.blockNumber >= Number(fromBlock) && l.blockNumber <= Number(toBlock))
          : [];
      }
      if (method === "eth_getTransactionByHash") {
        result = {
          from: Object.keys(FACILITATOR_MAP)[0],
          to: USDC_BASE,
          input: "0xe3ee160e" + padAddressTopic(payer).slice(2) + padAddressTopic(address).slice(2) + "1".padStart(64, "0"),
        };
      }
      if (method === "eth_getCode") result = "0x";
      if (method === "eth_getTransactionCount") result = "0x1";
      return { id, result };
    };
    return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
  });

  const saved = new Map();
  const SELLER_REPORTS = {
    put: async (k, v) => saved.set(k, v),
    get: async (k) => JSON.parse(saved.get(k) || "null"),
  };
  const res = await onRequestPost({
    request: new Request(
      "https://pay-step-progress.cipherhouse-x402-classifier.pages.dev/api/seller-report?address=" +
        address + "&to=" + DEFAULT_LOOKBACK_BLOCKS + "&event=offer",
      { method: "POST" },
    ),
    env: { SELLER_REPORTS },
    waitUntil() {},
  });
  assert.equal(res.status, 202);
  assert.equal(Number(res.headers.get("X-Scan-Total")), DEFAULT_LOOKBACK_BLOCKS);
  assert.ok(Number(res.headers.get("X-Scan-Done")) > 0);
  assert.equal(res.headers.get("X-Scan-Phase"), "logs");
  assert.match(await res.text(), /^[a-f0-9-]{36}$/);
});

test("phase 2 switches copy to Checking each payer, shows X of N payers checked, and keeps top status line", async () => {
  assert.equal(formatProgressCopy(3, "payers"), "Checking each payer, about 3 minutes. You can leave this tab open.");
  assert.equal(formatProgressCopy(1, "payers"), "Checking each payer, about 1 minute. You can leave this tab open.");
  assert.equal(formatProgressCopy(0, "payers"), "Checking each payer, about 1 minute. You can leave this tab open.");
  assert.equal(
    formatPhaseCount({ phase: "payers", payers: 132, phaseDone: 40, phaseTotal: 132 }),
    "40 of 132 payers checked"
  );
  assert.equal(formatPhaseCount({ phase: "payers", payers: 132 }), "Checking 132 payers");
  assert.equal(formatPhaseCount({ phase: "payers", payers: 1 }), "Checking 1 payer");
  assert.ok(Math.abs(combinedProgressFraction({ phase: "logs", done: 100, total: 100 }) - 0.65) < 1e-6);
  assert.ok(Math.abs(combinedProgressFraction({ phase: "payers", phaseDone: 9, phaseTotal: 18 }) - 0.825) < 1e-6);

  let clock = 0;
  const total = DEFAULT_LOOKBACK_BLOCKS;
  const seq = [
    { status: 202, headers: { "X-Scan-Done": String(Math.floor(total * 0.5)), "X-Scan-Total": String(total), "X-Scan-Phase": "logs" }, dt: 60_000 },
    { status: 202, headers: { "X-Scan-Done": String(total), "X-Scan-Total": String(total), "X-Scan-Phase": "logs" }, dt: 60_000 },
    { status: 202, headers: { "X-Scan-Done": String(total), "X-Scan-Total": String(total), "X-Scan-Phase": "payers", "X-Scan-Phase-Done": "6", "X-Scan-Phase-Total": "18", "X-Scan-Payers": "132" }, dt: 45_000 },
    { status: 202, headers: { "X-Scan-Done": String(total), "X-Scan-Total": String(total), "X-Scan-Phase": "payers", "X-Scan-Phase-Done": "14", "X-Scan-Phase-Total": "18", "X-Scan-Payers": "132" }, dt: 60_000 },
    { status: 200, headers: {}, body: PAY_STEP_HTML, dt: 10_000 },
  ];
  const states = [];
  let idx = 0;
  const outcome = await pollOffer({
    now: () => clock,
    showDelayMs: 0,
    tickMs: 0,
    onState: (s) => states.push(s),
    post: async () => {
      const item = seq[idx++];
      clock += item.dt;
      return new Response(item.body || `00000000-0000-0000-0000-00000000000${idx}`, {
        status: item.status,
        headers: item.headers,
      });
    },
  });

  assert.equal(outcome.status, "ready");
  const scans = states.filter((s) => s.status === "scanning");
  assert.equal(scans.length, 4);
  assert.match(scans[0].text, /^Scanning 30 days of payments, about \d+ minutes?\. You can leave this tab open\.$/);
  assert.equal(scans[0].daysText, "15 of 30 days scanned");
  assert.equal(scans[1].daysText, "30 of 30 days scanned");
  assert.match(scans[2].text, /^Checking each payer, about \d+ minutes?\. You can leave this tab open\.$/);
  assert.match(scans[3].text, /^Checking each payer, about \d+ minutes?\. You can leave this tab open\.$/);
  assert.equal(scans[2].daysText, "44 of 132 payers checked");
  assert.equal(scans[3].daysText, "103 of 132 payers checked");
  assert.match(formatSummaryStatusLine(scans[2]).prefix, /^Full report: scanning, about \d+ minutes?\. $/);
  assert.ok(scans[1].fraction < scans[2].fraction && scans[2].fraction < scans[3].fraction, "bar keeps advancing in phase 2");
  assert.ok(scans[2].minutes >= scans[3].minutes && scans[3].minutes >= 1);
});
