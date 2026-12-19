import { reportStore } from "../../../src/stores.mjs";
import { scanRpc } from "../../../src/scan-rpc.mjs";
import { isProdHost } from "../../_middleware.js";
import { decodePayment, decodePaymentV1, openOrder, finishOrder } from "../../../src/report-settlement.mjs";
import { closedBody, digest, sales, terms } from "../../../src/report-payment.mjs";
import { scanKey } from "../../../src/report-scan.mjs";
import { validReport } from "../../../src/report-offer.mjs";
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

export const CONFIRM_ATTEMPTS = 10;
export const CONFIRM_DELAY_MS = 1500;

function paid(url, address, report, claim, network) {
  const header = settlementHeader(claim, network);
  return json({
    address,
    report_url: url.origin + "/report?address=" + address + "&token=" + claim.token,
    report,
  }, 200, { "X-PAYMENT-RESPONSE": header, "PAYMENT-RESPONSE": header });
}

export async function onRequest(ctx) {
  const { request, env } = ctx;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { Allow: "GET, OPTIONS" });

  const url = new URL(request.url);
  const address = String(url.searchParams.get("address") || "").trim().toLowerCase();
  const validAddress = /^0x[a-f0-9]{40}$/.test(address);
  const signature = request.headers.get("PAYMENT-SIGNATURE");
  const legacy = request.headers.get("X-PAYMENT");
  const recoveryKey = request.headers.get("X-Report-Recovery");

  // Closed: no price challenge and no facilitator call. Only a recovery key for an existing order goes on.
  if (sales.closed && (signature || legacy || !recoveryKey)) return json(closedBody(), 503);

  // Unpaid probes always get the challenge, so directories can index the route.
  if (!signature && !legacy && !recoveryKey) return paymentRequired(url, validAddress ? address : null);
  if (!validAddress) return json({ error: "invalid_address", message: "address must be 0x followed by 40 hex characters" }, 400);

  const db = env?.REPORT_CLAIMS, store = reportStore(env);
  // Payments are only accepted where the production claim store exists.
  if (!isProdHost(url) || !db || !store) return json({ error: "payment_unavailable" }, 503);

  // The report must already exist before any money moves.
  const to = Number(url.searchParams.get("to") || await store.get("latest:" + address));
  const report = Number.isSafeInteger(to) && to > 0 ? await store.get(scanKey(address, to), "json") : null;
  if (!validReport(report, address) || report.to !== to) {
    // Name the exact free call, with a concrete block, before any money moves.
    const block = Number.isSafeInteger(to) && to > 0 ? to : await currentBlock(env);
    return json({
      error: "report_not_ready",
      charged: false,
      message: "No finished scan for this address. No payment was taken. " + SCAN_NOTE,
      scan: scanSteps(url.origin, address, block),
      lookup: url.origin + "/lookup/" + address + "/",
    }, 409);
  }
  const reportId = scanKey(address, to);
  const resource = resourceUrl(url, address);
  const retry = resource + "&to=" + to;

  let key = recoveryKey;
  let network = terms.network;
  if (signature || legacy) {
    const payment = signature
      ? decodePayment(signature, { url: resource, description: DESCRIPTION, mimeType: "application/json" })
      : decodePaymentV1(legacy);
    if (!payment) return paymentRequired(url, address, "Invalid or expired payment");
    const v1 = payment.x402Version === 1;
    if (v1) network = "base";
    key = crypto.randomUUID();
    try {
      const opened = await openOrder(db, reportId, report, payment, await digest(key),
        v1 ? v1Requirements(resource) : terms);
      if (!opened) return paymentRequired(url, address, "Payment rejected by facilitator");
    } catch {
      // Reserved, but settlement was not confirmed. The recovery key resumes it.
      return json({ error: "settlement_unconfirmed", retry }, 503, { "X-Report-Recovery": key });
    }
  } else {
    if (!/^[0-9a-f-]{36}$/.test(key)) return json({ error: "invalid_recovery_key" }, 400);
    const order = await db.prepare("SELECT 1 FROM report_orders WHERE recovery=? AND report_id=?")
      .bind(await digest(key), reportId).first();
    if (!order) return sales.closed ? json(closedBody(), 503) : paymentRequired(url, address);
  }

  const recovery = await digest(key);
  const attempts = signature || legacy ? CONFIRM_ATTEMPTS : 1;
  try {
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, CONFIRM_DELAY_MS));
      const claim = await finishOrder(db, reportId, recovery, request.headers.get("X-Report-Authorization"));
      if (claim) return paid(url, address, report, claim, network);
    }
  } catch {
    return json({ error: "confirmation_unavailable", retry }, 503, { "X-Report-Recovery": key });
  }
  return json({
    status: "confirming",
    message: "Payment settled; waiting for Base confirmations. Retry with the X-Report-Recovery header.",
    retry,
  }, 202, { "X-Report-Recovery": key });
}
