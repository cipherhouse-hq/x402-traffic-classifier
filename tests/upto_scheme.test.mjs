import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  DEFAULT_LOOKBACK_BLOCKS,
  filterAndBuildSettlements,
  parseTransferLog,
  uptoSettledTransferLogIndexes,
} from "../public/lookup/settlements.js";
import { HEURISTIC_VERSION } from "../public/lookup/classifier.js";
import { coverageNote } from "../functions/report.js";
import { validReport, STORED_REPORT_VERSIONS } from "../src/report-offer.mjs";

const root = path.resolve(import.meta.dirname, "..");
const { cases } = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/upto_settlements.json"), "utf8"));

// Run the lookup's own path: Transfer logs into payTo -> tx -> receipt -> filterAndBuildSettlements.
function lookupSettlements(c, tx = c.tx) {
  const transfers = c.receipt.logs
    .map(l => parseTransferLog(l))
    .filter(t => t && t.pay_to === c.expected.pay_to)
    .map(t => ({ ...t, timestamp: 1_766_000_000 }));
  return filterAndBuildSettlements({
    transfers,
    txByHash: new Map([[c.tx.hash.toLowerCase(), tx]]),
    receiptByHash: new Map([[c.tx.hash.toLowerCase(), c.receipt]]),
  });
}

test("lookup counts the five real upto settlements with hand-decoded values", () => {
  assert.equal(cases.length, 5);
  for (const c of cases) {
    const got = lookupSettlements(c);
    assert.equal(got.length, 1, c.tx.hash);
    assert.equal(got[0].payer, c.expected.payer);
    assert.equal(got[0].pay_to, c.expected.pay_to);
    assert.equal(got[0].amount_usdc, c.expected.amount_usdc);
    assert.equal(got[0].facilitator, c.expected.facilitator);
    assert.equal(got[0].scheme, "upto");
    assert.equal(got[0].method, "upto_permit2");
  }
});

test("lookup skips upto txs from unlisted submitters and receipts without a proxy Settled log", () => {
  const c = cases[0];
  assert.equal(lookupSettlements(c, { ...c.tx, from: "0x" + "1".repeat(40) }).length, 0);
  const noProxy = { ...c, receipt: { ...c.receipt, logs: c.receipt.logs.filter(l => !l.address.toLowerCase().startsWith("0x4020a4")) } };
  assert.equal(lookupSettlements(noProxy).length, 0);
  assert.equal(uptoSettledTransferLogIndexes({ ...c.receipt, status: "0x0" }).size, 0);
});

test("lookup and the Python indexer decode the same upto fixtures identically", () => {
  const py = execFileSync("python", ["-c", `
import json, sys
sys.path.insert(0, ".")
from src.log_parser import build_settlement_from_tx, parse_settlement_log, UPTO_PERMIT2_PROXY
fac = {k.lower(): v for k, v in json.load(open("data/facilitators.json"))["address_map"].items()}
out = []
for c in json.load(open("tests/fixtures/upto_settlements.json"))["cases"]:
    lg = [l for l in c["receipt"]["logs"] if l["address"].lower() == UPTO_PERMIT2_PROXY][0]
    s = build_settlement_from_tx(parse_settlement_log(lg), c["tx"], 1, fac, receipt=c["receipt"])
    out.append([s.payer, s.pay_to, s.amount_usdc, s.scheme])
print(json.dumps(out))
`], { cwd: root, encoding: "utf8" });
  const js = cases.map(c => { const s = lookupSettlements(c)[0]; return [s.payer, s.pay_to, s.amount_usdc, s.scheme]; });
  assert.deepEqual(JSON.parse(py), js);
});

test("method 2.1.0: report coverage note follows the report's version", () => {
  assert.equal(HEURISTIC_VERSION, "2.1.0");
  assert.match(coverageNote("2.1.0"), /EIP-3009 and the usage-based <code>upto<\/code> scheme/);
  assert.match(coverageNote("2.1.0"), /Not counted yet: x402 v2 exact-Permit2 payments and other tokens/);
  // The frozen sample report is a 2.0.0 snapshot: it keeps the sentence that was true for its data.
  assert.match(coverageNote("2.0.0"), /settlements under the usage-based <code>upto<\/code> scheme, and other tokens/);
  assert.deepEqual([...STORED_REPORT_VERSIONS], ["2.0.0", "2.1.0"]);
});

test("a paid 2.0.0 report stays viewable after the bump, new scans need 2.1.0", () => {
  const addr = "0x" + "5".repeat(40), to = 70_000_000;
  const firstDay = Math.floor((Date.now() - 16 * 86400 * 1000) / 86400000) * 86400;
  const daily = {};
  for (let i = 0; i < 15; i++) {
    daily[new Date((firstDay + i * 86400) * 1000).toISOString().slice(0, 10)] =
      { human: 2, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 };
  }
  const report = version => ({
    complete: true, pay_to: addr, version, payments: 30, payers: 10,
    from: to - DEFAULT_LOOKBACK_BLOCKS + 1, to, generated: Date.now(),
    first: firstDay, last: firstDay + 14 * 86400,
    funding: { exchange: 30, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    funding_payers: { exchange: 10, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    payer_counts: { human: 10, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 },
    daily,
  });
  assert.equal(validReport(report("2.1.0"), addr), true);
  assert.equal(validReport(report("2.0.0"), addr), false);
  assert.equal(validReport(report("2.0.0"), addr, STORED_REPORT_VERSIONS), true);
  assert.equal(validReport(report("1.0.0"), addr, STORED_REPORT_VERSIONS), false);
});
