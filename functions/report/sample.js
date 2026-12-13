import { renderStatement } from "../report.js";
import { track } from "../../src/report-metrics.mjs";
import sample from "../../src/sample-report.json" with { type: "json" };

export async function onRequestGet(ctx) {
  const response = await renderStatement(ctx.env, new URL(ctx.request.url), sample,
    {"Cache-Control":"no-store"}, true);
  if (ctx.request.method === "GET") ctx.waitUntil(track(ctx, "sample_report_views"));
  return response;
}
