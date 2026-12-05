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

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;

  const isHomePath = path === "/" || path === "/index.html";
  const isSellersPath = path === "/sellers" || path === "/sellers/" || path === "/sellers/index.html";
  const isDataPath =
    path === "/data/dashboard.json" || path === "/data/payers.json" || path === "/data/sellers.json";

  if (request.method === "GET" && env && env.METRICS_KV) {
    const { isBot } = classifyTraffic(request);
    const schedule = (p) => (typeof context.waitUntil === "function" ? context.waitUntil(p) : p);
    if (isHomePath) {
      schedule(incrementCounter(env.METRICS_KV, isBot ? "visits_bot" : "visits_human"));
    } else if (isSellersPath) {
      schedule(incrementCounter(env.METRICS_KV, isBot ? "ranking_views_bot" : "ranking_views"));
    } else if (isDataPath) {
      schedule(incrementCounter(env.METRICS_KV, isBot ? "json_fetches_bot" : "json_fetches_human"));
    }
  }

  // Serve latest GitHub-committed JSON for /data/*.json (fallback to static asset)
  if (request.method === "GET" && isDataPath) {
    const filename = path.slice("/data/".length);
    const isPreviewHost = url.hostname !== "cipherhouse-x402-classifier.pages.dev";
    const upstream = await fetchRemoteData(filename);
    if (upstream) {
      const body = await upstream.text();
      if (!(isPreviewHost && filename === "dashboard.json" && !body.includes('"monthly_trend"'))) {
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=60",
            "Access-Control-Allow-Origin": "*",
            "X-Data-Source": "github-raw",
          },
        });
      }
    }
    return next();
  }

  const response = await next();

  // Keep server-rendered "Data as of ..." badge in sync with GitHub-hosted JSON
  if (request.method === "GET" && (isHomePath || isSellersPath)) {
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
            return new Response(updatedHtml, {
              status: response.status,
              statusText: response.statusText,
              headers,
            });
          }
        } catch {
          // Fall back to static HTML on parse error
        }
      }
    }
  }

  return response;
}
