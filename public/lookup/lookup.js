import {formatShareRoundHalfUp} from "/share-percent.js";
import { isValidBaseAddress, lookupPayToAddress, normalizeAddress } from "./settlements.js?live=12";

import { windowLabel } from "/live-report.js?live=1";
import { SAMPLE_SELLER } from "/lookup-entry.js?live=2";
import { resetOffer, resumePayment, updateOffer } from "/seller-step.js?live=20";
const cachedBlock = Number(document.getElementById("sellerStep")?.dataset.block);
const attribution = new URLSearchParams(location.search);
const source = attribution.get("src") || attribution.get("utm_source") || attribution.get("utm") || "direct";

// Set by the sample-seller button on another page; used once, for that seller only.
const demoPage = ["sample", "sellers"].includes(attribution.get("demo")) ? attribution.get("demo") : "";
let demoRun = demoPage;

const CLASS_META = {
  operator_test: { label: "Operator test", colorVar: "var(--optest)", inkVar: "var(--optest-ink)" },
  script: { label: "Script", colorVar: "var(--script)", inkVar: "var(--script)" },
  agent: { label: "Agent", colorVar: "var(--agent)", inkVar: "var(--agent-ink)" },
  human: { label: "Human", colorVar: "var(--human)", inkVar: "var(--human)" },
  insufficient_data: { label: "Insufficient data", colorVar: "var(--insuff-fill)", inkVar: "var(--insuff-ink)" },
};

const CLASS_ORDER = ["operator_test", "script", "agent", "human", "insufficient_data"];

const form = document.getElementById("lookupForm");
const input = document.getElementById("addressInput");
const submitBtn = document.getElementById("lookupSubmit");
const validationMsg = document.getElementById("validationMsg");
const resolveNote = document.getElementById("resolveNote");
const emptySkeleton = document.getElementById("emptySkeleton");

const loadingState = document.getElementById("loadingState");
const loadingMessage = document.getElementById("loadingMessage");
const loadingMeta = document.getElementById("loadingMeta");
const loadingBar = document.getElementById("loadingBar");

const rankingSeedBar = document.getElementById("rankingSeedBar");
const rankingSeedLabel = document.getElementById("rankingSeedLabel");
const partialLblSettlements = document.getElementById("partialLblSettlements");
const partialSettlements = document.getElementById("partialSettlements");
const partialSubSettlements = document.getElementById("partialSubSettlements");
const partialUsdc = document.getElementById("partialUsdc");
const partialSubUsdc = document.getElementById("partialSubUsdc");
const partialLblPayers = document.getElementById("partialLblPayers");
const partialPayers = document.getElementById("partialPayers");
const partialSubPayers = document.getElementById("partialSubPayers");
const partialTopShare = document.getElementById("partialTopShare");
const partialSubTop = document.getElementById("partialSubTop");

const emptyState = document.getElementById("emptyState");
const emptyMeta = document.getElementById("emptyMeta");
const errorState = document.getElementById("errorState");
const errorMessage = document.getElementById("errorMessage");
const resultsSection = document.getElementById("resultsSection");

const windowSummary = document.getElementById("windowSummary");
const capNote = document.getElementById("capNote");
const copyShareBtn = document.getElementById("copyShareBtn");

const kpiSettlements = document.getElementById("kpiSettlements");
const kpiUsdc = document.getElementById("kpiUsdc");
const kpiPayers = document.getElementById("kpiPayers");
const kpiPayersSub = document.getElementById("kpiPayersSub");
const kpiTopShare = document.getElementById("kpiTopShare");
const kpiTopPayer = document.getElementById("kpiTopPayer");

const mixBar = document.getElementById("mixBar");
const mixGrid = document.getElementById("mixGrid");
const mixSubtitle = document.getElementById("mixSubtitle");
const tableSubtitle = document.getElementById("tableSubtitle");
const payersTableBody = document.getElementById("payersTableBody");
const payersTableWrap = document.getElementById("payersTableWrap");

