/**
 * Transparent heuristic classifier for x402 Base payers — 1:1 port of src/classifier.py,
 * src/funding.py (evaluate_operator_test), and src/sellers.py (compute_top_payer_stats).
 *
 * Output labels are behavioral heuristics derived exclusively from public onchain data.
 */

export const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const HEURISTIC_VERSION = "2.0.0";
export const MIN_PAYMENTS_FOR_CLASSIFICATION = 3;
export const DEPENDENT_CALL_MAX_GAP_SEC = 12;
export const DEPENDENT_CALL_PAUSE_SEC = 30;
export const HOUR_SPREAD_HIGH_FRACTION = 0.60;
export const HOUR_SPREAD_MOD_FRACTION = 0.35;
export const HOUR_SPREAD_LOW_FRACTION = 0.25;
export const HOUR_SPREAD_MIN_HOURS = 4;
export const HOUR_SPREAD_MIN_PAYMENTS = 6;
export const SHARED_PAYTO_SPEND_THRESHOLD = 0.50;

export const HIGH_NONCE_FUNDER_CUTOFF = 50000;
export const MAX_PAYTO_OUTGOING_RECIPIENTS = 500;
export const MAX_UNRELATED_FUNDER_FANOUT = 20;

export const ALL_CLASSES = [
  "operator_test",
  "human",
  "agent",
  "script",
  "insufficient_data",
];

function roundN(val, digits) {
  const factor = 10 ** digits;
  return Math.round((val + Number.EPSILON) * factor) / factor;
}

export function hourSpreadThreshold(coveredUtcHours) {
  const covered = Math.max(1, Math.min(24, Math.trunc(coveredUtcHours)));
  return Math.min(covered, Math.max(HOUR_SPREAD_MIN_HOURS, Math.ceil(HOUR_SPREAD_HIGH_FRACTION * covered)));
}

export function classifyWalletBytecode(codeHex) {
  if (!codeHex) return "eoa";
  const cleaned = String(codeHex).trim().toLowerCase();
  if (cleaned === "0x" || cleaned === "0x0" || cleaned === "") return "eoa";
  if (cleaned.startsWith("0xef0100")) return "eip7702";
  return "smart_wallet";
}

function median(vals) {
  if (!vals.length) return 0.0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2.0;
}

export function countDependentCallBursts(ordered) {
  const n = ordered.length;
  if (n < 2) return 0;
  let bursts = 0;
  let i = 0;
  while (i < n) {
    const pt = String(ordered[i].pay_to || "").toLowerCase();
    let k = i;
    while (k + 1 < n) {
      const nextPt = String(ordered[k + 1].pay_to || "").toLowerCase();
      const dt = Number(ordered[k + 1].timestamp) - Number(ordered[k].timestamp);
      if (nextPt === pt && dt >= 0 && dt <= DEPENDENT_CALL_MAX_GAP_SEC) {
        k += 1;
      } else {
        break;
      }
    }
    if (k > i) {
      const distinctAmts = new Set();
      for (let m = i; m <= k; m += 1) {
        distinctAmts.add(roundN(Number(ordered[m].amount_usdc), 6));
      }
      const hasPause =
        k === n - 1 ||
        Number(ordered[k + 1].timestamp) - Number(ordered[k].timestamp) >= DEPENDENT_CALL_PAUSE_SEC;
      if (distinctAmts.size >= 2 && hasPause) {
        bursts += 1;
      }
    }
    i = k + 1;
  }
  return bursts;
}

