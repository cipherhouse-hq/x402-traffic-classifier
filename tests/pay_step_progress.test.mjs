import test from "node:test";
import assert from "node:assert/strict";
import {
  pollOffer,
  estimateRemainingMinutes,
  formatProgressCopy,
  OFFER_ERROR_MESSAGE,
} from "../public/seller-step-progress.js";
import { preview } from "../src/report-offer.mjs";
import { onRequestPost } from "../functions/api/seller-report.js";
import { padAddressTopic, TOPIC_TRANSFER, DEFAULT_LOOKBACK_BLOCKS } from "../public/lookup/settlements.js";
import { USDC_BASE } from "../public/lookup/classifier.js";
import { FACILITATOR_MAP } from "../public/lookup/registry.js";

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
  assert.equal(scanning[0].text, "Scanning 30 days of payments, about 3 minutes. You can leave this tab open.");
  assert.equal(scanning[1].text, "Scanning 30 days of payments, about 2 minutes. You can leave this tab open.");
  assert.equal(scanning[2].text, "Scanning 30 days of payments, about 1 minute. You can leave this tab open.");
  assert.ok(scanning.every((s) => s.minutes >= 1 && !s.text.includes("0 minute")));
  assert.equal(states.at(-1).status, "ready");
  assert.match(states.at(-1).html, /data-umami-event="seller-report-click"/);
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
  assert.match(await res.text(), /^[a-f0-9-]{36}$/);
});
