import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

function fmtInt(n) {
  return Number(n).toLocaleString("en-US");
}

test("overview headline and KPIs in index.html match dashboard.json totals and payers.json class counts", () => {
  const dash = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "dashboard.json"), "utf8"));
  const payersData = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "payers.json"), "utf8"));
  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");

  const counts = { human: 0, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 };
  for (const p of payersData.payers) {
    assert.ok(Object.hasOwn(counts, p.class), `Unexpected class in payers.json: ${p.class}`);
    counts[p.class] += 1;
  }

  const totals = dash.totals;
  const meta = dash.meta;
  const c = totals.classes;

  assert.equal(payersData.payers.length, totals.unique_payers, "payers.json length != dashboard unique_payers");
  let classifiedSum = 0;
  for (const cls of ["human", "agent", "script", "operator_test", "insufficient_data"]) {
    assert.equal(counts[cls], c[cls].payers, `payers.json ${cls} count != dashboard.json`);
    if (cls !== "insufficient_data") classifiedSum += counts[cls];
  }
  assert.equal(classifiedSum, totals.classified_payers, "classified sum != dashboard classified_payers");

  const expectedScriptShare = (c.script.payers_share * 100).toFixed(1) + "%";
  const expectedHeadline = `${expectedScriptShare} of classified payer addresses (${fmtInt(c.script.payers)} / ${fmtInt(totals.classified_payers)}) behave like scripts &middot; ${meta.coverage_pct}% sample of ${fmtInt(meta.total_blocks_scanned)} blocks`;

  const contextMatch = html.match(/<p class="context-summary" id="contextSummary">([^<]*)<\/p>/);
  assert.ok(contextMatch, "contextSummary missing");
  assert.equal(contextMatch[1], expectedHeadline);

  const kpiScriptShare = html.match(/<span class="stat-value" id="kpiScriptShare">([^<]*)<\/span>/);
  assert.equal(kpiScriptShare?.[1], expectedScriptShare);

  const kpiScriptSub = html.match(/<div class="stat-sub" id="kpiScriptSub">([^<]*)<\/div>/);
  assert.equal(kpiScriptSub?.[1], `${fmtInt(c.script.payers)} of ${fmtInt(totals.classified_payers)} classified`);

  const kpiPayers = html.match(/<span class="stat-value" id="kpiPayers">([^<]*)<\/span>/);
  assert.equal(kpiPayers?.[1], fmtInt(totals.unique_payers));

  const kpiAgentSub = html.match(/<div class="stat-sub" id="kpiAgentSub">([^<]*)<\/div>/);
  assert.equal(
    kpiAgentSub?.[1],
    `payer addresses: ${fmtInt(c.agent.payers)} agent &middot; ${fmtInt(c.operator_test.payers)} operator test &middot; ${fmtInt(c.human.payers)} human`
  );

  assert.ok(!html.includes("before → now"), "Historical note must not say 'before → now'");
  assert.ok(html.includes("as of 9 Dec"), "9 Dec note must state 'as of 9 Dec'");
});
