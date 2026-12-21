import { fakeD1 } from "./fake-d1.mjs";
import { reportStore } from "../src/stores.mjs";
import { saveReport } from "../src/report-store.mjs";
import { DEFAULT_LOOKBACK_BLOCKS } from "../public/lookup/settlements.js";

export function makeReport(addr, to = DEFAULT_LOOKBACK_BLOCKS) {
  const firstDay = Math.floor((Date.now() - 16 * 86400 * 1000) / 86400000) * 86400;
  const daily = {};
  for (let i = 0; i < 15; i++) {
    daily[new Date((firstDay + i * 86400) * 1000).toISOString().slice(0, 10)] =
      { human: 2, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 };
  }
  return {
    complete: true, pay_to: addr, version: "2.1.0", payments: 30, payers: 10,
    from: to - DEFAULT_LOOKBACK_BLOCKS + 1, to, generated: Date.now(),
    first: firstDay, last: firstDay + 14 * 86400,
    funding: { exchange: 30, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    funding_payers: { exchange: 10, bridge: 0, seller: 0, other: 0, not_traced: 0 },
    payer_counts: { human: 10, agent: 0, script: 0, operator_test: 0, insufficient_data: 0 },
    daily,
  };
}

export async function readyEnv(addr) {
  const report = makeReport(addr);
  const env = { REPORT_CLAIMS: fakeD1(), report };
  await saveReport(reportStore(env), report, true);
  return env;
}
