import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  classifyPayer,
  computeTopPayerStats,
  evaluateOperatorTest,
  extractPayerFeatures,
} from "../public/lookup/classifier.js";
import {
  USDC_BASE,
} from "../public/lookup/classifier.js";
import {
  TOPIC_AUTHORIZATION_USED,
  TOPIC_TRANSFER,
  aggregateLookupResult,
  decodeEip3009Calldata,
  filterAndBuildSettlements,
  isValidBaseAddress,
  matchFacilitator,
  normalizeAddress,
  parseTransferLog,
} from "../public/lookup/settlements.js";
import { SHARED_PAYTO_ADDRESSES } from "../public/lookup/registry.js";
import { onRequestPost as postLookupEvent } from "../functions/api/lookup-event.js";
import { onRequestGet as getMetrics } from "../functions/api/metrics.js";

const PAY_TO_A = "0x1111111111111111111111111111111111111111";
const PAY_TO_B = "0x2222222222222222222222222222222222222222";
const PAY_TO_C = "0x3333333333333333333333333333333333333333";
const SHARED_PAY_TO = SHARED_PAYTO_ADDRESSES[0] || "0xffc458db291b4abce020fe3de4f91f2770e537b1";

const BASE_TS = 1796000000;

const PARITY_FIXTURES = [
  {
    name: "operator_test_overrides_everything",
    address: "0xaaaa000000000000000000000000000000000001",
    walletCode: "0x",
    nonX402TxCount: 50,
    coveredUtcHours: 8,
    operatorTestReason: "Operator test: funded directly by seller payTo 0x111111…1111",
    settlements: [
      { block_number: 100, timestamp: BASE_TS, pay_to: PAY_TO_A, amount_usdc: 5.0, facilitator: "Coinbase CDP" },
    ],
  },
  {
    name: "insufficient_data_two_payments",
    address: "0xaaaa000000000000000000000000000000000002",
    walletCode: "0x",
    nonX402TxCount: 0,
    coveredUtcHours: 24,
    operatorTestReason: null,
    settlements: [
      { block_number: 100, timestamp: BASE_TS, pay_to: PAY_TO_A, amount_usdc: 0.01, facilitator: "Coinbase CDP" },
      { block_number: 110, timestamp: BASE_TS + 60, pay_to: PAY_TO_A, amount_usdc: 0.01, facilitator: "Coinbase CDP" },
    ],
  },
  {
    name: "human_smart_wallet_high_nonce_high_ticket",
    address: "0xaaaa000000000000000000000000000000000003",
    walletCode: "0x60806040",
    nonX402TxCount: 42,
    coveredUtcHours: 24,
    operatorTestReason: null,
    settlements: [
      { block_number: 100, timestamp: BASE_TS, pay_to: PAY_TO_A, amount_usdc: 2.5, facilitator: "Coinbase CDP" },
      { block_number: 5000, timestamp: BASE_TS + 7200, pay_to: PAY_TO_B, amount_usdc: 1.5, facilitator: "Coinbase CDP" },
      { block_number: 9000, timestamp: BASE_TS + 15000, pay_to: PAY_TO_A, amount_usdc: 3.0, facilitator: "Coinbase CDP" },
    ],
  },
  {
    name: "script_mechanical_micropayment_loop",
    address: "0xaaaa000000000000000000000000000000000004",
    walletCode: "0x",
    nonX402TxCount: 0,
    coveredUtcHours: 24,
    operatorTestReason: null,
    settlements: Array.from({ length: 10 }, (_, i) => ({
      block_number: 100 + i * 300,
      timestamp: BASE_TS + i * 60,
      pay_to: PAY_TO_A,
      amount_usdc: 0.005,
      facilitator: "Coinbase CDP",
    })),
  },
  {
    name: "agent_eip7702_multi_payto_dependent_bursts",
    address: "0xaaaa000000000000000000000000000000000005",
    walletCode: "0xef0100123456789012345678901234567890123456",
    nonX402TxCount: 1,
    coveredUtcHours: 24,
    operatorTestReason: null,
    settlements: [
      { block_number: 100, timestamp: BASE_TS, pay_to: PAY_TO_A, amount_usdc: 0.01, facilitator: "Coinbase CDP" },
      { block_number: 120, timestamp: BASE_TS + 5, pay_to: PAY_TO_A, amount_usdc: 0.25, facilitator: "Coinbase CDP" },
      { block_number: 500, timestamp: BASE_TS + 180, pay_to: PAY_TO_B, amount_usdc: 0.08, facilitator: "Coinbase CDP" },
      { block_number: 900, timestamp: BASE_TS + 420, pay_to: PAY_TO_C, amount_usdc: 0.14, facilitator: "Coinbase CDP" },
      { block_number: 1400, timestamp: BASE_TS + 700, pay_to: PAY_TO_C, amount_usdc: 0.42, facilitator: "Coinbase CDP" },
    ],
  },
  {
    name: "shared_payto_neutralizes_single_endpoint_penalty",
    address: "0xaaaa000000000000000000000000000000000006",
    walletCode: "0x",
    nonX402TxCount: 1,
    coveredUtcHours: 24,
    operatorTestReason: null,
    settlements: Array.from({ length: 7 }, (_, i) => ({
      block_number: 200 + i * 500,
      timestamp: BASE_TS + i * 250 + (i % 2 === 0 ? 10 : 80),
      pay_to: SHARED_PAY_TO,
      amount_usdc: 0.02 + (i % 3) * 0.03,
      facilitator: "Coinbase CDP",
    })),
  },
  {
    name: "cron_hour_concentration_across_days",
    address: "0xaaaa000000000000000000000000000000000007",
    walletCode: "0x",
    nonX402TxCount: 0,
    coveredUtcHours: 24,
    operatorTestReason: null,
    settlements: [
      { block_number: 100, timestamp: BASE_TS, pay_to: PAY_TO_A, amount_usdc: 0.02, facilitator: "Coinbase CDP" },
      { block_number: 432100, timestamp: BASE_TS + 86400, pay_to: PAY_TO_A, amount_usdc: 0.02, facilitator: "Coinbase CDP" },
      { block_number: 864100, timestamp: BASE_TS + 172800, pay_to: PAY_TO_A, amount_usdc: 0.02, facilitator: "Coinbase CDP" },
      { block_number: 1296100, timestamp: BASE_TS + 259200, pay_to: PAY_TO_A, amount_usdc: 0.02, facilitator: "Coinbase CDP" },
    ],
  },
];

