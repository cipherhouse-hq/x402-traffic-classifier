// Agent-facing x402 route for the existing 1 USDC seller report.
// Same price, payTo, asset and settlement as the lookup page's paid step.
import { terms } from "./report-payment.mjs";
import { paymentsOpenAt } from "./payment-hosts.mjs";

export const X402_SELLER_REPORT_PATH = "/api/x402/seller-report";
export const ASSET_CHECKSUM = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const PAY_TO_CHECKSUM = "0x9bf9be52795B16B15984Cb031bA26A8718a05737";
export const FREE_SCAN_PATH = "/api/seller-report";

// A cold scan takes 20-90 s over 15-31 requests and over 50 RPC subrequests for
// a small seller, and longer for a busy one. That does not fit one paid request,
// so buyers run the free scan first; an unscanned paid call returns 409, uncharged.
export const SCAN_NOTE =
  "Run the free scan first: POST " + FREE_SCAN_PATH + "?address=<payTo>&to=<current Base block>&event=offer " +
  "with no body, then repeat with &cursor=<response body> while it returns 202. " +
  "200 means the report is ready, 409 means the address is not eligible (over 300 payers, 5000+ transfers " +
  "or under two weeks with 10+ payments), 503 means retry later. " +
  "Then call this route with the same address and &to=<same block>. " +
  "Without a finished scan the paid call returns 409 and no payment is taken.";

export const FUNDING_NOTE = "We trace funding back up to 1.5 million Base blocks from the last payment, about 3.47 days at 200 ms per block.";

export const DESCRIPTION =
  "CipherHouse seller report for a Base x402 payTo address: daily payer mix (human, agent, script, operator test), " +
  "daily payment counts and payer funding sources from the full live scan of the last 30 days. " + FUNDING_NOTE + " " + SCAN_NOTE;

// Exact free-scan steps for one address and block, returned in the 409 body.
export function scanSteps(origin, address, to) {
  const block = Number.isSafeInteger(to) && to > 0 ? String(to) : "<current Base block>";
  const scan = origin + FREE_SCAN_PATH + "?address=" + address + "&to=" + block + "&event=offer";
  return {
    method: "POST",
    url: scan,
    body: "none",
    repeat: "While the response is 202, POST again to " + scan + "&cursor=<response body text>",
    done: "200: report ready. Retry the paid call at " + origin + X402_SELLER_REPORT_PATH +
      "?address=" + address + "&to=" + block,
    not_eligible: "409: no report can be made for this address, so do not pay",
    retry_later: "503: scan source busy, retry the same request later",
    browser: origin + "/lookup/" + address + "/",
  };
}

const ADDRESS_FIELD = {
  type: "string",
  required: true,
  description: "Seller payTo address on Base (0x followed by 40 hex characters).",
};

const COUNTS = { type: "object", description: "Counts keyed by class or source." };

// x402scan v1 outputSchema: input is an HTTP request structure, output a field map.
export const OUTPUT_SCHEMA = {
  input: {
    type: "http",
    method: "GET",
    queryParams: {
      address: ADDRESS_FIELD,
      to: { type: "string", required: false, description: "Base block the free scan used (from POST " + FREE_SCAN_PATH + "). Defaults to the latest finished scan." },
    },
  },
  output: {
    address: { type: "string", description: "The seller payTo address." },
    report_url: { type: "string", description: "Permanent link to the printable report." },
    report: {
      type: "object",
      description: "Aggregate report. No individual payer data.",
      properties: {
        pay_to: { type: "string" },
        version: { type: "string", description: "Classifier method version." },
        from: { type: "number", description: "First Base block scanned." },
        to: { type: "number", description: "Last Base block scanned." },
        first: { type: "number", description: "First payment, unix seconds." },
        last: { type: "number", description: "Last payment, unix seconds." },
        generated: { type: "number", description: "Scan time, unix milliseconds." },
        complete: { type: "boolean" },
        payments: { type: "number" },
        payers: { type: "number" },
        payer_counts: { ...COUNTS, description: "Distinct payers per class." },
        daily: { type: "object", description: "Per UTC date, payments per class." },
        funding: { ...COUNTS, description: "Payments per payer funding source." },
        funding_payers: { ...COUNTS, description: "Payers per funding source." },
      },
    },
  },
};

// Canonical resource URL on the requested host. The address is part of the
// resource so a signed v2 payment for one seller cannot be replayed for another.
export function resourceUrl(url, address) {
  const base = url.origin + X402_SELLER_REPORT_PATH;
  return address ? base + "?address=" + address : base;
}

