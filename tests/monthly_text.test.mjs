// Monthly takeaway copy is generated from monthly_trend and never compares across a method change.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("block-sample months get a range, never a comparison", () => {
  const ms = [month("2026-09", 0.18, 0.15, 0.21), month("2026-10", 0.09, 0.07, 0.12), month("2026-11", 0.18, 0.16, 0.2)];
  const t = MT.takeaway(ms, true);
  assert.match(t.text, /^Agent-like payer addresses: 9\.0%\u2060–\u206018\.0% from Sep to Nov, in monthly block samples\./);
  assert.doesNotMatch(t.text, /trend|higher|lower|overlap|outside/);
  assert.equal(MT.boundaries(ms).length, 0);
});

test("a month on a different method is named and excluded, never compared", () => {
  const ms = [
    month("2026-10", 0.09, 0.07, 0.12, { rules: ["fleet_rule"] }),
    month("2026-11", 0.1, 0.08, 0.12, { rules: ["fleet_rule"] }),
    month("2026-12", 0.05, 0.04, 0.06, { is_partial: true, rules: ["fleet_rule", "operator_test_trace"] }),
  ];
  const t = MT.takeaway(ms, true);
  assert.match(t.text, /from Oct to Nov/);
  assert.doesNotMatch(t.text, /to Dec/);
  assert.match(t.text, /Dec\* uses a different method \(adds the current operator-test funding trace\), so it is not compared/);
  const b = MT.boundaries(ms);
  assert.equal(b.length, 1);
  assert.equal(b[0].index, 2);
  assert.equal(MT.allHave(ms, "fleet_rule"), true);
});

test("months without rules (production today) are one method", () => {
  const ms = [month("2026-11", 0.18, 0.16, 0.2), month("2026-12", 0.16, 0.14, 0.18, { is_partial: true })];
  assert.equal(MT.boundaries(ms).length, 0);
  assert.equal(MT.allHave(ms, "fleet_rule"), false);
});

test("headline rules missing from the bars produce a marker note, not a comparison", () => {
  const ms = [month("2026-11", 0.18, 0.16, 0.2), month("2026-12", 0.16, 0.14, 0.18, { is_partial: true })];
  assert.deepEqual(MT.notInBars(ms, ["fleet_rule"]), ["fleet_rule"]);
  assert.match(MT.headlineNote(ms, ["fleet_rule"]), /every monthly bar uses an earlier method than the 30-day figures above\.$/);
  const read = [month("2026-11", 0.18, 0.16, 0.2, { coverage_pct: 0.23 }), month("2026-12", 0.16, 0.14, 0.18, { is_partial: true, coverage_pct: 1.16 })];
  assert.match(MT.headlineNote(read, ["fleet_rule"]), /Dec\* reads about five times more of its month than the other bars, so do not read the step into Dec\* as a change\.$/);
  assert.equal(MT.headlineNote(ms, []), "");
});

test("the n under a bar is what that tab's shares are divided by", () => {
  const m = { classified_payers: 297, unique_payers: 1143, total_payments: 34328, classified_payments: 33309 };
  assert.equal(MT.barCount(m, true), 297);
  assert.equal(MT.barCount(m, false), 34328);
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /const nLbl = `n \$\{fmtInt\(MT\.barCount\(m, isPayers\)\)\}`;/);
});
