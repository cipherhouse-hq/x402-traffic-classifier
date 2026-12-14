import { metricsStore } from "../../src/stores.mjs";
import { classifyTraffic, incrementCounter, isPreviewHost } from "../_middleware.js";

export async function onRequestPost(context) {
  const { request, env } = context;

  // Never store looked-up addresses; count only human vs bot share clicks on production.
  if (!isPreviewHost(request) && metricsStore(env)) {
    const { isBot } = classifyTraffic(request);
    const key = isBot ? "lookup_share_clicks_bot" : "lookup_share_clicks_human";
    const op = incrementCounter(metricsStore(env), key);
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
