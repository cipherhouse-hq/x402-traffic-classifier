import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const SELLER_NAME_RE = /\bAX1\b|AX1 Console|Q Verdict/i;

test("public/index.html and public/sellers/index.html prose contain no AX1 / Q Verdict seller name", () => {
  for (const rel of ["public/index.html", "public/sellers/index.html"]) {
    const html = fs.readFileSync(path.join(root, rel), "utf8");
    assert.doesNotMatch(html, SELLER_NAME_RE, `${rel} must not mention AX1 / Q Verdict in prose`);
  }
});

test("public/app.js October note template does not insert sellerLabel or topScript.name", () => {
  const appJs = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  assert.doesNotMatch(appJs, SELLER_NAME_RE, "public/app.js must not mention AX1 / Q Verdict");
  const octBlockMatch = appJs.match(/if\s*\(octNoteEl\)\s*\{[\s\S]*?\n\s{8}\}/);
  assert.ok(octBlockMatch, "octNoteEl block not found in public/app.js");
  const octBlock = octBlockMatch[0];
  assert.doesNotMatch(octBlock, /sellerLabel|topScript\.name|shortAddr\(topScript\.pay_to\)/, "October note must not insert a seller name or address");
  assert.match(octBlock, /payments to one seller\./, "October note should refer to 'one seller'");
});

test("weekly findings and prose outside #sellers-table contain no AX1 / Q Verdict seller name", () => {
  const weeklyDir = path.join(root, "public", "weekly");
  const entries = fs.readdirSync(weeklyDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(entries.length > 0, "Expected at least one weekly directory");

  for (const entry of entries) {
    const dataPath = path.join(weeklyDir, entry.name, "data.json");
    if (fs.existsSync(dataPath)) {
      const data = JSON.parse(fs.readFileSync(dataPath, "utf8"));
      assert.doesNotMatch(String(data.finding || ""), SELLER_NAME_RE, `${entry.name}/data.json finding must not contain seller name`);
    }

    const htmlPath = path.join(weeklyDir, entry.name, "index.html");
    if (fs.existsSync(htmlPath)) {
      const html = fs.readFileSync(htmlPath, "utf8");
      const withoutTable = html.replace(/<section class="data-section" id="sellers-table"[\s\S]*?<\/section>/, "");
      assert.doesNotMatch(withoutTable, SELLER_NAME_RE, `${entry.name}/index.html outside #sellers-table must not contain seller name`);
    }
  }
});

test("src/weekly.py finding and chart generators contain no AX1 / Q Verdict seller name", () => {
  const weeklyPy = fs.readFileSync(path.join(root, "src", "weekly.py"), "utf8");
  assert.doesNotMatch(weeklyPy, SELLER_NAME_RE, "src/weekly.py must not hardcode AX1 / Q Verdict");
  const findingFn = weeklyPy.match(/def build_finding_text\([\s\S]*?\r?\n\r?\ndef /);
  assert.ok(findingFn, "build_finding_text not found in src/weekly.py");
  assert.doesNotMatch(findingFn[0], /top_sellers|seller\["name"\]|seller\.get\("name"\)/, "build_finding_text must not insert seller names");
});
