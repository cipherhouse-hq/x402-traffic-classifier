import { scanKey } from "../src/report-scan.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { verifyReceipt, terms, simulate } from "../src/report-payment.mjs";
import { track, funnel, source } from "../src/report-metrics.mjs";
import { offer, validReport } from "../src/report-offer.mjs";
import { classTrend, statement, onRequestGet } from "../functions/report.js";
import { onRequestPost } from "../functions/api/seller-report.js";
import { unavailable, windowLabel } from "../public/live-report.js";
import { lookupPayToAddress, padAddressTopic, TOPIC_TRANSFER, DEFAULT_LOOKBACK_BLOCKS } from "../public/lookup/settlements.js";
import { USDC_BASE } from "../public/lookup/classifier.js";
import { FACILITATOR_MAP } from "../public/lookup/registry.js";

const address = "0x" + "1".repeat(40), payer = "0x" + "2".repeat(40);
const first = Date.parse("2026-01-01T00:00Z") / 1000;
const logs = Array.from({length:60}, (_,i)=>({
  address:USDC_BASE, blockNumber:1+i*216000, blockTimestamp:first+i*43200,
  transactionHash:"0x"+String(i+1).padStart(64,"0"), data:"0x1", logIndex:0,
  topics:[TOPIC_TRANSFER,padAddressTopic(payer),padAddressTopic(address)]
}));
function rpc({missing=false}={}) {
  return async (_,options) => {
    const payload = JSON.parse(options.body);
    function reply({id,method,params}) {
      let result;
      if (method==="eth_blockNumber") result="0x"+DEFAULT_LOOKBACK_BLOCKS.toString(16);
      if (method==="eth_getLogs") {
        const {fromBlock,toBlock,topics} = params[0];
        result = topics[2] === padAddressTopic(address)
          ? logs.filter(l=>l.blockNumber>=Number(fromBlock)&&l.blockNumber<=Number(toBlock)) : [];
      }
      if (method==="eth_getTransactionByHash") result=missing ? null : {
        from:Object.keys(FACILITATOR_MAP)[0],to:USDC_BASE,
        input:"0xe3ee160e"+padAddressTopic(payer).slice(2)+padAddressTopic(address).slice(2)+"1".padStart(64,"0")
      };
      if (method==="eth_getCode") result="0x";
      if (method==="eth_getTransactionCount") result="0x1";
      return {id,result};
    }
    return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
  };
}
const scan = await lookupPayToAddress(address,{skipCache:true,fetchFn:rpc()});
const r = scan.report;
const saved = new Map();
const SELLER_REPORTS = {put:async(k,v)=>saved.set(k,v),get:async k=>JSON.parse(saved.get(k)||"null")};
const base = "https://preview-seller-report.cipherhouse-x402-classifier.pages.dev";
const post = (event,host=base,body) => onRequestPost({request:new Request(host+"/api/seller-report?address="+address+"&to="+r.to+"&event="+event,
  {method:"POST",body}),env:{SELLER_REPORTS},waitUntil(){}});
test("only complete server scans can be offered or linked, even with a valid-looking forged aggregate", async t=>{
  const forged = structuredClone(r);
  forged.payments++;
  forged.daily["2026-01-01"][Object.keys(r.payer_counts).find(k=>r.payer_counts[k])]++;
  forged.funding.not_traced++;
  assert.ok(validReport(forged,address));
  for (const event of ["offer","simulate","start"])
    assert.equal((await post(event,base,JSON.stringify(forged))).status,422);
  assert.equal(saved.size,0);
  t.mock.method(globalThis,"fetch",rpc());
  let response = await post("offer");
  assert.equal(response.status,202);
  assert.equal((await post("simulate")).status,409);
  assert.equal((await post("offer&cursor=bogus")).status,409);
  while (response.status===202) {
    const cursor = await response.text();
    assert.match(cursor,/^[a-f0-9-]{36}$/);
    response = await post("offer&cursor="+cursor);
  }
  assert.equal(response.status,200);
  const cached = await SELLER_REPORTS.get(scanKey(address,r.to));
  assert.deepEqual(cached,{...r,generated:cached.generated});
  assert.ok(!JSON.stringify(cached).includes(payer));
  assert.equal((await post("simulate",base,JSON.stringify(forged))).status,422);
  assert.deepEqual(await SELLER_REPORTS.get(scanKey(address,r.to)),cached);
});

