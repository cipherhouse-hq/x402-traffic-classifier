import { resolvePayTo, ResolveError } from "../../src/resolve-payto.mjs";
import { takeResolveSlot } from "../../src/rate-limit.mjs";

// POST so the pasted URL, which may carry a token, stays out of access logs. It is not stored.
const reply = (body, status, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
});

export async function onRequestPost({ request, env }) {
  // Our own page only: a JSON content type forces a preflight on any other origin.
  const origin = request.headers.get("origin");
  if ((origin && origin !== new URL(request.url).origin) ||
      !String(request.headers.get("content-type")).startsWith("application/json")) {
    return reply({ error: "Not allowed." }, 403);
  }
  const wait = await takeResolveSlot(env, request);
  if (wait) {
    return reply({ error: "Too many URL checks right now. Try again later, or paste your payTo." }, 429,
      { "Retry-After": String(wait) });
  }
  let url;
  try {
    ({ url } = await request.json());
  } catch {
    return reply({ error: "Send a JSON body with a url." }, 400);
  }
  try {
    return reply(await resolvePayTo(url), 200);
  } catch (err) {
    if (err instanceof ResolveError) return reply({ error: err.message }, err.status);
    return reply({ error: "Could not read that URL." }, 500);
  }
}
