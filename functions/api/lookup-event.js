import { metricsStore } from "../../src/stores.mjs";
import { track } from "../../src/report-metrics.mjs";
import { visitKind, incrementCounter, isPreviewHost } from "../_middleware.js";

const NOT_ELIGIBLE_REASONS = {
  over_cap: "not_eligible_over_cap",
  inactive: "not_eligible_inactive",
  over_payers: "not_eligible_over_payers",
};

export async function onRequestPost(context) {
  const { request, env } = context;
  const reason = new URL(request.url).searchParams.get("reason");

  if (reason !== null) {
    const stage = NOT_ELIGIBLE_REASONS[reason];
    if (stage) {
      const op = track(context, stage);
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

  // The sample-seller button: counted per page, and kept out of lookup_* and the funnel.
  const demo = new URL(request.url).searchParams.get("demo");
  if (demo === "sample" || demo === "sellers") {
    if (!isPreviewHost(request) && metricsStore(env)) {
      const op = incrementCounter(metricsStore(env), `lookup_demo_${demo}_${visitKind(request)}`);
      if (typeof context.waitUntil === "function") context.waitUntil(op);
      else await op;
    }
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }

  // Sent beside the normal lookup event, so it adds a stage and leaves lookup counts alone.
  if (new URL(request.url).searchParams.get("second") === "1") {
    const op = track(context, "second_lookup");
    if (typeof context.waitUntil === "function") context.waitUntil(op);
    else await op;
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }

  // Never store looked-up addresses; count only human vs bot lookup requests on production.
  if (isPreviewHost(request) && env?.REPORT_PREVIEW_KV) {
    await track(context, "lookup");
  } else if (!isPreviewHost(request) && metricsStore(env)) {
    const kind = visitKind(request);
    const key = `lookup_${kind}`;
    const op = Promise.all([incrementCounter(metricsStore(env), key), track(context, "lookup")]);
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
