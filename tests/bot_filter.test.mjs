import test from "node:test";
import assert from "node:assert/strict";
import { classifyTraffic } from "../functions/_middleware.js";

test("classifyTraffic counts only real browsers with Sec-Fetch-* and Accept-Language as human", () => {
  const bots = [
    new Request("https://example.com/", { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Microsoft Windows 10.0.22631; en-US) PowerShell/7.4.5" } }),
    new Request("https://example.com/", { headers: { "User-Agent": "curl/8.4.0" } }),
    new Request("https://example.com/", { headers: { "User-Agent": "python-urllib/3.12" } }),
    new Request("https://example.com/", { headers: { "User-Agent": "Go-http-client/2.0" } }),
    new Request("https://example.com/", { headers: { "User-Agent": "node-fetch" } }),
    new Request("https://example.com/", { headers: {} }),
    new Request("https://example.com/", {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "en-US"
      }
    }),
    new Request("https://example.com/", {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
        "Sec-Fetch-Mode": "navigate"
      }
    }),
    new Request("https://example.com/", {
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0 Safari/537.36",
        "Accept-Language": "en-US",
        "Sec-Fetch-Mode": "navigate"
      }
    })
  ];
  for (const r of bots) {
    assert.equal(classifyTraffic(r).isBot, true);
  }

  const cfBot = {
    headers: new Headers({
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document"
    }),
    cf: { botManagement: { score: 10 } }
  };
  assert.equal(classifyTraffic(cfBot).isBot, true);

  const human = new Request("https://example.com/", {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document"
    }
  });
  assert.equal(classifyTraffic(human).isBot, false);
});
