import { getReport, offer, eligible, preview, reportId } from "../../src/report-offer.mjs";
import { simulate, terms, previewToken } from "../../src/report-payment.mjs";
import { track } from "../../src/report-metrics.mjs";

export async function onRequestPost(ctx) {
  const url = new URL(ctx.request.url);
  const address = url.searchParams.get("address");
  const event = url.searchParams.get("event");
  const headers = {"Cache-Control":"no-store", "Content-Type":"text/html; charset=utf-8"};
  const reply = (body, status = 200) => new Response(body, {headers, status});
  if (!preview(url) || !/^0x[a-f0-9]{40}$/.test(address)) return reply("", 404);
  const report = getReport(address);
  if (event === "offer") return reply(offer(report));
  if (!eligible(report)) return reply("", 404);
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
  const id = reportId(address);
  if (!await simulate(id, url.searchParams.has("fail"))) return reply(offer(report, "failed"), 402);
  ctx.waitUntil(track(ctx, "paid"));
  return reply(offer(report, "paid", "/report?address=" + address + "&amp;preview=" + await previewToken(id)));
}
