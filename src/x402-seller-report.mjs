// Agent-facing x402 route for the existing 1 USDC seller report.
// Same price, payTo, asset and settlement as the lookup page's paid step.
import { terms } from "./report-payment.mjs";

export const X402_SELLER_REPORT_PATH = "/api/x402/seller-report";
export const ASSET_CHECKSUM = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const PAY_TO_CHECKSUM = "0x9bf9be52795B16B15984Cb031bA26A8718a05737";
export const DESCRIPTION =
  "CipherHouse seller report for a Base x402 payTo address: daily payer mix (human, agent, script, operator test), " +
  "daily payment counts and payer funding sources from the full live scan of the last 30 days. " +
  "Requires a completed free scan at /lookup/<address>/.";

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
    queryParams: { address: ADDRESS_FIELD },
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
// object the settlement code compares against, plus a bazaar discovery block.
export function v2Challenge(resource, error = "Payment required") {
  return {
    x402Version: 2,
    error,
    resource: { url: resource, description: DESCRIPTION, mimeType: "application/json" },
    accepts: [terms],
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
                  },
                  required: ["address"],
                },
              },
              required: ["type", "method", "queryParams"],
            },
            output: {
              type: "object",
              properties: {
                address: { type: "string" },
                report_url: { type: "string" },
                report: { type: "object" },
              },
              required: ["address", "report_url", "report"],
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

export function paymentRequired(url, address, error) {
  const resource = resourceUrl(url, address);
  return new Response(JSON.stringify(v1Body(resource, error)), {
    status: 402,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, X-PAYMENT-RESPONSE, PAYMENT-RESPONSE, X-Report-Recovery",
      "PAYMENT-REQUIRED": b64(v2Challenge(resource, error)),
    },
  });
}

export function settlementHeader(claim, network) {
  return b64({ success: true, transaction: claim.tx, network, payer: claim.payer });
}

export function discoveryManifest(origin) {
  return {
    version: 1,
    x402Version: 1,
    name: "CipherHouse x402 seller report",
    description: DESCRIPTION,
    homepage: origin + "/",
    facilitator: "https://facilitator.payai.network",
    resources: [origin + X402_SELLER_REPORT_PATH],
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
        queryParams: { address: "0x..." },
      },
    ],
  };
}
