// What a report costs and where the payment goes: Base native USDC.
export const terms = {
  scheme: "exact", network: "eip155:8453", amount: "1000000", maxTimeoutSeconds: 300,
  extra: {name:"USD Coin", version:"2"},
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  payTo: "0x9bf9be52795b16b15984cb031ba26a8718a05737",
};

// The answer on every host that is not in payment-hosts.mjs. A payment already made still gets its report.
export const CLOSED_MESSAGE = "Paid reports are closed for now. Do not send a payment.";
export const closedBody = () => ({ error: "payments_closed", charged: false, message: CLOSED_MESSAGE });

export async function digest(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}
