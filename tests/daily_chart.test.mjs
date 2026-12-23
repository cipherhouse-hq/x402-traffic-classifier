import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const read = name => readFileSync(new URL("../public/" + name, import.meta.url), "utf8");
const app = read("app.js").replace(/  syncNoteDisclosures\(\);\s+init\(\);/,
  "state.dashboard = dashboard; state.metric = metric; renderStackedChart();");

function render(time, metric, count) {
  const dashboard = JSON.parse(read("data/dashboard.json"));
  dashboard.meta.generated_at = time;
  dashboard.daily_trend = [
    { date: "2026-12-20", script_payments: 42, script_volume: 10 },
    { date: "2026-12-21", script_payments: 0, script_volume: 0 },
    { date: "2026-12-22", script_payments: count, script_volume: count },
  ];
  const original = structuredClone(dashboard);
  const wrap = { clientWidth: 1060, querySelector() {}, querySelectorAll: () => [], addEventListener() {} };
  const document = { getElementById: id => id === "dailyChartWrap" ? wrap : null };
  runInNewContext(app, { document, dashboard, metric });
  assert.deepEqual(dashboard, original);
  return wrap.innerHTML;
}

for (const metric of ["payments", "volume"]) {
  test(metric + " excludes an unfinished day even with activity and retains a completed zero", () => {
    for (const count of [0, 7]) {
      const svg = render("2026-12-22T23:59:59.999Z", metric, count);
      assert.equal(svg.match(/class="chart-hit"/g).length, 2);
      assert.match(svg, />Dec 21</);
      assert.doesNotMatch(svg, />Dec 22</);
    }
  });
  test(metric + " includes the zero at UTC midnight, independent of local offset", () => {
    for (const time of ["2026-12-23T00:00:00Z", "2026-12-22T19:00:00-05:00"]) {
      const svg = render(time, metric, 0);
      assert.equal(svg.match(/class="chart-hit"/g).length, 3);
      assert.match(svg, />Dec 22</);
    }
  });
}
