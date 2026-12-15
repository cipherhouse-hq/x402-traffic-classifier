import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  renderRobots,
  renderSitemap,
  sellerPathsFromPayload,
  weeklyPathsFromHtml,
} from "../src/sitemap.mjs";

test("robots points to the sitemap on the custom domain", () => {
  const body = renderRobots("x402.ratingplay.cc");
  assert.match(body, /^Sitemap: https:\/\/x402\.ratingplay\.cc\/sitemap\.xml$/m);
  assert.doesNotMatch(body, /Disallow: \//);
});

test("robots disallows everything on pages.dev hosts", () => {
  for (const host of ["cipherhouse-x402-classifier.pages.dev", "abc123.cipherhouse-x402-classifier.pages.dev"]) {
    assert.equal(renderRobots(host), "User-agent: *\nDisallow: /\n");
  }
});

test("weekly issues come from the weekly index links", () => {
  const html = readFileSync(new URL("../public/weekly/index.html", import.meta.url), "utf8");
  const paths = weeklyPathsFromHtml(html);
  assert.ok(paths.length > 0);
  for (const p of paths) assert.match(p, /^\/weekly\/\d{4}-\d{2}\/$/);
});

test("seller paths come from sellers.json and skip bad addresses", () => {
  const paths = sellerPathsFromPayload({ sellers: [{ pay_to: "0xAB".padEnd(42, "c") }, { pay_to: "nope" }] });
  assert.deepEqual(paths, [`/seller/0xab${"c".repeat(38)}/`]);
});

test("sitemap is a urlset with unique absolute locs", () => {
  const xml = renderSitemap(["/", "/", "/lookup/"]);
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.equal((xml.match(/<loc>/g) || []).length, 2);
  assert.match(xml, /<loc>https:\/\/x402\.ratingplay\.cc\/lookup\/<\/loc>/);
});
