const BOT_UA_RE =
  /bot|crawler|spider|headless|curl|wget|python-urllib|python-requests|httpx|aiohttp|node-fetch|undici|monitor|uptime|lighthouse|pagespeed|slurp|bingpreview|facebookexternalhit|twitterbot|discordbot|telegrambot|ops-metrics|semrush|ahrefs|mj12bot|bytespider|gptbot|claudebot|anthropic|apify/i;

function isBotRequest(request) {
  const ua = request.headers.get("user-agent") || "";
  if (!ua.trim()) return true;
  if (BOT_UA_RE.test(ua)) return true;
  const cf = request.cf || {};
  if (cf.botManagement && typeof cf.botManagement.score === "number" && cf.botManagement.score < 30) {
    return true;
  }
  return false;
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
    const bot = isBotRequest(request);
    if (path === "/" || path === "/index.html") {
      context.waitUntil(incrementCounter(env.METRICS_KV, bot ? "visits_bot" : "visits_human"));
    } else if (path === "/data/dashboard.json" || path === "/data/payers.json") {
      context.waitUntil(incrementCounter(env.METRICS_KV, bot ? "json_fetches_bot" : "json_fetches_human"));
    }
  }

  return response;
}
