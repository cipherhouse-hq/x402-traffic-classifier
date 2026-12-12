import snapshot from "../data/seller_reports.json" with {type: "json"};

export const meta = snapshot.meta;
export const getReport = address => snapshot.reports[address];
export const eligible = report => report && Object.keys(report.daily).length >= 7;
export const reportId = address => address + "/" + meta.generated_at;
export const preview = url => /^(preview-seller-report|[a-f0-9]{8})\.cipherhouse-x402-classifier\.pages\.dev$/.test(url.hostname) ||
  ["localhost", "127.0.0.1"].includes(url.hostname);

export function windowLabel(report) {
  const dates = Object.keys(report.daily);
  const format = d => new Date(d).toLocaleDateString("en-US", {month:"short", day:"numeric", timeZone:"UTC",
    ...(dates[0].slice(0,4) !== dates.at(-1).slice(0,4) && {year:"numeric"})});
  return dates.length === 1 ? format(dates[0]) + ", 1 day" :
    format(dates[0]) + " – " + format(dates.at(-1)) + ", " + dates.length + " days";
}

export function offer(report, state = "default", href = "") {
  if (!report) return "";
  const label = windowLabel(report);
  if (!eligible(report)) return `<p>Only ${label} in the sample. A full report needs at least 7 days.</p>`;
  const actions = {
    default: '<button>Get the full report (1 USDC)</button>',
    waiting: '<p>Waiting for the payment to confirm...</p><div class="progress" role="progressbar" aria-label="Waiting for confirmation"></div>',
    failed: '<p>The payment did not go through. Nothing was charged.</p><button>Try again</button>',
    paid: `<p>Your report is ready. <a href="${href}">View report</a></p>`,
  };
  return `<h3>Full report for this address</h3>
    <p>Daily payer mix, daily payment counts and where payers' funds came from, for ${label}.</p>
    <p>1 USDC, paid with x402 from your wallet. You get a link that stays and a printable version.</p>
    <p class="simulation">Preview only. Payment is simulated and your wallet stays disconnected.</p>
    ${actions[state]}`;
}
