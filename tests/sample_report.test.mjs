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
import sellers from "../public/data/sellers.json" with {type:"json"};
import sellerReports from "../data/seller_reports.json" with {type:"json"};
import {reportRows, trendReady} from "../public/live-report.js";

const read = path => readFileSync("public/" + path, "utf8");
const assets = {fetch: async req => new Response(new URL(req.url).pathname.endsWith(".json")
  ? '{"sellers":[]}' : read("lookup/index.html"))};
const address = report.pay_to;
const browser = {"user-agent":"Mozilla/5.0 Chrome/130", "accept-language":"en", "sec-fetch-mode":"navigate", "sec-fetch-dest":"document"};

test("frozen aggregate sample shares paid charts, notes, Method and appendix", async () => {
  const html = await (await sample({request:new Request("https://localhost/report/sample/"),env:{ASSETS:assets},waitUntil(){}})).text();
  // The sample-only lookup box is dropped so the shared sections compare equal.
  const sections = body => body.replace(/\n  <div class="lookup-panel[\s\S]*?\n  <\/div>/g,"")
    .split('<p class="answer">')[1].split("</section>").slice(0,4);
  assert.deepEqual(sections(html),sections(statement(address,report)));
  assert.match(html,/Sample report, snapshot 2026-12-16/);
  assert.match(html,/2026-11-20 03:06:25 to 2026-12-07 06:08:18 UTC/);
  assert.match(html,/444 payments from 120 payers/);
  assert.match(html,/Method v2.0.0/);
  // Funding fields recomputed with the item 768 labeler over the same frozen 120 payers / 444 payments.
  assert.deepEqual(report.funding,{exchange:0,bridge:0,seller:0,other:444,not_traced:0});
  assert.deepEqual(report.funding_payers,{other:120});
  assert.match(html,/<p class="fund-caption">All 444 payments were funded from wallets with no exchange or bridge link; /);
  assert.match(html,/<tr class="zero"><th scope="row"><i class="exchange"[^>]*><\/i>Exchange<\/th><td>0<\/td><td>–<\/td>/);
  assert.match(html,/<i class="other"[^>]*><\/i>Other<\/th><td>444<\/td><td>100%<\/td>/);
  assert.match(html,/<p class="answer">Script-like payers made 78\.4% of payments over these 17 days/);
  // Two inline boxes: under the top summary and right after the findings, before the notes.
  assert.equal(html.match(/data-lookup-entry="sample"/g).length,2);
  // Top box sits between the headline finding and the first chart.
  assert.ok(html.indexOf('<p class="answer">') < html.indexOf('data-lookup-pos="top"'));
  assert.ok(html.indexOf('data-lookup-pos="top"') < html.indexOf('<section class="plots">'));
  assert.match(html,/for="lookup-top">See this report for your seller</);
  assert.match(html,/for="lookup-findings">Check your own seller</);
  assert.ok(html.indexOf('class="fund') < html.indexOf('data-lookup-pos="findings"'));
  assert.ok(html.indexOf('data-lookup-pos="findings"') < html.indexOf('<section class="notes">'));
  assert.match(html,/placeholder="paste your Base seller address"/);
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
    getAttribute:name=> name==="data-lookup-pos" ? "findings" : "sample",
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
    assert.deepEqual(destinations,["/lookup/"+address+"/?src=sample&pos=findings"]);
  } finally {
    delete globalThis.window;
  }
});

