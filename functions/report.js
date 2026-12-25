import { paymentsOpenAt } from "../src/payment-hosts.mjs";
import { FUNDING_NOTE } from "../src/x402-seller-report.mjs";
import {formatShareRoundHalfUp} from "../public/share-percent.js";
import { isProdHost } from "./_middleware.js";
import { stripShareTags, stripJsonLd } from "../src/share-tags.mjs";
import { validReport, STORED_REPORT_VERSIONS } from "../src/report-offer.mjs";
import { readDelivered } from "../src/report-sale.mjs";
import { reportRows, trendReady, windowLabel } from "../public/live-report.js";

const classes = [
  ["human","Human","human"], ["agent","Agent","agent"], ["script","Script","script"],
  ["operator_test","Operator test","optest"], ["insufficient_data","Insufficient data","insuff-fill"]
];
const funding = [["exchange","Exchange","human"],["bridge","Bridge","agent"],
  ["seller","Seller’s own wallets","optest"],["other","Other","insuff-stripe"],
  ["not_traced","Not traced","insuff-fill"]];
const sum = values => values.reduce((n,x) => n+x,0);
const pct = (n,t) => formatShareRoundHalfUp(n,t,{compact:true});
const num = n => n.toLocaleString("en-US");
const dateLabel = date => new Date(date).toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"});
const heads = names => "<thead><tr>" + names.map(n => '<th scope="col">'+n+'</th>').join("") + "</tr></thead>";

// Week-to-week change, on a full scan only (the caller never passes sampled rows). Shares are of
// classified payments: a payer that first appears late has few payments by definition, so
// insufficient_data must not move the number. No sentence when it is over 10% of either week,
// or either week has fewer than 10 classified payments.
export function classTrend(rows, key) {
  if (key === "insufficient_data" || !trendReady(rows)) return "";
  const block = days => {
    const n = sum(days.map(r => r.n)), unknown = sum(days.map(r => r.insufficient_data || 0));
    return {n, unknown, classified: n - unknown, count: sum(days.map(r => r[key]))};
  };
  const first = block(rows.slice(0, 7));
  const last = block(rows.slice(-7));
  if ([first, last].some(b => 10 * b.unknown > b.n || b.classified < 10)) return "";
  const difference = Math.abs(last.count * first.classified - first.count * last.classified);
  if (10 * difference < first.classified * last.classified)
    return ", with no clear change in its share of classified payments from the first to the last week";
  return `, going from ${pct(first.count,first.classified)} of classified payments in the first week to ${pct(last.count,last.classified)} in the last week`;
}

function finding(rows, report, sample) {
  // Labels are estimates, so every behaviour class reads "<Class>-like payers", matching og.png.
  const subjects = {human:"Human-like payers",agent:"Agent-like payers",script:"Script-like payers",
    operator_test:"Operator-test-like payers",insufficient_data:"Payers with insufficient data"};
  const [key,count] = classes.map(([k])=>[k,sum(rows.map(r=>r[k]))]).sort((a,b)=>b[1]-a[1])[0];
  const days = Math.max(1,Math.round((report.last-report.first)/86400));
  const human = report.payer_counts.human;
  const who = sample ? "payers in our sample" : "payers";
  const share = human === 0 ? (sample ? "None of the payers in our sample" : "Across the window, none of the payers")
    : `${pct(human,sum(Object.values(report.payer_counts)))} of ${who}`;
  // Block samples miss most of a payer's history, so they are never compared week to week.
  const trend = !sample && report.complete === true ? classTrend(rows,key) : "";
  return `${subjects[key]} made ${pct(count,sum(rows.map(r=>r.n)))} of ${sample ? "sampled " : ""}payments over these ${days} days${trend}. ${share} looked human.`;
}

