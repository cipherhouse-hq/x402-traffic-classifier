// OpenAPI discovery document for x402scan and agents (GET /openapi.json).
import { terms } from "./report-payment.mjs";
import { paymentsOpenAt } from "./payment-hosts.mjs";
import { OUTPUT_SCHEMA, ASSET_CHECKSUM, PAY_TO_CHECKSUM, X402_SELLER_REPORT_PATH, FREE_SCAN_PATH, SCAN_NOTE, FUNDING_NOTE, MCP_PATH, mcpDiscovery }
  from "./x402-seller-report.mjs";

const addressParam = {
  name: "address", in: "query", required: true,
  description: "Seller payTo address on Base (0x followed by 40 hex characters).",
  schema: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$" },
};
const toParam = (required, description) => ({
  name: "to", in: "query", required, description, schema: { type: "string", pattern: "^[0-9]+$" },
});
const errorSchema = { type: "object", properties: { error: { type: "string" }, message: { type: "string" } }, required: ["error"] };
const counts = { type: "object", additionalProperties: { type: "integer" } };

const reportSchema = {
  type: "object",
  description: OUTPUT_SCHEMA.output.report.description,
  properties: {
    pay_to: { type: "string" }, version: { type: "string" },
    from: { type: "integer" }, to: { type: "integer" }, first: { type: "integer" }, last: { type: "integer" },
    generated: { type: "integer" }, complete: { type: "boolean" },
    payments: { type: "integer" }, payers: { type: "integer" },
    payer_counts: counts, funding: counts, funding_payers: counts,
    daily: { type: "object", additionalProperties: counts },
  },
  required: ["pay_to", "from", "to", "first", "last", "payments", "payers", "payer_counts", "daily", "funding"],
};

// While paid reports are closed: only the free MCP lookup, no price and no paid path.
export function openApiDocument(origin) {
  const doc = fullDocument(origin);
  if (paymentsOpenAt(origin)) return doc;
  delete doc.paths[X402_SELLER_REPORT_PATH];
  delete doc.paths[FREE_SCAN_PATH];
  doc.info = { title: "CipherHouse x402 seller lookup", version: doc.info.version,
    description: "Free lookup of a Base x402 seller in our 30-day sample (daily updates paused), over MCP.", contact: doc.info.contact };
  doc.paths[MCP_PATH].post.description = "Tool: lookup_seller (free). initialize, tools/list and ping are free.";
  return doc;
}

function fullDocument(origin) {
  return {
    openapi: "3.1.0",
    info: {
      title: "CipherHouse x402 seller report",
      version: "1.0.0",
      description: "Paid x402 seller report for a Base payTo address, from a full 30-day live scan of its x402 USDC payments. " + FUNDING_NOTE,
      "x-guidance": "1. " + SCAN_NOTE.replace("Then call", "2. Then call") +
        " Payment: 1 USDC on Base (x402 exact scheme, v1 X-PAYMENT or v2 PAYMENT-SIGNATURE).",
      contact: { name: "CipherHouse", email: "cipherhouse@ratingplay.cc", url: origin + "/" },
    },
    servers: [{ url: origin }],
    "x-mcp": mcpDiscovery(origin),
    paths: {
      [X402_SELLER_REPORT_PATH]: {
        get: {
          operationId: "getSellerReport",
          summary: "Seller report - payer mix, daily payments and funding sources for a Base payTo",
          description: SCAN_NOTE,
          tags: ["Reports"],
          parameters: [addressParam, toParam(false, "Base block used by the free scan. Defaults to the latest finished scan.")],
          "x-payment-info": {
            price: { mode: "fixed", currency: "USD", amount: "1.000000" },
            protocols: [{ x402: {} }],
            network: "base",
            chainId: 8453,
            asset: ASSET_CHECKSUM,
            assetSymbol: "USDC",
            amount: terms.amount,
            payTo: PAY_TO_CHECKSUM,
          },
          responses: {
            200: {
              description: "Settled payment: the report. The X-PAYMENT-RESPONSE header carries the settlement.",
              content: { "application/json": { schema: {
                type: "object",
                properties: { address: { type: "string" }, report_url: { type: "string", format: "uri" }, report: reportSchema },
                required: ["address", "report_url", "report"],
              } } },
            },
            202: { description: "Waiting for Base to confirm this payment. Do not pay again. Retry with the X-Report-Recovery header." },
            400: { description: "Invalid address.", content: { "application/json": { schema: errorSchema } } },
            402: { description: "Payment Required (x402 challenge in the body and PAYMENT-REQUIRED header)." },
            409: {
              description: "No finished free scan for this address. No payment was taken. The body names the exact free scan call.",
              content: { "application/json": { schema: {
                type: "object",
                properties: { error: { type: "string", const: "report_not_ready" }, charged: { type: "boolean", const: false },
                  message: { type: "string" }, scan: { type: "object" }, lookup: { type: "string" } },
                required: ["error", "charged", "scan"],
              } } },
            },
            503: { description: "Payment status unavailable. Retry with the same signed payment or recovery key. Do not sign again.", content: { "application/json": { schema: errorSchema } } },
          },
        },
      },
      [MCP_PATH]: {
        post: {
          operationId: "mcp",
          summary: "MCP server (streamable HTTP, JSON-RPC 2.0)",
          description: "Tools: lookup_seller (free) and seller_report (1 USDC on Base via x402; an unpaid call returns " +
            "the payment requirements as an MCP tool error, pay and retry in params._meta[\"x402/payment\"] or the PAYMENT-SIGNATURE header). " +
            "initialize, tools/list and ping are free.",
          tags: ["MCP"],
          security: [],
          requestBody: { required: true, content: { "application/json": { schema: {
            type: "object",
            properties: { jsonrpc: { type: "string", const: "2.0" }, id: {}, method: { type: "string" }, params: { type: "object" } },
            required: ["jsonrpc", "method"],
          } } } },
          responses: {
            200: { description: "JSON-RPC response.", content: { "application/json": { schema: { type: "object" } } } },
            202: { description: "Notification accepted." },
            405: { description: "Only POST is supported." },
          },
        },
      },
      [FREE_SCAN_PATH]: {
        post: {
          operationId: "runFreeScan",
          summary: "Free scan - prepares the seller report (run before paying)",
          description: SCAN_NOTE,
          tags: ["Reports"],
          security: [],
          parameters: [
            addressParam,
            toParam(true, "Current Base block number. Use the same value for every step and for the paid call."),
            { name: "event", in: "query", required: true, schema: { type: "string", enum: ["offer"] } },
            { name: "cursor", in: "query", required: false, description: "Response body of the previous 202.", schema: { type: "string" } },
          ],
          responses: {
            200: { description: "Scan finished; the report can be bought.", content: { "text/html": { schema: { type: "string" } } } },
            202: { description: "Scan in progress. The body is the cursor for the next request.", content: { "text/html": { schema: { type: "string" } } } },
            409: { description: "Address not eligible for a report." },
            422: { description: "Invalid block number." },
            503: { description: "Scan source busy. Retry the same request later." },
          },
        },
      },
    },
  };
}