export function v1Requirements(resource) {
  return {
    scheme: "exact",
    network: "base",
    maxAmountRequired: terms.amount,
    resource,
    description: DESCRIPTION,
    mimeType: "application/json",
    payTo: PAY_TO_CHECKSUM,
    maxTimeoutSeconds: terms.maxTimeoutSeconds,
    asset: ASSET_CHECKSUM,
    outputSchema: OUTPUT_SCHEMA,
    extra: { ...terms.extra },
  };
}

// v2 challenge (PAYMENT-REQUIRED header). accepts[] is the exact `terms`
// object the settlement code compares against, plus a bazaar discovery block. `reportId` names the stored
// report the price is for; a v2 client sends the accepted entry back unchanged.
export function v2Challenge(resource, error = "Payment required", reportId = "") {
  return {
    x402Version: 2,
    error,
    resource: { url: resource, description: DESCRIPTION, mimeType: "application/json" },
    accepts: [reportId ? { ...terms, extra: { ...terms.extra, reportId } } : terms],
    extensions: {
      bazaar: {
        info: { input: { type: "http", method: "GET" }, output: { type: "json" } },
        schema: {
          type: "object",
          properties: {
            input: {
              type: "object",
              properties: {
                type: { type: "string", const: "http" },
                method: { type: "string", const: "GET" },
                queryParams: {
                  type: "object",
                  properties: {
                    address: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$", description: ADDRESS_FIELD.description },
                    to: { type: "string", pattern: "^[0-9]+$", description: "Base block the free scan used." },
                  },
                  required: ["address"],
                },
              },
              required: ["type", "method", "queryParams"],
            },
            // Bazaar convention: output = { type, example }, the example being the response schema.
            output: {
              type: "object",
              properties: {
                type: { type: "string", const: "json" },
                example: {
                  type: "object",
                  properties: {
                    address: { type: "string" },
                    report_url: { type: "string" },
                    report: { type: "object" },
                  },
                  required: ["address", "report_url", "report"],
                },
              },
              required: ["type"],
            },
          },
        },
      },
    },
  };
}

export function v1Body(resource, error = "Payment required") {
  return { x402Version: 1, error, accepts: [v1Requirements(resource)] };
}

const b64 = obj => btoa(JSON.stringify(obj));

export function paymentRequired(url, address, error, reportId) {
  const resource = resourceUrl(url, address);
  return new Response(JSON.stringify(v1Body(resource, error)), {
    status: 402,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE, X-Report-Recovery",
      "PAYMENT-REQUIRED": b64(v2Challenge(resource, error, reportId)),
    },
  });
}

export function settlementHeader(claim, network) {
  return b64({ success: true, transaction: claim.tx, network, payer: claim.payer });
}

export const MCP_PATH = "/mcp";

// Hosted MCP server entry for discovery files. Kept out of resources[] because
// /mcp is a JSON-RPC POST endpoint, not a GET route that answers 402.
export function mcpDiscovery(origin) {
  return {
    url: origin + MCP_PATH,
    transport: "streamable-http",
    auth: "none",
    tools: [
      { name: "lookup_seller", price: "free" },
      ...(!paymentsOpenAt(origin) ? [] : [{ name: "seller_report", price: "1 USDC on Base", payment: "x402 v2 in params._meta[\"x402/payment\"] or PAYMENT-SIGNATURE" }]),
    ],
  };
}

export function discoveryManifest(origin) {
  if (!paymentsOpenAt(origin)) {
    return { version: 1, x402Version: 1, name: "CipherHouse x402 seller lookup", homepage: origin + "/",
      resources: [], mcp: mcpDiscovery(origin), endpoints: [] };
  }
  return {
    version: 1,
    x402Version: 1,
    name: "CipherHouse x402 seller report",
    description: DESCRIPTION,
    homepage: origin + "/",
    facilitator: "https://facilitator.payai.network",
    resources: [origin + X402_SELLER_REPORT_PATH],
    instructions: SCAN_NOTE,
    prerequisite: { method: "POST", url: origin + FREE_SCAN_PATH + "?address=<payTo>&to=<current Base block>&event=offer",
      note: SCAN_NOTE },
    mcp: mcpDiscovery(origin),
    endpoints: [
      {
        resource: origin + X402_SELLER_REPORT_PATH,
        method: "GET",
        description: DESCRIPTION,
        mimeType: "application/json",
        network: "base",
        asset: ASSET_CHECKSUM,
        payTo: PAY_TO_CHECKSUM,
        maxAmountRequired: terms.amount,
        priceUsd: "1.00",
        queryParams: { address: "0x...", to: "<Base block used by the free scan>" },
      },
    ],
  };
}
