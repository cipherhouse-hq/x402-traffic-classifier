import test from "node:test";
import assert from "node:assert/strict";

import {
  BATCH_ESCROW,
  BATCH_SETTLEMENT_ADDRESSES,
  TOPIC_AUTHORIZATION_USED,
  buildScanReport,
  filterAndBuildSettlements,
  markBatchSettlement,
} from "../public/lookup/settlements.js";
import { USDC_BASE } from "../public/lookup/classifier.js";

const FAC = "0x" + "f".repeat(40), BUYER = "0x" + "1".repeat(40), SELLER = "0x" + "2".repeat(40);
const topic = (a) => "0x" + "0".repeat(24) + a.slice(2);
const transfer = (payer, pay_to) => ({ tx_hash: "0x1", block_number: 1, timestamp: 1796000000, payer, pay_to, amount_usdc: 1, log_index: 0 });
const build = (payer, payTo) => filterAndBuildSettlements({
  transfers: [transfer(payer, payTo)],
  txByHash: new Map([["0x1", { from: FAC, to: BATCH_ESCROW, input: "0x" }]]),
  receiptByHash: new Map([["0x1", { logs: [{ address: USDC_BASE, topics: [TOPIC_AUTHORIZATION_USED, topic(payer), "0x0"] }] }]]),
  facilitatorMap: { [FAC]: "Fac" },
});

test("batch-settlement contracts are never a payer or a seller", () => {
  assert.equal(build(BUYER, SELLER).length, 1);
  for (const contract of BATCH_SETTLEMENT_ADDRESSES) {
    assert.equal(build(BUYER, contract).length, 0);
    assert.equal(build(contract, SELLER).length, 0);
  }
});

test("escrow refunds and payouts do not make an operator test", () => {
  const result = buildScanReport({
    payTo: SELLER,
    settlements: build(BUYER, SELLER),
    payerProfiles: new Map(),
    payToFunded: new Set(),
    payToFunders: new Set([BATCH_ESCROW]),
    payerFundersMap: new Map([[BUYER, new Set([BATCH_ESCROW])]]),
    excludedFunders: new Set(),
    latestBlock: 10,
    scannedFromBlock: 1,
    startBlock: 1,
  });
  assert.equal(result.payer_counts.operator_test, 0);
});

test("escrow payouts are marked in data as not counted", () => {
  const marked = markBatchSettlement({}, [transfer(BATCH_ESCROW, SELLER), transfer(BUYER, SELLER)]);
  assert.deepEqual(marked, { batch_settlement_payouts: 1, coverage: "batch_settlement_not_counted" });
  assert.deepEqual(markBatchSettlement({}, [transfer(BUYER, SELLER)]), {});
});
