import {terms, digest, verifyReceipt} from "./report-payment.mjs";
import {DEFAULT_RPC_URL, TOPIC_AUTHORIZATION_USED} from "../public/lookup/settlements.js";

const facilitator = "https://facilitator.payai.network";
const hash = /^0x[0-9a-f]{64}$/i;
const address = /^0x[0-9a-f]{40}$/i;
const confirmations = 3;

// Shared EIP-3009 authorization checks for v1 and v2 payloads.
function validAuthorization(payload) {
  const a = payload?.authorization, now = Math.floor(Date.now()/1000);
  return !!a && /^0x[0-9a-f]{130}$/i.test(payload.signature) && address.test(a.from) &&
    typeof a.to === "string" && a.to.toLowerCase() === terms.payTo && a.value === terms.amount && hash.test(a.nonce) &&
    /^\d+$/.test(a.validAfter) && /^\d+$/.test(a.validBefore) &&
    Number(a.validAfter) < now && Number(a.validBefore) > now && Number(a.validBefore) <= now+terms.maxTimeoutSeconds+30;
}

export function decodePayment(raw, resource) {
  if (!raw || raw.length > 16384) return null;
  try {
    const p = JSON.parse(atob(raw));
    if (p.x402Version !== 2 || (p.resource && p.resource.url !== resource.url) ||
        !["scheme","network","asset","amount","payTo","maxTimeoutSeconds"].every(k=>p.accepted[k]===terms[k]) ||
        !validAuthorization(p.payload))
      return null;
    const a = p.payload.authorization;
    return {x402Version:2,resource,accepted:terms,payload:{signature:p.payload.signature,authorization:a}};
  } catch { return null; }
}

// Legacy x402 v1 X-PAYMENT header: same USDC authorization, v1 envelope.
export function decodePaymentV1(raw) {
  if (!raw || raw.length > 16384) return null;
  try {
    const p = JSON.parse(atob(raw));
    if (p.x402Version !== 1 || p.scheme !== "exact" || p.network !== "base" || !validAuthorization(p.payload))
      return null;
    const a = p.payload.authorization;
    return {x402Version:1,scheme:"exact",network:"base",payload:{signature:p.payload.signature,authorization:a}};
  } catch { return null; }
}

async function post(url, data) {
  const response = await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify(data),signal:AbortSignal.timeout(20000),redirect:"error"});
  if (!response.ok) throw Error("Payment service unavailable");
  return response.json();
}

async function rpc(method,params) {
  const data = await post(DEFAULT_RPC_URL,{jsonrpc:"2.0",id:1,method,params});
  if (data.error) throw Error("Base unavailable");
  return data.result;
}

const authId = (from,nonce) => digest((from+":"+nonce).toLowerCase());

// A public transaction hash is never a credential. Only the facilitator can
// supply the transaction, and its USDC nonce must match the reserved signature.
export async function openOrder(db, reportId, report, payment, recovery, requirements = terms) {
  const {from,nonce} = payment.payload.authorization;
  const id = await authId(from,nonce);
  const v1 = payment.x402Version === 1;
  const body = {x402Version:v1 ? 1 : 2,paymentPayload:payment,paymentRequirements:requirements};
  let verification;
  try { verification = await post(facilitator+"/verify",body); }
  catch { return false; } // No settlement attempted.
  if (verification.isValid !== true || verification.payer?.toLowerCase() !== from.toLowerCase()) return false;
  const reserved = await db.prepare("INSERT OR IGNORE INTO report_orders(authorization_id,report_id,recovery,snapshot) VALUES(?,?,?,?)")
    .bind(id,reportId,recovery,JSON.stringify(report)).run();
  if (reserved.meta.changes !== 1) return false;
  const result = await post(facilitator+"/settle",body);
  if (result.success !== true || result.network !== (v1 ? "base" : terms.network) || !hash.test(result.transaction))
    throw Error("Settlement not confirmed");
  await db.prepare("UPDATE report_orders SET tx_hash=? WHERE authorization_id=?")
    .bind(result.transaction.toLowerCase(),id).run();
  return true;
}

export async function confirmed(order, read=rpc) {
  const tx = order.tx_hash;
  if (!hash.test(tx)) return false;
  const receipt = await read("eth_getTransactionReceipt",[tx]);
  if (!hash.test(receipt?.blockHash) || !/^0x[0-9a-f]+$/i.test(receipt.blockNumber) ||
      !Array.isArray(receipt.logs)) return false;
  const height = Number(receipt.blockNumber);
  const head = Number(await read("eth_blockNumber",[]));
  if (!Number.isSafeInteger(head) || !Number.isSafeInteger(height) || height<1 || head-height+1<confirmations) return false;
  const block = await read("eth_getBlockByNumber",[receipt.blockNumber,false]);
  if (block?.hash !== receipt.blockHash) return false;
  for (const l of receipt.logs) {
    if (l?.removed || l?.address?.toLowerCase()!==terms.asset ||
        l.topics?.[0]?.toLowerCase()!==TOPIC_AUTHORIZATION_USED ||
        !hash.test(l.topics[1]) || !hash.test(l.topics[2])) continue;
    const payer = "0x"+l.topics[1].slice(-40);
    if (await authId(payer,l.topics[2]) !== order.authorization_id) continue;
    return await verifyReceipt(tx,order.report_id,async()=>receipt,async()=>true) ? payer : false;
  }
  return false;
}

// If the facilitator response was lost, the browser can supply the public
// authorization fields. Their digest must match the pre-settlement reservation.
async function recoverTransaction(db, order, hint) {
  const [payer,nonce] = hint.split(":");
  if (!address.test(payer) || !hash.test(nonce) || await authId(payer,nonce)!==order.authorization_id) return;
  const head = Number(await rpc("eth_blockNumber",[]));
  const logs = await rpc("eth_getLogs",[{address:terms.asset,
    fromBlock:"0x"+(head-49999).toString(16),toBlock:"0x"+head.toString(16),
    topics:[TOPIC_AUTHORIZATION_USED,"0x"+payer.slice(2).padStart(64,"0"),nonce]}]);
  const tx = logs?.find(l=>!l.removed)?.transactionHash;
  if (!hash.test(tx)) return;
  await db.prepare("UPDATE report_orders SET tx_hash=? WHERE authorization_id=? AND tx_hash IS NULL")
    .bind(tx.toLowerCase(),order.authorization_id).run();
  order.tx_hash = tx.toLowerCase();
}

export async function finishOrder(db,reportId,recovery,hint) {
  const order = await db.prepare("SELECT * FROM report_orders WHERE recovery=? AND report_id=?")
    .bind(recovery,reportId).first();
  if (!order) return null;
  const lookup = () => db.prepare("SELECT token FROM report_claims WHERE authorization_id=? AND report_id=?")
    .bind(order.authorization_id,reportId).first();
  const previous = await lookup();
  if (previous) return {...previous,tx:order.tx_hash,fresh:false};
  if (!order.tx_hash && hint) await recoverTransaction(db,order,hint);
  const payer = await confirmed(order);
  if (!payer) return null;
  const token = await digest(crypto.randomUUID()+crypto.randomUUID());
  const saved = await db.prepare("INSERT OR IGNORE INTO report_claims(tx_hash,report_id,authorization_id,token,snapshot) VALUES(?,?,?,?,?)")
    .bind(order.tx_hash,reportId,order.authorization_id,token,order.snapshot).run();
  const claim = await lookup();
  return claim && {...claim,tx:order.tx_hash,payer,fresh:saved.meta.changes===1};
}
