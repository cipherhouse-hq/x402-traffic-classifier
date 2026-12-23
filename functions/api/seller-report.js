import { isProdHost } from "../_middleware.js";
import { reportStore } from "../../src/stores.mjs";
import { scanRpc } from "../../src/scan-rpc.mjs";
import { paymentsOpenAt } from "../../src/payment-hosts.mjs";
import { readPayment, resumeOrder, sellReport } from "../../src/report-sale.mjs";
import { findReport, saveReport } from "../../src/report-store.mjs";
import { advance } from "../../src/report-scan.mjs";
import { DEFAULT_LOOKBACK_BLOCKS } from "../../public/lookup/settlements.js";
import { offer } from "../../src/report-offer.mjs";
import { closedBody, terms } from "../../src/report-payment.mjs";
import { settlementHeader, v2Challenge } from "../../src/x402-seller-report.mjs";
import { track } from "../../src/report-metrics.mjs";

const closedReply = () => Response.json(closedBody(), { status: 503, headers: { "Cache-Control": "no-store" } });

// Directories probe this older address with GET. The middleware turns the 404 into its JSON answer.
export function onRequestGet({ request }) {
  return paymentsOpenAt(request.url) ? new Response("", { status: 404 }) : closedReply();
}

export async function onRequestPost(ctx) {
  try {
    return await handle(ctx);
  } catch (error) {
    console.error("Seller report failed:", error?.message);
    return new Response("", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

async function handle(ctx) {
  const { env } = ctx, url = new URL(ctx.request.url);
  const address = url.searchParams.get("address");
  const event = url.searchParams.get("event");
  const signature = ctx.request.headers.get("PAYMENT-SIGNATURE");
  const headers = {"Cache-Control":"no-store", "Content-Type":"text/html; charset=utf-8"};
  const reply = (body, status = 200) => new Response(body, {headers, status});
  const refusal = (body, status) => { headers["Content-Type"] = "application/json"; return reply(JSON.stringify(body), status); };
  const open = paymentsOpenAt(url);
  if (!open) {
    // An empty offer: no scan is run for a report that cannot be bought, and the page shows no pay step.
    // verify=1 runs the scan alone, to check reports can be made before sales reopen. It takes no payment.
    const verify = event === "offer" && url.searchParams.get("verify") === "1";
    if ((event === "offer" && !verify) || event === "view") return reply("");
    // Only a payment already made goes on.
    if (!isProdHost(url) || !(verify || (event === "start" && signature) || event === "status")) return closedReply();
  }
  if (!open && !/^0x[a-f0-9]{40}$/.test(address)) return closedReply();
  if (!/^0x[a-f0-9]{40}$/.test(address) || !["offer", "view", "start", "status"].includes(event)) return reply("", 404);
  const store = reportStore(env);
  if (!env?.REPORT_CLAIMS || !store) return open ? reply("",503) : closedReply();
  if (ctx.request.body && !(await ctx.request.body.getReader().read()).done) return reply("",422);
  if (event === "view") {
    ctx.waitUntil(track(ctx, "report_view"));
    return reply("");
  }
  // Without a block the report ends at the current one. The answer names it for the next calls.
  let to = Number(url.searchParams.get("to"));
  if (event === "offer" && !url.searchParams.has("to")) to = Number(await scanRpc(env).single("eth_blockNumber", []));
  if (!Number.isSafeInteger(to) || to < DEFAULT_LOOKBACK_BLOCKS-1) return reply("",422);
  headers["X-Scan-To"] = String(to);

  if (event === "offer") {
    const ready = await findReport(store, address, to);
    if (ready) return reply(offer(ready.report));
    let step;
    try {
      step = await advance(store,address,to,url.searchParams.get("cursor"),scanRpc(env));
    } catch (error) {
      headers["X-Scan-Error"] = error.code || "INCOMPLETE";
      // Below 500 so the page does not send a refused scan again.
      return reply("",error.code === "REFUSED" ? 429 : 503);
    }
    if (step?.cursor) {
      for (const [name, value] of Object.entries({ Done: step.done, Total: step.total, Phase: step.phase,
        "Phase-Done": step.phaseDone, "Phase-Total": step.phaseTotal, Payers: step.payers }))
        if (value !== undefined) headers["X-Scan-" + name] = String(value);
      return reply(step.cursor,202);
    }
    if (step?.reason) {
      ctx.waitUntil(track(ctx, "not_eligible_" + step.reason));
      // The page cannot tell this 409 from the others, so it carries the reason.
      return refusal({reason:step.reason, batch_settlement_payouts:step.batch_settlement_payouts}, 409);
    }
    if (!step?.report) return reply("",409);
    // Stored first, then offered.
    await saveReport(store, step.report, step.recent);
    return reply(offer(step.report));
  }

  const resource = {url:url.origin+url.pathname+"?address="+address+"&to="+to+"&event=start",
    description:"CipherHouse seller report",mimeType:"text/html"};
  if (event === "status") {
    const token = ctx.request.headers.get("X-Report-Recovery");
    if (!/^[0-9a-f]{64}$/.test(token)) return open ? reply("", 400) : closedReply();
    const sale = await resumeOrder(ctx, { token, address });
    if (sale?.state === "paid") return reply(offer(sale.report, "paid", "/report?address=" + address + "&amp;token=" + token));
    return open ? reply("", sale ? 202 : 404) : closedReply();
  }
  if (!signature) {
    const ready = await findReport(store, address, to);
    if (!ready) return reply("",409);
    if (!ctx.request.headers.has("X-PAYMENT") && !url.searchParams.has("txHash")) ctx.waitUntil(track(ctx,"pay_started"));
    const { x402Version, accepts } = v2Challenge(resource.url, undefined, ready.id);
    const challenge = { x402Version, resource, accepts };
    headers["PAYMENT-REQUIRED"] = btoa(JSON.stringify(challenge));
    return refusal(challenge,402);
  }
  const payment = await readPayment(signature, 2, resource);
  const sale = payment ? await sellReport(ctx, { payment, address, to, store, open }) : { state: "refused" };
  if (sale.state === "paid") {
    headers["PAYMENT-RESPONSE"] = settlementHeader(sale, terms.network);
    return reply(offer(sale.report,"paid","/report?address="+address+"&amp;token="+sale.token));
  }
  if (sale.state === "closed" || (!open && sale.state === "refused")) return closedReply();
  // Nothing was charged. Every other answer asks the page to send the same payment again.
  if (["refused", "invalid", "not_ready"].includes(sale.state)) return refusal({ charged: false }, 402);
  return reply("", sale.state === "conflict" ? 409 : 202);
}
