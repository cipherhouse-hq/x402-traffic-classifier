import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

// Dated method log under Methodology on / and /sellers/: newest first, the date in a bold label with
// non-breaking spaces, then the sentence (wording unchanged from the earlier single paragraph).
const EXPECTED = [
  ["18&nbsp;Dec&nbsp;2026", "Settlements under the upto scheme (Permit2 upto proxy) are now counted; x402 v2 exact-Permit2 payments are still not counted."],
  ["17&nbsp;Dec&nbsp;2026", "Groups of 20 or more wallets that share one funder and pay one seller the same amount on a fixed schedule now count as script, not agent."],
  ["Correction · 6&nbsp;Dec&nbsp;2026", "All timing signals and 30-day windows now use block-header timestamps (recomputed after Base's 5 Nov 2026 move to 200 ms blocks)."],
  ["Method v2 · Dec&nbsp;2026", "Adds operator-test bucket and dependent-call signal (earlier published figures used v1)."],
];

test("overview (/) and /sellers/ render the dated method log, newest first", () => {
  for (const rel of [["public", "index.html"], ["public", "sellers", "index.html"]]) {
    const html = fs.readFileSync(path.join(root, ...rel), "utf8");
    const list = html.match(/<ol class="method-log"[^>]*>([\s\S]*?)<\/ol>/);
    assert.ok(list, `method-log missing from ${rel.join("/")}`);
    const items = [...list[1].matchAll(/<li><strong class="method-log-date">([^<]*)<\/strong>([^<]*)<\/li>/g)]
      .map(m => [m[1], m[2]]);
    assert.deepEqual(items, EXPECTED);
    // The old single-paragraph log is gone.
    assert.doesNotMatch(html, /<p class="section-sub">Method v2, Dec 2026:/);
  }
});

test("method log and phone header spacing styles", () => {
  const css = fs.readFileSync(path.join(root, "public", "styles.css"), "utf8");
  assert.match(css, /\.method-log li \+ li \{\s*margin-top: 7px;/);
  assert.match(css, /\.method-log-date \{\s*display: block;\s*font-weight: 600;\s*color: var\(--ink\);/);
  const phone = css.match(/@media \(max-width: 640px\) \{\s*\.container \{\s*padding: 0 14px;[\s\S]{0,700}/);
  assert.ok(phone, "phone header block missing");
  assert.match(phone[0], /\.site-header \+ main\.home-main \{\s*padding-top: 16px;/);
  assert.match(fs.readFileSync(path.join(root, "public", "index.html"), "utf8"), /<main class="container home-main">/);
  assert.match(phone[0], /\.topbar \{[^}]*padding-bottom: 8px;/);
});
