import { openApiDocument } from "../src/openapi.mjs";

export function onRequestGet({ request }) {
  const origin = new URL(request.url).origin;
  return new Response(JSON.stringify(openApiDocument(origin), null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
