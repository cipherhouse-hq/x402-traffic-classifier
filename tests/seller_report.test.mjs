import test from "node:test";
import assert from "node:assert/strict";
import { verifyReceipt, terms, simulate, previewToken } from "../src/report-payment.mjs";
import { track, funnel, source } from "../src/report-metrics.mjs";
import { offer, reportId, eligible } from "../src/report-offer.mjs";
import { agentTrend, statement, onRequestGet } from "../functions/report.js";
import { onRequestPost } from "../functions/api/seller-report.js";
import snapshot from "../data/seller_reports.json" with {type:"json"};

const [address,r] = Object.entries(snapshot.reports).find(([,v])=>eligible(v));
const base = "https://preview-seller-report.cipherhouse-x402-classifier.pages.dev";
const post = (event,host=base) => onRequestPost({request:new Request(host+"/api/seller-report?address="+address+"&event="+event,
  {method:"POST"}),env:{},waitUntil(){}});
test("offer, wait, failure, retry, paid, short window and production guard",async()=>{
  assert.match(await (await post("offer")).text(),/Get the full report/);
  const wait = await post("start");
  assert.equal(wait.status,402);
  assert.equal(JSON.parse(atob(wait.headers.get("payment-required"))).accepts[0].payTo,terms.payTo);
  assert.match(await wait.text(),/Waiting for the payment/);
  assert.match(await (await post("simulate&fail=1")).text(),/Nothing was charged.*Try again/s);
  const paid = await (await post("simulate")).text();
  assert.ok(paid.includes(await previewToken(reportId(address))));
  assert.match(paid,/Your report is ready/);
  assert.doesNotMatch(offer({daily:{"2026-01-01":{}}}),/button|USDC/);
  assert.equal((await post("simulate","https://cipherhouse-x402-classifier.pages.dev")).status,404);
  assert.equal((await onRequestGet({request:new Request(base+"/report?address="+address+"&preview=bogus")})).status,404);
});

test("no payer information in statement",()=>{
  const html = statement(address,{...r,top_payer:"private",payers:["private"]});
  assert.doesNotMatch(html,/private|top.payer|score|confidence|share button/i);
  assert.deepEqual([...new Set(html.match(/0x[a-f0-9]{40}/g))],[address]);
  assert.equal((html.match(/scope="row"/g)||[]).length,Object.keys(r.daily).length + (html.includes('class="strip"') ? 5 : 0));
});

test("sum matching logs and reject removed, failed, wrong token, recipient or replay",async()=>{
  const hash="0x"+"a".repeat(64);
  const log={address:terms.asset,topics:["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","0x"+"0".repeat(64),"0x"+terms.payTo.slice(2).padStart(64,"0")],data:"0x7a120"};
  const claims=new Map();
  const verify=(extra,id=address)=>verifyReceipt(hash,id,async()=>({transactionHash:hash,status:"0x1",logs:[log,log],...extra}),
    (tx,key)=>!claims.has(tx)&&!!claims.set(tx,key));
  for (const extra of [{removed:true},{status:"0x0"},{transactionHash:"bad"},
    ...[{removed:true},{address:"bad"},{topics:[]},{data:"oops"}].map(x=>({logs:[log,{...log,...x}]}))])
    assert.equal(await verify(extra),false);
  assert.equal(await verify({}),true);
  assert.equal(await verify({},"other"),false);
  assert.equal(await verify({}),false);
  assert.equal(await simulate(address,true),false);
});

test("source, UTC zero days, separate traffic, no request identifiers",async()=>{
  const keys=[];
  const kv={put:(name,v,{metadata})=>keys.push({name,metadata}),list:()=>({keys,list_complete:true})};
  const url="https://cipherhouse-x402-classifier.pages.dev/api/?utm_source=News";
  assert.equal(source(url+"&src=192.0.2.1"),"other");
  assert.equal(source(url+"&src=home"),"home");
  for(const headers of [{"user-agent":"Mozilla/5.0 Chrome/130.0","sec-fetch-mode":"cors","accept-language":"en"},{}]){
    for(const stage of ["lookup","report_view","pay_started","paid"])
      await track({request:new Request(url,{headers}),env:{METRICS_KV:kv}},stage);
  }
  const rows=(await funnel(kv)).filter(x=>x.src==="news");
  assert.equal(rows.length,30);
  assert.deepEqual(rows[0].lookup,{bot:0,human:0});
  for(const k of ["lookup","report_view","pay_started","paid"])
    assert.deepEqual(rows.at(-1)[k],{bot:1,human:1});
  assert.doesNotMatch(JSON.stringify(keys),/Mozilla|Chrome|192\.0|agent|address/i);
});

test("format sample dollars literally during server rendering", async () => {
  const { buildLookupHtml } = await import("../functions/lookup/[[path]].js");
  const html = buildLookupHtml('<span id="sampledKpiUsdc"></span>', {
    payTo: address, origin: base, sellersPayload: {meta:{}, sellers:[{pay_to:address, usdc_volume:4.86}]}
  });
  assert.equal(html, '<span id="sampledKpiUsdc">$4.86</span>');
});

