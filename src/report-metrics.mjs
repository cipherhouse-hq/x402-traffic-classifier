import { classifyTraffic, isPreviewHost } from "../functions/_middleware.js";

const stages = [
  "lookup",
  "report_view",
  "pay_started",
  "paid",
  "sample_report_views",
  "sample_to_lookup",
  "not_eligible_over_cap",
  "not_eligible_over_payers",
  "not_eligible_inactive",
];
const day = time => new Date(time).toISOString().slice(0, 10);

export function source(url) {
  const q = new URL(url).searchParams;
  const value = (q.get("src") || q.get("utm_source") || q.get("utm") || "direct").toLowerCase();
  return /^[a-z][a-z0-9_-]{0,23}$/.test(value) && !/\d{6}/.test(value) ? value : "other";
}

export async function track(ctx, stage) {
  const {request, env} = ctx;
  const kv = isPreviewHost(request) ? env.REPORT_PREVIEW_KV : env.METRICS_KV;
  if (!kv || !stages.includes(stage)) return;
  const kind = classifyTraffic(request).isBot ? "bot" : "human";
  // Unique keys tolerate simultaneous events. Metadata keeps reads to one list per page.
  const metadata = {date: day(Date.now()), src: source(request.url), stage, kind};
  await kv.put("report:" + crypto.randomUUID(), "1", {metadata, expirationTtl: 31 * 86400});
}

export async function funnel(kv, now = Date.now()) {
  const dates = Array.from({length: 30}, (_, i) => day(now - (29 - i) * 86400000));
  const bySource = new Map();
  function rows(src) {
    if (!bySource.has(src)) bySource.set(src, dates.map(date => ({
      date, src, ...Object.fromEntries(stages.map(s => [s, {human: 0, bot: 0}]))
    })));
    return bySource.get(src);
  }
  rows("direct");
  if (kv?.list) {
    let cursor;
    do {
      const page = await kv.list({prefix: "report:", cursor});
      for (const {metadata: m} of page.keys) {
        const i = dates.indexOf(m?.date);
        if (i >= 0 && stages.includes(m.stage) && ["bot","human"].includes(m.kind))
          rows(m.src)[i][m.stage][m.kind]++;
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  }
  return [...bySource.values()].flat();
}