function edgeLabels(rows) {
  const last = rows.at(-1);
  const positive = n => Number.isFinite(n) && n > 0;
  const seen = classes.filter(([key])=>rows.some(row=>positive(row[key])));
  const absent = classes.filter(c=>!seen.includes(c));
  const swatch = (key,color) => `<i class="${key}" style="background-color:var(--${color})"></i>`;
  const missing = absent.length ? `<div class="not-seen">Not seen: ${absent.map(([key,name,color],i)=>
    `<span>${swatch(key,color)}${name}${i < absent.length-1 ? "," : ""}</span>`).join(" ")}</div>` : "";

  let top = 0;
  const bands = seen.map(([key,name,color]) => {
    const height = positive(last.n) && positive(last[key]) ? 100 * last[key] / last.n : 0;
    // Seen earlier but missing on the last day: keep a swatch without a leader.
    const mid = height ? top + height / 2 : 100;
    top += height;
    const ink = {agent:"agent-ink",optest:"optest-ink","insuff-fill":"insuff-ink"}[color] || color;
    return {key,name,color,ink,mid,present:height>0};
  }).sort((a,b)=>a.mid-b.mid);
  // Monotone anchor and label positions keep the short end segments disjoint.
  let previous = -7;
  bands.forEach((band,i)=>{
    band.y = Math.min(93 - 14*(bands.length-i-1), Math.max(previous+14,band.mid));
    previous = band.y;
  });
  const leaders = bands.filter(b=>b.present).map(b=>
    `<path data-class="${b.key}" stroke="var(--${b.ink})" fill="none" d="M0 ${b.mid}h5L16 ${b.y}H24" vector-effect="non-scaling-stroke"/>`);
  const labels = bands.map(b=>`<span${b.present ? "" : ' class="unlinked"'} style="top:${b.y}%;color:var(--${b.ink})">${swatch(b.key,b.color)}${b.name}</span>`);
  return `<div class="labels"><svg viewBox="0 0 24 100" preserveAspectRatio="none" aria-hidden="true">${leaders.join("")}</svg>${labels.join("")}</div>${missing}`;
}

function charts(rows, sample) {
  const width = 840, dx = width/rows.length, max = Math.max(...rows.map(r=>r.n));
  const ticks = rows.map(({date},i) => i%7 || (i && rows.length-i < 4) ? "" :
    `<span style="left:${i*100/rows.length}%">${dateLabel(date)}</span>`).join("");
  let columns = "", bars = "", counts = "";
  rows.forEach((r,i) => {
    const x = dx*i, center = x+dx/2;
    if (!r.n) {
      columns += `<path d="M${center} 194v6" stroke="var(--ink-muted)" vector-effect="non-scaling-stroke"/>`;
      return;
    }
    if (r.n < 5) counts += `<span style="left:${center/width*100}%">${r.n}</span>`;
    let y = 0;
    columns += '<g class="day-column">';
    for (const [key,,color] of classes) {
      if (!r[key]) continue;
      const height = 200*r[key]/r.n;
      const fill = key === "insufficient_data" ? "url(#hatch)" : "var(--" + color + ")";
      columns += `<rect x="${x+dx*.055}" y="${y}" width="${dx*.89}" height="${height}" fill="${fill}"/>`;
      y += height;
    }
    columns += "</g>";
    const height = r.n*84/max;
    bars += `<rect x="${x+dx*.055}" y="${84-height}" width="${dx*.89}" height="${height}" fill="var(--human)"/>`;
  });
  return `<section class="plots"><h2>Daily payment mix</h2>
  <p>Each column shows the day’s payment mix. ${counts ? "Small counts (1–4) appear above the bars. " : ""}A tick marks zero ${sample ? "sampled " : ""}payments.${sample ? " Insufficient data means we caught a payer only once or twice in our sample." : ""}</p>
  <div class="plot"><div class="graph"><div class="scale"><span>100%</span><span>50%</span><span>0%</span></div>
  <svg viewBox="0 0 840 200" preserveAspectRatio="none" role="img" aria-label="Daily class shares, listed in the appendix">
  <defs><pattern id="hatch" width="7" height="7" patternUnits="userSpaceOnUse"><rect width="7" height="7" fill="var(--insuff-fill)"/><path d="M0 7L7 0" stroke="var(--insuff-stripe)" stroke-width="1.5"/></pattern></defs>
  ${columns}</svg><div class="small-counts">${counts}</div><div class="ticks">${ticks}</div></div>${edgeLabels(rows)}</div>
  <h2>Daily payments</h2><p>The busiest day was ${dateLabel(rows.find(r=>r.n===max).date)}, with ${num(max)} payments${sample ? " in our sample" : ""}.</p>
  <div class="plot"><div class="graph bars"><div class="scale"><span>${num(max)}</span><span>0</span></div>
  <svg viewBox="0 0 840 84" preserveAspectRatio="none" role="img" aria-label="Daily payment counts, listed in the appendix">${bars}</svg>
  <div class="ticks">${ticks}</div></div></div></section>`;
}

