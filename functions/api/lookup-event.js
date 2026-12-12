import { track } from "../../src/report-metrics.mjs";
import { classifyTraffic, incrementCounter, isPreviewHost } from "../_middleware.js";

export async function onRequestPost(context) {
  const { request, env } = context;

  // Never store looked-up addresses; count only human vs bot lookup requests on production.
  if (isPreviewHost(request) && env?.REPORT_PREVIEW_KV) {
    await track(context, "lookup");
  } else if (!isPreviewHost(request) && env && env.METRICS_KV) {
    const { isBot } = classifyTraffic(request);
    const key = isBot ? "lookup_bot" : "lookup_human";
    const op = Promise.all([incrementCounter(env.METRICS_KV, key), track(context, "lookup")]);
    if (typeof context.waitUntil === "function") {
      context.waitUntil(op);
    } else {
      await op;
    }
  }

  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
