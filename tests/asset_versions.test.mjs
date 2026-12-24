// x402.ratingplay.cc caches each .js and .css for 4 hours, so a new page must not be able to
// load an old copy of a file that changed: every browser reference to one carries ?live=N.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderStatement } from "../functions/report.js";
import { onRequest as lookupPage } from "../functions/lookup/[[path]].js";

const CHANGED = ["/app.js", "/monthly-text.js", "/styles.css", "/seller-report.css", "/live-report.js",
  "/seller-step.js", "/seller-step-progress.js", "/lookup/lookup.js", "/lookup-entry.js"];
// settlements.js takes only liveReport from live-report.js, which did not change.
const UNVERSIONED_OK = new Set(["/lookup/settlements.js > /live-report.js"]);
const read = path => readFileSync(new URL("../public" + path, import.meta.url), "utf8");
const REFS = /(?:<script[^>]*\ssrc|<link[^>]*\shref)="([^"]+\.(?:js|css)(?:\?[^"]*)?)"|^\s*(?:import|export|\}\s*from)\b[^;'"]*?["']([^"']+\.js(?:\?[^"']*)?)["']/gm;

test("changed browser assets are only loaded with one version each", async () => {
  const env = { ASSETS: { fetch: async () => new Response(read("/lookup/index.html")) } };
  const report = JSON.parse(readFileSync(new URL("../src/sample-report.json", import.meta.url), "utf8"));
  const reportPage = await (await renderStatement(env, new URL("http://localhost/report/sample/"), report, {}, true)).text();
  const notFound = await (await lookupPage({ env, params: { path: ["nope"] },
    request: new Request("http://localhost/lookup/nope/"), waitUntil() {} })).text();

  const queue = [["/index.html", read("/index.html")], ["/lookup/index.html", read("/lookup/index.html")],
    ["/report/sample/", reportPage], ["/lookup/nope/", notFound]];
  const seen = new Set(), versions = {};
  for (const [from, text] of queue) {
    for (const match of text.matchAll(REFS)) {
      const url = new URL(match[1] || match[2], "http://x" + from);
      if (url.host !== "x") continue;
      const path = url.pathname;
      if (CHANGED.includes(path) && !UNVERSIONED_OK.has(from + " > " + path)) {
        assert.match(url.search, /^\?live=\d+$/, `${from} loads ${path} without a version`);
        (versions[path] ||= new Set()).add(url.search);
      }
      if (path.endsWith(".js") && !seen.has(path)) {
        seen.add(path);
        queue.push([path, read(path)]);
      }
    }
  }
  for (const path of CHANGED) assert.equal(versions[path]?.size, 1, `${path}: ${[...(versions[path] || [])]}`);
});
