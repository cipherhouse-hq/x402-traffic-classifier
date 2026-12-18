import { funnelWithAttribution, refererLandings } from "../../src/report-metrics.mjs";
import { isPreviewHost } from "../_middleware.js";
import { metricsStore } from "../../src/stores.mjs";

// Counters that also exist as <name>_internal (our own marked checks).
const INTERNAL_COUNTERS = [
  "visits", "json_fetches", "ranking_views", "ranking_outbound_clicks", "seller_page_views",
  "badge_loads", "badge_clicks", "weekly_views", "share_clicks_link", "share_clicks_badge",
  "share_landings", "lookup", "lookup_share_clicks", "lookup_share_landings",
  "lookup_submit_home", "lookup_submit_ranking", "lookup_submit_seller",
];

export async function onRequestGet(context) {
  const { request, env } = context;
  const kv = metricsStore(env);
  const preview = request ? isPreviewHost(request) : false;

  async function readInt(key) {
    if (!kv) return 0;
    const raw = await kv.get(key);
    return parseInt(raw || "0", 10) || 0;
  }

  const [
    visitsHuman,
    visitsBot,
    jsonHuman,
    jsonBot,
    rankingViews,
    rankingViewsBot,
    rankingOutboundClicks,
    rankingOutboundClicksBot,
    sellerPageViewsHuman,
    sellerPageViewsBot,
    badgeLoadsHuman,
    badgeLoadsProxy,
    badgeLoadsBot,
    badgeClicksHuman,
    badgeClicksBot,
    weeklyViewsHuman,
    weeklyViewsBot,
    shareClicksLinkHuman,
    shareClicksLinkBot,
    shareClicksBadgeHuman,
    shareClicksBadgeBot,
    shareLandingsHuman,
    shareLandingsBot,
    lookupHuman,
    lookupBot,
    lookupShareClicksHuman,
    lookupShareClicksBot,
    lookupShareLandingsHuman,
    lookupShareLandingsBot,
    lookupSubmitHomeHuman,
    lookupSubmitHomeBot,
    lookupSubmitRankingHuman,
    lookupSubmitRankingBot,
    lookupSubmitSellerHuman,
    lookupSubmitSellerBot,
  ] = await Promise.all([
    readInt("visits_human"),
    readInt("visits_bot"),
    readInt("json_fetches_human"),
    readInt("json_fetches_bot"),
    readInt("ranking_views"),
    readInt("ranking_views_bot"),
    readInt("ranking_outbound_clicks"),
    readInt("ranking_outbound_clicks_bot"),
    readInt("seller_page_views_human"),
    readInt("seller_page_views_bot"),
    readInt("badge_loads_human"),
    readInt("badge_loads_proxy"),
    readInt("badge_loads_bot"),
    readInt("badge_clicks_human"),
    readInt("badge_clicks_bot"),
    readInt("weekly_views_human"),
    readInt("weekly_views_bot"),
    readInt("share_clicks_link_human"),
    readInt("share_clicks_link_bot"),
    readInt("share_clicks_badge_human"),
    readInt("share_clicks_badge_bot"),
    readInt("share_landings_human"),
    readInt("share_landings_bot"),
    readInt("lookup_human"),
    readInt("lookup_bot"),
    readInt("lookup_share_clicks_human"),
    readInt("lookup_share_clicks_bot"),
    readInt("lookup_share_landings_human"),
    readInt("lookup_share_landings_bot"),
    readInt("lookup_submit_home_human"),
    readInt("lookup_submit_home_bot"),
    readInt("lookup_submit_ranking_human"),
    readInt("lookup_submit_ranking_bot"),
    readInt("lookup_submit_seller_human"),
    readInt("lookup_submit_seller_bot"),
  ]);

  const metricsKv = preview ? env?.REPORT_PREVIEW_KV : kv;
  const [{rows: series, landings, internal: internalStages}, refererLandingsUtc] = await Promise.all([
    funnelWithAttribution(metricsKv),
    refererLandings(metricsKv),
  ]);
  const internalCounts = await Promise.all(INTERNAL_COUNTERS.map(name => readInt(name + "_internal")));
  const body = {
    seller_report_utc: series,
    service: "cipherhouse-x402-classifier",
    visits_human: visitsHuman,
    visits_bot: visitsBot,
    json_fetches_human: jsonHuman,
    json_fetches_bot: jsonBot,
    ranking_views: rankingViews,
    ranking_views_bot: rankingViewsBot,
    ranking_outbound_clicks: rankingOutboundClicks,
    ranking_outbound_clicks_bot: rankingOutboundClicksBot,
    seller_page_views_human: sellerPageViewsHuman,
    seller_page_views_bot: sellerPageViewsBot,
    badge_loads_human: badgeLoadsHuman,
    badge_loads_proxy: badgeLoadsProxy,
    badge_loads_bot: badgeLoadsBot,
    badge_clicks_human: badgeClicksHuman,
    badge_clicks_bot: badgeClicksBot,
    weekly_views_human: weeklyViewsHuman,
    weekly_views_bot: weeklyViewsBot,
    share_clicks_human: shareClicksLinkHuman + shareClicksBadgeHuman,
    share_clicks_bot: shareClicksLinkBot + shareClicksBadgeBot,
    share_clicks_link_human: shareClicksLinkHuman,
    share_clicks_link_bot: shareClicksLinkBot,
    share_clicks_badge_human: shareClicksBadgeHuman,
    share_clicks_badge_bot: shareClicksBadgeBot,
    share_landings_human: shareLandingsHuman,
    share_landings_bot: shareLandingsBot,
    lookup_human: lookupHuman,
    lookup_bot: lookupBot,
    lookup_share_clicks_human: lookupShareClicksHuman,
    lookup_share_clicks_bot: lookupShareClicksBot,
    lookup_share_landings_human: lookupShareLandingsHuman,
    lookup_share_landings_bot: lookupShareLandingsBot,
    lookup_submit_home_human: lookupSubmitHomeHuman,
    lookup_submit_home_bot: lookupSubmitHomeBot,
    lookup_submit_ranking_human: lookupSubmitRankingHuman,
    lookup_submit_ranking_bot: lookupSubmitRankingBot,
    lookup_submit_seller_human: lookupSubmitSellerHuman,
    lookup_submit_seller_bot: lookupSubmitSellerBot,
    metrics_env: preview ? "preview-readonly" : "production",
    storage: kv ? (kv.backend === "d1" ? "d1" : "kv") : "unbound",
    // Last 30 UTC days of landings carrying src or utm_source; src wins over utm_source.
    utm_landings_utc: {window_days: 30, ...landings},
    // Every HTML landing by referer host (www. stripped); own hosts are "internal", no referer "direct".
    referer_landings_utc: refererLandingsUtc,
    // Marked checks by us (?src=internal); not part of any human or bot number above.
    internal: {
      ...Object.fromEntries(INTERNAL_COUNTERS.map((name, i) => [name, internalCounts[i]])),
      stages_30d_utc: internalStages,
    },
  };

  for (const stage of [
    "sample_report_views",
    "sample_to_lookup",
    "not_eligible_over_cap",
    "not_eligible_over_payers",
    "not_eligible_inactive",
    "landing",
  ]) {
    for (const kind of ["human", "bot"]) {
      body[stage + "_" + kind] = series.reduce((sum, row) => sum + row[stage][kind], 0);
    }
  }
  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
