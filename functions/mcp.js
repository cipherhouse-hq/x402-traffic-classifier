// Hosted MCP server (streamable HTTP, stateless JSON responses) at /mcp.
// lookup_seller reads the same sample data as the free /lookup/<payTo>/ page.
// seller_report runs the existing /api/x402/seller-report route in-process, so
// price, payTo, verify and settle are exactly the paid route's.
import { isPreviewHost, PROD_HOST } from "./_middleware.js";
import { loadSellersJson, lookupSummary } from "./lookup/[[path]].js";
import { onRequest as sellerReportRoute } from "./api/x402/seller-report.js";
import { track } from "../src/report-metrics.mjs";
import { paymentsOpenAt } from "../src/payment-hosts.mjs";
import { X402_SELLER_REPORT_PATH, FREE_SCAN_PATH, FUNDING_NOTE, resourceUrl } from "../src/x402-seller-report.mjs";

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const LATEST_PROTOCOL = PROTOCOL_VERSIONS[0];
export const SERVER_INFO = { name: "cipherhouse-x402-classifier", title: "CipherHouse x402 payer classifier", version: "1.0.0" };
const MCP_SOURCE = { src: "mcp", kind: "bot" };
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

const INSTRUCTIONS =
  "Who pays a Base x402 seller: humans, agents, scripts or the operator's own tests. " +
  "lookup_seller is free and reads the 30-day sample (daily updates are paused). seller_report costs 1 USDC on Base (x402) " +
  "and needs a finished free scan of the address first: POST " + FREE_SCAN_PATH +
  "?address=<payTo>&to=<current Base block>&event=offer until it returns 200. Without one, a paid call is refused before any money moves.";

const FREE_INSTRUCTIONS =
  "Who pays a Base x402 seller: humans, agents, scripts or the operator's own tests. " +
  "lookup_seller is free and reads the 30-day sample (daily updates are paused).";

const addressInput = {
  type: "string",
  pattern: "^0x[a-fA-F0-9]{40}$",
  description: "Seller payTo address on Base: 0x followed by 40 hex characters.",
};

export const TOOLS = [
  {
    name: "lookup_seller",
    title: "Look up a Base x402 seller",
    description:
      "Free. Checks one Base x402 seller (payTo address) against CipherHouse's 30-day sample (daily updates paused) of x402 USDC " +
      "payments and returns how many payers and payments it saw, and what share of payers look human, agent, script, " +
      "operator test, or too few payments to tell. The sample covers about 1% of Base blocks and the list has at most " +
      "25 top sellers with 5 or more payers, so an address not in it may still have traffic; the lookup page can run " +
      "a full live scan.",
    inputSchema: {
      type: "object",
      properties: { address: addressInput },
      required: ["address"],
      additionalProperties: false,
    },
    annotations: { title: "Look up a Base x402 seller", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "seller_report",
    title: "Buy the seller report (1 USDC)",
    description:
      "Paid, 1 USDC on Base via x402. Returns the full seller report from a live scan of the last 30 days: payer mix " +
      "by class, daily payment counts and where payers' funds came from, plus a permanent report link. " + FUNDING_NOTE + " Run the free scan " +
      "first (POST " + FREE_SCAN_PATH + "?address=<payTo>&to=<current Base block>&event=offer, repeat while it returns 202). " +
      "An unpaid call returns the x402 payment requirements; sign them and retry with the payment in " +
      "params._meta[\"x402/payment\"] or the PAYMENT-SIGNATURE header. If no finished scan exists, nothing is charged.",
    inputSchema: {
      type: "object",
      properties: {
        address: addressInput,
        to: { type: "integer", minimum: 1, description: "Base block the free scan used. Defaults to the latest finished scan." },
      },
      required: ["address"],
      additionalProperties: false,
    },
    annotations: { title: "Buy the seller report (1 USDC)", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

// While paid reports are closed the paid tool is not offered; calling it still answers (closed, or a finished order).
const offeredTools = url => (paymentsOpenAt(url) ? TOOLS : TOOLS.filter(t => t.name !== "seller_report"));

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, PAYMENT-SIGNATURE, X-PAYMENT, X-Report-Recovery",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-Report-Recovery",
};

function httpJson(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS, ...extra },
  });
}

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } });

const toolError = (text, structuredContent) => ({ isError: true, content: [{ type: "text", text }], ...(structuredContent ? { structuredContent } : {}) });

