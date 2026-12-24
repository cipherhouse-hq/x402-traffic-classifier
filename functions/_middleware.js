import { track, hasAttribution, trackReferer } from "../src/report-metrics.mjs";
import { metricsStore } from "../src/stores.mjs";

const BOT_UA_PATTERN =
  /bot|crawler|spider|slurp|curl|wget|powershell|windowspowershell|pwsh|python|urllib|httpx|aiohttp|go-http-client|java\/|okhttp|axios|node-fetch|undici|headless|playwright|puppeteer|selenium|phantomjs|lighthouse|pagespeed|uptimerobot|pingdom|datadog|monitor|scanner|checker|ops-metrics|postman|insomnia|httpie|apify|facebookexternalhit|twitterbot|discordbot|telegrambot|semrush|ahrefs|mj12bot|bytespider|gptbot|claudebot|anthropic/i;

const BROWSER_UA_PATTERN =
  /Mozilla\/5\.0\b.*(?:Chrome\/\d+|Firefox\/\d+|Safari\/\d+|Edg\/\d+|OPR\/\d+|CriOS\/\d+|FxiOS\/\d+)/i;

export function classifyTraffic(request) {
  const ua = String(request?.headers?.get?.("user-agent") || "").trim();
  const acceptLang = String(request?.headers?.get?.("accept-language") || "").trim();
  const secFetchMode = String(request?.headers?.get?.("sec-fetch-mode") || "").trim();
  const secFetchDest = String(request?.headers?.get?.("sec-fetch-dest") || "").trim();
  const cf = request?.cf || {};

  if (!ua || ua.length < 12) return { isBot: true, reason: "empty_or_short_ua" };
  if (BOT_UA_PATTERN.test(ua)) return { isBot: true, reason: "bot_ua" };
  if (!BROWSER_UA_PATTERN.test(ua)) return { isBot: true, reason: "non_browser_ua" };
  if (!secFetchMode && !secFetchDest) return { isBot: true, reason: "missing_sec_fetch" };
  if (!acceptLang) return { isBot: true, reason: "missing_accept_language" };
  if (cf.botManagement && typeof cf.botManagement.score === "number" && cf.botManagement.score < 30) {
    return { isBot: true, reason: "cf_bot_score" };
  }
  if (cf.botManagement?.verifiedBot) return { isBot: true, reason: "cf_verified_bot" };
  if (typeof cf.clientTrustScore === "number" && cf.clientTrustScore < 30) {
    return { isBot: true, reason: "cf_trust_score" };
  }
  return { isBot: false, reason: "human" };
}

// Our own browser checks carry ?src=internal. The first such request sets a session cookie (no
// identifier; not HttpOnly so buy-filter.js can keep the visit out of Umami) and every counter
// reads both through visitKind. The marker only takes a visit out of the human numbers.
export const INTERNAL_COOKIE = "ch_internal=1";

function hasInternalParam(url) {
  return new URL(url).searchParams.getAll("src").some((v) => v.toLowerCase() === "internal");
}

export function visitKind(request) {
  if (classifyTraffic(request).isBot) return "bot";
  const cookie = String(request.headers.get("cookie") || "");
  return hasInternalParam(request.url) || cookie.split(";").some((c) => c.trim() === INTERNAL_COOKIE)
    ? "internal"
    : "human";
}