test("offer, wait, failure, retry, paid, short window and production guard",async()=>{
  saved.set(scanKey(address,r.to),JSON.stringify(r));
  assert.match(await (await post("offer")).text(),/Get the full report/);
  const wait = await post("start");
  assert.equal(wait.status,402);
  assert.equal(JSON.parse(atob(wait.headers.get("payment-required"))).accepts[0].payTo,terms.payTo);
  assert.match(await wait.text(),/Waiting for the payment/);
  assert.match(await (await post("simulate&fail=1")).text(),/Nothing was charged.*Try again/s);
  const paid = await (await post("simulate")).text();
  const link = new URL(paid.match(/href="([^"]+)"/)[1].replace("&amp;","&"),base);
  const env = {SELLER_REPORTS,ASSETS:{fetch:()=>new Response("<html><main>")}};
  const response = await onRequestGet({request:new Request(link),env});
  const token = link.searchParams.get("preview");
  assert.deepEqual(await SELLER_REPORTS.get("verified-link:"+token),r);
  const legacy = "c".repeat(64);
  saved.set("live:"+legacy,JSON.stringify(r));
  assert.equal((await onRequestGet({request:new Request(link.href.replace(token,legacy)),env})).status,404);
  assert.equal(response.status,200);
  assert.ok((await response.text()).includes(windowLabel(r)));
  link.searchParams.set("address",payer);
  assert.equal((await onRequestGet({request:new Request(link),env})).status,404);
  assert.match(paid,/Your report is ready/);
  assert.doesNotMatch(offer({daily:{"2026-01-01":{}}}),/button|USDC/);
  assert.equal((await post("simulate","https://cipherhouse-x402-classifier.pages.dev")).status,404);
  assert.equal((await onRequestGet({request:new Request(base+"/report?address="+address+"&preview=bogus")})).status,404);
});

test("no payer information in statement",()=>{
  assert.equal(validReport({...r,payers:["private"]},address),false);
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
  saved.set(scanKey(address,r.to),JSON.stringify(r));
  const keys = [], pending = [];
  const env = {
    SELLER_REPORTS, METRICS_KV:{get:async()=>null,put:()=>assert.fail("production write")},
    REPORT_PREVIEW_KV:{put:(name,v,{metadata})=>keys.push({name,metadata}),list:()=>({keys,list_complete:true})}
  };
  const context = event => ({request:new Request(base+"/api/seller-report?src=preview&address="+address+"&to="+r.to+"&event="+event,{method:"POST"}),
    env,waitUntil:p=>pending.push(p)});
  await lookup(context("lookup"));
  for (const e of ["view","start","simulate&fail=1","simulate"]) await onRequestPost(context(e));
  await Promise.all(pending);
  const body = await (await metrics(context("metrics"))).json();
  const row = body.seller_report_utc.filter(r=>r.src==="preview").at(-1);
  assert.deepEqual([row.lookup.bot,row.report_view.bot,row.pay_started.bot,row.paid.bot],[1,1,1,1]);
});

test("one full scan supplies both windows, daily totals and private cache",()=>{
  assert.equal(scan.settlements_count,60);
  assert.equal(scan.unique_payers,1);
  assert.equal(Object.keys(r.daily).length,30);
  assert.equal(r.payments,scan.settlements_count);
  assert.deepEqual(r.payer_counts,scan.payer_counts);
  assert.equal(r.first,scan.first_timestamp);
  assert.equal(r.last,scan.last_timestamp);
  assert.ok(validReport(r,address));
  assert.ok(!JSON.stringify(r).includes(payer));
  assert.equal(windowLabel(r),"1 Jan – 30 Jan 2026, 30 days UTC");
  assert.ok(offer(r).includes(windowLabel(r)));
  assert.ok(statement(address,r).includes(windowLabel(r)));
  assert.doesNotMatch(statement(address,r),/sampled|stratified/);
  const notes = statement(address,r).split('<section class="notes">')[1].split("</section>")[0];
  assert.equal(notes.split("Classes are estimates from on-chain patterns. Agent spending limits and payment mandates (AP2, agent wallet caps) are kept off-chain, so we cannot verify them.").length,2);
  assert.doesNotMatch(notes,/Classes are inferred|verified agents?/i);
  for (const extra of [{complete:false},{from:3},{payments:2},{payerList:[payer]},{daily:{}}]) {
    assert.equal(offer({...r,...extra}),"");
  }
});