test("JS classifier matches Python src/classifier.py on all parity fixtures", () => {
  const pyScript = `
import json, sys
from src.classifier import extract_payer_features, classify_payer
fixtures = json.loads(sys.stdin.read())
out = []
for f in fixtures:
    feat = extract_payer_features(
        address=f["address"],
        settlements=f["settlements"],
        wallet_code=f["walletCode"],
        non_x402_tx_count=f["nonX402TxCount"],
        operator_test_reason=f["operatorTestReason"],
    )
    res = classify_payer(feat, covered_utc_hours=f["coveredUtcHours"], operator_test_reason=f["operatorTestReason"]).to_dict()
    out.append({"name": f["name"], "class": res["class"], "confidence": res["confidence"], "scores": res["scores"]})
print(json.dumps(out))
`;
  const pyRaw = execFileSync("python", ["-c", pyScript], {
    input: JSON.stringify(PARITY_FIXTURES),
    encoding: "utf-8",
  });
  const pyResults = JSON.parse(pyRaw);

  for (let i = 0; i < PARITY_FIXTURES.length; i += 1) {
    const f = PARITY_FIXTURES[i];
    const feat = extractPayerFeatures({
      address: f.address,
      settlements: f.settlements,
      walletCode: f.walletCode,
      nonX402TxCount: f.nonX402TxCount,
      operatorTestReason: f.operatorTestReason,
      sharedPaytoAddresses: SHARED_PAYTO_ADDRESSES,
    });
    const jsRes = classifyPayer(feat, f.coveredUtcHours, f.operatorTestReason);
    const pyRes = pyResults[i];
    assert.equal(jsRes.class, pyRes.class, `${f.name}: class mismatch`);
    assert.equal(jsRes.confidence, pyRes.confidence, `${f.name}: confidence mismatch`);
    assert.deepEqual(jsRes.scores, pyRes.scores, `${f.name}: scores mismatch`);
  }
});

