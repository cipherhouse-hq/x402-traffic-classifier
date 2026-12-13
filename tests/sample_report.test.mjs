import {initLookupEntryForms} from "../public/lookup-entry.js";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {onRequestGet as sample} from "../functions/report/sample.js";
import {onRequestGet as metrics} from "../functions/api/metrics.js";
import {onRequest as lookup} from "../functions/lookup/[[path]].js";
import {statement} from "../functions/report.js";
import {PROD_HOST} from "../functions/_middleware.js";
import report from "../src/sample-report.json" with {type:"json"};
import {reportRows, trendReady} from "../public/live-report.js";

const read = path => readFileSync("public/" + path, "utf8");
const assets = {fetch: async req => new Response(new URL(req.url).pathname.endsWith(".json")
  ? '{"sellers":[]}' : read("lookup/index.html"))};
const address = report.pay_to;
const browser = {"user-agent":"Mozilla/5.0 Chrome/130", "accept-language":"en", "sec-fetch-mode":"navigate", "sec-fetch-dest":"document"};

test("frozen aggregate sample shares paid charts, notes, Method and appendix", async () => {
  const html = await (await sample({request:new Request("https://localhost/report/sample/"),env:{ASSETS:assets},waitUntil(){}})).text();
  const sections = body => body.split('<p class="answer">')[1].split("</section>").slice(0,4);
  assert.deepEqual(sections(html),sections(statement(address,report)));
  assert.match(html,/Sample report, snapshot 2026-12-12/);
  assert.match(html,/2026-11-20 03:06:25 to 2026-12-07 06:08:18 UTC/);
  assert.match(html,/444 payments from 120 payers/);
  assert.match(html,/Method v2.0.0/);
  assert.match(html,/data-lookup-entry="sample"/);
  assert.doesNotMatch(html,/Full live scan of|top_payer|Why this label|payersTableBody/);
  assert.deepEqual([...new Set(html.match(/0x[a-f0-9]{40}/gi))],[address]);
  assert.ok(trendReady(reportRows(report)));
  assert.doesNotMatch(read("lookup/lookup.js"), /\d+\.\d+% sample/);
  for (const page of ["lookup","sellers"])
    assert.match(read(page+"/index.html"),/href="\/report\/sample\/">See a sample report/);
});

test("sample views and tagged landings split bots, exclude previews and zero-fill UTC", async t => {
  const keys = [];
  const env = {ASSETS:assets,METRICS_KV:{get:async()=>null,put:async(k,v,{metadata})=>keys.push({metadata}),
    list:async()=>({keys,list_complete:true})}};
  t.mock.method(globalThis,"fetch",async()=>Response.json({sellers:[]}));
  async function visit(host,headers,cf,tag="?src=sample") {
    for(const [route,path] of [[sample,"/report/sample/"],[lookup,"/lookup/"+address+"/"+tag]]){
      const request = new Request("https://"+host+path,{headers});
      request.cf=cf;
      const jobs=[];
      const response=await route({request,env,params:{path:[address]},waitUntil:p=>jobs.push(p)});
      assert.equal(response.status,200);
      await Promise.all(jobs);
    }
  }
  await visit("preview-sample-report."+PROD_HOST,browser);
  assert.equal(keys.length,0);
  await visit(PROD_HOST,browser);
  await visit(PROD_HOST,{"user-agent":"curl/8"});
  await visit(PROD_HOST,browser,{botManagement:{verifiedBot:true}});
  await visit(PROD_HOST,browser,{},"");
  const result=await (await metrics({env,request:new Request("https://"+PROD_HOST+"/api/metrics")})).json();
  assert.deepEqual([result.sample_report_views_human,result.sample_report_views_bot,result.sample_to_lookup_human,result.sample_to_lookup_bot],[2,2,1,2]);
  const rows=result.seller_report_utc.filter(row=>row.src==="sample");
  assert.equal(rows.length,30);
  assert.deepEqual(rows[0].sample_to_lookup,{human:0,bot:0});
  assert.deepEqual(rows.at(-1).sample_to_lookup,{human:1,bot:2});
});

test("sample form tags only valid lookup landings without a second submit event", () => {
  const input = {value:"invalid", focus(){}};
  const error = {};
  let submit;
  const form = {
    getAttribute:()=> "sample",
    querySelector:()=>input,
    closest:()=>({querySelector:()=>error}),
    addEventListener:(event,handler)=>{ if(event==="submit") submit=handler; }
  };
  const destinations = [];
  globalThis.window = {location:{assign:url=>destinations.push(url)}};
  try {
    initLookupEntryForms({querySelectorAll:()=>[form]});
    submit({preventDefault(){}});
    assert.equal(error.hidden,false);
    input.value = address;
    submit({preventDefault(){}});
    assert.deepEqual(destinations,["/lookup/"+address+"/?src=sample"]);
  } finally {
    delete globalThis.window;
  }
});