test("incomplete, capped, timed out, short or sparse scans never offer a report",async()=>{
  await assert.rejects(lookupPayToAddress(address,{skipCache:true,fetchFn:rpc({missing:true})}),/Incomplete/);
  const capped=await lookupPayToAddress(address,{skipCache:true,maxSettlements:2,fetchFn:rpc()});
  assert.match(unavailable(capped),/transfer limit/);
  assert.match(unavailable(null,{code:"RATE_LIMITED"}),/rate-limited/);
  assert.match(unavailable(null,{code:"TIMEOUT"}),/timed out/);
  assert.match(unavailable({report:{...r,daily:{}}}),/two separate weeks/);
  assert.equal(unavailable(scan),"");
  const sparse=structuredClone(r);
  for (const day of Object.values(sparse.daily).slice(0,4)) for (const k in day) day[k]=0;
  assert.match(unavailable({report:sparse}),/at least 10/);
  assert.equal(validReport(sparse,address),false);
  const res = await onRequestPost({env:{SELLER_REPORTS},request:new Request(
    base+"/api/seller-report?event=offer&address="+address,
    {method:"POST",body:JSON.stringify({...r,complete:false})})});
  assert.equal(res.status,422);
  assert.doesNotMatch(await res.text(),/button/);
});

test("funding table follows payment coverage and retains sorted zero rows",()=>{
  for(const n of [49,50]){
    const report={...r,daily:{"2026-01-01":{human:100,agent:0,script:0,operator_test:0,insufficient_data:0}},
      funding:{seller:0,exchange:0,bridge:0,other:n,not_traced:100-n}};
    const html=statement(address,report);
    assert.equal(html.indexOf('<table aria-label="Funding sources">')>html.indexOf('<section class="appendix">'),n<50);
    assert.match(html,/Exchange<\/th><td>0/);
    assert.match(html,/class="strip"/);
  }
});

const agentTrend = rows => classTrend(rows,"agent");
function week(n, agent) {
  return [{n,agent}, ...Array.from({length:6}, () => ({n:0,agent:0}))];
}

test("trend needs two independent weeks of at least ten payments each", () => {
  for (const [first,last] of [[9,28],[28,9],[0,12]]) {
    const rows = [...week(first,first), ...week(90,2), ...week(60,12), ...week(last,0)];
    assert.equal(agentTrend(rows), "");
  }
  assert.equal(agentTrend(week(30,25)), "");
});

test("trend compares payment-weighted shares at the ten-point boundary", () => {
  const start = week(1,1);
  start[6] = {n:9,agent:1};
  assert.match(agentTrend([...start,...week(100,29)]), /no clear change/);
  assert.match(agentTrend([...start,...week(100,30)]), /20\.0% in the first week to 30\.0%/);
  assert.match(agentTrend([...start,...week(10,1)]), /20\.0% in the first week to 10\.0%/);
});

test("daily columns keep empty slots, small counts, exact colors and five leaders",()=>{
  const daily = Object.fromEntries([1,2,0,5].map((n,i)=>["2026-12-0"+(i+1),
    {human:0,agent:n,script:0,operator_test:0,insufficient_data:0}]));
  const html = statement(address,{...r,daily});
  assert.equal((html.match(/class="day-column"/g)||[]).length,3);
  assert.equal((html.match(/<line x1=/g)||[]).length,5);
  assert.match(html,/fill="var\(--agent\)"/);
  assert.doesNotMatch(html,/opacity=|polygon/);
  assert.equal((html.split('class="small-counts">')[1].split("</div>")[0].match(/<span/g)||[]).length,2);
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

test("headline compares the dominant payment class while human share counts payers",()=>{
  const daily = Object.fromEntries(Object.keys(r.daily).map((d,i)=>[d,
    {script:i<7?10:8,human:i<7?0:2,agent:0,operator_test:0,insufficient_data:0}]));
  const html = statement(address,{...r,daily,payer_counts:{human:1,script:3},
    funding_payers:{other:2,not_traced:2},funding:{...r.funding,other:210,not_traced:90}});
  assert.match(html,/Scripts made 84.7% of payments over these 30 days, going from 100.0% in the first week to 80.0% in the last week. 25.0% of payers looked human/);
  assert.match(html,/Funding traced for 2 of 4 payers, covering 70.0% of payments/);
  const labels = html.split('class="labels">')[1].split('</div>')[0];
  assert.equal(labels.match(/<g stroke=/g).length,3);
  assert.match(labels,/Human.*Script.*Agent.*Operator test.*Insufficient data/);
});