// A response that sets the cookie must never be stored or shared.
function withInternalCookie(request, response) {
  if (!hasInternalParam(request.url)) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", `${INTERNAL_COOKIE}; Path=/; Secure; SameSite=Lax`);
  headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export const PROD_HOST = "x402.ratingplay.cc";
export const PROD_HOSTS = new Set(["x402.ratingplay.cc", "cipherhouse-x402-classifier.pages.dev"]);

function parseHostname(urlOrRequest) {
  const url =
    typeof urlOrRequest === "string"
      ? new URL(urlOrRequest)
      : urlOrRequest instanceof URL
        ? urlOrRequest
        : new URL(urlOrRequest.url);
  return url.hostname.toLowerCase();
}

export function isProdHost(urlOrRequest) {
  try {
    return PROD_HOSTS.has(parseHostname(urlOrRequest));
  } catch {
    return false;
  }
}

export function isPreviewHost(urlOrRequest) {
  return !isProdHost(urlOrRequest);
}

export function withPagesNoindex(urlOrRequest, response) {
  if (!response) return response;
  try {
    if (!/\.pages\.dev$/i.test(parseHostname(urlOrRequest))) return response;
  } catch {
    return response;
  }
  if (response.headers.has("X-Robots-Tag")) return response;
  const headers = new Headers(response.headers);
  headers.set("X-Robots-Tag", "noindex");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const BADGE_PROXY_UA_PATTERN = /github-camo|\bcamo\b|slack-imgproxy|googleimageproxy/i;
const BADGE_PROXY_VIA_PATTERN = /github-camo|\bcamo\b/i;

export function classifyBadgeTraffic(request) {
  const ua = String(request?.headers?.get?.("user-agent") || "").trim();
  const via = String(request?.headers?.get?.("via") || "").trim();
  if (BADGE_PROXY_UA_PATTERN.test(ua) || BADGE_PROXY_VIA_PATTERN.test(via)) {
    return { bucket: "proxy", reason: "image_proxy" };
  }
  const base = classifyTraffic(request);
  return { bucket: base.isBot ? "bot" : "human", reason: base.reason };
}

export async function incrementCounter(kv, key) {
  try {
    const raw = await kv.get(key);
    const next = (parseInt(raw || "0", 10) || 0) + 1;
    await kv.put(key, String(next));
  } catch {
    // Non-blocking metrics counter
  }
}

const REMOTE_DATA_BASE =
  "https://raw.githubusercontent.com/cipherhouse-hq/x402-traffic-classifier/main/public/data";

function formatUtcTimestamp(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

async function fetchRemoteData(filename) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(`${REMOTE_DATA_BASE}/${filename}`, {
      signal: controller.signal,
      cf: { cacheTtl: 60, cacheEverything: true },
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) return null;
    return resp;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const SELLER_PAGE_RE = /^\/seller\/0x[a-f0-9]{40}\/?(?:index\.html)?$/i;
const BADGE_SVG_RE = /^\/badge\/0x[a-f0-9]{40}\.svg$/i;
const WEEKLY_PAGE_RE = /^\/weekly(?:\/(?:\d{4}-\d{2}\/?)?)?(?:index\.html)?$/i;
const LOOKUP_RESULT_RE = /^\/lookup\/0x[a-f0-9]{40}\/?(?:index\.html)?$/i;

export const isMachinePath = path => path.startsWith("/api/") || /\.json$/i.test(path);

export function jsonNotFound(path) {
  return new Response(JSON.stringify({ error: "not_found", path }), {
    status: 404,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
  });
}

export async function onRequest(context) {
  return withInternalCookie(context.request, await handle(context));
}

async function handle(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const preview = isPreviewHost(url);

  const isHomePath = path === "/" || path === "/index.html";
  const isSellersPath = path === "/sellers" || path === "/sellers/" || path === "/sellers/index.html";
  const isSellerPagePath = SELLER_PAGE_RE.test(path);
  const isBadgePath = BADGE_SVG_RE.test(path);
  const isWeeklyPagePath = WEEKLY_PAGE_RE.test(path);
  const isLookupResultPath = LOOKUP_RESULT_RE.test(path);
  const isDataPath =
    path === "/data/dashboard.json" || path === "/data/payers.json" || path === "/data/sellers.json";

  // Skip counter writes on preview hosts so preview verification never pollutes production metrics.
  const metricsKv = preview ? null : metricsStore(env);
  if (!preview && request.method === "GET" && metricsKv) {
    const schedule = (p) => (typeof context.waitUntil === "function" ? context.waitUntil(p) : p);
    const isShareLanding = String(url.searchParams.get("utm_source") || "").trim().toLowerCase() === "share";
    // Attributed landings (src or utm_source) on HTML pages go to the per-source funnel, human/bot split.
    if (isHomePath || isSellersPath || isSellerPagePath || isWeeklyPagePath || isLookupResultPath) {
      if (hasAttribution(request.url)) schedule(track(context, "landing"));
      // Every HTML landing records its referer host (independent of utm).
      schedule(trackReferer(context));
    }
    // The /lookup/ entry page has its own stage so the landing and referer numbers keep their page set.
    if (path === "/lookup/" && hasAttribution(request.url)) schedule(track(context, "lookup_landing"));

    if (isBadgePath) {
      const { bucket } = classifyBadgeTraffic(request);
      const kind = bucket === "proxy" ? "proxy" : visitKind(request);
      schedule(incrementCounter(metricsKv, `badge_loads_${kind}`));
    } else if (isLookupResultPath) {
      const kind = visitKind(request);
      const secFetchSite = String(request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
      const referer = String(request.headers.get("referer") || "").trim();
      const isSameSiteNav =
        !isShareLanding &&
        (secFetchSite === "same-origin" || (referer.length > 0 && referer.startsWith(`${url.origin}/`)));
      if (!isSameSiteNav) {
        schedule(incrementCounter(metricsKv, `lookup_share_landings_${kind}`));
      }
    } else if (isSellerPagePath) {
      const kind = visitKind(request);
      schedule(incrementCounter(metricsKv, `seller_page_views_${kind}`));
      // The home page's sample button: counted here, apart from lookups.
      if (url.searchParams.get("demo") === "home") {
        schedule(incrementCounter(metricsKv, `lookup_demo_home_${kind}`));
      }
      const ref = String(url.searchParams.get("ref") || "").toLowerCase();
      if (ref === "badge" || ref.startsWith("badge_")) {
        schedule(incrementCounter(metricsKv, `badge_clicks_${kind}`));
      }
      if (isShareLanding) {
        schedule(incrementCounter(metricsKv, `share_landings_${kind}`));
      }
    } else if (isWeeklyPagePath) {
      const kind = visitKind(request);
      schedule(incrementCounter(metricsKv, `weekly_views_${kind}`));
      if (isShareLanding) {
        schedule(incrementCounter(metricsKv, `share_landings_${kind}`));
      }
    } else if (isHomePath || isSellersPath || isDataPath) {
      const kind = visitKind(request);
      if (isHomePath) {
        schedule(incrementCounter(metricsKv, `visits_${kind}`));
        if (isShareLanding) {
          schedule(incrementCounter(metricsKv, `share_landings_${kind}`));
        }
      } else if (isSellersPath) {
        schedule(incrementCounter(metricsKv, kind === "human" ? "ranking_views" : `ranking_views_${kind}`));
        if (isShareLanding) {
          schedule(incrementCounter(metricsKv, `share_landings_${kind}`));
        }
      } else if (isDataPath) {
        schedule(incrementCounter(metricsKv, `json_fetches_${kind}`));
      }
    }
  }

  // Serve latest GitHub-committed JSON for /data/*.json on production; preview hosts serve their own bundled assets
  if (request.method === "GET" && isDataPath) {
    if (preview) {
      return withPagesNoindex(url, await next());
    }
    const filename = path.slice("/data/".length);
    const upstream = await fetchRemoteData(filename);
    if (upstream) {
      const body = await upstream.text();
      return withPagesNoindex(url, new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=60",
          "Access-Control-Allow-Origin": "*",
          "X-Data-Source": "github-raw",
        },
      }));
    }
    return withPagesNoindex(url, await next());
  }

  const response = await next();

  // Unknown /api/* and *.json paths fall through to the static HTML fallback.
  // Machine clients get a JSON 404 there instead of the page.
  if (isMachinePath(path) && (request.method === "GET" || request.method === "HEAD") &&
      response.status === 200 && (response.headers.get("content-type") || "").includes("text/html")) {
    return withPagesNoindex(url, jsonNotFound(path));
  }

  // Keep server-rendered "Data as of ..." badge in sync with GitHub-hosted JSON on production
  if (!preview && request.method === "GET" && (isHomePath || isSellersPath)) {
    const ct = response.headers.get("content-type") || "";
    if (ct.includes("text/html")) {
      const sourceFile = isSellersPath ? "sellers.json" : "dashboard.json";
      const upstream = await fetchRemoteData(sourceFile);
      if (upstream) {
        try {
          const payload = await upstream.json();
          const utcLabel = formatUtcTimestamp(payload?.meta?.generated_at);
          if (utcLabel) {
            const html = await response.text();
            const updatedHtml = html.replace(
              /(<div class="meta-badge" id="dataAsOfBadge">)[^<]*(<\/div>)/,
              `$1Data as of ${utcLabel}$2`
            );
            const headers = new Headers(response.headers);
            headers.set("Cache-Control", "public, max-age=60");
            return withPagesNoindex(url, new Response(updatedHtml, {
              status: response.status,
              statusText: response.statusText,
              headers,
            }));
          }
        } catch {
          // Fall back to static HTML on parse error
        }
      }
    }
  }

  return withPagesNoindex(url, response);
}
