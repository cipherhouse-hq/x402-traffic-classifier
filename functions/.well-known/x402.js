import { discoveryManifest } from "../../src/x402-seller-report.mjs";

export function onRequestGet({ request }) {
  const origin = new URL(request.url).origin;
  return new Response(JSON.stringify(discoveryManifest(origin), null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
