// The sample report names the price only on hosts where the report can be bought.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderStatement } from "../functions/report.js";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const report = JSON.parse(read("../src/sample-report.json"));
const env = { ASSETS: { fetch: async () => new Response(read("../public/lookup/index.html")) } };

test("1 USDC sits on both paid-report lines only where payments are open", async () => {
  for (const [host, count] of [["x402.ratingplay.cc", 2], ["preview.example.pages.dev", 0]]) {
    const html = await (await renderStatement(env, new URL(`https://${host}/report/sample/`), report, {}, true)).text();
    assert.equal(html.split("The paid report (1 USDC) is").length - 1, count, host);
    assert.equal(html.split('is a full <span style="white-space:nowrap">30-day</span> scan of your address').length - 1, 2, host);
  }
});