// One generated line under the funding bar. "Other" makes no claim about the seller: the trace is
// 1 hop, so it only says no exchange or bridge link was seen.
export function fundingCaption(fund, total) {
  if (!total) return "";
  const [key,n] = Object.entries(fund).sort((a,b)=>b[1]-a[1])[0];
  const all = `All ${num(total)} payments`;
  if (n === total) return {
    other: `${all} were funded from wallets with no exchange or bridge link; see the <a href="/#methodology">method note</a> on how many hops we trace.`,
    exchange: `${all} were funded from exchange wallets.`,
    bridge: `${all} were funded through a bridge.`,
    seller: `${all} were funded from the seller’s own wallets.`,
    not_traced: `Funding could not be traced for any of the ${num(total)} payments.`,
  }[key] || "";
  const name = Object.fromEntries(funding.map(([k,label])=>[k,label]))[key];
  return `Largest source: ${name}, ${pct(n,total)} of payments.`;
}

function fundingSection(report, total, sample) {
  const payers = sum(Object.values(report.funding_payers));
  const traced = payers - (report.funding_payers.not_traced || 0);
  const coverage = `Funding traced for ${num(traced)} of ${num(payers)} ${sample ? "sampled " : ""}payers, covering ${pct(total-report.funding.not_traced,total)} of payments.`;
  const low = 2*(total-report.funding.not_traced) < total;
  const sources = funding.map(([key,name,color]) => ({key,name,color,n:report.funding[key]})).sort((a,b)=>b.n-a.n);
  // Zero rows stay listed, muted, with "–" for the share.
  const table = `<table aria-label="Funding sources">${heads(["Source","Payments","Share"])}<tbody>${sources.map(s=>`<tr${s.n ? "" : ' class="zero"'}><th scope="row"><i class="${s.key}" style="background-color:var(--${s.color})"></i>${s.name}</th><td>${num(s.n)}</td><td>${s.n ? pct(s.n,total) : "–"}</td></tr>`).join("")}</tbody></table>`;
  const caption = fundingCaption(report.funding, total);
  const section = `<section class="${low ? "fund-low" : "fund"}"><div><h2>Funding sources</h2>
  <p>${coverage}</p>
  <div class="strip" role="img" aria-label="Funding shares by payment count">${sources.map(s=>`<div class="${s.key}" style="width:${100*s.n/total}%;background-color:var(--${s.color})"></div>`).join("")}</div>${caption ? `<p class="fund-caption">${caption}</p>` : ""}</div>
  ${low ? "" : table}</section>`;
  return {section, appendix:low ? `<h3>Funding sources</h3>${table}` : ""};
}

function compactDay(row) {
  const count = row.n ? num(row.n) + (row.n === 1 ? " payment" : " payments") : "—";
  const shares = classes.filter(([key]) => row[key] > 0)
    .sort(([a],[b]) => row[b] - row[a])
    .map(([key,name]) => `<span>${name} ${pct(row[key], row.n)}</span>`);
  return `<div><dt>${row.date}</dt><dd>${count}</dd>${shares.length
    ? `<dd class="day-shares">${shares.join(" · ")}</dd>` : ""}</div>`;
}

// Inline seller lookup on the sample report. pos tells the two boxes apart in the lookup URL;
// the funnel counts the landing as sample_to_lookup from src=sample.
function lookupBox(pos, label, note = "") {
  return `<div class="lookup-panel lookup-entry-panel sample-lookup">
    <label class="lookup-entry-label" for="lookup-${pos}">${label}</label>${note ? `\n    <p class="paid-note">${note}</p>` : ""}
    <form class="lookup-form" data-lookup-entry="sample" data-lookup-pos="${pos}" novalidate>
      <input class="lookup-input mono" id="lookup-${pos}" name="address" placeholder="paste your Base seller address" spellcheck="false" autocomplete="off">
      <button type="submit" class="lookup-submit">Scan address</button>
    </form>${pos === "top" ? `\n    <div class="lookup-examples"><button type="button" class="lookup-example-chip" data-sample-seller="sample">Try a sample seller: <span class="mono">0x2588…db63</span> <span class="lookup-example-time">~1.5 min</span></button></div>` : ""}
    <p class="lookup-validation" role="alert" hidden></p>
  </div>`;
}

