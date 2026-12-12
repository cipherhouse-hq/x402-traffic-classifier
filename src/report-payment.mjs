// Same Base native USDC and recipient as the CipherHouse statement.
export const terms = {
  scheme: "exact", network: "eip155:8453", amount: "1000000", maxTimeoutSeconds: 300,
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  payTo: "0x9bf9be52795b16b15984cb031ba26a8718a05737",
};
const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const recipient = "0x" + terms.payTo.slice(2).padStart(64, "0");

export async function verifyReceipt(hash, reportId, getReceipt, claim) {
  if (!/^0x[0-9a-f]{64}$/i.test(hash)) return false;
  hash = hash.toLowerCase();
  const r = await getReceipt(hash);
  if (r?.status !== "0x1" || r.removed || r.transactionHash?.toLowerCase() !== hash ||
      !Array.isArray(r.logs)) return false;
  let sum = 0n;
  for (const l of r.logs) {
    if (!l || l.removed || l.address?.toLowerCase() !== terms.asset ||
        l.topics?.length !== 3 || l.topics[0]?.toLowerCase() !== transfer ||
        l.topics[2]?.toLowerCase() !== recipient) continue;
    if (!/^0x[0-9a-f]{1,64}$/i.test(l.data)) return false;
    sum += BigInt(l.data);
  }
  return sum >= BigInt(terms.amount) && await claim(hash, reportId);
}

// Live adapter requires report_claims(tx_hash TEXT PRIMARY KEY, report_id TEXT NOT NULL).
// A single conditional write avoids the race of a KV get followed by put.
export function claimOnce(db) {
  return async (hash, id) => {
    const result = await db.prepare(
      "INSERT INTO report_claims(tx_hash,report_id) VALUES (?,?) ON CONFLICT(tx_hash) DO NOTHING"
    ).bind(hash, id).run();
    return result.meta.changes === 1;
  };
}

// No wallet, RPC, user-provided hash, or production storage in preview.
// Each simulated receipt is valid only for its own immutable snapshot.
export async function previewToken(id) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("preview/" + id));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function simulate(id, fail) {
  const hash = "0x" + await previewToken(id);
  return verifyReceipt(hash, id, async () => ({
    transactionHash: hash, status: fail ? "0x0" : "0x1",
    logs: [{address: terms.asset, topics: [transfer, "0x" + "0".repeat(64), recipient], data: "0xf4240"}],
  }), async (tx, key) => tx === "0x" + await previewToken(key));
}
