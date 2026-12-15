import { renderRobots } from "../src/sitemap.mjs";

export function onRequestGet({ request }) {
  return new Response(renderRobots(new URL(request.url).hostname), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
export const onRequestHead = onRequestGet;
