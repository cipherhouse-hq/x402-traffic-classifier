// Same Base native USDC and recipient as the CipherHouse statement.
export const terms = {
  scheme: "exact", network: "eip155:8453", amount: "1000000", maxTimeoutSeconds: 300,
  extra: {name:"USD Coin", version:"2"},
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  payTo: "0x9bf9be52795b16b15984cb031ba26a8718a05737",
};

// New paid reports are closed. Finished orders keep working (recovery keys, status checks, report links).
// Tests open it to cover the paid flow; nothing in production writes to it.
export const sales = { closed: true };
export const CLOSED_MESSAGE = "Paid reports are closed for now. Do not send a payment.";
export const closedBody = () => ({ error: "payments_closed", charged: false, message: CLOSED_MESSAGE });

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

// No wallet, RPC, user-provided hash, or production storage in preview.
// Each simulated receipt is valid only for its own immutable snapshot.
export async function digest(id) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export const previewToken = id => digest("preview/" + id);

export async function simulate(id, fail) {
  const hash = "0x" + await previewToken(id);
  return verifyReceipt(hash, id, async () => ({
    transactionHash: hash, status: fail ? "0x0" : "0x1",
    logs: [{address: terms.asset, topics: [transfer, "0x" + "0".repeat(64), recipient], data: "0xf4240"}],
  }), async (tx, key) => tx === "0x" + await previewToken(key));
}