function schedule(ctx, promise) {
  const p = Promise.resolve(promise).catch(() => {});
  if (typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  return p;
}

function publicOrigin(url) {
  return isPreviewHost(url) ? url.origin : "https://" + PROD_HOST;
}

function checkAddress(args) {
  const raw = typeof args?.address === "string" ? args.address.trim() : "";
  return ADDRESS_RE.test(raw) ? raw.toLowerCase() : null;
}

const badAddress = () => toolError("address must be a Base address: 0x followed by 40 hex characters.", {
  error: "invalid_address",
});

// ---- lookup_seller -------------------------------------------------------

function lookupText(s, links) {
  const dates = s.window.start_date && s.window.end_date ? `${s.window.start_date} to ${s.window.end_date} UTC` : "the last 30 days";
  if (!s.found) {
    return `${s.address} is not in our 30-day seller list (${dates}, ${s.window.coverage_pct ?? "about 1"}% of Base blocks). ` +
      `The list has at most 25 top sellers with 5 or more payers, so this address may still have traffic. ` +
      `The lookup page can run a full live scan: ${links.lookup_url}`;
  }
  const sh = s.payer_shares;
  return `${s.address} in the sample (${dates}): ${s.payers.toLocaleString("en-US")} payers, ` +
    `${s.payments.toLocaleString("en-US")} payments. Payer mix: human ${sh.human}, agent ${sh.agent}, script ${sh.script}, ` +
    `operator test ${sh.operator_test}, insufficient data ${sh.insufficient}. Method ${s.method_version}. ` +
    `Lookup page: ${links.lookup_url}`;
}

export async function lookupSeller(ctx, url, args) {
  const address = checkAddress(args);
  if (!address) return badAddress();
  const sellers = await loadSellersJson(ctx.env, url.origin, isPreviewHost(url));
  if (!sellers) return toolError("The sample data is unavailable right now. Retry in a minute.", { error: "data_unavailable" });
  schedule(ctx, track(ctx, "lookup", MCP_SOURCE));
  const origin = publicOrigin(url);
  const links = {
    lookup_url: `${origin}/lookup/${address}/?src=mcp`,
    ...(!paymentsOpenAt(url) ? {} : {
      paid_report_url: `${origin}/lookup/${address}/?src=mcp#sellerStep`,
      paid_report_x402: resourceUrl(url, address),
    }),
  };
  const summary = lookupSummary(sellers, address);
  const structuredContent = { ...summary, links,
    ...(!paymentsOpenAt(url) ? {} : { paid_report: { tool: "seller_report", price: "1 USDC on Base" } }) };
  return { content: [{ type: "text", text: lookupText(summary, links) }], structuredContent };
}

// ---- seller_report -------------------------------------------------------

// Payment from params._meta["x402/payment"] (object or base64 string) or the HTTP headers.
export function paymentHeaders(request, meta) {
  const headers = {};
  const fromMeta = meta?.["x402/payment"];
  if (fromMeta) {
    const obj = typeof fromMeta === "string" ? safeDecode(fromMeta) : fromMeta;
    const encoded = typeof fromMeta === "string" ? fromMeta : safeEncode(fromMeta);
    if (encoded) headers[obj?.x402Version === 1 ? "X-PAYMENT" : "PAYMENT-SIGNATURE"] = encoded;
  } else {
    const sig = request.headers.get("PAYMENT-SIGNATURE"), legacy = request.headers.get("X-PAYMENT");
    if (sig) headers["PAYMENT-SIGNATURE"] = sig;
    else if (legacy) headers["X-PAYMENT"] = legacy;
  }
  const recovery = meta?.["cipherhouse/recovery"] || request.headers.get("X-Report-Recovery");
  if (typeof recovery === "string" && recovery) headers["X-Report-Recovery"] = recovery;
  return headers;
}

function safeDecode(raw) { try { return JSON.parse(atob(raw)); } catch { return null; } }
function safeEncode(obj) {
  try { return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(obj)))); } catch { return null; }
}

function reportText(address, report, reportUrl) {
  const pc = report.payer_counts || {};
  const total = Object.values(pc).reduce((a, b) => a + Number(b || 0), 0) || 0;
  const pct = n => (total ? ((Number(n || 0) / total) * 100).toFixed(1) + "%" : "0.0%");
  const day = t => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "?");
  return `Seller report for ${address}, ${day(report.first)} to ${day(report.last)}: ${report.payers} payers, ` +
    `${report.payments} payments. Payer mix: human ${pct(pc.human)}, agent ${pct(pc.agent)}, script ${pct(pc.script)}, ` +
    `operator test ${pct(pc.operator_test)}, insufficient data ${pct(pc.insufficient_data)}. Report: ${reportUrl}`;
}

