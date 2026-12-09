import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

test("sellers.json includes valid top_payer, top_payer_settlements, and top_payer_share", () => {
  const sellersData = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "sellers.json"), "utf8"));
  assert.ok(Array.isArray(sellersData.sellers) && sellersData.sellers.length > 0);
  for (const s of sellersData.sellers) {
    assert.match(s.top_payer, /^0x[0-9a-f]{40}$/, `Invalid top_payer for ${s.pay_to}`);
    assert.ok(Number.isInteger(s.top_payer_settlements) && s.top_payer_settlements >= 1);
    assert.ok(s.top_payer_settlements <= s.settlements);
    const expectedShare = Number((s.top_payer_settlements / s.settlements).toFixed(4));
    assert.equal(s.top_payer_share, expectedShare, `Share mismatch for ${s.pay_to}`);
  }
});

test("sellers/index.html, sellers.js, index.html, and app.js render Top payer share column and method note", () => {
  const sellersHtml = fs.readFileSync(path.join(root, "public", "sellers", "index.html"), "utf8");
  assert.match(sellersHtml, /<th scope="col" class="num">Top payer share<\/th>/);
  assert.match(sellersHtml, /id="methodTopPayerText"/);
  assert.match(sellersHtml, /including operator-test payers/);

  const sellersJs = fs.readFileSync(path.join(root, "public", "sellers.js"), "utf8");
  assert.match(sellersJs, /s\.top_payer_share/);
  assert.match(sellersJs, /View top payer/);
  assert.doesNotMatch(sellersJs, /Copy top payer address/);

  const indexHtml = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  assert.match(indexHtml, /<th scope="col" class="num">Top payer share<\/th>/);
  assert.match(indexHtml, /id="overviewTopPayerNote"/);
  assert.match(indexHtml, /<th scope="col" class="sticky-col">Seller<\/th>/);

  const appJs = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  assert.match(appJs, /top_payer_share/);
  assert.match(appJs, /View top payer/);
  assert.doesNotMatch(appJs, /Copy top payer address/);
});