export function extractPayerFeatures({
  address,
  settlements,
  walletCode = "0x",
  nonX402TxCount = 0,
  operatorTestReason = null,
  sharedPaytoAddresses = [],
}) {
  const ordered = [...settlements].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return a.block_number - b.block_number;
  });
  const n = ordered.length;
  const amounts = ordered.map((x) => Number(x.amount_usdc));
  const totalVol = roundN(
    amounts.reduce((acc, v) => acc + v, 0),
    6
  );
  const medAmt = roundN(median(amounts), 6);

  const roundedAmounts = new Set(amounts.map((a) => roundN(a, 4)));
  let amountUniformity = 0.0;
  let amountCv = 0.0;
  if (n > 1) {
    amountUniformity = roundN(1.0 - (roundedAmounts.size - 1) / (n - 1), 4);
    const meanA = amounts.reduce((acc, v) => acc + v, 0) / n;
    if (meanA > 0) {
      const varA = amounts.reduce((acc, a) => acc + (a - meanA) ** 2, 0) / n;
      amountCv = roundN(Math.sqrt(varA) / meanA, 4);
    }
  }

  const sharedSet = new Set(
    (Array.isArray(sharedPaytoAddresses) ? sharedPaytoAddresses : Object.keys(sharedPaytoAddresses || {})).map((a) =>
      String(a).toLowerCase()
    )
  );

  const payToCounts = new Map();
  const facCounts = new Map();
  const utcHourCounts = new Map();
  const utcDays = new Set();
  const timestamps = [];

  let sharedSpend = 0.0;
  let sharedTxCount = 0;

  for (const s of ordered) {
    const pt = String(s.pay_to || "").toLowerCase();
    payToCounts.set(pt, (payToCounts.get(pt) || 0) + 1);
    if (sharedSet.has(pt)) {
      sharedSpend += Number(s.amount_usdc);
      sharedTxCount += 1;
    }
    const fc = String(s.facilitator || "Unknown");
    facCounts.set(fc, (facCounts.get(fc) || 0) + 1);
    const ts = Math.trunc(Number(s.timestamp));
    timestamps.push(ts);
    const dtUtc = new Date(ts * 1000);
    const hr = dtUtc.getUTCHours();
    utcHourCounts.set(hr, (utcHourCounts.get(hr) || 0) + 1);
    utcDays.add(dtUtc.toISOString().slice(0, 10));
  }

  let sharedPaytoSpendShare = 0.0;
  if (totalVol > 0) {
    sharedPaytoSpendShare = roundN(sharedSpend / totalVol, 4);
  } else if (n > 0) {
    sharedPaytoSpendShare = roundN(sharedTxCount / n, 4);
  }

  let maxHourCount = 0;
  for (const c of utcHourCounts.values()) {
    if (c > maxHourCount) maxHourCount = c;
  }
  const hourConcentration = n && utcHourCounts.size ? roundN(maxHourCount / n, 4) : 0.0;

  const uniquePayTo = payToCounts.size;
  const payToDiversity = n ? roundN(uniquePayTo / n, 4) : 0.0;

  let topPayTo = "";
  let topPayToCount = -1;
  for (const [k, v] of payToCounts.entries()) {
    if (v > topPayToCount) {
      topPayTo = k;
      topPayToCount = v;
    }
  }

  let primaryFac = "Unknown";
  let primaryFacCount = -1;
  for (const [k, v] of facCounts.entries()) {
    if (v > primaryFacCount) {
      primaryFac = k;
      primaryFacCount = v;
    }
  }

  const gaps = [];
  for (let i = 1; i < n; i += 1) {
    if (timestamps[i] >= timestamps[i - 1]) {
      gaps.push(timestamps[i] - timestamps[i - 1]);
    }
  }
  let medianGap = null;
  let gapCv = null;
  if (gaps.length) {
    medianGap = roundN(median(gaps), 2);
    if (gaps.length >= 2) {
      const meanG = gaps.reduce((acc, v) => acc + v, 0) / gaps.length;
      if (meanG > 0) {
        const variance = gaps.reduce((acc, g) => acc + (g - meanG) ** 2, 0) / gaps.length;
        gapCv = roundN(Math.sqrt(variance) / meanG, 4);
      } else {
        gapCv = 0.0;
      }
    }
  }

  const firstIso = timestamps.length
    ? new Date(timestamps[0] * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00")
    : "";
  const lastIso = timestamps.length
    ? new Date(timestamps[timestamps.length - 1] * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00")
    : "";

  const depBursts = countDependentCallBursts(ordered);

  return {
    address: String(address).toLowerCase(),
    wallet_type: classifyWalletBytecode(walletCode),
    non_x402_tx_count: Math.trunc(Number(nonX402TxCount || 0)),
    payments: n,
    usdc_volume: totalVol,
    median_amount_usdc: medAmt,
    amount_uniformity: amountUniformity,
    amount_cv: amountCv,
    unique_pay_to: uniquePayTo,
    pay_to_diversity: payToDiversity,
    distinct_utc_hours: utcHourCounts.size,
    distinct_utc_days: utcDays.size,
    hour_concentration: hourConcentration,
    median_gap_sec: medianGap,
    gap_cv: gapCv,
    first_seen: firstIso,
    last_seen: lastIso,
    primary_facilitator: primaryFac,
    facilitators: [...facCounts.keys()].sort(),
    top_pay_to: topPayTo,
    dependent_call_bursts: depBursts,
    operator_test_reason: operatorTestReason || null,
    shared_payto_spend_share: sharedPaytoSpendShare,
  };
}

export function classifyPayer(features, coveredUtcHours = 24, operatorTestReason = null) {
  const opReason = operatorTestReason || features.operator_test_reason;
  if (opReason) {
    return {
      address: features.address,
      class: "operator_test",
      confidence: 0.9,
      scores: { operator_test: 1.0, human: 0.0, agent: 0.0, script: 0.0 },
      reasons: [opReason],
      supporting_signals: [opReason],
      against_signals: [],
      wallet_type: features.wallet_type,
      non_x402_tx_count: features.non_x402_tx_count,
      payments: features.payments,
      usdc_volume: features.usdc_volume,
      median_amount_usdc: features.median_amount_usdc,
      unique_pay_to: features.unique_pay_to,
      distinct_utc_hours: features.distinct_utc_hours,
      first_seen: features.first_seen,
      last_seen: features.last_seen,
      facilitator: features.primary_facilitator,
      facilitators: features.facilitators,
      top_pay_to: features.top_pay_to,
      dependent_call_bursts: features.dependent_call_bursts,
      hour_concentration: features.hour_concentration,
      amount_cv: features.amount_cv,
      gap_cv: features.gap_cv,
    };
  }

  if (features.payments < MIN_PAYMENTS_FOR_CLASSIFICATION) {
    const plural = features.payments === 1 ? "payment" : "payments";
    return {
      address: features.address,
      class: "insufficient_data",
      confidence: 0.0,
      scores: { human: 0.0, agent: 0.0, script: 0.0 },
      reasons: [
        `Insufficient sample (${features.payments} ${plural} <= 2; minimum ${MIN_PAYMENTS_FOR_CLASSIFICATION} required)`,
      ],
      supporting_signals: [
        `Insufficient sample (${features.payments} ${plural} <= 2; minimum ${MIN_PAYMENTS_FOR_CLASSIFICATION} required)`,
      ],
      against_signals: [],
      wallet_type: features.wallet_type,
      non_x402_tx_count: features.non_x402_tx_count,
      payments: features.payments,
      usdc_volume: features.usdc_volume,
      median_amount_usdc: features.median_amount_usdc,
      unique_pay_to: features.unique_pay_to,
      distinct_utc_hours: features.distinct_utc_hours,
      first_seen: features.first_seen,
      last_seen: features.last_seen,
      facilitator: features.primary_facilitator,
      facilitators: features.facilitators,
      top_pay_to: features.top_pay_to,
      dependent_call_bursts: features.dependent_call_bursts,
      hour_concentration: features.hour_concentration,
      amount_cv: features.amount_cv,
      gap_cv: features.gap_cv,
    };
  }

  const scores = { human: 1.0, agent: 1.0, script: 1.0 };
  const reasons = [];
  const signalEntries = [];
  const addSignal = (text, deltas, opts = {}) => {
    for (const [k, v] of Object.entries(deltas)) {
      scores[k] += v;
    }
    if (text) {
      reasons.push(text);
      signalEntries.push({ text, deltas, ...opts });
    }
  };

  // 1. Wallet type (bytecode)
  if (features.wallet_type === "smart_wallet") {
    addSignal("Smart-contract wallet bytecode", { human: 1.4, agent: 0.9 }, { isWallet: true });
  } else if (features.wallet_type === "eip7702") {
    addSignal("EIP-7702 delegated EOA", { human: 0.8, agent: 1.1 }, { isWallet: true });
  } else {
    addSignal(null, { script: 0.6, agent: 0.6 });
  }

  // 2. Non-x402 onchain activity (Base nonce)
  if (features.non_x402_tx_count >= 25) {
    addSignal(`High non-x402 Base activity (nonce ${features.non_x402_tx_count})`, { human: 2.6 }, { isHighNonce: true });
  } else if (features.non_x402_tx_count >= 5) {
    addSignal(`Moderate non-x402 Base activity (nonce ${features.non_x402_tx_count})`, { human: 1.3, agent: 0.5 });
  } else if (features.non_x402_tx_count === 0 && features.payments >= 3) {
    addSignal("Zero non-x402 Base nonce (dedicated x402 wallet)", { script: 1.5, agent: 1.4 });
  } else if (features.non_x402_tx_count <= 2 && features.payments >= 2) {
    addSignal(`Minimal non-x402 activity (nonce ${features.non_x402_tx_count})`, { agent: 1.0, script: 0.8 });
  }

  // 3. Payment volume / repetition & cadence regularity
  if (features.payments >= 8 && features.gap_cv !== null && features.gap_cv <= 0.45) {
    addSignal(`Mechanical cadence (gap CV=${features.gap_cv.toFixed(2)} over ${features.payments} txs)`, { script: 3.0 });
  } else if (features.payments >= 4 && features.median_gap_sec !== null && features.median_gap_sec <= 90) {
    addSignal(`Rapid automated burst (median gap ${Math.round(features.median_gap_sec)}s)`, { script: 2.4 });
  } else if (features.payments >= 4 && features.median_gap_sec !== null && features.median_gap_sec <= 600) {
    addSignal(`Task-paced cadence (median gap ${Math.round(features.median_gap_sec)}s)`, { agent: 1.6, script: 0.9 });
  }

  // 4. Amount uniformity & micropayment profile
  if (features.payments >= 4 && features.amount_uniformity >= 0.85) {
    if (features.median_amount_usdc <= 0.05) {
      addSignal(
        `Uniform micropayments (uniformity=${features.amount_uniformity.toFixed(2)}, median=$${features.median_amount_usdc.toFixed(4)})`,
        { script: 2.2 }
      );
    } else {
      addSignal(`Repeated fixed amount (uniformity=${features.amount_uniformity.toFixed(2)})`, { script: 1.2, agent: 0.9 });
    }
  } else if (features.payments >= 3 && features.amount_uniformity < 0.75) {
    addSignal(`Varied payment amounts (uniformity=${features.amount_uniformity.toFixed(2)})`, { agent: 1.5, human: 0.5 });
  }

  if (features.median_amount_usdc >= 1.0) {
    addSignal(`Higher ticket size (median $${features.median_amount_usdc.toFixed(2)})`, { human: 1.3 });
  } else if (features.median_amount_usdc <= 0.01 && features.payments >= 3) {
    addSignal(null, { script: 1.0, agent: 0.7 });
  }

  // 5. Counterparty (payTo) diversity
  const mostlySharedPayto = features.shared_payto_spend_share > SHARED_PAYTO_SPEND_THRESHOLD;
  if (features.unique_pay_to >= 3) {
    addSignal(`Multi-endpoint API consumer (${features.unique_pay_to} unique payTo)`, { agent: 2.4 });
  } else if (features.unique_pay_to === 2 && features.payments >= 3) {
    addSignal("Pays across 2 distinct endpoints", { agent: 1.2 });
  } else if (features.unique_pay_to === 1 && features.payments >= 6) {
    if (mostlySharedPayto) {
      addSignal(
        `Shared multi-agent payTo (${Math.round(features.shared_payto_spend_share * 100)}% spend; low payTo count neutralized)`,
        {}
      );
    } else {
      addSignal(`Single-endpoint loop (${features.payments} txs to 1 payTo)`, { script: 2.1 });
    }
  }

  // 6. Sample-scaled UTC hour-of-day spread
  const coveredHours = Math.max(1, Math.min(24, Math.trunc(coveredUtcHours)));
  const highHourThresh = hourSpreadThreshold(coveredHours);
  const modHourThresh = Math.min(coveredHours, Math.max(3, Math.ceil(HOUR_SPREAD_MOD_FRACTION * coveredHours)));
  const lowHourThresh = Math.max(2, Math.floor(HOUR_SPREAD_LOW_FRACTION * coveredHours));
  const hourRatio = Math.min(1.0, features.distinct_utc_hours / coveredHours);

  if (features.distinct_utc_hours >= highHourThresh && features.payments >= HOUR_SPREAD_MIN_PAYMENTS) {
    addSignal(
      `24/7 operation (${features.distinct_utc_hours}/${coveredHours} sampled UTC hours, ${Math.round(hourRatio * 100)}%)`,
      { script: 1.6, agent: 1.2 }
    );
  } else if (features.distinct_utc_hours >= modHourThresh && features.payments >= 10) {
    addSignal(null, { agent: 0.9, script: 0.7 });
  } else if (features.distinct_utc_hours <= lowHourThresh && features.payments <= 5) {
    addSignal(null, { human: 0.6 });
  }

  // 7. Dependent-call proxy + timing/amount/payTo variance
  if (features.dependent_call_bursts >= 2) {
    addSignal(`Dependent-call proxy (${features.dependent_call_bursts} search-then-detail bursts)`, { agent: 2.0 });
  } else if (features.dependent_call_bursts === 1) {
    addSignal("Dependent-call proxy (1 search-then-detail burst)", { agent: 1.4 });
  }

  const hasRegularTiming =
    (features.gap_cv !== null && features.gap_cv <= 0.45 && features.payments >= 4) ||
    (features.hour_concentration >= 0.70 && features.distinct_utc_days >= 2 && features.payments >= 3);

  if (hasRegularTiming && features.amount_cv <= 0.05 && features.unique_pay_to === 1 && !mostlySharedPayto) {
    if (features.hour_concentration >= 0.70 && features.distinct_utc_days >= 2) {
      addSignal(
        `Cron-like hour concentration (${Math.round(features.hour_concentration * 100)}% in 1 UTC hour across ${features.distinct_utc_days}d, amount CV=${features.amount_cv.toFixed(2)})`,
        { script: 1.6 }
      );
    } else {
      addSignal(
        `Regular fixed-amount single-payTo cadence (gap CV=${features.gap_cv.toFixed(2)}, amount CV=${features.amount_cv.toFixed(2)})`,
        { script: 1.6 }
      );
    }
  } else if (
    features.amount_cv >= 0.25 &&
    (features.dependent_call_bursts >= 1 ||
      (features.unique_pay_to >= 2 && features.non_x402_tx_count < 25 && features.median_amount_usdc < 1.0))
  ) {
    addSignal(
      `Varied amounts & endpoint/dependent calls (amount CV=${features.amount_cv.toFixed(2)}, ${features.unique_pay_to} payTo)`,
      { agent: 1.5 }
    );
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [winner, topScore] = ranked[0];
  const runnerUp = ranked[1][1];
  const totalScore = Object.values(scores).reduce((acc, v) => acc + v, 0);

  const margin = (topScore - runnerUp) / Math.max(topScore, 1e-6);
  const share = topScore / Math.max(totalScore, 1e-6);
  const sampleFactor = Math.min(1.0, 0.55 + 0.09 * Math.min(features.payments, 5));
  const rawConf = (0.35 + 0.55 * margin + 0.15 * share) * sampleFactor;
  const confidence = roundN(Math.max(0.35, Math.min(0.95, rawConf)), 2);

  const supporting = [];
  const against = [];
  for (const entry of signalEntries) {
    if (entry.isWallet || entry.isHighNonce) continue;
    const wDelta = entry.deltas[winner] || 0;
    const maxOther = Math.max(
      ...Object.entries(entry.deltas)
        .filter(([k]) => k !== winner)
        .map(([, v]) => v),
      0
    );
    if (wDelta > 0 && wDelta >= maxOther) {
      supporting.push({ text: entry.text, weight: wDelta });
    } else if (maxOther > wDelta) {
      against.push({ text: entry.text, weight: maxOther - wDelta });
    }
  }
  supporting.sort((a, b) => b.weight - a.weight);
  against.sort((a, b) => b.weight - a.weight);

  return {
    address: features.address,
    class: winner,
    confidence,
    scores: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, roundN(v, 2)])),
    reasons: reasons.slice(0, 6),
    supporting_signals: supporting.map((s) => s.text),
    against_signals: against.map((s) => s.text),
    wallet_type: features.wallet_type,
    non_x402_tx_count: features.non_x402_tx_count,
    payments: features.payments,
    usdc_volume: features.usdc_volume,
    median_amount_usdc: features.median_amount_usdc,
    unique_pay_to: features.unique_pay_to,
    distinct_utc_hours: features.distinct_utc_hours,
    first_seen: features.first_seen,
    last_seen: features.last_seen,
    facilitator: features.primary_facilitator,
    facilitators: features.facilitators,
    top_pay_to: features.top_pay_to,
    dependent_call_bursts: features.dependent_call_bursts,
    hour_concentration: features.hour_concentration,
    amount_cv: features.amount_cv,
    gap_cv: features.gap_cv,
  };
}