test("share tags: one set per page, production host only, none on paid reports", async t => {
  t.mock.method(globalThis,"fetch",async()=>Response.json({sellers:[]}));
  const count = (html, re) => (html.match(re) || []).length;
  const tags = /<meta (?:property="og:|name="twitter:)[^>]*\/>|<link rel="canonical"[^>]*\/>|<meta name="description"[^>]*\/>/g;
  const host = "preview-og.cipherhouse-x402-classifier.pages.dev";
  const page = read("lookup/index.html");
  assert.equal(count(page, tags), 13);
  assert.match(page, /<link rel="canonical" href="https:\/\/x402\.ratingplay\.cc\/lookup\/" \/>/);
  const sampleHtml = await (await sample({request:new Request("https://"+host+"/report/sample/"),env:{ASSETS:assets},waitUntil(){}})).text();
  assert.equal(count(sampleHtml, tags), 13);
  assert.match(sampleHtml, /<link rel="canonical" href="https:\/\/x402\.ratingplay\.cc\/report\/sample\/" \/>/);
  assert.match(sampleHtml, /property="og:image" content="https:\/\/x402\.ratingplay\.cc\/report\/sample\/og\.png"/);
  assert.match(sampleHtml, /name="twitter:image" content="https:\/\/x402\.ratingplay\.cc\/report\/sample\/og\.png"/);
  assert.doesNotMatch(sampleHtml.match(tags).join(""), /pages\.dev|\/lookup\//);
  const {renderStatement} = await import("../functions/report.js");
  const paid = await (await renderStatement({ASSETS:assets}, new URL("https://"+PROD_HOST+"/report"), report, {})).text();
  assert.equal(count(paid, tags), 0);
  const dyn = await (await lookup({request:new Request("https://"+PROD_HOST+"/lookup/"+address+"/"),env:{ASSETS:assets},params:{path:[address]},waitUntil(){}})).text();
  assert.equal(count(dyn, /property="og:url"/g), 1);
  assert.equal(count(dyn, /rel="canonical"/g), 1);
  assert.match(dyn, new RegExp(`rel="canonical" href="https://x402\\.ratingplay\\.cc/lookup/${address}/"`));

  const jsonLdBlocks = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  assert.equal(jsonLdBlocks(paid).length, 0);
  for (const [html, expectedType, expectedUrl] of [
    [read("sellers/index.html"), "Dataset", "https://x402.ratingplay.cc/sellers/"],
    [page, "WebApplication", "https://x402.ratingplay.cc/lookup/"],
    [sampleHtml, "Report", "https://x402.ratingplay.cc/report/sample/"],
    [dyn, "WebApplication", `https://x402.ratingplay.cc/lookup/${address}/`],
  ]) {
    const blocks = jsonLdBlocks(html);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]["@context"], "https://schema.org");
    const node = blocks[0]["@graph"].find(n => n["@type"] === expectedType);
    assert.equal(node.url, expectedUrl);
  }
  const sellersHtml = read("sellers/index.html");
  assert.match(sellersHtml, /<meta property="og:url" content="https:\/\/x402\.ratingplay\.cc\/sellers\/" \/>/);
  assert.match(sellersHtml, /<link rel="canonical" href="https:\/\/x402\.ratingplay\.cc\/sellers\/" \/>/);
});

test("sample snapshot uses the same classes as the published sellers.json row for its payTo", async () => {
  const row = sellers.sellers.find(s => s.pay_to === address);
  assert.ok(row, "sample payTo is no longer listed in public/data/sellers.json");
  const seen = counts => Object.keys(counts).filter(k => counts[k] > 0).sort();
  // A rolling 30-day window can flip a payer's class without a method change (Dec 2026:
  // 24 payers went agent -> script). Rebuild with scripts/build_sample_report.py when this fails.
  assert.deepEqual(seen(report.payer_counts), seen(row.payer_counts));
  assert.equal(report.version, sellers.meta.heuristic_version);
  if (Date.parse(sellers.meta.generated_at) === report.generated) {
    assert.deepEqual(report.payer_counts, row.payer_counts);
    assert.deepEqual(report.daily, sellerReports.reports[address].daily);
  }
  const html = statement(address, report);
  const lead = Object.entries(row.payer_counts).filter(([k]) => k !== "insufficient_data").sort((a,b)=>b[1]-a[1])[0][0];
  const subject = {human:"Human",agent:"Agent",script:"Script",operator_test:"Operator-test"}[lead] + "-like payers";
  assert.match(html, new RegExp('<p class="answer">' + subject + ' made '));
});
