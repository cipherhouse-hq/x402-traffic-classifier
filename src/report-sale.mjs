// Sells a stored report for one signed USDC payment. Used by every route that takes a payment.
// The order, with the encrypted report in it, is stored before the facilitator may charge: a Worker can
// be stopped at any point, and then the same payment finds its report again. What happened to the money
// is read from the chain, never guessed, and a payment that may have been charged is never answered with
// a new price.
import { terms, digest } from "./report-payment.mjs";
import { findReport, openReport, seal, unseal } from "./report-store.mjs";
import { SETTLE_LEASE_MS, chainOpen, findCharge, waitForPayment } from "./payment-chain.mjs";
import { paidStatement } from "./report-metrics.mjs";
import { scanKey } from "./report-scan.mjs";

const FACILITATOR = "https://facilitator.payai.network";
const VERIFY_TIMEOUT_MS = 20_000;
const SETTLE_TIMEOUT_MS = 30_000; // Less than SETTLE_LEASE_MS.
const HASH = /^0x[0-9a-f]{64}$/;
const lower = value => String(value ?? "").toLowerCase();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Refusals that are certain before anything is sent to the chain. Every other answer without a
// transaction (a timeout, settlement_pending, a used nonce, a new code) leaves open whether money moved.
const NOT_SETTLED = new Set([
  "insufficient_funds", "invalid_exact_evm_insufficient_balance", "invalid_network", "invalid_payload",
  "invalid_payment_requirements", "invalid_scheme", "unsupported_scheme", "invalid_x402_version",
  "invalid_exact_evm_payload", "invalid_exact_evm_scheme", "invalid_exact_evm_network_mismatch",
  "invalid_exact_evm_signature", "invalid_exact_evm_payload_signature",
  "invalid_exact_evm_payload_recipient_mismatch", "invalid_exact_evm_authorization_value",
  "invalid_exact_evm_payload_authorization_value_mismatch",
  "invalid_exact_evm_payload_authorization_valid_after", "invalid_exact_evm_payload_authorization_valid_before",
]);

// Reads an x402 payment header: version 2 (PAYMENT-SIGNATURE) or 1 (X-PAYMENT). Null when it is not a
// payment at all. `acceptable(now)` says whether it may still be charged for this resource.
// `token` is made from everything that was signed and from the report id that came with the price. It
// opens the order and the report link, so it is given to the buyer and never stored readable.
export async function readPayment(raw, version, resource) {
  if (!raw || raw.length > 16384) return null;
  let p;
  try { p = JSON.parse(atob(raw)); } catch { return null; }
  const a = p?.payload?.authorization, signature = lower(p?.payload?.signature);
  if (p?.x402Version !== version || !a || !/^0x[0-9a-f]+$/.test(signature) || !/^0x[0-9a-f]{40}$/i.test(a.from) ||
      !HASH.test(lower(a.nonce)) || !/^\d+$/.test(a.validAfter) || !/^\d+$/.test(a.validBefore)) return null;
  const authorization = { from: a.from, to: a.to, value: a.value, validAfter: a.validAfter, validBefore: a.validBefore, nonce: a.nonce };
  const reportId = version === 2 && typeof p.accepted?.extra?.reportId === "string" ? p.accepted.extra.reportId : "";
  const signed = { payer: lower(a.from), nonce: lower(a.nonce), validBefore: Number(a.validBefore) };
  const token = await digest("report link:" + JSON.stringify([
    signed.payer, lower(a.to), String(a.value), a.validAfter, a.validBefore, signed.nonce, signature, reportId]));
  const sameTerms = version === 1 ? p.scheme === "exact" && p.network === "base"
    : (!p.resource || p.resource.url === resource.url) &&
      ["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds"].every(k => p.accepted?.[k] === terms[k]);
  return {
    version, signed, token, reportId,
    id: await digest(signed.payer + ":" + signed.nonce),
    acceptable: now => sameTerms && /^0x[0-9a-f]{130}$/.test(signature) && lower(a.to) === terms.payTo && a.value === terms.amount &&
      Number(a.validAfter) < now / 1000 && signed.validBefore > now / 1000 &&
      signed.validBefore <= now / 1000 + terms.maxTimeoutSeconds + 30,
    // What the facilitator gets: our own terms, without the report id.
    payload: version === 1
      ? { x402Version: 1, scheme: "exact", network: "base", payload: { signature: p.payload.signature, authorization } }
      : { x402Version: 2, resource, accepted: terms, payload: { signature: p.payload.signature, authorization } },
  };
}

