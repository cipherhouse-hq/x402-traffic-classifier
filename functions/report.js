import { eligible, getReport, meta, preview, reportId, windowLabel } from "../src/report-offer.mjs";
import { previewToken } from "../src/report-payment.mjs";

const classes = [
  ["human","Human","human"], ["agent","Agent","agent"], ["script","Script","script"],
  ["operator_test","Operator test","optest"], ["insufficient_data","Insufficient data","insuff-fill"]
];
const funding = [["exchange","Exchange","human"],["bridge","Bridge","agent"],
  ["seller","Seller’s own wallets","optest"],["other","Other","insuff-stripe"],
  ["not_traced","Not traced","insuff-fill"]];
const sum = values => values.reduce((n,x) => n+x,0);
const pct = (n,t) => t ? (100*n/t).toFixed(1) + "%" : "—";
const num = n => n.toLocaleString("en-US");
const dateLabel = date => new Date(date).toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"});
const heads = names => "<thead><tr>" + names.map(n => '<th scope="col">'+n+'</th>').join("") + "</tr></thead>";

function finding(rows, total) {
  const agents = r => 100*r.agent/r.n;
  const start = agents(rows[0]), end = agents(rows.at(-1));
  const change = Math.abs(end-start)<2 ? "The agent share changed by less than two percentage points between the first and last days." :
    `The agent share went from ${start.toFixed(1)}% on ${dateLabel(rows[0].date)} to ${end.toFixed(1)}% on ${dateLabel(rows.at(-1).date)}.`;
  return `Over ${rows.length} days, ${pct(sum(rows.map(r=>r.human)),total)} of ${num(total)} sampled payments came from payers that look human. ${change}`;
}

function charts(rows) {
  const width = 840, dx = width/rows.length, max = Math.max(...rows.map(r=>r.n));
  const ticks = rows.map(({date},i) => i%7 ? "" :
    `<span style="left:${i*100/rows.length}%">${dateLabel(date)}</span>`).join("");
  let areas = "", bars = "";
  // Keep unsampled days empty and terminate each run at the day boundary.
  for (let i = 0; i < rows.length;) {
    if (!rows[i].n) { i++; continue; }
    const start = i;
    while (i < rows.length && rows[i].n) i++;
    const run = rows.slice(start, i);
    const offsets = run.map(() => 0);
    const edge = values => [
      [start*dx,values[0]], ...values.map((y,j)=>[(start+j+.5)*dx,y]), [i*dx,values.at(-1)]
    ];
    for (const [key,,color] of classes) {
      const upper = edge(offsets);
      run.forEach((r,j) => offsets[j] += 200*r[key]/r.n);
      const points = upper.concat(edge(offsets).reverse()).join(" ");
      const fill = key === "insufficient_data" ? "url(#hatch)" : "var(--" + color + ")";
      areas += `<polygon points="${points}" fill="${fill}"/>`;
    }
  }
  rows.forEach((r,i) => {
    if (!r.n) return;
    const x = dx*i;
    const height = r.n*84/max;
    bars += `<rect x="${x+dx*.1}" y="${84-height}" width="${dx*.8}" height="${height}" fill="var(--human)"/>`;
  });
  const labels = classes.map(([key,name,color]) =>
    `<span><i class="${key}" style="background-color:var(--${color})"></i>${name}</span>`).join("");
  return `<section class="plots"><h2>Daily payer mix</h2>
  <p>Each band shows a class’s share of that day’s payments. Gaps mark days with no sampled payments.</p>
  <div class="plot"><div class="graph"><div class="scale"><span>100%</span><span>50%</span><span>0%</span></div>
  <svg viewBox="0 0 840 200" preserveAspectRatio="none" role="img" aria-label="Daily class shares, listed in the appendix">
  <defs><pattern id="hatch" width="7" height="7" patternUnits="userSpaceOnUse"><rect width="7" height="7" fill="var(--insuff-fill)"/><path d="M0 7L7 0" stroke="var(--insuff-stripe)" stroke-width="1.5"/></pattern></defs>
  ${areas}</svg><div class="ticks">${ticks}</div></div><div class="labels">${labels}</div></div>
  <h2>Daily payments</h2><p>The busiest day was ${dateLabel(rows.find(r=>r.n===max).date)}, with ${num(max)} sampled payments.</p>
  <div class="plot"><div class="graph bars"><div class="scale"><span>${num(max)}</span><span>0</span></div>
  <svg viewBox="0 0 840 84" preserveAspectRatio="none" role="img" aria-label="Daily payment counts, listed in the appendix">${bars}</svg>
  <div class="ticks">${ticks}</div></div></div></section>`;
}

