export async function onRequestGet(context) {
  const { env } = context;
  const kv = env && env.METRICS_KV;

  async function readInt(key) {
    if (!kv) return 0;
    const raw = await kv.get(key);
    return parseInt(raw || "0", 10) || 0;
  }

  const [visitsHuman, visitsBot, jsonHuman, jsonBot] = await Promise.all([
    readInt("visits_human"),
    readInt("visits_bot"),
    readInt("json_fetches_human"),
    readInt("json_fetches_bot"),
  ]);

  const body = {
    service: "cipherhouse-x402-classifier",
    visits_human: visitsHuman,
    visits_bot: visitsBot,
    json_fetches_human: jsonHuman,
    json_fetches_bot: jsonBot,
    storage: kv ? "kv" : "unbound",
  };

  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
