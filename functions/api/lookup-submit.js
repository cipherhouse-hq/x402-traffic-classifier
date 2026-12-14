import { metricsStore } from "../../src/stores.mjs";
import { classifyTraffic, incrementCounter, isPreviewHost } from "../_middleware.js";

const VALID_ENTRIES = new Set(["home", "ranking", "seller"]);

async function parseEntry(request) {
  const url = new URL(request.url);
  const queryEntry = String(url.searchParams.get("entry") || "").trim().toLowerCase();
  if (VALID_ENTRIES.has(queryEntry)) {
    return queryEntry;
  }
  try {
    const raw = await request.text();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const bodyEntry = String(parsed?.entry || "").trim().toLowerCase();
    if (VALID_ENTRIES.has(bodyEntry)) {
      return bodyEntry;
    }
  } catch {
    // Malformed or empty body
  }
  return null;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const entry = await parseEntry(request);
  if (!entry) {
    return new Response(JSON.stringify({ error: "Invalid entry; expected 'home', 'ranking', or 'seller'." }), {
      status: 400,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  // Never store looked-up addresses; count only human vs bot entry-point submissions on production.
  if (!isPreviewHost(request) && metricsStore(env)) {
    const { isBot } = classifyTraffic(request);
    const key = `lookup_submit_${entry}_${isBot ? "bot" : "human"}`;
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
