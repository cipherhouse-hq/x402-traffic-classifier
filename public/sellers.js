(() => {
  const REMOTE_DATA_BASE =
    "https://raw.githubusercontent.com/cipherhouse-hq/x402-traffic-classifier/main/public/data";

  const CLASS_COLOR = {
    operator_test: "#5B8E8A",
    script: "#E0963E",
    agent: "#6A8242",
    human: "#B2C0CC",
    insufficient_data: "#6E6A61",
  };

  const state = {
    data: null,
    payers: [],
    dates: [],
    sortBy: "payers",
    shareBasis: "payers",
  };

  const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");
  const fmtPct = (v, digits = 1) => `${(Number(v || 0) * 100).toFixed(digits)}%`;
  const fmtShareRoundHalfUp = (count, total, digits = 1) => {
    const c = Number(count || 0);
    const t = Number(total || 0);
    if (!Number.isFinite(c) || !Number.isFinite(t) || t <= 0 || c <= 0) {
      return digits === 0 ? "0%" : `${(0).toFixed(digits)}%`;
    }
    const scale = 10 ** digits;
    const scaled = Math.floor((c * 100 * scale + Math.floor(t / 2)) / t);
    return digits === 0 ? `${scaled}%` : `${(scaled / scale).toFixed(digits)}%`;
  };
  const fmtUsd = (n) => {
    const v = Number(n || 0);
    if (v >= 1000) return `$${v.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
    if (v >= 1) return `$${v.toFixed(2)}`;
    if (v >= 0.01) return `$${v.toFixed(3)}`;
    return `$${v.toFixed(4)}`;
  };
  const shortAddr = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "—");
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function fmtUtcTimestamp(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || "");
    return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  }

  const CANONICAL_ORIGIN = "https://x402.ratingplay.cc";

  const BADGE_SHORT_LABEL = {
    human: "human",
    agent: "agent",
    script: "script",
    operator_test: "op-test",
    insufficient_data: "insuff. data",
  };

  function pickBadgeHighlight(seller) {
    const shares = seller?.payer_shares || {};
    const classifiedKeys = ["human", "agent", "script", "operator_test"];
    let bestCls = classifiedKeys[0];
    let bestVal = Number(shares[bestCls] || 0);
    for (const k of classifiedKeys.slice(1)) {
      const v = Number(shares[k] || 0);
      if (v > bestVal) {
        bestCls = k;
        bestVal = v;
      }
    }
    if (bestVal >= 0.2) {
      return [bestCls, Math.round(bestVal * 100)];
    }
    const insuffVal = Number(shares.insufficient_data || 0);
    if (insuffVal > 0 || bestVal <= 0) {
      return ["insufficient_data", Math.round(insuffVal * 100)];
    }
    return [bestCls, Math.round(bestVal * 100)];
  }

  function buildShareUrl(payTo) {
    return `${CANONICAL_ORIGIN}/seller/${String(payTo || "").toLowerCase()}/?utm_source=share`;
  }

  function buildBadgeMarkdown(seller) {
    const payTo = String(seller?.pay_to || "").toLowerCase();
    const [cls, pct] = pickBadgeHighlight(seller);
    const shortLabel = BADGE_SHORT_LABEL[cls] || "insuff. data";
    const badgeUrl = `${CANONICAL_ORIGIN}/badge/${payTo}.svg`;
    const linkUrl = `${CANONICAL_ORIGIN}/seller/${payTo}/?ref=badge&utm_source=share`;
    return `[![x402 payers: ${pct}% ${shortLabel} — CipherHouse](${badgeUrl})](${linkUrl})`;
  }

  function sendOutboundClickBeacon() {
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/ranking-click", "");
        return;
      }
      fetch("/api/ranking-click", { method: "POST", keepalive: true }).catch(() => {});
    } catch {
      // Non-blocking metrics event
    }
  }

  function sendShareClickBeacon(shareType) {
    if (!shareType) return;
    const payload = JSON.stringify({ type: shareType });
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/share-click", payload);
        return;
      }
      fetch("/api/share-click", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Non-blocking metrics event
    }
  }

  async function fetchJsonWithFallback(filename) {
    const urls = [`/data/${filename}`, `${REMOTE_DATA_BASE}/${filename}`];
    for (const url of urls) {
      try {
        const resp = await fetch(url, { cache: "no-cache" });
        if (resp && resp.ok) return await resp.json();
      } catch {
        // Fallback
      }
    }
    return null;
  }

  function buildSellerSparkline(payTo) {
    const dates = state.dates;
    if (!dates.length) return [];
    const target = String(payTo || "").toLowerCase();
    const idxByDate = new Map(dates.map((d, i) => [d, i]));
    const buckets = new Array(dates.length).fill(0);
    for (const p of state.payers) {
      if (String(p.top_pay_to || "").toLowerCase() !== target) continue;
      const startDay = String(p.first_seen || "").slice(0, 10);
      const endDay = String(p.last_seen || "").slice(0, 10);
      let sIdx = idxByDate.has(startDay) ? idxByDate.get(startDay) : 0;
      let eIdx = idxByDate.has(endDay) ? idxByDate.get(endDay) : dates.length - 1;
      if (eIdx < sIdx) [sIdx, eIdx] = [eIdx, sIdx];
      const span = Math.max(1, eIdx - sIdx + 1);
      const perDay = Number(p.payments || 1) / span;
      for (let i = sIdx; i <= eIdx; i++) buckets[i] += perDay;
    }
    return buckets;
  }

  function renderSparklineSvg(values, cls) {
    const w = 84;
    const h = 22;
    const pad = 2;
    const stroke = CLASS_COLOR[cls] || CLASS_COLOR.insufficient_data;
    const max = Math.max(...values, 0.0001);
    const n = values.length;
    if (!n) return "";
    const pts = values.map((v, i) => {
      const x = pad + (n > 1 ? (i / (n - 1)) * (w - pad * 2) : 0);
      const y = h - pad - (v / max) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const areaPts = `${pad},${h - pad} ${pts.join(" ")} ${(w - pad).toFixed(1)},${h - pad}`;
    return `<svg class="sparkline-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
      <polygon points="${areaPts}" fill="${stroke}" fill-opacity="0.18"></polygon>
      <polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"></polyline>
    </svg>`;
  }

  function renderSummary() {
    const { meta, sellers } = state.data;
    const dataAsOfUtc = fmtUtcTimestamp(meta.generated_at);
    const badgeEl = document.getElementById("dataAsOfBadge");
    if (badgeEl) badgeEl.textContent = `Data as of ${dataAsOfUtc}`;

    const totalSettlements = sellers.reduce((a, s) => a + Number(s.settlements || 0), 0);
    const totalVolume = sellers.reduce((a, s) => a + Number(s.usdc_volume || 0), 0);

    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    set(
      "sellersDeck",
      `${fmtInt(meta.displayed_sellers)} sellers with ≥ ${meta.min_payers} distinct payer addresses out of ${fmtInt(meta.total_sellers_observed)} observed · ${meta.coverage_pct}% sample (${meta.start_date} to ${meta.end_date})`
    );
    set("kpiRanked", fmtInt(meta.displayed_sellers));
    set("kpiRankedSub", `Minimum ${meta.min_payers} distinct payer addresses (${fmtInt(meta.hidden_below_min_payers)} below floor)`);
    set("kpiNamed", fmtInt(meta.identified_sellers));
    set("kpiSettlements", fmtInt(totalSettlements));
    set("kpiVolume", fmtUsd(totalVolume));
    set("footerMeta", `Base mainnet · USDC EIP-3009${/^(?:[3-9]|\d{2,})\.|^2\.(?:[1-9]|\d{2,})/.test(String(meta.heuristic_version || "")) ? " + upto" : ""} · Heuristic v${meta.heuristic_version}`);
  }

  function renderTable() {
    const tbody = document.getElementById("sellersTableBody");
    const footer = document.getElementById("sellersFooter");
    const mixHeader = document.getElementById("mixColHeader");
    if (!tbody || !state.data) return;

    const basis = state.shareBasis;
    if (mixHeader) {
      mixHeader.textContent = basis === "payers" ? "Payer address bar" : "Settlement class bar";
    }

    const sorted = state.data.sellers.slice().sort((a, b) => {
      if (state.sortBy === "human") {
        const ha = Number(a.payer_shares?.human || 0);
        const hb = Number(b.payer_shares?.human || 0);
        if (hb !== ha) return hb - ha;
      }
      return Number(b.distinct_payers || 0) - Number(a.distinct_payers || 0);
    });

    tbody.innerHTML = sorted
      .map((s, idx) => {
        const payerCounts = s.payer_counts || {};
        const settlementCounts = s.settlement_counts || {};
        const distinctTotal =
          ["operator_test", "human", "agent", "script", "insufficient_data"].reduce(
            (sum, k) => sum + Number(payerCounts[k] || 0),
            0
          ) || Number(s.distinct_payers || 0);
        const settlementTotal =
          ["operator_test", "human", "agent", "script", "insufficient_data"].reduce(
            (sum, k) => sum + Number(settlementCounts[k] || 0),
            0
          ) || Number(s.settlements || 0);
        const counts = basis === "payers" ? payerCounts : settlementCounts;
        const countTotal = basis === "payers" ? distinctTotal : settlementTotal;
        const shareOf = (cls) => (countTotal > 0 ? Number(counts[cls] || 0) / countTotal : 0);
        const op = shareOf("operator_test");
        const h = shareOf("human");
        const a = shareOf("agent");
        const sc = shareOf("script");
        const u = shareOf("insufficient_data");
        const dom = s.dominant_payer_class || "insufficient_data";
        const spark = buildSellerSparkline(s.pay_to);
        const retCount = Number(s.returning_payers || 0);

        const payToLower = String(s.pay_to || "").toLowerCase();
        const sellerPageHref = `/seller/${encodeURIComponent(payToLower)}/`;
        const targetHref = s.url || `https://basescan.org/address/${payToLower}`;
        const displayLabel = s.name || shortAddr(payToLower);
        const shareUrl = buildShareUrl(payToLower);
        const badgeMd = buildBadgeMarkdown(s);
        const copyAddrBtn = `<button type="button" class="copy-addr-btn" data-copy-text="${esc(payToLower)}" aria-label="Copy address ${esc(payToLower)}">Copy</button>`;

        const nameMatch = s.name ? String(s.name).match(/^(.*\S)\s+(\([^()]*\))$/) : null;
        const nameInner = nameMatch
          ? `${esc(nameMatch[1])} <span class="name-paren">${esc(nameMatch[2])}</span>`
          : esc(s.name || "");
        const nameHtml = s.name
          ? `<div class="seller-cell-top"><span class="seller-rank-inline">#${idx + 1}</span><a class="seller-name" href="${sellerPageHref}">${nameInner}</a></div>
             <span class="seller-addr mono"><a href="${sellerPageHref}">${shortAddr(payToLower)}</a> ${copyAddrBtn} · <a class="outbound-link" href="${esc(targetHref)}" target="_blank" rel="noopener noreferrer">site &#8599;</a></span>`
          : `<div class="seller-cell-top"><span class="seller-rank-inline">#${idx + 1}</span><a class="seller-name mono" href="${sellerPageHref}">${shortAddr(payToLower)}</a></div>
             <span class="seller-addr mono">${copyAddrBtn} · <a class="outbound-link" href="https://basescan.org/address/${esc(payToLower)}" target="_blank" rel="noopener noreferrer">BaseScan &#8599;</a></span>`;

        const firstDay = String(s.first_seen || "").slice(5, 10);
        const lastDay = String(s.last_seen || "").slice(5, 10);
        const topPayerAddr = String(s.top_payer || "").toLowerCase();
        const topPayerSettlements = Number(s.top_payer_settlements || 0);
        const topPayerShare = Number(s.top_payer_share ?? 0);
        const topPayerPctStr =
          Number(s.settlements || 0) > 0 && s.top_payer_settlements != null
            ? fmtShareRoundHalfUp(topPayerSettlements, Number(s.settlements || 0), 1)
            : fmtPct(topPayerShare);
        const topPayerHtml = topPayerAddr
          ? `<div class="top-payer-pct">${topPayerPctStr}</div>
             <div class="top-payer-addr mono"><a href="https://basescan.org/address/${esc(topPayerAddr)}" target="_blank" rel="noopener noreferrer" aria-label="View top payer ${esc(topPayerAddr)} on BaseScan" title="${esc(topPayerAddr)}">${shortAddr(topPayerAddr)}</a></div>`
          : "—";

        const captionParts = [
          ["S", Number(counts.script || 0)],
          ["A", Number(counts.agent || 0)],
          ["Insuff", Number(counts.insufficient_data || 0)],
          ["Op", Number(counts.operator_test || 0)],
          ["H", Number(counts.human || 0)],
        ]
          .map(([lbl, c]) => [lbl, fmtShareRoundHalfUp(c, countTotal, 0)])
          .filter(([, pctStr]) => pctStr !== "0%")
          .map(([lbl, pctStr]) => `${lbl} ${pctStr}`);

        return `<tr>
          <th scope="row" class="sticky-col seller-col">${nameHtml}</th>
          <td class="trend-col">${renderSparklineSvg(spark, dom)}</td>
          <td class="num" data-label="Payer addresses">${fmtInt(s.distinct_payers)}</td>
          <td class="num" data-label="Returning">${fmtInt(retCount)} (${fmtShareRoundHalfUp(retCount, distinctTotal, 1)})</td>
          <td class="num" data-label="Human-like">${fmtShareRoundHalfUp(Number(payerCounts.human || 0), distinctTotal, 1)}</td>
          <td class="mix-col" data-label="${basis === "payers" ? "Payer address mix" : "Settlement mix"}">
            <div class="mix-bar">
              <span class="mix-seg-script" style="width:${sc * 100}%"></span>
              <span class="mix-seg-agent" style="width:${a * 100}%"></span>
              <span class="mix-seg-insufficient_data" style="width:${u * 100}%"></span>
              <span class="mix-seg-operator_test" style="width:${op * 100}%"></span>
              <span class="mix-seg-human" style="width:${h * 100}%"></span>
            </div>
            <div class="mix-meta">${captionParts.join(" · ") || "—"}</div>
          </td>
          <td class="num" data-label="Settlements">${fmtInt(s.settlements)}</td>
          <td class="num" data-label="Top payer share">${topPayerHtml}</td>
          <td class="num" data-label="USDC">${fmtUsd(s.usdc_volume)}</td>
          <td class="num window-col" data-label="Active window">${esc(firstDay)} to ${esc(lastDay)}</td>
          <td class="share-col">
            <div class="table-actions">
              <button type="button" class="btn-ghost btn-table-share share-btn" data-share-type="link" data-copy-text="${esc(shareUrl)}" aria-label="Copy share link for ${esc(displayLabel)}">Copy link</button>
              <button type="button" class="btn-ghost btn-table-share share-btn" data-share-type="badge" data-copy-text="${esc(badgeMd)}" aria-label="Copy badge markdown for ${esc(displayLabel)}">Badge</button>
            </div>
          </td>
        </tr>`;
      })
      .join("");

    tbody.querySelectorAll(".outbound-link").forEach((link) => {
      link.addEventListener("click", () => sendOutboundClickBeacon());
    });

    const statusEl = document.getElementById("sellersCopyStatus");
    tbody.querySelectorAll(".share-btn, .copy-addr-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.getAttribute("data-copy-text") || "";
        if (!text) return;
        const shareType = btn.getAttribute("data-share-type");
        if (shareType) sendShareClickBeacon(shareType);

        const prev = btn.dataset.origLabel || btn.textContent;
        btn.dataset.origLabel = prev;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
          }
          btn.textContent = "Copied";
          btn.classList.add("is-copied");
          if (statusEl) statusEl.textContent = "Copied to clipboard";
          clearTimeout(btn._copyTimer);
          btn._copyTimer = setTimeout(() => {
            btn.textContent = prev;
            btn.classList.remove("is-copied");
          }, 1600);
        } catch {
          // Ignore clipboard errors in restricted contexts
        }
      });
    });

    if (footer) {
      const m = state.data.meta;
      footer.textContent = `Showing ${fmtInt(sorted.length)} qualifying sellers (${fmtInt(m.hidden_below_min_payers)} below ${m.min_payers}-payer-address floor hidden).`;
    }
  }

  function bindControls() {
    const sortGroup = document.getElementById("sellerSortToggle");
    if (sortGroup) {
      sortGroup.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.sortBy = btn.getAttribute("data-sort") || "payers";
          sortGroup.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
          renderTable();
        });
      });
    }

    const basisGroup = document.getElementById("shareBasisToggle");
    if (basisGroup) {
      basisGroup.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.shareBasis = btn.getAttribute("data-basis") || "payers";
          basisGroup.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
          renderTable();
        });
      });
    }
  }

  async function init() {
    const [sellersData, payersData, dashData] = await Promise.all([
      fetchJsonWithFallback("sellers.json"),
      fetchJsonWithFallback("payers.json"),
      fetchJsonWithFallback("dashboard.json"),
    ]);
    if (!sellersData || !Array.isArray(sellersData.sellers)) return;
    state.data = sellersData;
    state.payers = Array.isArray(payersData?.payers) ? payersData.payers : [];
    state.dates = Array.isArray(dashData?.daily_trend) ? dashData.daily_trend.map((d) => d.date) : [];

    renderSummary();
    bindControls();
    renderTable();
  }

  function syncNoteDisclosures() {
    const mq = window.matchMedia("(max-width: 860px)");
    const apply = () => {
      document.querySelectorAll("details.note-disclosure").forEach((el) => {
        el.open = !mq.matches;
      });
    };
    apply();
    if (mq.addEventListener) mq.addEventListener("change", apply);
  }

  syncNoteDisclosures();
  init();
})();
