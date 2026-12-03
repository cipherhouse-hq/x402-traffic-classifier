import { Actor } from "apify";

const DEFAULT_DATA_URL = "https://cipherhouse-x402-classifier.pages.dev/data/payers.json";

await Actor.init();

try {
  const input = (await Actor.getInput()) || {};
  const dataUrl = input.dataUrl || DEFAULT_DATA_URL;
  const payerClass = (input.payerClass || "all").toLowerCase();
  const facilitatorFilter = (input.facilitator || "").trim().toLowerCase();
  const minPayments = Number(input.minPayments || 1);
  const maxItems = Number(input.maxItems || 5000);
  const makeDatasetPublic = input.makeDatasetPublic !== false;

  const resp = await fetch(dataUrl, {
    headers: { "User-Agent": "cipherhouse-apify-x402-classifier/1.0" },
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch dataset from ${dataUrl}: HTTP ${resp.status}`);
  }
  const payload = await resp.json();
  const meta = payload.meta || {};
  const rawPayers = Array.isArray(payload.payers) ? payload.payers : [];

  const filtered = rawPayers.filter((p) => {
    if (payerClass !== "all" && (p.class || "").toLowerCase() !== payerClass) return false;
    if (facilitatorFilter) {
      const facs = [p.facilitator || "", ...(p.facilitators || [])].map((s) => s.toLowerCase());
      if (!facs.some((f) => f.includes(facilitatorFilter))) return false;
    }
    if (Number(p.payments || 0) < minPayments) return false;
    return true;
  });

  const rows = filtered.slice(0, maxItems).map((p) => ({
    address: p.address,
    class: p.class,
    confidence: p.confidence,
    payments: p.payments,
    usdc_volume: p.usdc_volume,
    first_seen: p.first_seen,
    last_seen: p.last_seen,
    facilitator: p.facilitator,
    facilitators: p.facilitators || [p.facilitator],
    wallet_type: p.wallet_type,
    non_x402_tx_count: p.non_x402_tx_count,
    unique_pay_to: p.unique_pay_to,
    distinct_utc_hours: p.distinct_utc_hours,
    median_amount_usdc: p.median_amount_usdc,
    top_pay_to: p.top_pay_to,
    reasons: p.reasons || [],
    window_start: meta.start_date || null,
    window_end: meta.end_date || null,
    heuristic_version: meta.heuristic_version || "1.0.0",
    disclaimer: "Heuristic classification from public Base onchain data only; not real-world identity.",
  }));

  if (rows.length > 0) {
    await Actor.pushData(rows, "result");
  }

  let datasetGeneralAccess = null;
  const defaultDatasetId = process.env.APIFY_DEFAULT_DATASET_ID;
  if (makeDatasetPublic && defaultDatasetId) {
    try {
      const updated = await Actor.apifyClient
        .dataset(defaultDatasetId)
        .update({ generalAccess: "ANYONE_WITH_ID_CAN_READ" });
      datasetGeneralAccess = updated?.generalAccess || "ANYONE_WITH_ID_CAN_READ";
      console.log(`Updated dataset ${defaultDatasetId} generalAccess -> ${datasetGeneralAccess}`);
    } catch (err) {
      console.warn(`Could not update dataset generalAccess: ${err?.message || err}`);
    }
  }

  await Actor.setValue("SUMMARY", {
    source_url: dataUrl,
    window_start: meta.start_date || null,
    window_end: meta.end_date || null,
    total_available: rawPayers.length,
    exported_count: rows.length,
    dataset_id: defaultDatasetId || null,
    dataset_general_access: datasetGeneralAccess,
    filters: { payerClass, facilitator: facilitatorFilter || null, minPayments, maxItems },
  });

  console.log(`Exported ${rows.length} classified x402 Base payers (from ${rawPayers.length} total).`);
} finally {
  await Actor.exit();
}
