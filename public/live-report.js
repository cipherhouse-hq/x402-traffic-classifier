import {ALL_CLASSES, HEURISTIC_VERSION, HIGH_NONCE_FUNDER_CUTOFF} from "./lookup/classifier.js";

export const sources = ["exchange","bridge","seller","other","not_traced"];
const exchanges = new Set(["0x05e3a758fdd29d28435019ac453297ea37b61b62","0x20fe51a9229eef2cf8ad9e89d91cab9312cf3b7a"]);
const bridge = "0x09aea4b2242abc8bb4bb78d537a67a245a7bec64";
// The report scan stops above this many payers (src/report-scan.mjs uses the same constant).
export const MAX_PAYERS = 300;
export const OVER_PAYERS_MESSAGE = `Full report unavailable because this seller has more than ${MAX_PAYERS} payers.`;
const zero = keys => Object.fromEntries(keys.map(k=>[k,0]));
const date = seconds => new Date(seconds*1000).toISOString().slice(0,10);

function fundingType(payer, scan, traces) {
  const match = traces.operatorTestMatches.get(payer);
  if (match?.pay_to === scan.pay_to && ["direct_payto_funder","single_seller_first_hop"].includes(match.rule))
    return "seller";
  const funders = traces.payerFundersMap.get(payer);
  if (!funders?.size) return "not_traced";
  if (funders.has(bridge)) return "bridge";
  for (const f of funders) {
    if (exchanges.has(f) || traces.excludedFunders.has(f) ||
        traces.payerProfiles.get(f)?.nonce >= HIGH_NONCE_FUNDER_CUTOFF) return "exchange";
  }
  return "other";
}

// Project the very same verified settlement list and classifications as the free lookup.
// Each side computes this projection independently.
export function liveReport(scan, settlements, traces) {
  if (scan.truncated || !scan.settlements_count || settlements.length !== scan.settlements_count) return null;
  const daily = {};
  const first = scan.first_timestamp, last = scan.last_timestamp;
  if (last < first || last-first > 32*86400) return null;
  for (let day = first - first%86400; day <= last; day+=86400) daily[date(day)] = zero(ALL_CLASSES);
  const funding = zero(sources), funding_payers = zero(sources);
  const labels = new Map();
  for (const payer of scan.payers) {
    const type = fundingType(payer.address, scan, traces);
    funding_payers[type]++;
    labels.set(payer.address,{type, label:payer.class});
  }
  for (const event of settlements) {
    const {type,label} = labels.get(event.payer);
    daily[date(event.timestamp)][label]++;
    funding[type]++;
  }
  return {daily, funding, funding_payers, first, last, pay_to:scan.pay_to,
    payer_counts:scan.payer_counts, payments:scan.settlements_count, payers:scan.unique_payers,
    from:scan.scanned_from_block, to:scan.scanned_to_block, complete:true,
    version:HEURISTIC_VERSION, generated:Date.now()};
}

export function windowLabel(report) {
  const start = new Date(report.first*1000), end = new Date(report.last*1000);
  const fmt = (d,year) => d.toLocaleDateString("en-GB", {
    timeZone:"UTC", day:"numeric", month:"short", ...(year && {year:"numeric"})
  });
  const days = Math.max(1,Math.round((report.last-report.first)/86400));
  return `${fmt(start,start.getUTCFullYear()!==end.getUTCFullYear())} – ${fmt(end,true)}, ${days} ${days===1?"day":"days"} UTC`;
}

export function trendReady(rows) {
  const enough = block => block.reduce((n,r)=>n+r.n,0) >= 10;
  return rows.length >= 14 && enough(rows.slice(0,7)) && enough(rows.slice(-7));
}

export function reportRows(report) {
  return Object.entries(report.daily).map(([date,counts])=>({date,...counts,
    n:ALL_CLASSES.reduce((n,k)=>n+counts[k],0)}));
}

export function ineligibleReason(scan, error) {
  if (error || !scan || scan.settlements_count === 0) return "";
  if (scan.truncated) return "over_cap";
  if (!scan.report?.complete) return "";
  if (scan.unique_payers > MAX_PAYERS) return "over_payers";
  const rows = reportRows(scan.report);
  if (rows.length < 14 || !trendReady(rows)) return "inactive";
  return "";
}

export function unavailable(scan, error) {
  if (error?.code === "RATE_LIMITED") return "Full report unavailable because the live scan was rate-limited.";
  if (error?.code === "TIMEOUT") return "Full report unavailable because the live scan timed out.";
  if (scan?.settlements_count === 0) return "Full report unavailable because the live scan found no payments.";
  if (scan?.truncated) return "Full report unavailable because the live scan reached its transfer limit.";
  if (!scan?.report?.complete) return "Full report unavailable because the live scan did not return a complete window.";
  if (scan.unique_payers > MAX_PAYERS) return OVER_PAYERS_MESSAGE;
  const rows = reportRows(scan.report);
  if (rows.length < 14) return "A full report needs two separate weeks of live data.";
  if (!trendReady(rows)) return "A full report needs at least 10 payments in both the first and last seven days.";
  return "";
}
