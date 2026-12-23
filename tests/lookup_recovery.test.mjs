import test from "node:test";
import assert from "node:assert/strict";
import {lookupPayToAddress} from "../public/lookup/settlements.js";

const address = "0x"+"1".repeat(40);
function scan(respond, lookbackBlocks=50000) {
  return lookupPayToAddress(address,{skipCache:true,lookbackBlocks,fetchFn:async (_,init)=>{
    const input=JSON.parse(init.body);
    if(input.method==="eth_blockNumber") return Response.json({id:1,result:"0x249f0"});
    return respond(input);
  }});
}

test("HTTP 500 recovers on the same pinned range",async()=>{
  const calls=[];
  const result=await scan(call=>{
    calls.push(call);
    return calls.length===1 ? new Response("",{status:500}):Response.json({id:1,result:[]});
  });
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],calls[0]);
  assert.equal(result.scanned_from_block,100001);
  assert.equal(result.scanned_to_block,150000);
});

test("persistent 500 and missing log results never resolve as zero",async()=>{
  for(const failure of [()=>new Response("",{status:500})]){
    let count=0;
    await assert.rejects(scan(()=>{count++;return failure()}),{code:"INCOMPLETE"});
    assert.equal(count,3);
  }
});

test("a refusal is sent once: 403, 429, rate and size limits",async()=>{
  for(const failure of [()=>new Response("",{status:429}),()=>new Response("",{status:403}),
    ()=>Response.json({id:1,error:{code:-32005,message:"rate limit"}}),
    ()=>Response.json({id:1,error:{code:-32602,message:"query exceeds max results 20000"}})]){
    let count=0;
    await assert.rejects(scan(()=>{count++;return failure()},150000),{code:"REFUSED"});
    assert.equal(count,1);
  }
});

test("a result-size limit is not split and resent",async()=>{
  let count=0;
  await assert.rejects(scan(()=>{count++;return Response.json({id:1,error:{code:-32602,message:"query exceeds max results 20000"}})}),{refused:true});
  assert.equal(count,1);
});

test("a dropped connection is sent again; bad and missing answers are not",async()=>{
  let n=0;
  await scan(()=>{if(!n++)throw new TypeError("Failed to fetch");return Response.json({id:1,result:[]})});
  assert.equal(n,2);
  for(const data of [{id:1,result:null},{id:1,error:{code:-32603,message:"private URL"}},{id:1,result:[{blockNumber:90000}]}]){
    let calls=0;
    await assert.rejects(scan(()=>{calls++;return Response.json(data)}),e=>e.code==="INCOMPLETE"&&!e.message.includes("private"));
    assert.equal(calls,1);
  }
});

test("a refusal is not retried: 403, 429, a challenge page or a rate-limit error",async()=>{
  for(const refusal of [()=>new Response("",{status:403}),()=>new Response("",{status:429}),()=>new Response("<html>captcha</html>"),
    ()=>Response.json({id:1,error:{code:-32005,message:"rate limit exceeded"}})]){
    let count=0;
    await assert.rejects(scan(()=>{count++;return refusal()}));
    assert.equal(count,1);
  }
});