test("isolated preview endpoints count the funnel and never write production", async () => {
  const {onRequestPost:lookup} = await import("../functions/api/lookup-event.js");
  const {onRequestGet:metrics} = await import("../functions/api/metrics.js");
  const keys = [], pending = [];
  const env = {
    METRICS_KV:{get:async()=>null,put:()=>assert.fail("production write")},
    REPORT_PREVIEW_KV:{put:(name,v,{metadata})=>keys.push({name,metadata}),list:()=>({keys,list_complete:true})}
  };
  const context = event => ({request:new Request(base+"/api/seller-report?src=preview&address="+address+"&event="+event),
    env,waitUntil:p=>pending.push(p)});
  await lookup(context("lookup"));
  for (const e of ["view","start","simulate&fail=1","simulate"]) await onRequestPost(context(e));
  await Promise.all(pending);
  const body = await (await metrics(context("metrics"))).json();
  const row = body.seller_report_utc.filter(r=>r.src==="preview").at(-1);
  assert.deepEqual([row.lookup.bot,row.report_view.bot,row.pay_started.bot,row.paid.bot],[1,1,1,1]);
});

test("coverage uses payers, shares use payments, and the sample is explicit", () => {
  const sample = {...r, daily:{"2026-11-13":{human:98,agent:0,script:0,operator_test:0,insufficient_data:0}},
    funding:{seller:0,exchange:0,bridge:0,other:39,not_traced:59},
    funding_payers:{other:5,not_traced:9}};
  const html = statement(address,sample);
  assert.match(html,/Funding traced for 5 of 14 payers/);
  assert.match(html,/39 of 98 sampled payments/);
  assert.match(html,/Not traced<\/th><td>59<\/td><td>60\.2%/);
  assert.match(html,/stratified sample of Base blocks/);
  assert.match(html,/Payments outside sampled blocks are missing/);
  for (const [checked,skipped,bar] of [[0,14,false],[1,5,false],[1,4,true]]) {
    const output = statement(address,{...sample,funding_payers:{other:checked,not_traced:skipped}});
    assert.equal(output.includes('class="strip"'),bar);
    assert.equal(output.includes('<table aria-label="Funding sources">'),bar);
    assert.ok(output.includes("Funding traced for " + checked + " of " + (checked+skipped)));
  }
});

function week(n, agent) {
  return [{n,agent}, ...Array.from({length:6}, () => ({n:0,agent:0}))];
}

test("trend needs two independent weeks of at least ten payments each", () => {
  for (const [first,last] of [[9,28],[28,9],[0,12]]) {
    const rows = [...week(first,first), ...week(90,2), ...week(60,12), ...week(last,0)];
    assert.equal(agentTrend(rows), "Too few sampled payments to show a trend over these 28 days.");
  }
  assert.match(agentTrend(week(30,25)), /Too few/);
});

test("trend compares payment-weighted shares at the ten-point boundary", () => {
  const start = week(1,1);
  start[6] = {n:9,agent:1};
  assert.match(agentTrend([...start,...week(100,29)]), /stayed about the same/);
  assert.match(agentTrend([...start,...week(100,30)]), /20\.0% in the first seven days to 30\.0%/);
  assert.match(agentTrend([...start,...week(10,1)]), /20\.0% in the first seven days to 10\.0%/);
});

test("faded payment days keep their counts and edge leaders point only to present bands", () => {
  const daily = Object.fromEntries([1,2,0,3].map((n,i)=>["2026-12-0"+(i+1),
    {human:0,agent:n,script:0,operator_test:0,insufficient_data:0}]));
  const html = statement(address,{...r,daily});
  assert.match(html,/Faded bands mark one or two sampled payments/);
  assert.equal((html.match(/<g opacity="0.28">/g)||[]).length,1);
  assert.equal((html.match(/<g>/g)||[]).length,1);
  assert.equal((html.match(/<line x1=/g)||[]).length,1);
  assert.match(html,/2026-12-02<\/th><td>2<\/td>/);
});

test("compact UTC days show only nonzero shares and empty days take one line", () => {
  const daily = Object.fromEntries([0,1,9].map((n,i)=>["2026-12-0"+(i+1),
    {human:n ? 1 : 0,agent:0,script:n===9 ? 8 : 0,operator_test:0,insufficient_data:0}]));
  const html = statement(address,{...r,daily});
  const compact = html.split('<dl class="compact-days">')[1].split('</dl>')[0];
  assert.match(compact, /<dt>2026-12-01<\/dt><dd>—<\/dd><\/div>/);
  assert.match(compact, /1 payment<\/dd><dd class="day-shares"><span>Human 100.0%/);
  assert.match(compact, /9 payments<\/dd><dd class="day-shares"><span>Script 88.9%<\/span> · <span>Human 11.1%/);
  assert.doesNotMatch(compact, /Agent|Operator test|Insufficient data/);
  assert.match(html, /<th scope="col">Operator test<\/th>/);
});
