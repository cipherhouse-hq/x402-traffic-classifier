export const SITE_ORIGIN = "https://x402.ratingplay.cc";

export const STATIC_PATHS = ["/", "/lookup/", "/sellers/", "/report/sample/", "/weekly/"];

const WEEKLY_LINK_RE = /href="\/weekly\/(\d{4}-\d{2})\/"/g;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

export function weeklyPathsFromHtml(html) {
  const issues = new Set();
  for (const m of String(html || "").matchAll(WEEKLY_LINK_RE)) issues.add(m[1]);
  return [...issues].sort().map(id => `/weekly/${id}/`);
}

export function sellerPathsFromPayload(payload) {
  const out = new Set();
  for (const s of payload?.sellers || []) {
    const addr = String(s?.pay_to || "").toLowerCase().trim();
    if (ADDRESS_RE.test(addr)) out.add(`/seller/${addr}/`);
  }
  return [...out].sort();
}

const xmlEscape = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderSitemap(paths, origin = SITE_ORIGIN) {
  const urls = [...new Set(paths)]
    .map(p => `  <url><loc>${xmlEscape(origin + p)}</loc></url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function renderRobots(hostname) {
  if (/\.pages\.dev$/i.test(String(hostname || ""))) {
    return "User-agent: *\nDisallow: /\n";
  }
  return `User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`;
}
