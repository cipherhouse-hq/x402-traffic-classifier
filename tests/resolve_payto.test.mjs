import test from "node:test";
import assert from "node:assert/strict";
import { parseEndpointUrl, isPublicIp, resolvePayTo } from "../src/resolve-payto.mjs";
import { onRequestPost } from "../functions/api/resolve-payto.js";

const PAY_TO = "0x2588c78ddb0015f033fba8485beeae8e9a05db63";
const terms = { x402Version: 1, accepts: [{ scheme: "exact", network: "base", payTo: PAY_TO.toUpperCase().replace("0X", "0x") }] };

function fakeFetch(endpoint, ip = "93.184.216.34") {
  const calls = [];
  const impl = async (url, init) => {
    if (url.startsWith("https://cloudflare-dns.com/")) {
      return Response.json({ Answer: url.endsWith("type=A") ? [{ type: 1, data: ip }] : [] });
    }
    calls.push([url, init]);
    return endpoint();
  };
  return { impl, calls };
}

test("only public https URLs are accepted", () => {
  for (const bad of ["http://api.example.com/x", "https://localhost/x", "https://printer.local/", "https://intranet/",
    "https://127.0.0.1/", "https://0x7f000001/", "https://2130706433/", "https://[::1]/", "https://a.example.com:8443/",
    "https://user:pw@example.com/", "file:///etc/passwd", "not a url"]) {
    assert.throws(() => parseEndpointUrl(bad), /public internet/, bad);
  }
  assert.equal(parseEndpointUrl("https://api.example.com/paid#x").href, "https://api.example.com/paid");
});

test("private and reserved addresses are refused", () => {
  for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "::1", "::ffff:127.0.0.1", "fd00::1", "fe80::1", "64:ff9b::a00:1", "2002:a00:1::"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPublicIp(ip), true, ip);
});

test("a host that resolves to a private address is never fetched", async () => {
  const { impl, calls } = fakeFetch(() => Response.json(terms, { status: 402 }), "169.254.169.254");
  await assert.rejects(resolvePayTo("https://evil.example.com/", { fetchImpl: impl }), /public internet/);
  assert.equal(calls.length, 0);
});

test("v1 body and v2 header both give the Base payTo, with a plain GET", async () => {
  const v2 = btoa(JSON.stringify({ x402Version: 2, accepts: [{ network: "solana:x", payTo: "abc" },
    { scheme: "exact", network: "eip155:8453", payTo: PAY_TO }] }));
  for (const endpoint of [() => Response.json(terms, { status: 402 }),
    () => new Response("", { status: 402, headers: { "PAYMENT-REQUIRED": v2 } })]) {
    const { impl, calls } = fakeFetch(endpoint);
    assert.equal((await resolvePayTo("https://api.example.com/paid", { fetchImpl: impl })).payTo, PAY_TO);
    assert.equal(calls[0][1].method, "GET");
    assert.equal(calls[0][1].redirect, "manual");
    assert.deepEqual(Object.keys(calls[0][1].headers), ["Accept"]);
  }
});

test("redirects, non-402, other networks and oversized bodies are refused", async () => {
  const cases = [
    [() => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/" } }), /redirects/],
    [() => new Response("ok"), /answered 200/],
    [() => Response.json({ accepts: [{ network: "base-sepolia", payTo: PAY_TO }] }, { status: 402 }), /Base mainnet/],
    [() => new Response(JSON.stringify(terms) + " ".repeat(70000), { status: 402 }), /without x402/],
  ];
  for (const [endpoint, message] of cases) {
    await assert.rejects(resolvePayTo("https://api.example.com/", { fetchImpl: fakeFetch(endpoint).impl }), message);
  }
});

test("the API refuses other origins and non-JSON posts", async () => {
  const post = (headers, body = "{}") => onRequestPost({ request: new Request("https://site.example/api/resolve-payto",
    { method: "POST", headers, body }) });
  assert.equal((await post({ "content-type": "text/plain" })).status, 403);
  assert.equal((await post({ "content-type": "application/json", origin: "https://other.example" })).status, 403);
  assert.equal((await post({ "content-type": "application/json" }, '{"url":"http://x.example.com"}')).status, 400);
});