// The coverage sentence follows the method version the report was built with, so stored reports and
// the frozen sample (a 2.0.0 snapshot) keep the sentence that was true for their data.
const COVERAGE_V2_0 = "Coverage is limited to Base native USDC via EIP-3009. Not counted yet: x402 v2 Permit2 payments, settlements under the usage-based <code>upto</code> scheme, and other tokens. A seller moving to those rails shows here as lower volume, not necessarily lower sales.";
const COVERAGE_V2_1 = "Coverage is limited to Base native USDC via EIP-3009 and the usage-based <code>upto</code> scheme (Permit2 upto proxy). Not counted yet: x402 v2 exact-Permit2 payments and other tokens. A seller moving to those rails shows here as lower volume, not necessarily lower sales.";
export function coverageNote(version) {
  const [major, minor] = String(version || "").split(".").map(n => parseInt(n, 10));
  return major > 2 || (major === 2 && minor >= 1) ? COVERAGE_V2_1 : COVERAGE_V2_0;
}

export function statement(address, report, sample = false, open = false) {
  const paidLine = `The paid report${open ? " (1 USDC)" : ""} is a full <span style="white-space:nowrap">30-day</span> scan of your address, not a sample.`;
  const rows = reportRows(report);
  const total = sum(rows.map(r=>r.n));
  const label = windowLabel(report);
  const funds = fundingSection(report,total,sample);
  const generated = new Date(report.generated).toISOString().slice(0,16).replace("T"," ");
  const timestamp = seconds => new Date(seconds*1000).toISOString().slice(0,19).replace("T"," ");
  const method = `<a href="/#methodology">Method v${report.version}</a>`;
  return `<main class="statement">
  <style>@page { @top-left {content: "${address}    /    ${label}";font:9pt monospace;color:#171714} }</style>
  <div class="line"><h1>${sample ? "Sample report, snapshot " + generated.slice(0,10) : "Seller report"}</h1><button id="print">Print report</button></div>
  ${sample ? `<p>Seller #${report.rank} by distinct payers in the 30-day sample on the snapshot date.</p>` : ""}
  <div class="line account"><code><span id="full">${address}</span><span id="short">${address.slice(0,8)}…${address.slice(-6)}</span></code>
  <button id="copy" aria-label="Copy full payTo address" aria-live="polite">Copy</button></div>
  <div class="line metadata"><span>${sample ? `${timestamp(report.first)} to ${timestamp(report.last)} UTC` : label}</span><span>${sample ? `Our block sample (${report.coverage}% of Base blocks):` : "Full live scan of"} ${num(total)} payments from ${num(sum(Object.values(report.payer_counts)))} payers</span>${sample ? "" : `<span>Generated ${generated} UTC</span>`}${method}<button class="print-link">Print report</button></div>
  <p class="answer">${finding(rows,report,sample)}</p>${sample ? "\n  " + lookupBox("top", "See this report for your seller",
    paidLine) : ""}${charts(rows,sample)}
  ${funds.section}${sample ? "\n  " + lookupBox("findings", "Check your own seller", paidLine) : ""}
  <section class="notes"><h2>Notes</h2><p>Payer shares count distinct addresses. Daily class shares and funding shares count payments. Classes are estimates from on-chain patterns. Agent spending limits and payment mandates (AP2, agent wallet caps) are kept off-chain, so we cannot verify them. Class labels do not prove identity. ${method}</p>
  <p>${sample ? "Funding uses the last 1.5 million blocks at most." : FUNDING_NOTE} Not traced means no incoming source was found. Other means a source was found but could not be identified. Seller links include transfers through an intermediary. Exchange estimates include high-volume funders that may also be routers or distributors.</p>
  <p>${coverageNote(report.version)}</p></section>
  <section class="appendix"><h2>Appendix</h2><p>Daily ${sample ? "sampled " : ""}payments and class shares in UTC. A dash means there were no payments.</p>
  <div class="scroll" tabindex="0" role="region" aria-label="Daily data"><table>${heads(["Date","Payments",...classes.map(c=>c[1])])}<tbody>
  ${rows.map(r=>`<tr><th scope="row">${r.date}</th><td>${num(r.n)}</td>${classes.map(([k])=>`<td>${pct(r[k],r.n)}</td>`).join("")}</tr>`).join("")}
  </tbody></table></div>
  <dl class="compact-days">${rows.map(compactDay).join("")}</dl>${funds.appendix}</section>
  ${sample ? `<script type="module" src="/lookup-entry.js?live=2"></script>` : ""}</main>
  <script>
  document.querySelectorAll("#print, .print-link").forEach(button => button.onclick = () => window.print());
  document.querySelector("#copy").onclick = async function(){
    try {await navigator.clipboard.writeText(document.querySelector("#full").textContent); this.textContent="Copied"}
    catch {this.textContent="Copy failed"}
  };
  </script></body></html>`;
}

export async function onRequestGet({request,env}) {
  const url = new URL(request.url), address = url.searchParams.get("address");
  const headers = {"Cache-Control":"private, no-store","X-Robots-Tag":"noindex, nofollow","Referrer-Policy":"no-referrer"};
  const token = url.searchParams.get("token");
  let report;
  if (isProdHost(url) && env.REPORT_CLAIMS && /^0x[a-f0-9]{40}$/.test(address) && /^[a-f0-9]{64}$/.test(token)) {
    try { report = await readDelivered(env.REPORT_CLAIMS, token); }
    catch { return new Response("Report unavailable", {status:503,headers}); }
  }
  if (!validReport(report,address,STORED_REPORT_VERSIONS))
    return new Response("Report unavailable", {status:404,headers});
  return renderStatement(env,url,report,headers);
}

const SAMPLE_URL = "https://x402.ratingplay.cc/report/sample/";
const SAMPLE_IMAGE = "https://x402.ratingplay.cc/report/sample/og.png";
const SAMPLE_TITLE = "Sample x402 seller report — CipherHouse";
const SAMPLE_DESCRIPTION = "Sample report for one Base x402 payTo address, from our block sample: daily payment mix by payer class, funding sources and method notes. Check yours free.";
const SAMPLE_TAGS = [
  `<meta name="description" content="${SAMPLE_DESCRIPTION}" />`,
  `<meta property="og:type" content="website" />`,
  `<meta property="og:url" content="${SAMPLE_URL}" />`,
  `<meta property="og:title" content="${SAMPLE_TITLE}" />`,
  `<meta property="og:description" content="${SAMPLE_DESCRIPTION}" />`,
  `<meta property="og:image" content="${SAMPLE_IMAGE}" />`,
  `<meta property="og:image:width" content="1200" />`,
  `<meta property="og:image:height" content="630" />`,
  `<meta name="twitter:card" content="summary_large_image" />`,
  `<meta name="twitter:title" content="${SAMPLE_TITLE}" />`,
  `<meta name="twitter:description" content="${SAMPLE_DESCRIPTION}" />`,
  `<meta name="twitter:image" content="${SAMPLE_IMAGE}" />`,
  `<link rel="canonical" href="${SAMPLE_URL}" />`,
  `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": "https://x402.ratingplay.cc/#organization",
        "name": "CipherHouse",
        "url": "https://cipherhouse-hq.github.io/",
        "email": "cipherhouse@ratingplay.cc",
        "sameAs": [
          "https://github.com/cipherhouse-hq",
          "https://x.com/cipher__house",
        ],
      },
      {
        "@type": "Report",
        "@id": `${SAMPLE_URL}#report`,
        "name": SAMPLE_TITLE,
        "description": SAMPLE_DESCRIPTION,
        "url": SAMPLE_URL,
        "image": SAMPLE_IMAGE,
        "isAccessibleForFree": true,
        "creator": {
          "@id": "https://x402.ratingplay.cc/#organization",
        },
      },
    ],
  })}</script>`,
].join("\n  ");

export async function renderStatement(env,url,report,headers,sample = false) {
  const base = await env.ASSETS.fetch(new Request(new URL("/lookup/index.html",url)));
  const shell = stripJsonLd(stripShareTags((await base.text()).split("<main")[0])).replace(/<title>.*?<\/title>/,`<title>${sample ? "Sample" : "Seller"} report | CipherHouse</title>`)
    .replace(/<meta name="description".*?\/>/,() => sample ? SAMPLE_TAGS : "").replace('class="lookup-page"','class="report-page"');
  return new Response(shell + statement(report.pay_to,report,sample,paymentsOpenAt(url)), {headers:{...headers,"Content-Type":"text/html; charset=utf-8"}});
}
