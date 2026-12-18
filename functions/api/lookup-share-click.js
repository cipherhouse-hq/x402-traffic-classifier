import { metricsStore } from "../../src/stores.mjs";
import { visitKind, incrementCounter, isPreviewHost } from "../_middleware.js";

export async function onRequestPost(context) {
  const { request, env } = context;

  // Never store looked-up addresses; count only human vs bot share clicks on production.
  if (!isPreviewHost(request) && metricsStore(env)) {
    const kind = visitKind(request);
    const key = `lookup_share_clicks_${kind}`;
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