test("address validation, EIP-3009 calldata decoding, and settlement filtering", () => {
  assert.equal(isValidBaseAddress("0x7284d41b5b852f2bd4c99bdf95043d84452d299c"), true);
  assert.equal(isValidBaseAddress("0x7284D41B5B852F2BD4C99BDF95043D84452D299C"), true);
  assert.equal(isValidBaseAddress("0x1234"), false);
  assert.equal(isValidBaseAddress("not-an-address"), false);

  const payer = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const payTo = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const fac = "0xdbdf3d8ed80f84c35d01c6c9f9271761bad90ba6"; // Coinbase CDP
  const nonFac = "0x9999999999999999999999999999999999999999";

  // transferWithAuthorization(from, to, 1_500_000 = $1.50)
  const calldata =
    "0xe3ee160e" +
    "000000000000000000000000" +
    payer.slice(2) +
    "000000000000000000000000" +
    payTo.slice(2) +
    (1500000).toString(16).padStart(64, "0");
  const decoded = decodeEip3009Calldata(calldata);
  assert.equal(decoded.method, "transferWithAuthorization");
  assert.equal(decoded.payer, payer);
  assert.equal(decoded.pay_to, payTo);
  assert.equal(decoded.amount_usdc, 1.5);

  assert.equal(matchFacilitator(fac, USDC_BASE)?.name, "Coinbase CDP");
  assert.equal(matchFacilitator(nonFac, USDC_BASE), null);

  const log1 = parseTransferLog({
    address: USDC_BASE,
    topics: [
      TOPIC_TRANSFER,
      "0x000000000000000000000000" + payer.slice(2),
      "0x000000000000000000000000" + payTo.slice(2),
    ],
    data: "0x" + (1500000).toString(16),
    blockNumber: "0x64",
    blockTimestamp: "0x" + BASE_TS.toString(16),
    transactionHash: "0xtx1",
    logIndex: "0x0",
  });
  const log2 = { ...log1, tx_hash: "0xtx2" }; // non-facilitator tx
  const log3 = { ...log1, tx_hash: "0xtx3" }; // proxy tx with AuthorizationUsed

  const txByHash = new Map([
    ["0xtx1", { from: fac, to: USDC_BASE, input: calldata }],
    ["0xtx2", { from: nonFac, to: USDC_BASE, input: calldata }],
    ["0xtx3", { from: fac, to: "0xcccccccccccccccccccccccccccccccccccccccc", input: "0x1234" }],
  ]);
  const receiptByHash = new Map([
    [
      "0xtx3",
      {
        logs: [
          {
            address: USDC_BASE,
            topics: [
              TOPIC_AUTHORIZATION_USED,
              "0x000000000000000000000000" + payer.slice(2),
              "0x" + "1".repeat(64),
            ],
          },
        ],
      },
    ],
  ]);

  const settlements = filterAndBuildSettlements({
    transfers: [log1, log2, log3],
    txByHash,
    receiptByHash,
  });
  assert.equal(settlements.length, 2);
  assert.deepEqual(
    settlements.map((s) => s.tx_hash),
    ["0xtx1", "0xtx3"]
  );
});