function fundingSection(report, total) {
  const payers = sum(Object.values(report.funding_payers));
  const traced = payers - (report.funding_payers.not_traced || 0);
  const coverage = `Funding traced for ${num(traced)} of ${num(payers)} payers.`;
  if (!payers || traced * 5 < payers) {
    return `<section><h2>Funding sources</h2><p>${coverage} Coverage is below 20%, so the breakdown is omitted.</p></section>`;
  }
  const sources = funding.map(([key,name,color]) => ({key,name,color,n:report.funding[key]}));
  return `<section class="fund"><div><h2>Funding sources</h2>
  <p>${coverage} They made ${num(total - report.funding.not_traced)} of ${num(total)} sampled payments.</p>
  <p>Other covers completed checks with no matching source. Not traced means no funding check was recorded.</p>
  <div class="strip" role="img" aria-label="Funding shares by payment count">${sources.map(s=>`<div class="${s.key}" style="width:${100*s.n/total}%;background-color:var(--${s.color})"></div>`).join("")}</div></div>
  <table aria-label="Funding sources">${heads(["Source","Payments","Share"])}<tbody>${sources.map(s=>`<tr><th scope="row"><i class="${s.key}" style="background-color:var(--${s.color})"></i>${s.name}</th><td>${num(s.n)}</td><td>${pct(s.n,total)}</td></tr>`).join("")}</tbody></table></section>`;
}

export function statement(address, report) {
  const rows = Object.entries(report.daily).map(([date,counts]) => ({date,...counts,n:sum(classes.map(([k])=>counts[k]))}));
  const total = sum(rows.map(r=>r.n));
  const label = windowLabel(report);
  const generated = new Date(meta.generated_at).toISOString().slice(0,16).replace("T"," ");
  const method = `<a href="/#methodology">Method v${meta.heuristic_version}</a>`;
  return `<main class="statement">
  <style>@page { @top-left {content: "${address}    /    ${label} UTC";font:9pt monospace;color:#171714} }</style>
  <div class="line"><h1>Seller report</h1><button id="print">Print report</button></div>
  <div class="line account"><code><span id="full">${address}</span><span id="short">${address.slice(0,8)}…${address.slice(-6)}</span></code>
  <button id="copy" aria-label="Copy full payTo address" aria-live="polite">Copy</button></div>
  <div class="line metadata"><span>${label} UTC</span><span>${meta.coverage_pct}% stratified sample of Base blocks</span><span>Generated ${generated} UTC</span>${method}</div>
  <p class="answer">${finding(rows,total)}</p>${charts(rows)}
  ${fundingSection(report,total)}
  <section class="notes"><h2>Notes</h2><p>This report covers a stratified sample of ${meta.coverage_pct}% of Base blocks, from the first to the last sampled payment. Payments outside sampled blocks are missing. Classes are inferred from on-chain behaviour and are not proof of identity. ${method}</p>
  <p>A trace counts a completed funding lookup, even when no inbound transfer was found. Seller links include transfers through an intermediary. Exchange estimates include high-volume funders that may also be routers or distributors.</p>
  <p>Coverage is limited to Base native USDC via EIP-3009. Not counted yet: x402 v2 Permit2 payments, settlements under the usage-based <code>upto</code> scheme, and other tokens. A seller moving to those rails shows here as lower volume, not necessarily lower sales.</p></section>
  <section class="appendix"><h2>Appendix</h2><p>Daily payments and class shares in UTC. A dash means there were no sampled payments.</p>
  <div class="scroll" tabindex="0" role="region" aria-label="Daily data"><table>${heads(["Date","Payments",...classes.map(c=>c[1])])}<tbody>
  ${rows.map(r=>`<tr><th scope="row">${r.date}</th><td>${num(r.n)}</td>${classes.map(([k])=>`<td>${pct(r[k],r.n)}</td>`).join("")}</tr>`).join("")}
  </tbody></table></div></section></main>
  <script>
  document.querySelector("#print").onclick = () => window.print();
  document.querySelector("#copy").onclick = async function(){
    try {await navigator.clipboard.writeText(document.querySelector("#full").textContent); this.textContent="Copied"}
    catch {this.textContent="Copy failed"}
  };
  </script></body></html>`;
}

export async function onRequestGet({request,env}) {
  const url = new URL(request.url), address = url.searchParams.get("address");
  const headers = {"Cache-Control":"private, no-store","X-Robots-Tag":"noindex, nofollow","Referrer-Policy":"no-referrer"};
  const report = getReport(address);
  if (!preview(url) || !/^0x[a-f0-9]{40}$/.test(address) || !eligible(report) ||
      url.searchParams.get("preview") !== await previewToken(reportId(address)))
    return new Response("Report unavailable", {status:404,headers});
  const base = await env.ASSETS.fetch(new Request(new URL("/lookup/index.html",url)));
  const shell = (await base.text()).split("<main")[0].replace(/<title>.*?<\/title>/,"<title>Seller report | CipherHouse</title>")
    .replace(/<meta name="description".*?\/>/,"").replace('class="lookup-page"','class="report-page"');
  return new Response(shell + statement(address,report), {headers:{...headers,"Content-Type":"text/html; charset=utf-8"}});
}
