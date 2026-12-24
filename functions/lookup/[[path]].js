import {formatShareRoundHalfUp} from "../../public/share-percent.js";
import { reportStore } from "../../src/stores.mjs";
export {formatShareRoundHalfUp};
import {track, source} from "../../src/report-metrics.mjs";
import {offer} from "../../src/report-offer.mjs";
import {findReport} from "../../src/report-store.mjs";
import {paymentsOpenAt} from "../../src/payment-hosts.mjs";
import { isPreviewHost } from "../_middleware.js";
import { renderNoDataLookupOgPng } from "./og-card.js";
import { stripShareTags, stripJsonLd } from "../../src/share-tags.mjs";

const ADDRESS_RE = /^0x[a-f0-9]{40}$/i;
const STATIC_LOOKUP_FILES = new Set(["index.html", "lookup.js", "settlements.js", "classifier.js", "registry.js"]);
const REMOTE_SELLERS_URL =
  "https://raw.githubusercontent.com/cipherhouse-hq/x402-traffic-classifier/main/public/data/sellers.json";

const CLASS_ORDER = ["operator_test", "script", "agent", "human", "insufficient_data"];
const CLASS_META = {
  operator_test: { label: "Operator test", colorVar: "var(--optest)", inkVar: "var(--optest-ink)" },
  script: { label: "Script", colorVar: "var(--script)", inkVar: "var(--script)" },
  agent: { label: "Agent", colorVar: "var(--agent)", inkVar: "var(--agent-ink)" },
  human: { label: "Human", colorVar: "var(--human)", inkVar: "var(--human)" },
  insufficient_data: { label: "Insufficient data", colorVar: "var(--insuff-fill)", inkVar: "var(--insuff-ink)" },
};

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortAddr(addr) {
  if (!addr || addr.length < 12) return addr || "—";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function fmtInt(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtUsd(n) {
  const v = Number(n || 0);
  if (v >= 1000) return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function fmtPct(v) {
  return `${(Number(v || 0) * 100).toFixed(1)}%`;
}

export function formatHumanWindowFromTimestamps(firstTs, lastTs) {
  if (!firstTs || !lastTs) return { windowText: "—", spanText: "" };
  const d1 = new Date(firstTs * 1000);
  const d2 = new Date(lastTs * 1000);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtDay = (d, withYear = true) =>
    withYear ? `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}` : `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
  const fmtHm = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;

  const diffSec = Math.max(0, lastTs - firstTs);
  if (diffSec < 86400) {
    const mins = Math.max(1, Math.round(diffSec / 60));
    const spanText = mins >= 60 ? `${(mins / 60).toFixed(1)} hr` : `${mins} min`;
    const sameDay = d1.toISOString().slice(0, 10) === d2.toISOString().slice(0, 10);
    const windowText = sameDay
      ? `${fmtDay(d1)}, ${fmtHm(d1)}–${fmtHm(d2)} UTC (${spanText})`
      : `${fmtDay(d1)} ${fmtHm(d1)} – ${fmtDay(d2)} ${fmtHm(d2)} UTC (${spanText})`;
    return { windowText, spanText };
  }
  const days = Math.max(1, Math.round(diffSec / 86400));
  const sameYear = d1.getUTCFullYear() === d2.getUTCFullYear();
  const rangeStr = `${fmtDay(d1, !sameYear)} – ${fmtDay(d2, true)}`;
  const spanText = `${days} ${days === 1 ? "day" : "days"}`;
  return { windowText: `${rangeStr}, ${spanText}`, spanText };
}

function formatWindowLabel(startDate, endDate) {
  const parseIso = (s) => {
    if (!s) return null;
    const d = new Date(`${s}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const d1 = parseIso(startDate);
  const d2 = parseIso(endDate);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  if (d1 && d2) {
    if (d1.getUTCFullYear() === d2.getUTCFullYear()) {
      return `${months[d1.getUTCMonth()]} ${d1.getUTCDate()} - ${months[d2.getUTCMonth()]} ${d2.getUTCDate()}, ${d2.getUTCFullYear()}`;
    }
    return `${months[d1.getUTCMonth()]} ${d1.getUTCDate()}, ${d1.getUTCFullYear()} - ${months[d2.getUTCMonth()]} ${d2.getUTCDate()}, ${d2.getUTCFullYear()}`;
  }
  return "30-day window";
}

function isoToUnixSec(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export async function loadSellersJson(env, origin, preview) {
  if (!preview) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch(REMOTE_SELLERS_URL, {
        signal: controller.signal,
        cf: { cacheTtl: 60, cacheEverything: true },
        headers: { Accept: "application/json" },
      });
      if (resp.ok) return await resp.json();
    } catch {
      // Fallback to bundled asset
    } finally {
      clearTimeout(timer);
    }
  }
  if (env && env.ASSETS) {
    try {
      const resp = await env.ASSETS.fetch(new Request(new URL("/data/sellers.json", origin)));
      if (resp.ok) return await resp.json();
    } catch {
      // Ignore
    }
  }
  return null;
}

const SHARE_KEYS = { human: "human", agent: "agent", script: "script", operator_test: "operator_test", insufficient: "insufficient_data" };

// The free lookup's numbers for one payTo, as data (used by the MCP lookup_seller tool).
// Same seller match, payer total and share rounding as buildLookupHtml.
export function lookupSummary(sellersPayload, payTo) {
  const meta = sellersPayload?.meta || {};
  const sellers = Array.isArray(sellersPayload?.sellers) ? sellersPayload.sellers : [];
  const seller = sellers.find((s) => String(s?.pay_to || "").toLowerCase() === payTo) || null;
  const window = {
    start_date: meta.start_date || null,
    end_date: meta.end_date || null,
    days: meta.window_days ?? null,
    coverage_pct: meta.coverage_pct ?? null,
    data_generated_at: meta.generated_at || null,
  };
  const base = { address: payTo, found: Boolean(seller), window, method_version: meta.heuristic_version || null };
  if (!seller) return base;
  const counts = seller.payer_counts || {};
  const totalPayers =
    CLASS_ORDER.reduce((sum, cls) => sum + Number(counts[cls] || 0), 0) || Number(seller.distinct_payers || 0);
  const payerCounts = {}, shares = {};
  for (const [key, cls] of Object.entries(SHARE_KEYS)) {
    payerCounts[key] = Number(counts[cls] || 0);
    shares[key] = formatShareRoundHalfUp(counts[cls], totalPayers);
  }
  return {
    ...base,
    payers: Number(seller.distinct_payers || 0),
    classified_payers: Number(seller.classified_payers || 0),
    payments: Number(seller.settlements || 0),
    payer_counts: payerCounts,
    payer_shares: shares,
    first_payment: seller.first_seen || null,
    last_payment: seller.last_seen || null,
  };
}

function renderNotFoundHtml(rawSegment) {
  const safe = esc(String(rawSegment || "").slice(0, 64));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Address not found — Seller payer lookup — CipherHouse</title>
  <meta name="robots" content="noindex" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/styles.css?live=3" />
  <script defer src="https://analytics.ratingplay.cc/script.js" data-website-id="609dc5ec-318d-47c8-9d76-6c12f71d0797" data-domains="x402.ratingplay.cc,cipherhouse-x402-classifier.pages.dev" data-before-send="buyIntentFilter"></script>
  <script src="/buy-filter.js"></script>
</head>
<body class="lookup-page">
  <header class="site-header">
    <div class="container topbar">
      <div class="topbar-left">
        <a class="wordmark" href="/">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect x="1" y="1" width="5" height="5" fill="#E0963E" />
            <rect x="8" y="1" width="5" height="5" fill="#6A8242" />
            <rect x="1" y="8" width="5" height="5" fill="#B2C0CC" />
            <rect x="8" y="8" width="5" height="5" fill="#6E6A61" />
          </svg>
          <span>CipherHouse</span>
        </a>
        <nav class="site-nav" aria-label="Primary">
          <a class="nav-link" href="/">Payer overview</a>
          <a class="nav-link" href="/sellers">Top sellers</a>
          <a class="nav-link" href="/weekly/">Weekly</a>
          <a class="nav-link active" href="/lookup/" aria-current="page">Seller lookup</a>
        </nav>
      </div>
      <div class="topbar-right">
        <div class="meta-badge">Base mainnet &middot; Read-only</div>
      </div>
    </div>
  </header>
  <main class="container">
    <section class="lookup-state lookup-error" style="margin-top: 32px;">
      <h1 style="margin: 0 0 8px; font-size: 20px;">404 — Invalid Base address</h1>
      <p class="lookup-state-sub" style="margin: 0 0 16px;">
        <span class="mono">${safe || "(empty)"}</span> is not a valid Base <span class="mono">payTo</span> address (expected <span class="mono">0x</span> followed by 40 hex characters).
      </p>
      <a class="btn-primary" href="/lookup/">Back to Seller lookup</a>
    </section>
  </main>
</body>
</html>`;
}

function replaceById(html, id, replacementInnerHtml) {
  const re = new RegExp(`(<([a-z0-9]+)\\b[^>]*\\bid="${id}"[^>]*>)([\\s\\S]*?)(</\\2>)`, "i");
  // A dollar amount in a replacement string would be interpreted as a capture.
  return html.replace(re, (_, open, tag, content, close) => open + replacementInnerHtml + close);
}

function unhideById(html, id) {
  const re = new RegExp(`(<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*?)\\s+hidden\\b`, "i");
  return html.replace(re, "$1");
}

function hideById(html, id) {
  const re = new RegExp(`(<[a-z0-9]+\\b[^>]*\\bid="${id}"(?![^>]*\\bhidden\\b)[^>]*)(>)`, "i");
  return html.replace(re, "$1 hidden$2");
}

export function buildLookupHtml(baseHtml, { payTo, origin, sellersPayload }) {
  const meta = sellersPayload?.meta || {};
  const sellers = Array.isArray(sellersPayload?.sellers) ? sellersPayload.sellers : [];
  const seller = sellers.find((s) => String(s?.pay_to || "").toLowerCase() === payTo) || null;

  const short = shortAddr(payTo);
  const canonicalUrl = `${origin}/lookup/${payTo}/`;
  const ogImageUrl = `${origin}/lookup/${payTo}/og.png`;

  const title = `${short} — Seller payer lookup — CipherHouse`;
  const windowLabel = formatWindowLabel(String(meta.start_date || ""), String(meta.end_date || ""));
  const sampledWindowText = `30-day sample, ${windowLabel} UTC`;
  let description;

  if (seller) {
    const counts = seller.payer_counts || {};
    const totalPayers =
      CLASS_ORDER.reduce((sum, cls) => sum + Number(counts[cls] || 0), 0) || Number(seller.distinct_payers || 0);
    const splitSummary = [
      `Script ${formatShareRoundHalfUp(counts.script, totalPayers)}`,
      `Agent ${formatShareRoundHalfUp(counts.agent, totalPayers)}`,
      `Insufficient ${formatShareRoundHalfUp(counts.insufficient_data, totalPayers)}`,
      `Operator test ${formatShareRoundHalfUp(counts.operator_test, totalPayers)}`,
      `Human ${formatShareRoundHalfUp(counts.human, totalPayers)}`,
    ].join(" · ");
    description = `${short} distinct payers (${sampledWindowText}): ${splitSummary}. ${fmtInt(totalPayers)} distinct payers · ${fmtInt(seller.settlements)} settlements.`;
  } else {
    description = `${short} is not in our 30-day seller list (${sampledWindowText}). It may still have traffic. Open to run a live Base mainnet scan.`;
  }

  const metaTags = [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:url" content="${esc(canonicalUrl)}" />`,
    `<meta property="og:title" content="${esc(title)}" />`,
    `<meta property="og:description" content="${esc(description)}" />`,
    `<meta property="og:image" content="${esc(ogImageUrl)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${esc(title)}" />`,
    `<meta name="twitter:description" content="${esc(description)}" />`,
    `<meta name="twitter:image" content="${esc(ogImageUrl)}" />`,
    `<link rel="canonical" href="${esc(canonicalUrl)}" />`,
  ].join("\n  ");

  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": "https://x402.ratingplay.cc/#organization",
        "name": "CipherHouse",
        "url": "https://cipherhouse-hq.github.io/",
        "email": "cipherhouse@ratingplay.cc",
        "sameAs": [
          "https://github.com/cipherhouse-hq",
          "https://x.com/cipher__house",
        ],
      },
      {
        "@type": "WebApplication",
        "@id": `${canonicalUrl}#webapp`,
        "name": title,
        "description": description,
        "url": canonicalUrl,
        "applicationCategory": "AnalyticsApplication",
        "operatingSystem": "Any",
        "browserRequirements": "Requires JavaScript",
        "isAccessibleForFree": true,
        "creator": {
          "@id": "https://x402.ratingplay.cc/#organization",
        },
      },
    ],
  }).replace(/<\//g, "<\\/");

  let html = stripJsonLd(stripShareTags(baseHtml))
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${esc(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*"\s*\/>/i, `<meta name="description" content="${esc(description)}" />\n  ${metaTags}\n  <script type="application/ld+json">${jsonLd}</script>`)
    .replace(/<body class="lookup-page">/i, `<body class="lookup-page" data-lookup-address="${esc(payTo)}">`)
    .replace(/(<input\b[^>]*\bid="addressInput"[^>]*)(>)/i, `$1 value="${esc(payTo)}"$2`);

  html = unhideById(html, "copyShareBtn");
  html = hideById(html, "emptySkeleton");

  if (seller) {
    html = unhideById(html, "sampledSection");
    const coverageStr = meta.coverage_pct != null ? `${meta.coverage_pct}% of Base blocks` : "Base block sample";
    html = replaceById(html, "sampledWindowLabel", esc(`${sampledWindowText} · ${coverageStr}`));

    html = replaceById(html, "sampledKpiPayers", esc(fmtInt(seller.distinct_payers)));
    html = replaceById(html, "sampledKpiPayersSub", esc(`${fmtInt(seller.classified_payers)} classified`));
    html = replaceById(html, "sampledKpiSettlements", esc(fmtInt(seller.settlements)));
    html = replaceById(html, "sampledKpiUsdc", esc(fmtUsd(seller.usdc_volume)));
    const topShareText =
      Number(seller.settlements || 0) > 0 && seller.top_payer_settlements != null
        ? formatShareRoundHalfUp(seller.top_payer_settlements, seller.settlements)
        : fmtPct(seller.top_payer_share);
    html = replaceById(html, "sampledKpiTopShare", esc(topShareText));

    if (seller.top_payer) {
      html = replaceById(
        html,
        "sampledKpiTopPayer",
        `<a href="https://basescan.org/address/${esc(seller.top_payer)}" target="_blank" rel="noopener noreferrer" class="mono">${esc(shortAddr(seller.top_payer))}</a> (${esc(fmtInt(seller.top_payer_settlements))} txs)`,
      );
    } else {
      html = replaceById(html, "sampledKpiTopPayer", "—");
    }

    const counts = seller.payer_counts || {};
    const totalPayers =
      CLASS_ORDER.reduce((sum, cls) => sum + Number(counts[cls] || 0), 0) || Number(seller.distinct_payers || 0);

    const mixBarHtml = CLASS_ORDER.map((cls) => {
      const count = Number(counts[cls] || 0);
      if (count === 0) return "";
      const pct = totalPayers > 0 ? (count / totalPayers) * 100 : 0;
      const clsMeta = CLASS_META[cls];
      const clsAttr = cls === "insufficient_data" ? "lookup-mix-seg is-insuff" : "lookup-mix-seg";
      const bgStyle = cls === "insufficient_data" ? "" : ` background: ${clsMeta.colorVar};`;
      return `<div class="${clsAttr}" style="width: ${pct.toFixed(2)}%;${bgStyle}" title="${esc(clsMeta.label)}: ${count} (${pct.toFixed(1)}%)"></div>`;
    }).join("");
    html = replaceById(html, "sampledMixBar", mixBarHtml);

    const mixGridHtml = CLASS_ORDER.map((cls) => {
      const clsMeta = CLASS_META[cls];
      const count = Number(counts[cls] || 0);
      const shareText = formatShareRoundHalfUp(count, totalPayers);
      const isZero = count === 0;
      const rowCls = isZero ? "lookup-mix-row is-zero" : "lookup-mix-row";
      const swatchCls = cls === "insufficient_data" ? "lookup-swatch is-insuff" : "lookup-swatch";
      const labelColor = isZero ? "var(--ink-muted)" : clsMeta.inkVar;
      const swatchStyle = cls === "insufficient_data" ? "" : ` style="background: ${clsMeta.colorVar}"`;
      return `<div class="${rowCls}">
        <span class="${swatchCls}"${swatchStyle}></span>
        <span class="lookup-mix-name" style="color: ${labelColor}">${esc(clsMeta.label)}</span>
        <span class="lookup-mix-count num">${esc(fmtInt(count))}</span>
        <span class="lookup-mix-share num">${esc(shareText)}</span>
      </div>`;
    }).join("");
    html = replaceById(html, "sampledMixGrid", mixGridHtml);
  } else {
    html = unhideById(html, "sampledEmptyState");
    html = replaceById(
      html,
      "sampledEmptyMeta",
      esc(`${short} is not in our 30-day seller list (${sampledWindowText}). It may still have traffic.`),
    );
  }

  return html;
}

export async function onRequest(context) {
  const { request, env, params, next } = context;
  const url = new URL(request.url);
  const rawPath = params?.path;
  const segments = Array.isArray(rawPath) ? rawPath.filter(Boolean) : rawPath ? [rawPath] : [];

  if (segments.length === 0) {
    return next();
  }
  if (segments.length === 1 && STATIC_LOOKUP_FILES.has(segments[0])) {
    return next();
  }

  const preview = isPreviewHost(url);

  // /lookup/<payTo>/og.png
  if (segments.length === 2 && segments[1].toLowerCase() === "og.png") {
    const rawAddr = segments[0];
    if (!ADDRESS_RE.test(rawAddr)) {
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    const payTo = rawAddr.toLowerCase();

    if (env && env.ASSETS) {
      try {
        const staticCard = await env.ASSETS.fetch(new Request(new URL(`/seller/${payTo}/og.png`, url.origin)));
        // Pages answers a missing asset with the home page and 200, so check it is an image.
        if (staticCard.ok && /^image\//.test(staticCard.headers.get("content-type") || "")) {
          return new Response(staticCard.body, {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "public, max-age=300",
            },
          });
        }
      } catch {
        // Fall through to dynamic no-data card
      }
    }

    const sellersPayload = await loadSellersJson(env, url.origin, preview);
    const meta = sellersPayload?.meta || {};
    const windowLabel = formatWindowLabel(String(meta.start_date || ""), String(meta.end_date || ""));
    const coverageStr = meta.coverage_pct != null ? `${meta.coverage_pct}% of Base blocks` : "Base block sample";
    const pngBytes = await renderNoDataLookupOgPng({ payTo, windowLabel, coverageStr });
    return new Response(pngBytes, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=300",
      },
    });
  }

  // Invalid segment count or invalid 0x address -> plain 404-style HTML
  if (segments.length !== 1 || !ADDRESS_RE.test(segments[0])) {
    return new Response(renderNotFoundHtml(segments.join("/")), {
      status: 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  const payTo = segments[0].toLowerCase();
  if (!env || !env.ASSETS) {
    return new Response("Lookup asset unavailable", { status: 500 });
  }

  const baseResp = await env.ASSETS.fetch(new Request(new URL("/lookup/index.html", url.origin)));
  if (!baseResp.ok) {
    return baseResp;
  }
  const baseHtml = await baseResp.text();
  const sellersPayload = await loadSellersJson(env, url.origin, preview);
  if (request.method === "GET" && source(url) === "sample")
    context.waitUntil(track(context, "sample_to_lookup"));
  const canonicalOrigin = preview ? url.origin : "https://x402.ratingplay.cc";
  let html = buildLookupHtml(baseHtml, { payTo, origin: canonicalOrigin, sellersPayload });
  if (paymentsOpenAt(url) && env.REPORT_CLAIMS) {
    try {
      const ready = await findReport(reportStore(env), payTo, url.searchParams.get("to"));
      if (ready) {
        html = html.replace('<section id="sellerStep" aria-live="polite" hidden></section>',
          () => '<section id="sellerStep" aria-live="polite" data-block="'+ready.report.to+'">'+offer(ready.report)+'</section>');
      }
    } catch { /* A cache miss must never block the free lookup. */ }
  }
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
    },
  });
}