test("top-payer share and operator-test funding rules", () => {
  const top = computeTopPayerStats({ "0xbbb": 3, "0xaaa": 3, "0xccc": 1 }, 7);
  assert.equal(top.top_payer, "0xaaa");
  assert.equal(top.top_payer_settlements, 3);
  assert.equal(top.top_payer_share, 0.4286);

  const op = evaluateOperatorTest({
    payer: "0xpayer",
    paidPayTos: new Set([PAY_TO_A]),
    payerFunders: new Set(["0xfunder1"]),
    payToFundersMap: new Map([[PAY_TO_A, new Set(["0xfunder1"])]]),
    payToFundedMap: new Map([[PAY_TO_A, new Set()]]),
    excludedFunders: [],
  });
  assert.equal(op?.rule, "shared_funder");

  const agg = aggregateLookupResult({
    payTo: PAY_TO_A,
    settlements: [
      { tx_hash: "0x1", block_number: 10, timestamp: BASE_TS, payer: "0xaaa", pay_to: PAY_TO_A, amount_usdc: 1.0, facilitator: "Coinbase CDP" },
      { tx_hash: "0x2", block_number: 11, timestamp: BASE_TS + 60, payer: "0xaaa", pay_to: PAY_TO_A, amount_usdc: 2.0, facilitator: "Coinbase CDP" },
      { tx_hash: "0x3", block_number: 12, timestamp: BASE_TS + 120, payer: "0xbbb", pay_to: PAY_TO_A, amount_usdc: 0.5, facilitator: "Coinbase CDP" },
    ],
    payerProfiles: new Map([
      ["0xaaa", { code: "0x", nonce: 0 }],
      ["0xbbb", { code: "0x", nonce: 0 }],
    ]),
    operatorTestMatches: new Map(),
  });
  assert.equal(agg.settlements_count, 3);
  assert.equal(agg.usdc_total, 3.5);
  assert.equal(agg.unique_payers, 2);
  assert.equal(agg.top_payer, "0xaaa");
  assert.equal(agg.top_payer_share, 0.6667);
});

test("lookup_human and lookup_bot metrics respect bot filter, preview isolation, and store counts only", async () => {
  const store = new Map();
  const kv = {
    async get(k) {
      return store.has(k) ? store.get(k) : null;
    },
    async put(k, v) {
      store.set(k, String(v));
    },
  };
  const pending = [];
  const waitUntil = (p) => pending.push(p);

  const humanReq = new Request("https://cipherhouse-x402-classifier.pages.dev/api/lookup-event", {
    method: "POST",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    },
  });
  const botReq = new Request("https://cipherhouse-x402-classifier.pages.dev/api/lookup-event", {
    method: "POST",
    headers: { "User-Agent": "curl/8.0.0" },
  });
  const previewReq = new Request("https://preview-lookup.cipherhouse-x402-classifier.pages.dev/api/lookup-event", {
    method: "POST",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    },
  });

  const r1 = await postLookupEvent({ request: humanReq, env: { METRICS_KV: kv }, waitUntil });
  const r2 = await postLookupEvent({ request: botReq, env: { METRICS_KV: kv }, waitUntil });
  const r3 = await postLookupEvent({ request: previewReq, env: { METRICS_KV: kv }, waitUntil });
  await Promise.all(pending);

  assert.equal(r1.status, 204);
  assert.equal(r2.status, 204);
  assert.equal(r3.status, 204);
  const events = [...store.keys()].filter(k => /^report:[a-f0-9-]{36}$/.test(k));
  assert.equal(events.length, 2);
  assert.ok(events.every(k => store.get(k) === "1"));
  assert.deepEqual([...store.keys()].filter(k => !events.includes(k)).sort(), ["lookup_bot", "lookup_human"]);

  const metricsResp = await getMetrics({
    request: new Request("https://cipherhouse-x402-classifier.pages.dev/api/metrics"),
    env: { METRICS_KV: kv },
  });
  const body = await metricsResp.json();
  assert.equal(body.lookup_human, 1);
  assert.equal(body.lookup_bot, 1);
});