const sampledSection = document.getElementById("sampledSection");
const sampledWindowLabel = document.getElementById("sampledWindowLabel");
const sampledKpiPayers = document.getElementById("sampledKpiPayers");
const sampledKpiPayersSub = document.getElementById("sampledKpiPayersSub");
const sampledKpiSettlements = document.getElementById("sampledKpiSettlements");
const sampledKpiUsdc = document.getElementById("sampledKpiUsdc");
const sampledKpiTopShare = document.getElementById("sampledKpiTopShare");
const sampledKpiTopPayer = document.getElementById("sampledKpiTopPayer");
const sampledMixBar = document.getElementById("sampledMixBar");
const sampledMixGrid = document.getElementById("sampledMixGrid");
const sampledEmptyState = document.getElementById("sampledEmptyState");
const sampledEmptyMeta = document.getElementById("sampledEmptyMeta");

let sellersIndexPromise = null;

function getSellersIndex() {
  if (!sellersIndexPromise) {
    sellersIndexPromise = fetch("/data/sellers.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !Array.isArray(data.sellers)) return null;
        const map = new Map();
        for (const s of data.sellers) {
          if (s && s.pay_to) map.set(String(s.pay_to).toLowerCase(), s);
        }
        const generatedAt = data.meta?.generated_at || null;
        return { map, generatedAt, meta: data.meta || {} };
      })
      .catch(() => null);
  }
  return sellersIndexPromise;
}

function formatShortDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortAddr(a) {
  if (!a || a.length < 12) return a || "—";
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

function fmtInt(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtUsd(n) {
  const v = Number(n || 0);
  if (v >= 1000) return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function fmtPct(v) {
  return `${(Number(v || 0) * 100).toFixed(1)}%`;
}

function showValidation(msg) {
  validationMsg.textContent = msg;
  validationMsg.hidden = false;
}

function clearValidation() {
  validationMsg.textContent = "";
  validationMsg.hidden = true;
}

function hideAllStates() {
  if (emptySkeleton) emptySkeleton.hidden = true;
  loadingState.hidden = true;
  emptyState.hidden = true;
  errorState.hidden = true;
  resultsSection.hidden = true;
}

function recordLookupMetric(demo, second) {
  try {
    fetch("/api/lookup-event?src=" + encodeURIComponent(source) + (demo ? "&demo=" + demo : "") + (second ? "&second=1" : ""), { method: "POST", keepalive: true }).catch(() => {});
  } catch {
    // Non-blocking
  }
}

function recordLookupSubmitHome() {
  try {
    if (navigator.sendBeacon) {
      navigator.sendBeacon("/api/lookup-submit?entry=home", "");
      return;
    }
    fetch("/api/lookup-submit?entry=home", { method: "POST", keepalive: true }).catch(() => {});
  } catch {
    // Non-blocking
  }
}

async function copyWithConfirm(text, btn, defaultLabel) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Copied";
    btn.classList.add("is-copied");
    setTimeout(() => {
      btn.textContent = defaultLabel;
      btn.classList.remove("is-copied");
    }, 1500);
  } catch {
    btn.textContent = "Copy failed";
    setTimeout(() => {
      btn.textContent = defaultLabel;
    }, 1500);
  }
}

function updateScrollShadow() {
  if (!payersTableWrap) return;
  const maxScroll = payersTableWrap.scrollWidth - payersTableWrap.clientWidth;
  payersTableWrap.classList.toggle("is-scrolled-end", maxScroll <= 2 || payersTableWrap.scrollLeft >= maxScroll - 2);
}

function formatHumanWindow(firstTs, lastTs) {
  if (!firstTs || !lastTs) return { windowText: "—", spanText: "" };
  const d1 = new Date(firstTs * 1000);
  const d2 = new Date(lastTs * 1000);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtDay = (d, withYear = true) =>
    withYear ? `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}` : `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
  const fmtHm = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;

  const diffSec = Math.max(0, lastTs - firstTs);
  if (diffSec < 86400) {
    const mins = Math.max(1, Math.round(diffSec / 60));
    const spanText = mins >= 60 ? `${(mins / 60).toFixed(1)} hr` : `${mins} min`;
    const sameDay = d1.toISOString().slice(0, 10) === d2.toISOString().slice(0, 10);
    const windowText = sameDay
      ? `${fmtDay(d1)}, ${fmtHm(d1)}–${fmtHm(d2)} UTC (${spanText})`
      : `${fmtDay(d1)} ${fmtHm(d1)} – ${fmtDay(d2)} ${fmtHm(d2)} UTC (${spanText})`;
    return { windowText, spanText };
  }
  const days = Math.max(1, Math.round(diffSec / 86400));
  const sameYear = d1.getUTCFullYear() === d2.getUTCFullYear();
  const rangeStr = `${fmtDay(d1, !sameYear)} – ${fmtDay(d2, true)}`;
  const spanText = `${days} ${days === 1 ? "day" : "days"}`;
  return { windowText: `${rangeStr}, ${spanText}`, spanText };
}

function renderWhyLabelHtml(payer, inkVar) {
  const sup = Array.isArray(payer.supporting_signals) ? payer.supporting_signals : [];
  const ag = Array.isArray(payer.against_signals) ? payer.against_signals : [];
  if (sup.length === 0 && ag.length === 0) {
    return '<span class="lookup-why-muted">mixed signals</span>';
  }
  const parts = [];
  if (sup.length > 0) {
    parts.push(`<span style="color: ${inkVar}">${esc(sup.slice(0, 2).join(" · "))}</span>`);
  }
  if (ag.length > 0) {
    const prefix = sup.length > 0 ? " · against: " : "against: ";
    parts.push(`<span class="lookup-why-muted">${esc(prefix + ag.slice(0, 1).join(" · "))}</span>`);
  }
  return parts.join("");
}

function formatWindowLabel(startDate, endDate) {
  const parseIso = (s) => {
    if (!s) return null;
    const d = new Date(`${s}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const d1 = parseIso(startDate);
  const d2 = parseIso(endDate);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  if (d1 && d2) {
    if (d1.getUTCFullYear() === d2.getUTCFullYear()) {
      return `${months[d1.getUTCMonth()]} ${d1.getUTCDate()} - ${months[d2.getUTCMonth()]} ${d2.getUTCDate()}, ${d2.getUTCFullYear()}`;
    }
    return `${months[d1.getUTCMonth()]} ${d1.getUTCDate()}, ${d1.getUTCFullYear()} - ${months[d2.getUTCMonth()]} ${d2.getUTCDate()}, ${d2.getUTCFullYear()}`;
  }
  return "30-day window";
}

function renderSampledFromSeller(normAddr, sellersIdx) {
  if (!sampledSection || !sampledEmptyState) return;
  const meta = sellersIdx?.meta || {};
  const windowLabel = formatWindowLabel(String(meta.start_date || ""), String(meta.end_date || ""));
  const sampledWindowText = `30-day sample, ${windowLabel} UTC`;
  const seller = sellersIdx?.map?.get(normAddr);

  if (!seller) {
    sampledSection.hidden = true;
    sampledEmptyState.hidden = false;
    if (sampledEmptyMeta) {
      sampledEmptyMeta.textContent = `${shortAddr(normAddr)} is not in our 30-day seller list (${sampledWindowText}). It may still have traffic.`;
    }
    return;
  }

  sampledEmptyState.hidden = true;
  sampledSection.hidden = false;
  const coverageStr = meta.coverage_pct != null ? `${meta.coverage_pct}% of Base blocks` : "Base block sample";
  if (sampledWindowLabel) sampledWindowLabel.textContent = `${sampledWindowText} · ${coverageStr}`;
  if (sampledKpiPayers) sampledKpiPayers.textContent = fmtInt(seller.distinct_payers);
  if (sampledKpiPayersSub) sampledKpiPayersSub.textContent = `${fmtInt(seller.classified_payers)} classified`;
  if (sampledKpiSettlements) sampledKpiSettlements.textContent = fmtInt(seller.settlements);
  if (sampledKpiUsdc) sampledKpiUsdc.textContent = fmtUsd(seller.usdc_volume);
  if (sampledKpiTopShare) {
    sampledKpiTopShare.textContent =
      Number(seller.settlements || 0) > 0 && seller.top_payer_settlements != null
        ? formatShareRoundHalfUp(seller.top_payer_settlements, seller.settlements)
        : fmtPct(seller.top_payer_share);
  }
  if (sampledKpiTopPayer) {
    if (seller.top_payer) {
      sampledKpiTopPayer.innerHTML = `<a href="https://basescan.org/address/${esc(seller.top_payer)}" target="_blank" rel="noopener noreferrer" class="mono">${esc(shortAddr(seller.top_payer))}</a> (${esc(fmtInt(seller.top_payer_settlements))} txs)`;
    } else {
      sampledKpiTopPayer.textContent = "—";
    }
  }

  const counts = seller.payer_counts || {};
  const totalPayers =
    CLASS_ORDER.reduce((sum, cls) => sum + Number(counts[cls] || 0), 0) || Number(seller.distinct_payers || 0);

  if (sampledMixBar) {
    sampledMixBar.innerHTML = CLASS_ORDER.map((cls) => {
      const count = Number(counts[cls] || 0);
      if (count === 0) return "";
      const pct = totalPayers > 0 ? (count / totalPayers) * 100 : 0;
      const clsMeta = CLASS_META[cls];
      const clsAttr = cls === "insufficient_data" ? "lookup-mix-seg is-insuff" : "lookup-mix-seg";
      const bgStyle = cls === "insufficient_data" ? "" : ` background: ${clsMeta.colorVar};`;
      return `<div class="${clsAttr}" style="width: ${pct.toFixed(2)}%;${bgStyle}" title="${esc(clsMeta.label)}: ${count} (${pct.toFixed(1)}%)"></div>`;
    }).join("");
  }

  if (sampledMixGrid) {
    sampledMixGrid.innerHTML = CLASS_ORDER.map((cls) => {
      const clsMeta = CLASS_META[cls];
      const count = Number(counts[cls] || 0);
      const shareText = formatShareRoundHalfUp(count, totalPayers);
      const isZero = count === 0;
      const rowCls = isZero ? "lookup-mix-row is-zero" : "lookup-mix-row";
      const swatchCls = cls === "insufficient_data" ? "lookup-swatch is-insuff" : "lookup-swatch";
      const labelColor = isZero ? "var(--ink-muted)" : clsMeta.inkVar;
      const swatchStyle = cls === "insufficient_data" ? "" : ` style="background: ${clsMeta.colorVar}"`;
      return `<div class="${rowCls}">
        <span class="${swatchCls}"${swatchStyle}></span>
        <span class="lookup-mix-name" style="color: ${labelColor}">${esc(clsMeta.label)}</span>
        <span class="lookup-mix-count num">${esc(fmtInt(count))}</span>
        <span class="lookup-mix-share num">${esc(shareText)}</span>
      </div>`;
    }).join("");
  }
}

function seedLoadingFromRanking(normAddr, sellersIdx) {
  const seller = sellersIdx?.map?.get(normAddr);
  if (seller) {
    const dateLabel = formatShortDate(sellersIdx.generatedAt) || "latest";
    rankingSeedBar.hidden = false;
    const coverage = sellersIdx.meta?.coverage_pct;
    const sampleLabel = coverage == null ? "sample" : `${coverage}% sample`;
    rankingSeedLabel.textContent = `${shortAddr(normAddr)} from the ${dateLabel} ranking (${sampleLabel}). Full scan running.`;
    partialLblSettlements.textContent = "Sampled settlements";
    partialSettlements.textContent = fmtInt(seller.settlements);
    partialSubSettlements.textContent = `from the ${dateLabel} ranking`;
    partialUsdc.textContent = fmtUsd(seller.usdc_volume);
    partialSubUsdc.textContent = `from the ${dateLabel} ranking`;
    partialLblPayers.textContent = "Sampled payers";
    partialPayers.textContent = fmtInt(seller.distinct_payers);
    partialSubPayers.textContent = `from the ${dateLabel} ranking`;
    partialTopShare.textContent =
      Number(seller.settlements || 0) > 0 && seller.top_payer_settlements != null
        ? formatShareRoundHalfUp(seller.top_payer_settlements, seller.settlements)
        : fmtPct(seller.top_payer_share);
    partialSubTop.textContent = seller.top_payer ? `${shortAddr(seller.top_payer)} (ranking)` : `from the ${dateLabel} ranking`;
  } else {
    rankingSeedBar.hidden = true;
    partialLblSettlements.textContent = "USDC transfers";
    partialSettlements.textContent = "0";
    partialSubSettlements.textContent = "partial";
    partialUsdc.textContent = "$0.00";
    partialSubUsdc.textContent = "partial";
    partialLblPayers.textContent = "Unique senders";
    partialPayers.textContent = "0";
    partialSubPayers.textContent = "partial";
    partialTopShare.textContent = "—";
    partialSubTop.textContent = "pending scan";
  }
}

function renderResults(res) {
  hideAllStates();
  resultsSection.hidden = false;
  if (copyShareBtn) copyShareBtn.hidden = false;

  const windowText = res.report ? windowLabel(res.report) : formatHumanWindow(res.first_timestamp, res.last_timestamp).windowText;
  windowSummary.innerHTML = `<span class="lookup-window-label">Covered window</span> <span>${esc(windowText)}</span>`;
  if (res.truncated) {
    capNote.textContent = `Latest ${fmtInt(res.settlements_count)} settlements · transfer limit reached`;
    capNote.hidden = false;
  } else {
    capNote.hidden = true;
  }

  kpiSettlements.textContent = fmtInt(res.settlements_count);
  kpiUsdc.textContent = fmtUsd(res.usdc_total);
  kpiPayers.textContent = fmtInt(res.unique_payers);
  kpiPayersSub.textContent = `${fmtInt(res.classified_payers)} classified`;
  kpiTopShare.textContent =
    Number(res.settlements_count || 0) > 0 && res.top_payer_settlements != null
      ? formatShareRoundHalfUp(res.top_payer_settlements, res.settlements_count)
      : fmtPct(res.top_payer_share);

  if (res.top_payer) {
    const shortTop = shortAddr(res.top_payer);
    kpiTopPayer.innerHTML = `<a href="https://basescan.org/address/${esc(res.top_payer)}" target="_blank" rel="noopener noreferrer" class="mono">${esc(shortTop)}</a> (${fmtInt(res.top_payer_settlements)} txs)`;
  } else {
    kpiTopPayer.textContent = "—";
  }

  // Mix bar & compact rows: single denominator = all payers in the window
  mixSubtitle.textContent = `Share of all ${fmtInt(res.unique_payers)} payers in the window`;

  mixBar.innerHTML = CLASS_ORDER.map((cls) => {
    const count = res.payer_counts[cls] || 0;
    if (count === 0) return "";
    const pct = res.unique_payers > 0 ? (count / res.unique_payers) * 100 : 0;
    const meta = CLASS_META[cls];
    const clsAttr = cls === "insufficient_data" ? "lookup-mix-seg is-insuff" : "lookup-mix-seg";
    const bgStyle = cls === "insufficient_data" ? "" : ` background: ${meta.colorVar};`;
    return `<div class="${clsAttr}" style="width: ${pct.toFixed(2)}%;${bgStyle}" title="${esc(meta.label)}: ${count} (${pct.toFixed(1)}%)"></div>`;
  }).join("");

  mixGrid.innerHTML = CLASS_ORDER.map((cls) => {
    const meta = CLASS_META[cls];
    const count = res.payer_counts[cls] || 0;
    const shareText = fmtPct(res.payer_shares_all[cls]);
    const isZero = count === 0;
    const rowCls = isZero ? "lookup-mix-row is-zero" : "lookup-mix-row";
    const swatchCls = cls === "insufficient_data" ? "lookup-swatch is-insuff" : "lookup-swatch";
    const labelColor = isZero ? "var(--ink-muted)" : meta.inkVar;
    const swatchStyle = cls === "insufficient_data" ? "" : ` style="background: ${meta.colorVar}"`;
    return `<div class="${rowCls}">
      <span class="${swatchCls}"${swatchStyle}></span>
      <span class="lookup-mix-name" style="color: ${labelColor}">${esc(meta.label)}</span>
      <span class="lookup-mix-count num">${fmtInt(count)}</span>
      <span class="lookup-mix-share num">${esc(shareText)}</span>
    </div>`;
  }).join("");

  tableSubtitle.textContent = `Showing ${fmtInt(res.payers.length)} unique payers ordered by settlement count`;

  payersTableBody.innerHTML = res.payers
    .map((p) => {
      const meta = CLASS_META[p.class] || CLASS_META.insufficient_data;
      const whyHtml = renderWhyLabelHtml(p, meta.inkVar);
      const rowCls = p.class === "insufficient_data" ? ' class="row-muted"' : "";
      return `<tr${rowCls}>
        <th scope="row" class="sticky-col">
          <div class="lookup-addr-cell">
            <a href="https://basescan.org/address/${esc(p.address)}" target="_blank" rel="noopener noreferrer" class="mono">${esc(shortAddr(p.address))}</a>
            <button type="button" class="copy-addr-btn" data-copy-addr="${esc(p.address)}" aria-label="Copy payer address ${esc(p.address)}">Copy</button>
          </div>
        </th>
        <td class="col-label"><span class="lookup-class-tag" style="color: ${meta.inkVar}">${esc(meta.label)}</span></td>
        <td class="num col-payments">${fmtInt(p.payments)}</td>
        <td class="num col-usdc">${fmtUsd(p.usdc_volume)}</td>
        <td class="num col-nonce">${fmtInt(p.non_x402_tx_count)}</td>
        <td class="col-wallet">${esc(p.wallet_type)}</td>
        <td class="lookup-reason">${whyHtml}</td>
      </tr>`;
    })
    .join("");

  for (const btn of payersTableBody.querySelectorAll("[data-copy-addr]")) {
    btn.addEventListener("click", () => {
      const addr = btn.getAttribute("data-copy-addr");
      copyWithConfirm(addr, btn, "Copy");
    });
  }

  requestAnimationFrame(updateScrollShadow);
}

let currentLookupAddress = "";
// Set when a tagged link prefilled an address and no second one has been typed yet.
let awaitingSecond = Boolean(attribution.get("src") || attribution.get("utm_source"));

function recordLookupShareClick() {
  try {
    if (navigator.sendBeacon) {
      navigator.sendBeacon("/api/lookup-share-click", "");
      return;
    }
    fetch("/api/lookup-share-click", { method: "POST", keepalive: true }).catch(() => {});
  } catch {
    // Non-blocking
  }
}

function getInitialAddressFromUrl() {
  const pathMatch = window.location.pathname.match(/^\/lookup\/(0x[a-f0-9]{40})\/?$/i);
  if (pathMatch) {
    return pathMatch[1].toLowerCase();
  }
  const queryAddr = new URLSearchParams(window.location.search).get("address");
  return queryAddr ? queryAddr.trim() : "";
}

// "api.example.com/paid" counts too; the server refuses anything that is not public https.
function asEndpointUrl(text) {
  if (/^https?:\/\//i.test(text)) return text;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(\/\S*)?$/i.test(text) ? `https://${text}` : "";
}

async function resolveEndpoint(url) {
  submitBtn.disabled = true;
  resolveNote.textContent = "Reading the endpoint’s 402 reply…";
  resolveNote.hidden = false;
  try {
    const resp = await fetch("/api/resolve-payto", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.payTo) throw new Error(data.error || "Could not read that URL. Paste your payTo instead.");
    resolveNote.textContent = `${data.host} asks to be paid at ${shortAddr(data.payTo)}.`;
    return data.payTo;
  } catch (err) {
    resolveNote.hidden = true;
    showValidation(err.message);
    return "";
  } finally {
    submitBtn.disabled = false;
  }
}

async function runLookup(rawAddr, typed = false) {
  let trimmed = String(rawAddr || "").trim();
  clearValidation();
  resolveNote.hidden = true;
  const endpoint = isValidBaseAddress(trimmed) ? "" : asEndpointUrl(trimmed);
  if (endpoint) {
    trimmed = await resolveEndpoint(endpoint);
    if (!trimmed) return;
    input.value = trimmed;
  }
  if (!isValidBaseAddress(trimmed)) {
    showValidation("Paste an https:// endpoint URL, or a Base address (0x followed by 40 hex characters).");
    return;
  }

  const norm = normalizeAddress(trimmed);
  currentLookupAddress = norm;
  resetOffer();
  void resumePayment(norm);
  const demo = norm === SAMPLE_SELLER ? demoRun : "";
  demoRun = "";
  // A reload of a sample run stays a sample run.
  const targetPath = `/lookup/${norm}/`;
  const targetSearch = demo ? `?demo=${demo}` : "";
  if (window.location.pathname !== targetPath || window.location.search !== targetSearch) {
    window.history.replaceState(null, "", targetPath + targetSearch);
  }

  hideAllStates();
  loadingState.hidden = false;
  loadingMessage.textContent = "Checking latest Base block…";
  loadingMeta.textContent = "5%";
  loadingBar.style.width = "5%";
  submitBtn.disabled = true;

  const sellersIdx = await getSellersIndex();
  renderSampledFromSeller(norm, sellersIdx);
  seedLoadingFromRanking(norm, sellersIdx);

  recordLookupMetric(demo);
  if (typed && awaitingSecond && isValidBaseAddress(initialAddr) && norm !== normalizeAddress(initialAddr)) {
    awaitingSecond = false;
    recordLookupMetric("", true);
  }

  try {
    const res = await lookupPayToAddress(norm, {
      endBlock: Number(attribution.get("to")) || (norm === initialAddr ? cachedBlock : 0) || undefined,
      onProgress: ({ message, pct, partial }) => {
        if (message) loadingMessage.textContent = message;
        if (typeof pct === "number") {
          loadingMeta.textContent = `${pct}%`;
          loadingBar.style.width = `${Math.max(5, Math.min(100, pct))}%`;
        }
        if (partial) {
          partialLblSettlements.textContent = "USDC transfers";
          partialSettlements.textContent = fmtInt(partial.transfersCount);
          partialSubSettlements.textContent = "partial";
          partialUsdc.textContent = fmtUsd(partial.usdcSoFar);
          partialSubUsdc.textContent = "partial";
          partialLblPayers.textContent = "Unique senders";
          partialPayers.textContent = fmtInt(partial.uniquePayersSoFar);
          partialSubPayers.textContent = "partial";
        }
      },
    });
    if (!demo) updateOffer(norm, res);
    if (res.settlements_count === 0) {
      hideAllStates();
      emptyState.hidden = false;
      if (copyShareBtn) copyShareBtn.hidden = false;
      emptyState.querySelector(".lookup-state-title").textContent = res.batch_settlement_payouts ? "Batch payments not counted" : "No x402 settlements found for this address";
      emptyMeta.textContent = res.batch_settlement_payouts ? "Batch payouts found. We can’t count the payments they contain." : `No x402 settlements found for ${shortAddr(norm)} in blocks ${fmtInt(res.scanned_from_block)}–${fmtInt(res.scanned_to_block)} on Base mainnet.`;
    } else {
      renderResults(res);
    }
  } catch (err) {
    hideAllStates();
    if (!demo) updateOffer(norm, null, err);
    errorState.hidden = false;
    errorMessage.textContent = err?.message || "Source rate-limited: try again later";
  } finally {
    submitBtn.disabled = false;
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const typed = String(input.value || "").trim();
  if (isValidBaseAddress(typed) || asEndpointUrl(typed)) {
    recordLookupSubmitHome();
  }
  runLookup(input.value, true);
});

for (const chip of document.querySelectorAll("[data-example-addr]")) {
  chip.addEventListener("click", () => {
    const addr = chip.getAttribute("data-example-addr");
    input.value = addr;
    runLookup(addr);
  });
}

copyShareBtn.addEventListener("click", () => {
  const shareUrl = currentLookupAddress
    ? `${window.location.origin}/lookup/${currentLookupAddress}/?utm_source=share`
    : window.location.href;
  recordLookupShareClick();
  copyWithConfirm(shareUrl, copyShareBtn, "Copy link");
});

if (payersTableWrap) {
  payersTableWrap.addEventListener("scroll", updateScrollShadow, { passive: true });
  window.addEventListener("resize", updateScrollShadow);
}

// Auto-run if /lookup/<payTo>/ or ?address= is provided in the URL
const initialAddr = getInitialAddressFromUrl();
if (initialAddr) {
  input.value = initialAddr;
  runLookup(initialAddr);
}
