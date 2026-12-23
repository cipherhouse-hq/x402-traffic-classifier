// In-memory chain only. No URL in this fixture is ever fetched over the network.
import { terms } from "../src/report-payment.mjs";
import { PUBLIC_RPC_URLS } from "../src/payment-chain.mjs";
import { FACILITATOR_MAP } from "../public/lookup/registry.js";
import { DEFAULT_LOOKBACK_BLOCKS, padAddressTopic as pad, TOPIC_AUTHORIZATION_USED, TOPIC_TRANSFER } from "../public/lookup/settlements.js";

export const address = "0x" + "11".repeat(20), payer = "0x" + "22".repeat(20);
export const to = DEFAULT_LOOKBACK_BLOCKS, rpc = "https://base-mainnet.g.alchemy.com/v2/fixture";
const hex = n => "0x" + n.toString(16);
const tx = "0x" + "ee".repeat(32), blockHash = "0x" + "ab".repeat(32);
const mined = to + 100, head = mined + 60000;
const first = Date.parse("2026-01-01T00:00Z");
const transfers = Array.from({length: 60}, (_, i) => {
  const hash = "0x" + String(i + 1).padStart(64, "0");
  return { from: payer, to: address, blockNum: hex(1 + i * 216000), hash, uniqueId: hash + ":log:0",
    rawContract: { address: terms.asset, value: "0x1" },
    metadata: { blockTimestamp: new Date(first + i * 43200000).toISOString() } };
}).reverse();

export function baseChain(mode = "success") {
  const chain = { calls: [], publicCalls: [], settlements: 0, verifies: 0, offline: false, tx, ranges: [] };
  function answer({ id, method, params: [arg, tag] }) {
    chain.calls.push(method);
    let result;
    switch (method) {
      case "eth_blockNumber": result = hex(head); break;
      case "eth_getBlockByNumber":
        result = { number: arg === "latest" ? hex(head) : arg, timestamp: hex(Math.floor(Date.now()/1000)), hash: blockHash };
        break;
      case "eth_getCode": result = "0x"; break;
      case "eth_getTransactionCount": result = "0x1"; break;
      case "eth_getTransactionByHash":
        result = { from: Object.keys(FACILITATOR_MAP)[0], to: terms.asset,
          input: "0xe3ee160e" + pad(payer).slice(2) + pad(address).slice(2) + "1".padStart(64, "0") };
        break;
      case "eth_call":
        chain.callData = arg.data;
        result = hex(Number(!!chain.receipt && (tag === "latest" || Number(tag) >= mined)));
        break;
      case "alchemy_getAssetTransfers":
        if (arg.toAddress === address) result = { transfers };
        else if (arg.toAddress === terms.payTo) result = { transfers: mode === "index-lag" ? [] :
          [{ from: payer, to: terms.payTo, hash: tx, rawContract: { address: terms.asset } }] };
        else {
          chain.ranges.push(Number(arg.toBlock) - Number(arg.fromBlock) + 1);
          result = { transfers: [] };
        }
        break;
      case "eth_getTransactionReceipt": result = arg === tx ? chain.receipt : null; break;
      case "eth_getLogs": {
        const a = Number(arg.fromBlock), b = Number(arg.toBlock);
        chain.logSpan = b - a + 1;
        result = a <= mined && b >= mined && chain.logSpan <= 10 ? [chain.receipt.logs[0]] : [];
        break;
      }
      default: throw Error("Unexpected method " + method);
    }
    return { jsonrpc: "2.0", id, result };
  }
  chain.fetch = async (url, init) => {
    const data = JSON.parse(init.body);
    if (PUBLIC_RPC_URLS.includes(url)) {
      chain.publicCalls.push(url);
      return new Response("", { status: 429 });
    }
    if (url === rpc) {
      chain.ownRequests = (chain.ownRequests || 0) + 1;
      if (chain.refuse) return chain.refuse();
      if (chain.offline) return new Response("", { status: 503 });
      return Response.json(Array.isArray(data) ? data.map(answer).reverse() : answer(data));
    }
    if (url === "https://facilitator.payai.network/verify") {
      chain.verifies++;
      return Response.json({ isValid: true, payer });
    }
    if (url !== "https://facilitator.payai.network/settle") throw Error("Unexpected request");
    chain.settlements++;
    chain.beforeSettle?.();
    const { nonce } = data.paymentPayload.payload.authorization;
    chain.receipt = { transactionHash: tx, status: "0x1", blockNumber: hex(mined), blockHash, logs: [
      { transactionHash: tx, address: terms.asset, topics: [TOPIC_AUTHORIZATION_USED, pad(payer), nonce] },
      { address: terms.asset, topics: [TOPIC_TRANSFER, pad(payer), pad(terms.payTo)], logIndex: "0x2", data: "0xf4240" },
    ] };
    if (mode === "offline") chain.offline = true;
    if (mode === "timeout" || mode === "index-lag" || mode === "offline") throw Error("Lost facilitator response");
    if (mode === "5xx") return Response.json({ success: false, errorReason: "invalid_payload" }, { status: 502 });
    if (mode === "pending") return Response.json({ success: false, errorReason: "settlement_pending", transaction: tx });
    if (mode === "nonce") return Response.json({ success: false, errorReason: "nonce_already_used" });
    return Response.json({ success: true, transaction: tx, payer, network: terms.network });
  };
  return chain;
}
