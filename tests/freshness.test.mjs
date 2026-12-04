import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

function toUtcLabel(iso) {
  const d = new Date(iso);
  assert.ok(!Number.isNaN(d.getTime()), `Invalid ISO timestamp: ${iso}`);
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

test("index.html and app.js display 'Data as of <UTC time>' from dashboard.json meta.generated_at", () => {
  const dash = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "dashboard.json"), "utf8"));
  const expectedUtc = toUtcLabel(dash.meta.generated_at);

  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  const badgeMatch = html.match(/<div class="meta-badge" id="dataAsOfBadge">([^<]*)<\/div>/);
  assert.ok(badgeMatch, "dataAsOfBadge element missing from public/index.html");
  assert.equal(badgeMatch[1], `Data as of ${expectedUtc}`);

  const appJs = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  assert.match(appJs, /fmtUtcTimestamp\(meta\.generated_at\)/);
  assert.match(appJs, /`Data as of \$\{dataAsOfUtc\}`/);
});

test("sellers/index.html and sellers.js display 'Data as of <UTC time>' from sellers.json meta.generated_at", () => {
  const sellers = JSON.parse(fs.readFileSync(path.join(root, "public", "data", "sellers.json"), "utf8"));
  const expectedUtc = toUtcLabel(sellers.meta.generated_at);

  const html = fs.readFileSync(path.join(root, "public", "sellers", "index.html"), "utf8");
  const badgeMatch = html.match(/<div class="meta-badge" id="dataAsOfBadge">([^<]*)<\/div>/);
  assert.ok(badgeMatch, "dataAsOfBadge element missing from public/sellers/index.html");
  assert.equal(badgeMatch[1], `Data as of ${expectedUtc}`);

  const sellersJs = fs.readFileSync(path.join(root, "public", "sellers.js"), "utf8");
  assert.match(sellersJs, /fmtUtcTimestamp\(meta\.generated_at\)/);
  assert.match(sellersJs, /`Data as of \$\{dataAsOfUtc\}`/);
});
