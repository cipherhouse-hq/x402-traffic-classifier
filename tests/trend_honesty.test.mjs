// Week-to-week sentence: never from a block sample, and on a full scan only among classified payments.
import test from "node:test";
import assert from "node:assert/strict";
import { classTrend, statement } from "../functions/report.js";
import { buildScanReport } from "../public/lookup/settlements.js";
import { reportRows } from "../public/live-report.js";

const address = "0x" + "1".repeat(40);
const start = Date.UTC(2026, 10, 1) / 1000;
const COMPARISON = /in the first week|in the last week|first to the last week/;

// 14 days; each argument is the class counts of one day in that week.
const rows = (first, last) => Array.from({ length: 14 }, (_, i) => {
  const c = { human: 0, agent: 0, script: 0, operator_test: 0, insufficient_data: 0, ...(i < 7 ? first : last) };
  return { date: new Date((start + i * 86400) * 1000).toISOString().slice(0, 10), ...c,
    n: Object.values(c).reduce((a, b) => a + b, 0) };
});

test("first week mostly wallets seen once, last week all classified: no sentence", () => {
  const data = rows({ insufficient_data: 30, script: 2 }, { script: 20 });
  assert.equal(classTrend(data, "script"), "");
});

test("insufficient data does not move the share; over 10% of a week drops the sentence", () => {
  const under = rows({ script: 20 }, { script: 20, insufficient_data: 2 }); // 9.1%
  assert.match(classTrend(under, "script"), /no clear change in its share of classified payments/);
  const over = rows({ script: 20 }, { script: 20, insufficient_data: 10 }); // 33%
  assert.equal(classTrend(over, "script"), "");
  assert.equal(classTrend(rows({ insufficient_data: 10 }, { insufficient_data: 10 }), "insufficient_data"), "");
});

test("a real change among classified payments still gives the sentence", () => {
  const data = rows({ script: 20, agent: 5 }, { script: 5, agent: 20 });
  assert.equal(classTrend(data, "script"),
    ", going from 80% of classified payments in the first week to 20% in the last week");
});

// A small mocked full scan through the real classifier: three regular payers for 30 days,
// plus wallets that show up once in the last week.
function scan(newcomers) {
  const settlements = [];
  const pay = (payer, timestamp) => settlements.push({ payer, pay_to: address, timestamp,
    amount_usdc: 0.01, tx_hash: "0x" + settlements.length.toString(16).padStart(64, "0"),
    block_number: 1000 + settlements.length, log_index: 0, facilitator: "test" });
  for (let day = 0; day < 30; day++)
    for (let p = 1; p <= 3; p++)
      for (let i = 0; i < 4; i++) pay("0x" + String(p).repeat(40), start + day * 86400 + i * 3600);
  for (let i = 0; i < newcomers; i++)
    pay("0x" + (i + 1000).toString(16).padStart(40, "a"), start + (23 + (i % 7)) * 86400 + 100);
  return buildScanReport({ payTo: address, settlements, payerProfiles: new Map(), payToFunded: new Set(),
    payToFunders: new Set(), payerFundersMap: new Map(), excludedFunders: new Set(),
    latestBlock: 100000, scannedFromBlock: 1, startBlock: 1 }).report;
}

test("full scan: late one-off wallets are insufficient data and make no false change", () => {
  const report = scan(70);
  const data = reportRows(report);
  const last = data.slice(-7);
  const sum = key => last.reduce((n, r) => n + r[key], 0);
  assert.equal(sum("insufficient_data"), 70);
  const lead = ["human", "agent", "script", "operator_test"].sort((a, b) => sum(b) - sum(a))[0];
  // Counting every payment, the leading class would fall from 100% to 54.5%.
  assert.equal(data.slice(0, 7).reduce((n, r) => n + r[lead], 0), 84);
  assert.equal(sum(lead), 84);
  assert.equal(classTrend(data, lead), "");
  assert.doesNotMatch(statement(address, report), COMPARISON);
  // A handful of them (under 10%) leaves the sentence in, with the share unchanged.
  assert.match(statement(address, scan(5)), /no clear change in its share of classified payments/);
});

test("sample input never gets a comparison", () => {
  const report = scan(0);
  assert.match(statement(address, report), COMPARISON);
  assert.doesNotMatch(statement(address, report, true), COMPARISON);
  // Rows that do not come from a complete scan are not compared either.
  const { complete, ...partial } = report;
  assert.doesNotMatch(statement(address, partial), COMPARISON);
});