export function evaluateOperatorTest({
  payer,
  paidPayTos,
  payerFunders,
  payToFundersMap,
  payToFundedMap,
  excludedFunders = [],
}) {
  const p = String(payer).toLowerCase();
  const excl = new Set([ZERO_ADDRESS, USDC_BASE.toLowerCase(), p]);
  for (const a of excludedFunders) excl.add(String(a).toLowerCase());

  const normPaid = [...new Set([...paidPayTos].filter(Boolean).map((a) => String(a).toLowerCase()))].sort();
  const normPayerFunders = new Set([...payerFunders].filter(Boolean).map((a) => String(a).toLowerCase()));

  const short = (addr) => `${addr.slice(0, 8)}…${addr.slice(-4)}`;

  for (const pt of normPaid) {
    if (excl.has(pt)) continue;
    const ptFunded = new Set([...(payToFundedMap.get(pt) || [])].map((a) => String(a).toLowerCase()));
    if (normPayerFunders.has(pt) || ptFunded.has(p)) {
      return {
        rule: "direct_payto_funder",
        pay_to: pt,
        funder: pt,
        reason: `Operator test: funded directly by seller payTo ${short(pt)}`,
      };
    }
  }

  for (const pt of normPaid) {
    const ptFunders = new Set([...(payToFundersMap.get(pt) || [])].map((a) => String(a).toLowerCase()));
    const shared = [...normPayerFunders].filter((f) => ptFunders.has(f) && !excl.has(f) && f !== pt).sort();
    if (shared.length > 0) {
      const f = shared[0];
      return {
        rule: "shared_funder",
        pay_to: pt,
        funder: f,
        reason: `Operator test: shares funder ${short(f)} with seller ${short(pt)}`,
      };
    }
  }

  if (normPaid.length === 1) {
    const pt = normPaid[0];
    const ptFunded = new Set([...(payToFundedMap.get(pt) || [])].map((a) => String(a).toLowerCase()));
    const via = [...normPayerFunders].filter((f) => ptFunded.has(f) && !excl.has(f) && f !== pt).sort();
    if (via.length > 0) {
      const f = via[0];
      return {
        rule: "single_seller_first_hop",
        pay_to: pt,
        funder: f,
        reason: `Operator test: pays only ${short(pt)} and shares first-hop funder ${short(f)} funded by payTo`,
      };
    }
  }

  return null;
}

export function computeTopPayerStats(payerSettlementCounts, totalSettlements) {
  const entries = Object.entries(payerSettlementCounts || {});
  if (!entries.length || totalSettlements <= 0) {
    return { top_payer: null, top_payer_settlements: 0, top_payer_share: 0.0 };
  }
  entries.sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  const [topPayer, topCount] = entries[0];
  return {
    top_payer: topPayer,
    top_payer_settlements: topCount,
    top_payer_share: roundN(topCount / totalSettlements, 4),
  };
}
