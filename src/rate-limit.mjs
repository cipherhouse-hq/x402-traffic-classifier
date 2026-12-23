// Request caps for /api/resolve-payto, which makes our server fetch a visitor's URL.
// Cloudflare's rate limit binding is not offered to Pages Functions, so the counters are rows in
// the REPORT_CLAIMS D1 database already bound here (free plan). Without D1 they are per isolate.
import { isD1 } from "./d1-store.mjs";

export const LIMITS = [
  // Per IP first: a blocked caller never uses up the shared allowance.
  { scope: "ip", seconds: 60, max: 10 },
  { scope: "ip", seconds: 86400, max: 200 },
  { scope: "all", seconds: 60, max: 60 },
  { scope: "all", seconds: 86400, max: 2000 },
];

// One statement, so two requests cannot both take the last slot. At the cap nothing is written.
const TAKE = `INSERT INTO kv_store (ns, key, part, value, expires_at) VALUES ('rate', ?1, 0, 1, ?2)
  ON CONFLICT (ns, key, part) DO UPDATE SET value = CAST(value AS INTEGER) + 1
  WHERE CAST(value AS INTEGER) < ?3 RETURNING value`;

const memory = new Map();

function takeInMemory(key, expires, max, now) {
  if (memory.size > 5000) for (const [k, v] of memory) if (v.expires <= now) memory.delete(k);
  const row = memory.get(key) || { count: 0, expires };
  if (row.count >= max) return false;
  row.count++;
  memory.set(key, row);
  return true;
}

// An IPv6 caller usually holds a whole /64, so that is the unit.
function callerKey(ip) {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const groups = head ? head.split(":") : [];
  const rest = tail ? tail.split(":") : [];
  while (groups.length + rest.length < 8) groups.push("0");
  return [...groups, ...rest].slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}

async function hash(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Returns 0 when the request may go on, else the seconds until the full window resets.
export async function takeResolveSlot(env, request, now = Date.now()) {
  const day = Math.floor(now / 86_400_000);
  // Only a hash that changes daily is stored, never the address itself.
  const caller = await hash(`${day}:${callerKey(request.headers.get("cf-connecting-ip") || "unknown")}`);
  const db = env?.REPORT_CLAIMS;
  for (const { scope, seconds, max } of LIMITS) {
    const window = Math.floor(now / 1000 / seconds);
    const key = `${scope === "ip" ? caller : "all"}:${seconds}:${window}`;
    const expires = (window + 1) * seconds * 1000;
    let ok;
    try {
      ok = isD1(db)
        ? (await db.prepare(TAKE).bind(key, expires, max).all()).results.length > 0
        : takeInMemory(key, expires, max, now);
    } catch {
      ok = takeInMemory(key, expires, max, now);
    }
    if (!ok) return Math.max(1, Math.ceil((expires - now) / 1000));
  }
  return 0;
}
