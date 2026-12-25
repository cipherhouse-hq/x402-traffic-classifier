import { metricsStore } from "../../src/stores.mjs";
import { visitKind, incrementCounter, isPreviewHost } from "../_middleware.js";
import { track } from "../../src/report-metrics.mjs";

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
  const params = new URL(request.url).searchParams;
  // entry=sample is the sample report's box; from=sample is the home sample seller page's box.
  const sampleReport = params.get("entry") === "sample";
  if (sampleReport || params.get("from") === "sample") {
    const op = track(context, "sample_lookup");
    if (typeof context.waitUntil === "function") context.waitUntil(op);
    else await op;
  }
  if (sampleReport) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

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
    const kind = visitKind(request);
    const key = `lookup_submit_${entry}_${kind}`;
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
