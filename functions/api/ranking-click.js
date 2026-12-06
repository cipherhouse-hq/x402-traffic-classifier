import { classifyTraffic, incrementCounter, isPreviewHost } from "../_middleware.js";

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!isPreviewHost(request) && env && env.METRICS_KV) {
    const { isBot } = classifyTraffic(request);
    const key = isBot ? "ranking_outbound_clicks_bot" : "ranking_outbound_clicks";
    const op = incrementCounter(env.METRICS_KV, key);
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
