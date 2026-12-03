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

async function incrementCounter(kv, key) {
  try {
    const raw = await kv.get(key);
    const next = (parseInt(raw || "0", 10) || 0) + 1;
    await kv.put(key, String(next));
  } catch {
    // Non-blocking metrics counter
  }
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const response = await next();

  if (request.method === "GET" && env && env.METRICS_KV) {
    const { isBot } = classifyTraffic(request);
    if (path === "/" || path === "/index.html") {
      context.waitUntil(incrementCounter(env.METRICS_KV, isBot ? "visits_bot" : "visits_human"));
    } else if (path === "/data/dashboard.json" || path === "/data/payers.json") {
      context.waitUntil(incrementCounter(env.METRICS_KV, isBot ? "json_fetches_bot" : "json_fetches_human"));
    }
  }

  return response;
}
