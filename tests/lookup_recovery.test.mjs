import test from "node:test";
import assert from "node:assert/strict";
import {lookupPayToAddress, padAddressTopic, TOPIC_TRANSFER} from "../public/lookup/settlements.js";
import {USDC_BASE} from "../public/lookup/classifier.js";
import {FACILITATOR_MAP} from "../public/lookup/registry.js";

const address = "0x"+"1".repeat(40), payer = "0x"+"2".repeat(40);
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
  for(const failure of [()=>new Response("",{status:500}),()=>Response.json({id:1,result:null})]){
    let count=0;
    await assert.rejects(scan(()=>{count++;return failure()}),{code:"INCOMPLETE"});
    assert.equal(count,3);
  }
});

test("split only oversized intervals, reorder by id and count duplicate events once",async()=>{
  const log={address:USDC_BASE,blockNumber:110000,blockTimestamp:1790000000,
    transactionHash:"0x"+"3".repeat(64),data:"0x1",logIndex:1,
    topics:[TOPIC_TRANSFER,padAddressTopic(payer),padAddressTopic(address)]};
  let split=false;
  const result=await scan(input=>{
    if(!Array.isArray(input))return Response.json({id:1,error:{code:-32602,message:"query exceeds max results 20000"}});
    if(!split){
      split=true;
      assert.deepEqual(input.map(({params:[f]})=>[Number(f.fromBlock),Number(f.toBlock)]),[[100001,125000],[125001,150000]]);
      return Response.json([{id:2,result:[]},{id:1,result:[log,log]}]);
    }
    return Response.json(input.map(({id,method})=>({id,result:{
      eth_getTransactionByHash:{from:Object.keys(FACILITATOR_MAP)[0],to:USDC_BASE,
        input:"0xe3ee160e"+padAddressTopic(payer).slice(2)+padAddressTopic(address).slice(2)+"1".padStart(64,"0")},
      eth_getCode:"0x",eth_getTransactionCount:"0x1",eth_getLogs:[]
    }[method]})));
  });
  assert.equal(result.settlements_count,1);
  assert.equal(result.scanned_from_block,100001);
});

test("missing batch members alone retry, malformed and permanent replies fail closed",async()=>{
  let n=0;
  const result=await scan(input=>{
    if(!Array.isArray(input))return Response.json({id:1,result:[]});
    n++;
    if(n===1)return Response.json([{id:2,result:[]}]);
    assert.equal(input.length,1);
    assert.equal(Number(input[0].params[0].fromBlock),50001);
    return Response.json([{id:1,result:[]}]);
  },150000);
  assert.equal(result.scanned_from_block,1);
  assert.equal(n,2);
  for(const data of [{id:1,error:{code:-32602,message:"private URL"}},{id:1,result:[{blockNumber:90000}]}]){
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