// The order row keeps, in `snapshot`, when settle was last called and the sealed report with its payment.
async function readOrder(db, column, value) {
  const row = await db.prepare(`SELECT o.*, c.tx_hash AS delivered FROM report_orders o
    LEFT JOIN report_claims c ON c.authorization_id = o.authorization_id WHERE o.${column} = ?`).bind(value).first();
  return row && { ...row, ...JSON.parse(row.snapshot) };
}

async function saveSettleTime(db, order, settleAt, txHash = null) {
  const next = JSON.stringify({ ...JSON.parse(order.snapshot), settleAt, txHash });
  const { meta } = await db.prepare("UPDATE report_orders SET snapshot = ? WHERE authorization_id = ? AND snapshot = ?")
    .bind(next, order.authorization_id, order.snapshot).run();
  if (meta.changes === 1) Object.assign(order, { snapshot: next, settleAt, txHash });
  return meta.changes === 1;
}

async function facilitator(step, body, fetchFn, timeout) {
  const res = await fetchFn(FACILITATOR + step, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeout), redirect: "manual" });
  // Workers (2026-01-01) rejects redirect: "error". Never forward or trust a redirected signature.
  if (res.status >= 300 && res.status < 400) throw new Error("Facilitator redirected");
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

async function verify(body, payer, fetchFn) {
  try {
    const { ok, status, json } = await facilitator("/verify", body, fetchFn, VERIFY_TIMEOUT_MS);
    if (!ok) return status >= 500 || status === 429 || status === 408 ? "unknown" : "refused";
    if (typeof json?.isValid !== "boolean") return "unknown";
    return json.isValid && lower(json.payer) === payer ? "valid" : "refused";
  } catch { return "unknown"; }
}

async function settle(body, fetchFn) {
  try {
    const { json, status } = await facilitator("/settle", body, fetchFn, SETTLE_TIMEOUT_MS);
    const txHash = lower(json?.transaction);
    // With a hash, also next to an error, its receipt decides.
    return { txHash: HASH.test(txHash) ? txHash : null, refused: status < 500 && status !== 408 && status !== 429 && json?.success === false && NOT_SETTLED.has(json.errorReason) };
  } catch { return { txHash: null, refused: false }; }
}

// Records the delivery and counts it in one step, so the paid counter always equals the stored
// deliveries. The same transfer can only be recorded once. One transaction can pay for several
// orders, so the position of the transfer belongs to the key.
async function deliver(ctx, order, token, payment, as) {
  const { report, payer } = await unseal(order.report, token);
  if (!order.delivered) {
    const db = ctx.env.REPORT_CLAIMS, transfer = payment.txHash + ":" + payment.logIndex;
    await db.batch([
      db.prepare("UPDATE report_orders SET tx_hash = ? WHERE authorization_id = ?").bind(transfer, order.authorization_id),
      db.prepare("INSERT OR IGNORE INTO report_claims(tx_hash,report_id,authorization_id,token,snapshot) VALUES(?,?,?,?,?)")
        .bind(transfer, order.report_id, order.authorization_id, order.recovery, order.report),
      paidStatement(db, ctx.request, transfer, as),
    ]);
    order.delivered = transfer;
  }
  return { state: "paid", token, report, payer, tx: order.delivered.split(":")[0] };
}

const sellerOf = order => order.report_id.split(":")[2];