export async function sellerReport(ctx, url, args, meta) {
  const address = checkAddress(args);
  if (!address) return { result: badAddress() };
  if (args.to !== undefined && !(Number.isSafeInteger(args.to) && args.to > 0)) {
    return { result: toolError("to must be a positive Base block number.", { error: "invalid_block" }) };
  }
  const payment = paymentHeaders(ctx.request, meta);
  const target = new URL(X402_SELLER_REPORT_PATH, url.origin);
  target.searchParams.set("address", address);
  if (url.searchParams.get("src") === "internal") target.searchParams.set("src", "internal");
  if (args.to !== undefined) target.searchParams.set("to", String(args.to));
  const paying = Boolean(payment["PAYMENT-SIGNATURE"] || payment["X-PAYMENT"]);
  if (paying) schedule(ctx, track(ctx, "pay_started", MCP_SOURCE));
  else if (!payment["X-Report-Recovery"]) schedule(ctx, track(ctx, "report_view", MCP_SOURCE));

  const res = await sellerReportRoute({
    request: new Request(target, { method: "GET", headers: payment }),
    env: ctx.env,
    waitUntil: p => schedule(ctx, p),
  }, MCP_SOURCE);
  const body = await res.json().catch(() => ({}));
  const pass = {};
  for (const h of ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-PAYMENT-RESPONSE", "X-Report-Recovery"]) {
    const v = res.headers.get(h);
    if (v) pass[h] = v;
  }

  if (res.status === 402) {
    // x402 MCP transport: a tool error whose structuredContent is the v2 PaymentRequired object.
    const required = safeDecode(pass["PAYMENT-REQUIRED"]) || body;
    const text = JSON.stringify(required);
    return { result: { isError: true, content: [{ type: "text", text }], structuredContent: required }, headers: pass };
  }
  if (res.status === 200) {
    const settlement = safeDecode(pass["PAYMENT-RESPONSE"]);
    return {
      result: {
        content: [{ type: "text", text: reportText(address, body.report || {}, body.report_url) }],
        structuredContent: { address: body.address, report_url: body.report_url, report: body.report },
        ...(settlement ? { _meta: { "x402/payment-response": settlement } } : {}),
      },
      headers: pass,
    };
  }
  if (res.status === 202) {
    const key = pass["X-Report-Recovery"];
    return {
      result: {
        content: [{ type: "text", text: "Waiting for Base to confirm this payment. Call seller_report again with the same " +
          "address and params._meta[\"cipherhouse/recovery\"] set to the recovery key. Do not pay again." }],
        structuredContent: { status: "confirming", recovery: key || null, retry: body.retry || null },
      },
      headers: pass,
    };
  }
  if (body.error === "payments_closed") return { result: toolError(body.message, body) };
  if (body.error === "report_not_ready") {
    return { result: toolError(body.message || "No finished scan for this address. No payment was taken.", body), headers: pass };
  }
  const key = pass["X-Report-Recovery"];
  const message = {
    payment_unavailable: "Payments are not accepted on this host. Use https://" + PROD_HOST + "/mcp.",
    settlement_unconfirmed: "Settlement was not confirmed yet. Retry with the recovery key; do not pay again.",
    confirmation_unavailable: "Base confirmations could not be checked. Retry with the recovery key; do not pay again.",
    invalid_recovery_key: "The recovery key is not valid.",
  }[body.error] || "The seller report is unavailable right now.";
  return { result: toolError(message, { ...body, ...(key ? { recovery: key } : {}) }), headers: pass };
}

// ---- JSON-RPC dispatch ---------------------------------------------------

export async function handleMessage(ctx, url, msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { body: rpcError(msg?.id, -32600, "Invalid Request") };
  }
  const isNotification = !("id" in msg);
  const { id, method } = msg;
  const params = msg.params ?? {};
  if (typeof params !== "object" || Array.isArray(params)) return { body: rpcError(id, -32602, "Invalid params") };

  if (isNotification) return { body: null };

  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL;
      return { body: rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: paymentsOpenAt(url) ? INSTRUCTIONS : FREE_INSTRUCTIONS,
      }) };
    }
    case "ping":
      return { body: rpcResult(id, {}) };
    case "tools/list":
      return { body: rpcResult(id, { tools: offeredTools(url) }) };
    case "tools/call": {
      const name = params.name;
      const args = params.arguments ?? {};
      if (typeof name !== "string" || typeof args !== "object" || Array.isArray(args)) {
        return { body: rpcError(id, -32602, "Invalid params: tools/call needs a tool name and an arguments object") };
      }
      if (name === "lookup_seller") return { body: rpcResult(id, await lookupSeller(ctx, url, args)) };
      if (name === "seller_report") {
        const { result, headers } = await sellerReport(ctx, url, args, params._meta);
        return { body: rpcResult(id, result), headers };
      }
      return { body: rpcError(id, -32602, "Unknown tool: " + String(name).slice(0, 64)) };
    }
    default:
      return { body: rpcError(id, -32601, "Method not found: " + method.slice(0, 64)) };
  }
}

export async function onRequest(ctx) {
  const { request } = ctx;
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") {
    return httpJson(rpcError(null, -32000, "Method not allowed. POST JSON-RPC messages to this URL."), 405, { Allow: "POST, OPTIONS" });
  }
  const text = await request.text();
  if (text.length > 65536) return httpJson(rpcError(null, -32600, "Request too large"), 413);
  let msg;
  try { msg = JSON.parse(text); } catch { return httpJson(rpcError(null, -32700, "Parse error"), 400); }
  if (Array.isArray(msg)) return httpJson(rpcError(null, -32600, "Batch requests are not supported"), 400);

  const { body, headers } = await handleMessage(ctx, url, msg);
  if (body === null) return new Response(null, { status: 202, headers: CORS });
  return httpJson(body, 200, headers || {});
}
