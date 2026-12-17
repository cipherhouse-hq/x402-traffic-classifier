// Monthly takeaway copy is generated from monthly_trend and never compares across a method change.
import test from "node:test";
import assert from "node:assert/strict";
import "../public/monthly-text.js";

const MT = globalThis.MonthlyText;
const ci = (m, cls, key) => m.ci_95[cls][key];
const month = (mk, agentP, lo, hi, extra = {}) => ({
  month: mk,
  is_partial: false,
  payer_shares_classified: { agent: agentP },
  settlement_shares_all: { agent: agentP / 2 },
  ci_95: { agent: { payer_shares_classified: { low: lo, high: hi }, settlement_shares_all: { low: lo / 2, high: hi / 2 } } },
  ...extra,
});

test("range, outlier and trend come from the data", () => {
  const ms = [month("2026-09", 0.18, 0.15, 0.21), month("2026-10", 0.09, 0.07, 0.12), month("2026-11", 0.18, 0.16, 0.2)];
  const t = MT.takeaway(ms, true, ci);
  assert.match(t.text, /^Agent-like payer addresses: 9\.0%–18\.0% from Sep to Nov \(Oct lower at 9\.0%, outside both neighbouring months' intervals\); the Sep and Nov intervals overlap, so there is no clear trend\./);
  assert.equal(t.outlier.month.month, "2026-10");
  assert.equal(MT.boundaries(ms).length, 0);
});

test("a month on a different method is named and excluded, never compared", () => {
  const ms = [
    month("2026-10", 0.09, 0.07, 0.12, { rules: ["fleet_rule"] }),
    month("2026-11", 0.1, 0.08, 0.12, { rules: ["fleet_rule"] }),
    month("2026-12", 0.05, 0.04, 0.06, { is_partial: true, rules: ["fleet_rule", "operator_test_trace"] }),
  ];
  const t = MT.takeaway(ms, true, ci);
  assert.match(t.text, /from Oct to Nov/);
  assert.doesNotMatch(t.text, /to Dec/);
  assert.match(t.text, /Dec\* uses a different method \(adds the current operator-test funding trace\), so it is not compared/);
  const b = MT.boundaries(ms);
  assert.equal(b.length, 1);
  assert.equal(b[0].index, 2);
  assert.equal(MT.allHave(ms, "fleet_rule"), true);
});

test("a clear trend is stated only when the end intervals do not overlap", () => {
  const ms = [month("2026-06", 0.2, 0.18, 0.22), month("2026-07", 0.15, 0.13, 0.17), month("2026-08", 0.1, 0.08, 0.12)];
  assert.match(MT.takeaway(ms, true, ci).text, /Aug is lower than Jun beyond the 95% intervals/);
});

test("months without rules (production today) are one method", () => {
  const ms = [month("2026-11", 0.18, 0.16, 0.2), month("2026-12", 0.16, 0.14, 0.18, { is_partial: true })];
  assert.equal(MT.boundaries(ms).length, 0);
  assert.equal(MT.allHave(ms, "fleet_rule"), false);
});

test("headline rules missing from the bars produce a marker note, not a comparison", () => {
  const ms = [month("2026-11", 0.18, 0.16, 0.2), month("2026-12", 0.16, 0.14, 0.18, { is_partial: true })];
  assert.deepEqual(MT.notInBars(ms, ["fleet_rule"]), ["fleet_rule"]);
  assert.match(MT.headlineNote(ms, ["fleet_rule"]), /30-day figures above add the same-funder fleet rule; every monthly bar uses the earlier method/);
  assert.equal(MT.headlineNote(ms, []), "");
});
