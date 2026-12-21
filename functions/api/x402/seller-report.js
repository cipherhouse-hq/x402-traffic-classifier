import { reportStore } from "../../../src/stores.mjs";
import { scanRpc } from "../../../src/scan-rpc.mjs";
import { isProdHost } from "../../_middleware.js";
import { paymentsOpenAt } from "../../../src/payment-hosts.mjs";
import { readPayment, resumeOrder, sellReport } from "../../../src/report-sale.mjs";
import { findReport } from "../../../src/report-store.mjs";
import { closedBody, terms } from "../../../src/report-payment.mjs";
import {
  DESCRIPTION, SCAN_NOTE, paymentRequired, resourceUrl, scanSteps, settlementHeader, v1Requirements,
} from "../../../src/x402-seller-report.mjs";

async function currentBlock(env) {
  try { return Number(await scanRpc(env).single("eth_blockNumber", [])); } catch { return null; }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "X-PAYMENT, PAYMENT-SIGNATURE, X-Report-Recovery, X-Report-Authorization",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE, X-Report-Recovery",
};

function json(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS, ...extra },
  });
}

// `as` is how a sale is counted when another route calls this one (see src/report-metrics.mjs).
export async function onRequest(ctx, as) {
  const { request, env } = ctx;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { Allow: "GET, OPTIONS" });

  const url = new URL(request.url);
  const address = String(url.searchParams.get("address") || "").trim().toLowerCase();
  const validAddress = /^0x[a-f0-9]{40}$/.test(address);
  // HEAD never takes a payment: nobody can receive a report from it.
  const header = name => request.method === "HEAD" ? null : request.headers.get(name);
  const signature = header("PAYMENT-SIGNATURE"), legacy = header("X-PAYMENT"), recoveryKey = header("X-Report-Recovery");
  const open = paymentsOpenAt(url);

  // Closed: no price challenge and no facilitator call. Only a payment already made goes on.
  if (!open && ((!signature && !legacy && !recoveryKey) || !isProdHost(url))) return json(closedBody(), 503);
  // Probes without a seller always get the challenge, so directories can index the route.
  if (!signature && !legacy && !recoveryKey && !validAddress) return paymentRequired(url, null);
  if (!validAddress && !open) return json(closedBody(), 503);
  if (!validAddress) return json({ error: "invalid_address", message: "address must be 0x followed by 40 hex characters" }, 400);

  const store = reportStore(env);
  if (!env?.REPORT_CLAIMS || !store) return open ? json({ error: "payment_unavailable" }, 503) : json(closedBody(), 503);

  const to = url.searchParams.get("to");
  const resource = { url: resourceUrl(url, address), description: DESCRIPTION, mimeType: "application/json" };
  const retry = resource.url + (to ? "&to=" + to : "");
  const notReady = async () => {
    // Name the exact free call, with a concrete block, before any money moves.
    const block = /^[1-9]\d{0,15}$/.test(to || "") ? Number(to) : await currentBlock(env);
    return json({
      error: "report_not_ready",
      charged: false,
      message: "No finished scan for this address. No payment was taken. " + SCAN_NOTE,
      scan: scanSteps(url.origin, address, block),
      lookup: url.origin + "/lookup/" + address + "/",
    }, 409);
  };
  // The price is only shown for a finished, stored report.
  const offer = async error => {
    const ready = await findReport(store, address, to);
    return ready ? paymentRequired(url, address, error, ready.id) : notReady();
  };

  let key = null, network = terms.network;
  try {
    let sale;
    if (signature || legacy) {
      const payment = await readPayment(signature || legacy, signature ? 2 : 1, resource);
      if (!payment) return open ? await offer("Invalid or expired payment") : json(closedBody(), 503);
      if (payment.version === 1) network = "base";
      key = payment.token;
      sale = await sellReport(ctx, { payment, address, to, store, open, as,
        requirements: payment.version === 1 ? v1Requirements(resource.url) : terms });
    } else if (recoveryKey) {
      if (!/^[0-9a-f]{64}$/.test(recoveryKey)) return open ? json({ error: "invalid_recovery_key" }, 400) : json(closedBody(), 503);
      key = recoveryKey;
      sale = await resumeOrder(ctx, { token: key, address, as });
      if (!sale) return open ? await offer() : json(closedBody(), 503);
    } else {
      return await offer();
    }
    if (sale.state === "paid") {
      const settlement = settlementHeader(sale, network);
      return json({
        address,
        report_url: url.origin + "/report?address=" + address + "&token=" + sale.token,
        report: sale.report,
      }, 200, { "X-PAYMENT-RESPONSE": settlement, "PAYMENT-RESPONSE": settlement });
    }
    if (sale.state === "closed") return json(closedBody(), 503);
    if (sale.state === "not_ready") return await notReady();
    if (sale.state === "conflict") return json({ error: "payment_already_used" }, 409);
    if (sale.state === "invalid") return await offer("Invalid or expired payment");
    if (sale.state === "refused") return open ? await offer("Payment rejected by facilitator") : json(closedBody(), 503);
    if (sale.state === "confirming") return json({
      status: "confirming",
      message: "Waiting for Base to confirm this payment. Do not pay again. Retry with the X-Report-Recovery header.",
      retry,
    }, 202, { "X-Report-Recovery": key });
    // It may have been charged, so the same payment has to come again.
    return json({ error: "settlement_unconfirmed", message: "Retry with the same signed payment. Do not sign again.", retry }, 503, { "X-Report-Recovery": key });
  } catch (error) {
    console.error("Seller report failed:", error?.message);
    return key ? json({ error: "confirmation_unavailable", retry }, 503, { "X-Report-Recovery": key })
      : json({ error: "payment_unavailable" }, 503);
  }
}
