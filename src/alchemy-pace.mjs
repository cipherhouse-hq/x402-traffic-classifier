// Keeps every Alchemy send under the free plan's throughput (300 CU a second, a 3,000 CU bucket;
// alchemy.com/docs/reference/throughput). Each request books the time its cost takes to refill and is
// sent when that time is over, so the bucket never runs dry. The bookings live in D1 because the limit
// is for the whole account: all scans share one queue.
import { LookupError } from "../public/lookup/settlements.js";
import { isD1 } from "./d1-store.mjs";

export const PACE_CU_PER_SECOND = 250;
export const MAX_QUEUE_MS = 60_000;

// No row comes back when the queue already reaches past the limit: nothing is booked.
const BOOK = `INSERT INTO kv_store (ns, key, part, value) VALUES ('rate', 'alchemy', 0, ?1 + ?2)
  ON CONFLICT (ns, key, part) DO UPDATE SET value = MAX(CAST(value AS INTEGER), ?1) + ?2
  WHERE CAST(value AS INTEGER) <= ?1 + ?3 RETURNING value`;

let memory = 0;

export function pacer(env, { now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const db = env?.REPORT_CLAIMS;
  return async (cu) => {
    const at = now(), duration = Math.ceil(cu / PACE_CU_PER_SECOND * 1000);
    let end;
    try {
      if (!isD1(db)) throw new Error("no D1");
      end = Number((await db.prepare(BOOK).bind(at, duration, MAX_QUEUE_MS).all()).results[0]?.value) || 0;
    } catch {
      end = memory <= at + MAX_QUEUE_MS ? (memory = Math.max(memory, at) + duration) : 0;
    }
    // Not sent, so not a refusal: the scan's next poll asks for its turn again.
    if (!end) throw Object.assign(new LookupError("INCOMPLETE", "Scan queue is full"), { busy: true });
    await sleep(end - at);
  };
}
