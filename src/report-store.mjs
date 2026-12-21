// Finished reports wait here, encrypted, until they are bought. A random id is the only way to find and
// open one. It goes out with the price and comes back with the payment, and is never stored readable.
import { digest } from "./report-payment.mjs";
import { scanKey } from "./report-scan.mjs";
import { validReport } from "./report-offer.mjs";

export const UNPAID_SECONDS = 24 * 60 * 60;
const KEEP = { expirationTtl: UNPAID_SECONDS };

const key = async (secret, usage) => crypto.subtle.importKey("raw",
  await crypto.subtle.digest("SHA-256", new TextEncoder().encode("report key:" + secret)), "AES-GCM", false, [usage]);
const toBase64 = bytes => btoa(Array.from(bytes, b => String.fromCharCode(b)).join(""));
const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

export async function seal(value, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(secret, "encrypt"),
    new TextEncoder().encode(JSON.stringify(value)));
  return toBase64(iv) + "." + toBase64(new Uint8Array(sealed));
}

export async function unseal(text, secret) {
  const [iv, sealed] = text.split(".").map(fromBase64);
  return JSON.parse(new TextDecoder().decode(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await key(secret, "decrypt"), sealed)));
}

const reportName = async id => "offer:" + await digest("report name:" + id);
const scopeName = async scope => "offer_for:" + await digest("report for:" + scope);

// Stores a finished report for a day. Only after this may a price be shown for it.
export async function saveReport(store, report, latest = false) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
  const scope = scanKey(report.pay_to, report.to);
  await store.put(await reportName(id), await seal(report, id), KEEP);
  await store.put(await scopeName(scope), await seal(id, scope), KEEP);
  if (latest) await store.put("latest:" + report.pay_to, String(report.to), KEEP);
  return { id, report };
}

export async function openReport(store, id, address) {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const sealed = await store.get(await reportName(id));
  const report = sealed ? await unseal(sealed, id) : null;
  return validReport(report, address) ? { id, report } : null;
}

// The stored report of one address, up to block `to` or the latest one. Null when there is none.
export async function findReport(store, address, to) {
  const block = Number(to || await store.get("latest:" + address));
  if (!Number.isSafeInteger(block) || block <= 0) return null;
  const scope = scanKey(address, block);
  const sealed = await store.get(await scopeName(scope));
  return sealed ? openReport(store, await unseal(sealed, scope), address) : null;
}
