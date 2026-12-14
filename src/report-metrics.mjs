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
  "landing",
];
const day = time => new Date(time).toISOString().slice(0, 10);

const legacy = value => /^[a-z][a-z0-9_-]{0,23}$/.test(value) && !/\d{6}/.test(value) ? value : "other";
// UTM values: lowercase, [a-z0-9.-] only, at most 40 chars, otherwise "other".
export const utmValue = raw => {
  const value = String(raw ?? "").trim().toLowerCase();
  return /^[a-z0-9.-]{1,40}$/.test(value) ? value : "other";
};

// src wins; utm_source is used only when src is absent. medium/campaign are kept as separate dimensions.
export function attribution(url) {
  const q = new URL(url).searchParams;
  const src = q.get("src"), utm = q.get("utm_source");
  const out = {
    src: src ? legacy(src.toLowerCase())
      : utm ? utmValue(utm)
      : legacy((q.get("utm") || "direct").toLowerCase()),
  };
  if (q.get("utm_medium")) out.medium = utmValue(q.get("utm_medium"));
  if (q.get("utm_campaign")) out.campaign = utmValue(q.get("utm_campaign"));
  return out;
}

export const source = url => attribution(url).src;
export const hasAttribution = url => {
  const q = new URL(url).searchParams;
  return Boolean(q.get("src") || q.get("utm_source"));
};

export async function track(ctx, stage) {
  const {request, env} = ctx;
  const kv = isPreviewHost(request) ? env.REPORT_PREVIEW_KV : env.METRICS_KV;
  if (!kv || !stages.includes(stage)) return;
  const kind = classifyTraffic(request).isBot ? "bot" : "human";
  // Unique keys tolerate simultaneous events. Metadata keeps reads to one list per page.
  const metadata = {date: day(Date.now()), ...attribution(request.url), stage, kind};
  await kv.put("report:" + crypto.randomUUID(), "1", {metadata, expirationTtl: 31 * 86400});
}

export async function funnel(kv, now = Date.now()) {
  return (await funnelWithAttribution(kv, now)).rows;
}

// One KV list pass: per-date per-src rows plus 30-day landing totals by source, medium and campaign.
export async function funnelWithAttribution(kv, now = Date.now()) {
  const empty = () => ({human: 0, bot: 0});
  const landings = {by_source: {}, by_medium: {}, by_campaign: {}, directory: {...empty(), by_source: {}}};
  const bump = (map, key, kind) => ((map[key] ||= empty())[kind]++);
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
        {
          rows(m.src)[i][m.stage][m.kind]++;
          if (m.stage === "landing") {
            bump(landings.by_source, m.src, m.kind);
            bump(landings.by_medium, m.medium || "(none)", m.kind);
            bump(landings.by_campaign, m.campaign || "(none)", m.kind);
            if (m.medium === "directory") {
              landings.directory[m.kind]++;
              bump(landings.directory.by_source, m.src, m.kind);
            }
          }
        }
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  }
  return {rows: [...bySource.values()].flat(), landings};
}