test("aggregateLookupResult uses H=24 UTC hours so short capped windows do not falsely fire 24/7 spread", () => {
  // 8 settlements within 20 minutes inside 1 UTC hour
  const hourStart = BASE_TS - (BASE_TS % 3600);
  const settlements = Array.from({ length: 8 }, (_, i) => ({
    tx_hash: `0xtx${i}`,
    block_number: 100 + i * 50,
    timestamp: hourStart + i * 120,
    payer: "0x1234567890abcdef1234567890abcdef12345678",
    pay_to: PAY_TO_A,
    amount_usdc: 0.02,
    facilitator: "Coinbase CDP",
  }));
  const agg = aggregateLookupResult({
    payTo: PAY_TO_A,
    settlements,
    payerProfiles: new Map([["0x1234567890abcdef1234567890abcdef12345678", { code: "0x", nonce: 1 }]]),
    operatorTestMatches: new Map(),
    truncated: true,
  });
  const payer = agg.payers[0];
  assert.equal(payer.distinct_utc_hours, 1);
  assert.equal(
    payer.reasons.some((r) => r.includes("24/7 operation")),
    false,
    "Should not fire 24/7 operation on 1 UTC hour in a capped window"
  );
});

test("classifyPayer emits deciding supporting_signals and against_signals from actual decision path", () => {
  // High nonce + higher ticket size -> human, but repeated fixed amount -> points against (script)
  const feat = extractPayerFeatures({
    address: "0x1111222233334444555566667777888899990000",
    settlements: Array.from({ length: 4 }, (_, i) => ({
      block_number: 100 + i * 1000,
      timestamp: BASE_TS + i * 5000,
      pay_to: PAY_TO_A,
      amount_usdc: 2.5,
      facilitator: "Coinbase CDP",
    })),
    walletCode: "0xef0100123456789012345678901234567890123456",
    nonX402TxCount: 1500,
    sharedPaytoAddresses: SHARED_PAYTO_ADDRESSES,
  });
  const res = classifyPayer(feat, 24, null);
  assert.equal(res.class, "human");
  assert.equal(res.supporting_signals.some((s) => s.includes("Higher ticket size")), true);
  assert.equal(res.supporting_signals.some((s) => s.includes("High non-x402 Base activity")), false);
  assert.equal(res.supporting_signals.some((s) => s.includes("EIP-7702")), false);
  assert.equal(res.against_signals.some((s) => s.includes("Repeated fixed amount")), true);

  // Wallet with only low-weight / no-reason tiebreaker -> empty supporting/against ("mixed signals")
  const mixedFeat = extractPayerFeatures({
    address: "0x2222333344445555666677778888999900001111",
    settlements: [
      { block_number: 100, timestamp: BASE_TS, pay_to: PAY_TO_A, amount_usdc: 0.2, facilitator: "Coinbase CDP" },
      { block_number: 5000, timestamp: BASE_TS + 4000, pay_to: PAY_TO_A, amount_usdc: 0.2, facilitator: "Coinbase CDP" },
      { block_number: 9000, timestamp: BASE_TS + 8000, pay_to: PAY_TO_A, amount_usdc: 0.2, facilitator: "Coinbase CDP" },
    ],
    walletCode: "0x",
    nonX402TxCount: 3,
    sharedPaytoAddresses: SHARED_PAYTO_ADDRESSES,
  });
  const mixedRes = classifyPayer(mixedFeat, 24, null);
  assert.equal(mixedRes.supporting_signals.length, 0);
  assert.equal(mixedRes.against_signals.length, 0);
});

test("lookup HTML and JS contain no seller names from sellers.json", async () => {
  const fs = await import("node:fs");
  const sellers = JSON.parse(fs.readFileSync("./public/data/sellers.json", "utf8")).sellers || [];
  const names = new Set(["AX1", "Q Verdict"]);
  for (const s of sellers) {
    if (s.name && s.name.trim().length >= 3) {
      names.add(s.name.trim());
    }
  }
  const files = [
    "./public/lookup/index.html",
    "./public/lookup/lookup.js",
    "./public/lookup/settlements.js",
    "./public/lookup/classifier.js",
  ];
  for (const f of files) {
    const content = fs.readFileSync(f, "utf8");
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`\\b${escaped}\\b`, "i");
      assert.equal(
        re.test(content),
        false,
        `${f} must not contain seller name ${JSON.stringify(name)}`
      );
    }
  }
});
