import { RpcClient, LookupError, normalizeAddress } from "../public/lookup/settlements.js";
import { USDC_BASE } from "../public/lookup/classifier.js";
import { PUBLIC_RPC_URLS } from "./payment-chain.mjs";

// Seller-report scans use the Alchemy endpoint in the BASE_RPC_URL secret first and the
// public endpoints as fallback. Public nodes throttle Cloudflare egress on wide eth_getLogs
// batches, and Alchemy's free plan caps eth_getLogs at 10 blocks, so transfer discovery
// goes through alchemy_getAssetTransfers (120 CU per page of up to 1,000 transfers).
// Free plan: 30M CU a month, about 3,000 CU per rolling 10 seconds.
export const ALCHEMY_CU = {
  eth_blockNumber: 10,
  eth_getTransactionByHash: 20,
  eth_getTransactionReceipt: 20,
  eth_getCode: 20,
  eth_getTransactionCount: 20,
  eth_getLogs: 60,
  alchemy_getAssetTransfers: 120,
};

const TRANSIENT = new Set(["RATE_LIMITED", "TIMEOUT", "NETWORK_ERROR", "INCOMPLETE"]);
const THROTTLED = /rate|limit|capacity|exceeded|429/i;

function throttled(data) {
  const items = Array.isArray(data) ? data : [data];
  return items.some(item => item?.error && (item.error.code === 429 || THROTTLED.test(String(item.error.message || ""))));
}

export class ScanRpc extends RpcClient {
  constructor(alchemyUrl, { fallbackUrls = PUBLIC_RPC_URLS, fetchFn = null } = {}) {
    super(fallbackUrls[0], fetchFn);
    this.fallbackUrls = fallbackUrls;
    this.alchemyUrl = alchemyUrl || null;
    this.cu = 0;
    this.alchemyRequests = 0;
    this.fallbacks = 0;
  }

  get alchemy() {
    return !!this.alchemyUrl;
  }

  count(payload) {
    for (const call of Array.isArray(payload) ? payload : [payload]) this.cu += ALCHEMY_CU[call.method] || 20;
  }

  // Throttled calls wait for the 10-second CU window to refill, at most twice.
  async alchemyPost(payload, waits = [2500, 5000]) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.alchemyOnce(payload);
      } catch (err) {
        if (err?.code !== "RATE_LIMITED" || attempt >= waits.length) throw err;
        await new Promise(r => setTimeout(r, waits[attempt]));
      }
    }
  }

  async alchemyOnce(payload) {
    this.alchemyRequests += 1;
    this.requestCount += 1;
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw new LookupError("TIMEOUT", "Live scan timed out.");
    let resp;
    try {
      resp = await this.fetchFn(this.alchemyUrl, {
        signal: AbortSignal.timeout(Math.min(remaining, 20000)),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      if (err?.name === "TimeoutError") throw new LookupError("TIMEOUT", "Live scan timed out.");
      throw new LookupError("NETWORK_ERROR", "Alchemy unreachable");
    }
    if (resp.status === 429 || resp.status >= 500) throw new LookupError("RATE_LIMITED", "Alchemy rate-limited");
    if (!resp.ok) throw new LookupError("RPC_ERROR", `Alchemy returned HTTP ${resp.status}`);
    const data = await resp.json();
    if (throttled(data)) throw new LookupError("RATE_LIMITED", "Alchemy rate-limited");
    this.count(payload);
    return data;
  }

  // JSON-RPC calls: Alchemy first, then every public endpoint once. An answer with an error in it does
  // not count. Log searches skip Alchemy, whose free plan refuses more than 10 blocks.
  async post(payload) {
    const calls = [].concat(payload);
    let failure;
    if (this.alchemyUrl && !calls.some(call => call.method === "eth_getLogs")) {
      try {
        const data = await this.alchemyPost(payload);
        if (![].concat(data).some(item => item?.error)) return data;
      } catch (err) {
        if (err?.code === "TIMEOUT" && this.deadline <= Date.now()) throw err;
      }
      this.fallbacks += 1;
    }
    for (this.url of this.fallbackUrls) {
      try {
        const data = await super.post(payload, 0);
        if (![].concat(data).some(item => item?.error)) return data;
        failure = new LookupError("INCOMPLETE", "Incomplete live scan. Try again later.");
      } catch (err) {
        // The next cursor tries again; a refusal of one endpoint does not end the scan.
        failure = TRANSIENT.has(err?.code) ? err : new LookupError("INCOMPLETE", err.message);
      }
    }
    throw failure;
  }

  // One page of USDC transfers. Its errors carry `index`: only Alchemy has this list.
  // The filter has fromAddress or toAddress and a block range.
  async assetTransfers(filter) {
    try {
      return await this.transferPage(filter);
    } catch (err) {
      throw Object.assign(err, { index: true });
    }
  }

  async transferPage({ fromAddress, toAddress, fromBlock, toBlock, order = "desc", pageKey = null }) {
    const params = {
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
      contractAddresses: [USDC_BASE],
      category: ["erc20"],
      withMetadata: true,
      excludeZeroValue: false,
      maxCount: "0x3e8",
      order,
    };
    if (fromAddress) params.fromAddress = fromAddress;
    if (toAddress) params.toAddress = toAddress;
    if (pageKey) params.pageKey = pageKey;
    const data = await this.alchemyPost({ jsonrpc: "2.0", id: 1, method: "alchemy_getAssetTransfers", params: [params] });
    if (data?.error) throw new LookupError("RPC_ERROR", String(data.error.message || "Alchemy error"));
    const result = data?.result;
    if (!result || !Array.isArray(result.transfers)) throw new LookupError("INCOMPLETE", "Missing transfer page.");
    return { transfers: result.transfers, pageKey: result.pageKey || null };
  }
}

// Same shape as parseTransferLog in public/lookup/settlements.js.
export function transferFromAlchemy(t) {
  if (!t || normalizeAddress(t.rawContract?.address) !== USDC_BASE) return null;
  const payer = normalizeAddress(t.from);
  const payTo = normalizeAddress(t.to);
  const parts = String(t.uniqueId || "").split(":");
  if (!payer || !payTo || parts[1] !== "log") return null;
  const raw = BigInt(t.rawContract?.value && t.rawContract.value !== "0x" ? t.rawContract.value : "0x0");
  const ts = Date.parse(t.metadata?.blockTimestamp || "");
  return {
    tx_hash: String(t.hash || "").toLowerCase(),
    block_number: parseInt(t.blockNum, 16),
    timestamp: Number.isFinite(ts) ? Math.floor(ts / 1000) : null,
    payer,
    pay_to: payTo,
    amount_usdc: Math.round((Number(raw) / 1_000_000) * 1_000_000) / 1_000_000,
    log_index: Number(parts[2]),
  };
}

export function scanRpc(env) {
  const url = String(env?.BASE_RPC_URL || "").trim();
  return new ScanRpc(/^https:\/\//.test(url) ? url : null);
}
