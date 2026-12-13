import { advance, scanKey } from "../../src/report-scan.mjs";
import { DEFAULT_LOOKBACK_BLOCKS } from "../../public/lookup/settlements.js";
import { validReport, offer, preview } from "../../src/report-offer.mjs";
import { simulate, terms, previewToken } from "../../src/report-payment.mjs";
import { track } from "../../src/report-metrics.mjs";

export async function onRequestPost(ctx) {
  const url = new URL(ctx.request.url);
  const address = url.searchParams.get("address");
  const event = url.searchParams.get("event");
  const headers = {"Cache-Control":"no-store", "Content-Type":"text/html; charset=utf-8"};
  const reply = (body, status = 200) => new Response(body, {headers, status});
  if (!preview(url) || !/^0x[a-f0-9]{40}$/.test(address)) return reply("", 404);
  const store = ctx.env.SELLER_REPORTS;
  if (!store) return reply("",503);
  if (ctx.request.body && !(await ctx.request.body.getReader().read()).done) return reply("",422);
  const to = Number(url.searchParams.get("to"));
  if (!Number.isSafeInteger(to) || to < DEFAULT_LOOKBACK_BLOCKS-1) return reply("",422);
  let report = await store.get(scanKey(address,to),"json");
  if (!report && event === "offer") {
    try {
      const step = await advance(store,address,to,url.searchParams.get("cursor"));
      if (step?.cursor) return reply(step.cursor,202);
      report = step?.report;
    } catch (error) {
      headers["X-Scan-Error"] = error.code || "INCOMPLETE";
      return reply("",503);
    }
  }
  if (!validReport(report,address) || report.to !== to) return reply("",409);
  if (event === "offer") return reply(offer(report));
  if (event === "view") {
    ctx.waitUntil(track(ctx, "report_view"));
    return reply("");
  }
  if (event === "start") {
    ctx.waitUntil(track(ctx, "pay_started"));
    headers["PAYMENT-REQUIRED"] = btoa(JSON.stringify({
      x402Version: 2, resource: {url: url.origin + "/report?address=" + address}, accepts: [{...terms, scheme: "mock-exact"}], preview: true
    }));
    return reply(offer(report, "waiting"), 402);
  }
  if (event !== "simulate" || ctx.request.headers.has("PAYMENT-SIGNATURE") ||
      ctx.request.headers.has("X-PAYMENT")) return reply("", 400);
  const id = JSON.stringify(report);
  if (!await simulate(id, url.searchParams.has("fail"))) return reply(offer(report, "failed"), 402);
  const token = await previewToken(id + crypto.randomUUID());
  await store.put("verified-link:" + token, id);
  ctx.waitUntil(track(ctx, "paid"));
  return reply(offer(report, "paid", "/report?address=" + address + "&amp;preview=" + token));
}
