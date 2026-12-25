import { visitKind, isPreviewHost } from "../functions/_middleware.js";
import { metricsStore } from "./stores.mjs";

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
  // Tagged landings on plain /lookup/ only; kept out of "landing" and its totals.
  "lookup_landing",
  // A typed second address on a tagged /lookup/<payTo>/ landing; once per page load.
  "second_lookup",
  // A lookup submitted from a sample result, under the src the visit arrived with.
  "sample_lookup",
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

const KEEP_DAYS = 31;

// `as` overrides the attribution for server-side callers, e.g. MCP tool calls are
// always {src: "mcp", kind: "bot"} so they never count as human lookups.
export async function track(ctx, stage, as = {}) {
  const {request, env} = ctx;
  const kv = isPreviewHost(request) ? env.REPORT_PREVIEW_KV : metricsStore(env);
  if (!kv || !stages.includes(stage)) return;
  const kind = as.kind === "bot" || as.kind === "human" ? as.kind
    : visitKind(request);
  // Unique keys tolerate simultaneous events. Metadata keeps reads to one list per page.
  const metadata = {date: day(Date.now()), ...attribution(request.url), stage, kind};
  if (as.src) metadata.src = legacy(String(as.src).toLowerCase());
  await kv.put("report:" + crypto.randomUUID(), "1", {metadata, expirationTtl: KEEP_DAYS * 86400});
}

// One row for each delivered report, written in the same step as the delivery itself. The transfer is
// the key, so a repeated delivery changes nothing. Our own purchases (?src=internal) stay apart even
// when a script made them.
export function paidStatement(db, request, transfer, as = {}) {
  const at = attribution(request.url);
  const kind = at.src === "internal" ? "internal" : as.kind || visitKind(request);
  const metadata = {date: day(Date.now()), ...at, stage: "paid", kind};
  if (as.src && kind !== "internal") metadata.src = as.src;
  return db.prepare("INSERT OR IGNORE INTO kv_store (ns, key, part, value, metadata, expires_at) VALUES ('metrics', ?, 0, '1', ?, ?)")
    .bind("report:paid:" + transfer, JSON.stringify(metadata), Date.now() + KEEP_DAYS * 86400000);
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
  // Our own checks: a 30-day total per stage, never part of rows or landings.
  const internal = Object.fromEntries(stages.map(s => [s, 0]));
  if (kv?.list) {
    let cursor;
    do {
      const page = await kv.list({prefix: "report:", cursor});
      for (const {metadata: m} of page.keys) {
        const i = dates.indexOf(m?.date);
        if (i >= 0 && stages.includes(m.stage) && m.kind === "internal") internal[m.stage]++;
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
  return {rows: [...bySource.values()].flat(), landings, internal};
}

// Landing referer host: lowercase, leading "www." stripped, host only. Empty referer is "(direct)";
// this product's own hosts (*.pages.dev of the project, ratingplay.cc) are "(internal)".
export const MAX_REFERER_HOSTS_PER_DAY = 200;
const OWN_HOST = /(^|\.)cipherhouse-x402-classifier\.pages\.dev$|(^|\.)ratingplay\.cc$/;

export function refererHost(request) {
  const raw = String(request?.headers?.get?.("referer") || "").trim();
  if (!raw) return "(direct)";
  let host, self = "";
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return "other";
  }
  try { self = new URL(request.url).hostname.toLowerCase(); } catch {}
  if (!host) return "(direct)";
  if (host === self || OWN_HOST.test(host)) return "(internal)";
  host = host.replace(/^www\./, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && host.length <= 100 ? host : "other";
}

export async function trackReferer(ctx) {
  const {request, env} = ctx;
  const kv = isPreviewHost(request) ? env.REPORT_PREVIEW_KV : metricsStore(env);
  if (!kv) return;
  const kind = visitKind(request);
  const metadata = {date: day(Date.now()), host: refererHost(request), kind};
  await kv.put("ref:" + crypto.randomUUID(), "1", {metadata, expirationTtl: 31 * 86400});
}

// 30 zero-filled UTC days; direct/internal kept apart from hosts; at most 200 hosts per day, rest "other".
export async function refererLandings(kv, now = Date.now()) {
  const dates = Array.from({length: 30}, (_, i) => day(now - (29 - i) * 86400000));
  const empty = () => ({human: 0, bot: 0});
  const raw = dates.map(() => new Map());
  if (kv?.list) {
    let cursor;
    do {
      const page = await kv.list({prefix: "ref:", cursor});
      for (const {metadata: m} of page.keys) {
        const i = dates.indexOf(m?.date);
        if (i < 0 || !["bot", "human"].includes(m.kind) || typeof m.host !== "string") continue;
        const c = raw[i].get(m.host) || empty();
        c[m.kind]++;
        raw[i].set(m.host, c);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  }
  const out = {window_days: 30, direct: empty(), internal: empty(), by_host: {}, daily: []};
  const add = (target, c) => { target.human += c.human; target.bot += c.bot; };
  dates.forEach((date, i) => {
    const row = {date, direct: empty(), internal: empty(), by_host: {}};
    const hosts = [...raw[i]].filter(([h]) => h !== "(direct)" && h !== "(internal)")
      .sort((a, b) => (b[1].human + b[1].bot) - (a[1].human + a[1].bot) || (a[0] < b[0] ? -1 : 1));
    hosts.forEach(([h, c], n) => {
      const key = n < MAX_REFERER_HOSTS_PER_DAY ? h : "other";
      add(row.by_host[key] ||= empty(), c);
    });
    if (raw[i].has("(direct)")) add(row.direct, raw[i].get("(direct)"));
    if (raw[i].has("(internal)")) add(row.internal, raw[i].get("(internal)"));
    add(out.direct, row.direct);
    add(out.internal, row.internal);
    for (const [h, c] of Object.entries(row.by_host)) add(out.by_host[h] ||= empty(), c);
    out.daily.push(row);
  });
  return out;
}
