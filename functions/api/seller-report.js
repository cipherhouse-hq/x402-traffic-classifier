import { isProdHost } from "../_middleware.js";
import { reportStore } from "../../src/stores.mjs";
import { scanRpc } from "../../src/scan-rpc.mjs";
import { decodePayment, openOrder, finishOrder } from "../../src/report-settlement.mjs";
import { advance, scanKey } from "../../src/report-scan.mjs";
import { DEFAULT_LOOKBACK_BLOCKS } from "../../public/lookup/settlements.js";
import { validReport, offer, preview } from "../../src/report-offer.mjs";
import { closedBody, digest, sales, simulate, terms, previewToken } from "../../src/report-payment.mjs";
import { track } from "../../src/report-metrics.mjs";

const closedReply = () => Response.json(closedBody(), { status: 503, headers: { "Cache-Control": "no-store" } });

// Directories probe this older address with GET. The middleware turns the 404 into its JSON answer.
export function onRequestGet() {
  return sales.closed ? closedReply() : new Response("", { status: 404 });
}

export async function onRequestPost(ctx) {
  const url = new URL(ctx.request.url);
  const address = url.searchParams.get("address");
  const event = url.searchParams.get("event");
  const headers = {"Cache-Control":"no-store", "Content-Type":"text/html; charset=utf-8"};
  const reply = (body, status = 200) => new Response(body, {headers, status});
  // Closed: anything but the page's own offer, view and status calls gets the closed answer, address or not.
  if (sales.closed && !["offer", "view", "status"].includes(event)) return closedReply();
  const db = ctx.env.REPORT_CLAIMS;
  const live = isProdHost(url) && !!db;
  const mock = preview(url) && !db;
  if ((!mock && !live) || !/^0x[a-f0-9]{40}$/.test(address)) return reply("", 404);
  if (sales.closed) {
    // An empty offer: no scan is run for a report that cannot be bought, and the page shows no pay step.
    if (event === "offer") return reply("");
  }
  const store = reportStore(ctx.env);
  if (!store) return reply("",503);
  if (ctx.request.body && !(await ctx.request.body.getReader().read()).done) return reply("",422);
  const to = Number(url.searchParams.get("to"));
  if (!Number.isSafeInteger(to) || to < DEFAULT_LOOKBACK_BLOCKS-1) return reply("",422);
  let report = await store.get(scanKey(address,to),"json");
  if (!report && event === "offer") {
    try {
      const step = await advance(store,address,to,url.searchParams.get("cursor"),scanRpc(ctx.env));
      if (step?.cursor) {
        if (Number.isSafeInteger(step.done) && Number.isSafeInteger(step.total) && step.total > 0) {
          headers["X-Scan-Done"] = String(step.done);
          headers["X-Scan-Total"] = String(step.total);
        }
        if (step.phase) headers["X-Scan-Phase"] = String(step.phase);
        if (Number.isSafeInteger(step.phaseDone) && Number.isSafeInteger(step.phaseTotal) && step.phaseTotal > 0) {
          headers["X-Scan-Phase-Done"] = String(step.phaseDone);
          headers["X-Scan-Phase-Total"] = String(step.phaseTotal);
        }
        if (Number.isSafeInteger(step.payers) && step.payers > 0) {
          headers["X-Scan-Payers"] = String(step.payers);
        }
        return reply(step.cursor,202);
      }
      if (step?.reason === "over_payers") {
        ctx.waitUntil(track(ctx, "not_eligible_over_payers"));
        // The page cannot tell this 409 from the others, so it carries the reason.
        headers["Content-Type"] = "application/json";
        return reply(JSON.stringify({reason:"over_payers"}), 409);
      }
      report = step?.report;
      if (live && report && step.recent)
        ctx.waitUntil(store.put("latest:"+address,String(to),{expirationTtl:21600}));
    } catch (error) {
      headers["X-Scan-Error"] = error.code || "INCOMPLETE";
      return reply("",503);
    }
  }
  if (!validReport(report,address) || report.to !== to) return reply("",409);
  if (event === "offer") {
    return reply(offer(report,"default","",mock));
  }
  if (event === "view") {
    ctx.waitUntil(track(ctx, "report_view"));
    return reply("");
  }
  if (live) {
    if (event !== "start" && event !== "status") return reply("",404);
    const resource = {url:url.origin+url.pathname+"?address="+address+"&to="+to+"&event=start",
      description:"CipherHouse seller report",mimeType:"text/html"};
    const challenge = {x402Version:2,resource,accepts:[terms]};
    const request = ctx.request.headers;
    const signature = request.get("PAYMENT-SIGNATURE");
    const challengeResponse = () => {
      headers["PAYMENT-REQUIRED"] = btoa(JSON.stringify(challenge));
      headers["Content-Type"] = "application/json";
      return reply(JSON.stringify(challenge),402);
    };
    const key = request.get("X-Report-Recovery") || crypto.randomUUID();
    if (!/^[0-9a-f-]{36}$/.test(key)) return reply("",400);
    const recovery = await digest(key);
    const reportId = scanKey(address,to);
    if (event==="start" && !signature) {
      if (!request.has("X-PAYMENT") && !url.searchParams.has("txHash")) ctx.waitUntil(track(ctx,"pay_started"));
      return challengeResponse();
    }
    headers["X-Report-Recovery"] = key;
    try {
      if (event==="start") {
        const payment = decodePayment(signature,resource);
        if (!payment || !await openOrder(db,reportId,report,payment,recovery)) return challengeResponse();
      } else if (!request.has("X-Report-Recovery") || signature) return reply("",400);
      for (let i=0;i<(event==="start"?4:1);i++) {
        if (i) await new Promise(resolve=>setTimeout(resolve,1200));
        const claim = await finishOrder(db,reportId,recovery,request.get("X-Report-Authorization"));
        if (!claim) continue;
        if (claim.fresh) ctx.waitUntil(track(ctx,"paid"));
        headers["PAYMENT-RESPONSE"] = btoa(JSON.stringify({success:true,transaction:claim.tx,
          network:terms.network,payer:claim.payer}));
        return reply(offer(report,"paid","/report?address="+address+"&amp;token="+claim.token));
      }
      return reply(offer(report,"waiting"),202);
    } catch {
      return reply("",503);
    }
  }
  const render = (state,href) => offer(report,state,href,true);
  if (event === "start") {
    ctx.waitUntil(track(ctx, "pay_started"));
    headers["PAYMENT-REQUIRED"] = btoa(JSON.stringify({
      x402Version: 2, resource: {url: url.origin + "/report?address=" + address}, accepts: [{...terms, scheme: "mock-exact"}], preview: true
    }));
    return reply(render("waiting"), 402);
  }
  if (event !== "simulate" || ctx.request.headers.has("PAYMENT-SIGNATURE") ||
      ctx.request.headers.has("X-PAYMENT")) return reply("", 400);
  const id = JSON.stringify(report);
  if (!await simulate(id, url.searchParams.has("fail"))) return reply(render("failed"), 402);
  const token = await previewToken(id + crypto.randomUUID());
  await store.put("verified-link:" + token, id);
  ctx.waitUntil(track(ctx, "paid"));
  return reply(render("paid", "/report?address=" + address + "&amp;preview=" + token));
}