// One payment for one report. States: paid, confirming (hash received, waiting for the chain), unknown (repeat the
// same payment), conflict (the payment belongs to another order), closed, not_ready (no stored report),
// invalid (wrong terms), refused (not charged, and nothing of it can still be charged). Throws when storage is down.
export async function sellReport(ctx, { payment, address, to, store, open, as, requirements = terms,
  fetchFn = (...args) => fetch(...args), sleep = wait, now = Date.now }) {
  const { env } = ctx, db = env.REPORT_CLAIMS, { signed, token } = payment;
  const recovery = await digest(token);
  const charge = options => findCharge({ signed, order, env, fetchFn, sleep, now, ...options });
  const isOwn = () => order.recovery === recovery && sellerOf(order) === address;
  let order = await readOrder(db, "authorization_id", payment.id);
  if (order) {
    if (!isOwn()) return { state: "conflict" };
    if (order.delivered) return deliver(ctx, order, token);
    const found = await charge();
    if (found.state === "paid") return deliver(ctx, order, token, found.payment, as);
    if (found.state === "unknown") return { state: "unknown" };
    if (found.state === "dead") return { state: "refused" };
  }
  if (!open) return { state: "closed" };
  if (!payment.acceptable(now())) return { state: order ? "unknown" : "invalid" };

  let stored = null;
  if (!order) {
    stored = payment.reportId ? await openReport(store, payment.reportId, address) : await findReport(store, address, to);
    if (!stored || (to && Number(to) !== stored.report.to)) return { state: "not_ready" };
  }
  // Nothing is charged while the chain cannot be read; the same payment can come again.
  if (!await chainOpen(env, fetchFn)) return { state: "unknown" };
  const body = { x402Version: payment.version, paymentPayload: payment.payload, paymentRequirements: requirements };
  const earlierSettle = order?.settleAt || 0;
  const checked = await verify(body, signed.payer, fetchFn);
  // An earlier settle call may still go through, so no new payment is asked for.
  if (checked !== "valid") return { state: checked === "unknown" || earlierSettle ? "unknown" : "refused" };

  let taken;
  if (order) {
    taken = await saveSettleTime(db, order, now());
  } else {
    const { report } = stored, reportId = scanKey(address, report.to), settleAt = now();
    const snapshot = JSON.stringify({ v: 2, block: report.to, claimedAt: settleAt, settleAt,
      report: await seal({ report, ...signed }, token) });
    const { meta } = await db.prepare("INSERT OR IGNORE INTO report_orders(authorization_id,report_id,recovery,snapshot) VALUES(?,?,?,?)")
      .bind(payment.id, reportId, recovery, snapshot).run();
    taken = meta.changes === 1;
    if (taken) order = { authorization_id: payment.id, report_id: reportId, recovery, snapshot, ...JSON.parse(snapshot) };
  }
  if (!taken) {
    // Another call is settling the same payment, or has just done it.
    order = await readOrder(db, "authorization_id", payment.id);
    if (!order || !isOwn()) return { state: "conflict" };
    if (order.delivered) return deliver(ctx, order, token);
    const found = await charge({ wait: true });
    return found.state === "paid" ? deliver(ctx, order, token, found.payment, as) : { state: "unknown" };
  }

  const { txHash, refused } = await settle(body, fetchFn);
  if (txHash) {
    await saveSettleTime(db, order, order.settleAt, txHash);
    const found = await waitForPayment(txHash, { signed, env, fetchFn, sleep });
    if (found.state === "paid") return deliver(ctx, order, token, found.payment, as);
    if (found.state === "pending") return { state: "confirming" };
  }
  // The answer alone does not say whether the money moved. The chain does.
  const found = await charge({ wait: !refused, ownSettle: true });
  if (found.state === "paid") return deliver(ctx, order, token, found.payment, as);
  if (!refused) return { state: "unknown" };
  await saveSettleTime(db, order, earlierSettle);
  return { state: found.state === "dead" || (found.state === "unused" && !earlierSettle) ? "refused" : "unknown" };
}

// The same order by its key alone: nothing is charged here, it only looks whether the payment arrived.
// Null when there is no such order.
export async function resumeOrder(ctx, { token, address, as, fetchFn = (...args) => fetch(...args), sleep = wait, now = Date.now }) {
  const order = await readOrder(ctx.env.REPORT_CLAIMS, "recovery", await digest(token));
  if (!order || sellerOf(order) !== address) return null;
  if (order.delivered) return deliver(ctx, order, token);
  const signed = await unseal(order.report, token);
  const found = await findCharge({ signed, order, env: ctx.env, fetchFn, sleep, now });
  if (found.state === "paid") return deliver(ctx, order, token, found.payment, as);
  return { state: found.state === "dead" ? "refused" : "unknown" };
}

// The bought report behind a link. Null when the link is wrong.
export async function readDelivered(db, token) {
  const row = await db.prepare("SELECT snapshot FROM report_claims WHERE token = ?").bind(await digest(token)).first();
  return row ? (await unseal(row.snapshot, token)).report : null;
}
