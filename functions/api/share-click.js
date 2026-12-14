import { metricsStore } from "../../src/stores.mjs";
import { classifyTraffic, incrementCounter, isPreviewHost } from "../_middleware.js";

const VALID_SHARE_TYPES = new Set(["link", "badge"]);

async function parseShareType(request) {
  const url = new URL(request.url);
  const queryType = String(url.searchParams.get("type") || "").trim().toLowerCase();
  if (VALID_SHARE_TYPES.has(queryType)) {
    return queryType;
  }
  try {
    const raw = await request.text();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const bodyType = String(parsed?.type || "").trim().toLowerCase();
    if (VALID_SHARE_TYPES.has(bodyType)) {
      return bodyType;
    }
  } catch {
    // Malformed or empty body
  }
  return null;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const shareType = await parseShareType(request);
  if (!shareType) {
    return new Response(JSON.stringify({ error: "Invalid share type; expected 'link' or 'badge'." }), {
      status: 400,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if (!isPreviewHost(request) && metricsStore(env)) {
    const { isBot } = classifyTraffic(request);
    const key = `share_clicks_${shareType}_${isBot ? "bot" : "human"}`;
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
