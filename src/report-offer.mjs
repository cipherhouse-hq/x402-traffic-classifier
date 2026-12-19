import { reportRows, trendReady, windowLabel, sources } from "../public/live-report.js";
import { ALL_CLASSES, HEURISTIC_VERSION } from "../public/lookup/classifier.js";
import { sales } from "./report-payment.mjs";
import { DEFAULT_LOOKBACK_BLOCKS, MAX_SETTLEMENTS } from "../public/lookup/settlements.js";

const count = n => Number.isSafeInteger(n) && n >= 0 && n < MAX_SETTLEMENTS;
const total = obj => Object.values(obj).reduce((a,b)=>a+b,0);
const valid = (obj, keys) => obj && Object.keys(obj).length === keys.length && keys.every(k => count(obj[k]));

// Method versions a stored (already paid) report may carry and still be shown. New scans and offers
// always need the current version; a paid link made under 2.0.0 keeps working after the 2.1.0 bump.
export const STORED_REPORT_VERSIONS = Object.freeze(["2.0.0", HEURISTIC_VERSION]);

// Validate server aggregates before caching and rendering. Never retain extra fields or wallet lists.
export function validReport(r,address,versions=[HEURISTIC_VERSION]) {
  if (!r || r.complete !== true || r.pay_to !== address || !versions.includes(r.version) ||
      !count(r.payments) || !count(r.payers) || !r.payers || r.payers > r.payments ||
      !Number.isSafeInteger(r.from) || !Number.isSafeInteger(r.to) || r.from < 0 ||
      r.to-r.from+1 !== DEFAULT_LOOKBACK_BLOCKS ||
      !Number.isSafeInteger(r.generated) || r.generated < 1e12 || r.generated > Date.now()+300000 ||
      !Number.isSafeInteger(r.first) || !Number.isSafeInteger(r.last) || r.first < 1e9 ||
      r.last < r.first || r.last > r.generated/1000 + 300 || r.last-r.first > 32*86400 ||
      !valid(r.funding,sources) || !valid(r.funding_payers,sources) || !valid(r.payer_counts,ALL_CLASSES) ||
      total(r.funding)!==r.payments || total(r.funding_payers)!==r.payers || total(r.payer_counts)!==r.payers ||
      sources.some(k=>r.funding_payers[k]>r.funding[k] || !!r.funding_payers[k] !== !!r.funding[k])) return false;
  const allowed = ["daily","funding","funding_payers","first","last","pay_to","payer_counts",
    "payments","payers","from","to","complete","version","generated"];
  if (Object.keys(r).some(k=>!allowed.includes(k)) || !r.daily) return false;
  const days = Object.keys(r.daily);
  if (days.length !== Math.floor(r.last/86400)-Math.floor(r.first/86400)+1 ||
      days.some((d,i)=>d!==new Date((r.first+i*86400)*1000).toISOString().slice(0,10) || !valid(r.daily[d],ALL_CLASSES))) return false;
  const rows = reportRows(r);
  return rows[0].n>0 && rows.at(-1).n>0 && rows.reduce((n,row)=>n+row.n,0)===r.payments &&
    ALL_CLASSES.every(k=>rows.reduce((n,row)=>n+row[k],0)>=r.payer_counts[k]) && trendReady(rows);
}

export const preview = url => /^(preview-seller-report|preview-sample-report|pay-step-progress|fix-phase2-scan-resume|[a-f0-9]{8})\.cipherhouse-x402-classifier\.pages\.dev$/.test(url.hostname) ||
  ["localhost", "127.0.0.1"].includes(url.hostname);

export function offer(report, state = "default", href = "", mock = false) {
  if (!report || !validReport(report,report.pay_to)) return "";
  // While closed there is no pay button; an order already paid still shows its progress and link.
  if (sales.closed && (state === "default" || state === "failed")) return "";
  const label = windowLabel(report);
  const actions = {
    default: '<button data-umami-event="seller-report-click">Get the full report (1 USDC)</button>',
    waiting: '<p>Waiting for the payment to confirm...</p><div class="progress" role="progressbar" aria-label="Waiting for confirmation"></div>',
    failed: '<p>The payment did not go through. Nothing was charged.</p><button>Try again</button>',
    paid: `<p>Your report is ready. <a href="${href}">View report</a></p>`,
  };
  return `<h3>Full report for this address</h3>
    <p>Daily payer mix, daily payment counts and where payers' funds came from, for ${label}.</p>
    <p>1 USDC, paid with x402 from your wallet. You get a link that stays and a printable version.</p>
    ${mock ? '<p class="simulation">Preview only. Payment is simulated and your wallet stays disconnected.</p>' : ""}
    ${actions[state]}`;
}
