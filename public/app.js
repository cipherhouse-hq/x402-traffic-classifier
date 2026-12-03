(() => {
  const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");
  const fmtUsdc = (n) => {
    const v = Number(n || 0);
    if (v >= 1000) return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 2 });
    if (v >= 1) return "$" + v.toFixed(2);
    return "$" + v.toFixed(4);
  };
  const fmtPct = (v) => (Number(v || 0) * 100).toFixed(1) + "%";
  const fmtUtcTimestamp = (iso) => {
    if (!iso) return "Unknown UTC";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  };
  const shortAddr = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "");
  const basescan = (a) => `https://basescan.org/address/${a}`;

  let dashboardData = null;
  let allPayers = [];
  let trendMetric = "payments";

  function badgeHtml(cls) {
    const label = cls === "insufficient_data" ? "insufficient data" : cls;
    return `<span class="badge badge-${cls}">${label}</span>`;
  }

  function renderOverview(data) {
    const { meta, totals, facilitators } = data;
    const insuff = totals.classes.insufficient_data || {
      payers: 0,
      payers_share: 0,
      payments: 0,
      payments_share: 0,
      usdc_volume: 0,
      volume_share: 0,
      avg_confidence: 0,
    };
    const classifiedPayers = totals.classified_payers ?? (totals.unique_payers - insuff.payers);
    const classifiedPayments = totals.classified_payments ?? (totals.total_payments - insuff.payments);

    const dataAsOfUtc = fmtUtcTimestamp(meta.generated_at);
    const dataAsOfEl = document.getElementById("dataAsOfBadge");
    if (dataAsOfEl) {
      dataAsOfEl.textContent = `Data as of ${dataAsOfUtc}`;
    }

    document.getElementById("windowBadge").textContent =
      `${meta.start_date} → ${meta.end_date} (${meta.window_days}d rolling · ${meta.coverage_pct}% sampled)`;

    document.getElementById("kpiPayers").textContent = fmtInt(totals.unique_payers);
    document.getElementById("kpiPayersSub").textContent =
      `${fmtInt(classifiedPayers)} classified (${fmtInt(totals.classes.human.payers)} H · ${fmtInt(totals.classes.agent.payers)} A · ${fmtInt(totals.classes.script.payers)} S) · ${fmtInt(insuff.payers)} insufficient`;

    document.getElementById("kpiPayments").textContent = fmtInt(totals.total_payments);
    document.getElementById("kpiPaymentsSub").textContent =
      `From ${fmtInt(meta.raw_auth_logs_scanned)} EIP-3009 logs across ${fmtInt(meta.total_blocks_scanned)} blocks`;

    document.getElementById("kpiVolume").textContent = fmtUsdc(totals.total_usdc_volume);
    document.getElementById("kpiVolumeSub").textContent =
      `Avg ${fmtUsdc(totals.total_payments ? totals.total_usdc_volume / totals.total_payments : 0)} / settlement`;

    document.getElementById("kpiFacilitators").textContent = `${facilitators.length} / ${meta.facilitator_registry_count}`;
    document.getElementById("kpiFacilitatorsSub").textContent =
      `${meta.facilitator_address_count} known relayer addresses tracked`;

    // Share bar 1: classified settlements (human / agent / script, excluding insufficient_data)
    document.getElementById("classifiedBarLabel").textContent =
      `Share of Classified Settlements — ${fmtInt(classifiedPayments)} settlements from ${fmtInt(classifiedPayers)} payers (excl. insufficient_data)`;
    const bar = document.getElementById("paymentsShareBar");
    bar.innerHTML = ["human", "agent", "script"]
      .map((c) => {
        const pct = (totals.classes[c].payments_share * 100).toFixed(2);
        return `<div class="share-seg-${c}" style="width:${pct}%" title="${c}: ${pct}% of classified settlements"></div>`;
      })
      .join("");

    // Share bar 2: insufficient_data own bar (classified vs insufficient_data across all sampled payers)
    const insuffPayerPct = (insuff.payers_share * 100).toFixed(1);
    const classifiedPayerPct = (100 - Number(insuffPayerPct)).toFixed(1);
    document.getElementById("insufficientBarLabel").textContent =
      `Sample Coverage by Payers — ${fmtInt(classifiedPayers)} classified (${classifiedPayerPct}%) vs ${fmtInt(insuff.payers)} insufficient_data (${insuffPayerPct}%, ≤ 2 payments)`;
    document.getElementById("insufficientShareBar").innerHTML =
      `<div class="share-seg-classified" style="width:${classifiedPayerPct}%" title="Classified (>= 3 payments): ${classifiedPayerPct}% of payers"></div>` +
      `<div class="share-seg-insufficient_data" style="width:${insuffPayerPct}%" title="insufficient_data (<= 2 payments): ${insuffPayerPct}% of payers"></div>`;

    // Class cards (3 behavioral classes + separate insufficient_data card)
    const labels = {
      human: "Likely Human",
      agent: "Likely AI Agent",
      script: "Likely Automated Script",
      insufficient_data: "Insufficient Data (≤ 2 txs)",
    };
    document.getElementById("classCards").innerHTML = ["human", "agent", "script", "insufficient_data"]
      .map((c) => {
        const s = totals.classes[c] || insuff;
        const isInsuff = c === "insufficient_data";
        const shareNote = isInsuff ? "of total" : "of classified";
        const confText = isInsuff ? "Excluded from shares" : `${Math.round(s.avg_confidence * 100)}%`;
        return `
          <div class="class-card${isInsuff ? " class-card-muted" : ""}">
            <div class="class-card-head">
              <strong>${labels[c]}</strong>
              ${badgeHtml(c)}
            </div>
            <div class="class-stat-row"><span>Unique Payers</span><span>${fmtInt(s.payers)} (${fmtPct(s.payers_share)} ${shareNote})</span></div>
            <div class="class-stat-row"><span>Settlements</span><span>${fmtInt(s.payments)} (${fmtPct(s.payments_share)} ${shareNote})</span></div>
            <div class="class-stat-row"><span>USDC Volume</span><span>${fmtUsdc(s.usdc_volume)} (${fmtPct(s.volume_share)} ${shareNote})</span></div>
            <div class="class-stat-row"><span>${isInsuff ? "Status" : "Avg Heuristic Conf."}</span><span>${confText}</span></div>
          </div>`;
      })
      .join("");

    // Methodology text & rules
    document.getElementById("methodDataText").innerHTML =
      `We query public Base mainnet JSON-RPC (<code>eth_getLogs</code>) for USDC (<code>${shortAddr(meta.usdc_contract)}</code>) ` +
      `<code>AuthorizationUsed</code> events across ${meta.windows_sampled} stratified windows (${fmtInt(meta.total_blocks_scanned)} blocks, ` +
      `${meta.coverage_pct}% of the ${meta.window_days}-day rolling window; covering <strong>${meta.sample_covered_utc_hours ?? 24}/24</strong> distinct UTC hours). ` +
      `Transactions are filtered to ${meta.facilitator_address_count} relayer addresses across ${meta.facilitator_registry_count} facilitators sourced from <code>${meta.facilitator_source}</code>.`;

    const coveredH = meta.sample_covered_utc_hours ?? 24;
    const spreadThresh = meta.hour_spread_threshold ?? 15;
    const spreadFired = meta.hour_spread_fired_payers ?? 0;
    document.getElementById("methodCalibrationText").innerHTML =
      `Payers with <code>&le; 2</code> sampled payments are labeled <code>insufficient_data</code> and excluded from <code>human / agent / script</code> shares so low-frequency wallets do not inflate human counts. ` +
      `Classified payers (&ge; 3 payments) start with neutral prior scores and receive additive weights from 6 signals. ` +
      `<strong>Scaled UTC Hour-Spread Formula (Heuristic 4):</strong> <code>distinct_utc_hours &ge; min(H, max(4, ceil(0.60 * H)))</code> with <code>payments &ge; 6</code>, ` +
      `where <code>H = ${coveredH}</code> distinct UTC hours covered by this sample &rarr; threshold <strong>&ge; ${spreadThresh}/${coveredH} hours</strong> (fired on <strong>${fmtInt(spreadFired)}</strong> wallets in this sample).`;

    document.getElementById("rulesGrid").innerHTML = (data.heuristics || [])
      .map(
        (r) => `
          <div class="rule-card">
            <h3>${r.signal}</h3>
            <p>${r.description}</p>
          </div>`
      )
      .join("");

    document.getElementById("footerMeta").textContent =
      `Base Mainnet · Block ${fmtInt(meta.latest_block)} · Data as of ${dataAsOfUtc} · Heuristic v${meta.heuristic_version}`;
  }

  function renderDailyChart(daily) {
    const wrap = document.getElementById("dailyChartWrap");
    const tooltip = document.getElementById("chartTooltip");
    if (!daily || !daily.length) {
      wrap.innerHTML = "<p class='panel-sub'>No daily data available.</p>";
      return;
    }

    const W = 960;
    const H = 220;
    const pad = { top: 14, right: 12, bottom: 28, left: 48 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const getVal = (d, cls) => (trendMetric === "volume" ? Number(d[`${cls}_volume`] || 0) : Number(d[`${cls}_payments`] || 0));
    const totals = daily.map(
      (d) => getVal(d, "human") + getVal(d, "agent") + getVal(d, "script") + getVal(d, "insufficient_data")
    );
    const maxVal = Math.max(1, ...totals);

    const barGap = 4;
    const barW = Math.max(8, (plotW - barGap * (daily.length - 1)) / daily.length);

    const yTicks = [0, 0.5, 1].map((t) => {
      const val = maxVal * t;
      const y = pad.top + plotH * (1 - t);
      const lbl = trendMetric === "volume" ? fmtUsdc(val) : fmtInt(Math.round(val));
      return `
        <line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="rgba(255,255,255,0.07)" />
        <text x="${pad.left - 6}" y="${y + 4}" text-anchor="end" fill="#8ea0b5" font-size="10" font-family="monospace">${lbl}</text>
      `;
    });

    const bars = daily.map((d, i) => {
      const x = pad.left + i * (barW + barGap);
      let yCur = pad.top + plotH;
      const segs = [
        ["human", "#38bdf8"],
        ["agent", "#a78bfa"],
        ["script", "#f59e0b"],
        ["insufficient_data", "#64748b"],
      ].map(([cls, color]) => {
        const v = getVal(d, cls);
        const h = (v / maxVal) * plotH;
        yCur -= h;
        return `<rect x="${x}" y="${yCur}" width="${barW}" height="${Math.max(0, h)}" fill="${color}" rx="1" />`;
      });
      const showLabel = i === 0 || i === daily.length - 1 || i % 5 === 0;
      const lbl = showLabel
        ? `<text x="${x + barW / 2}" y="${H - 8}" text-anchor="middle" fill="#8ea0b5" font-size="10" font-family="monospace">${d.date.slice(5)}</text>`
        : "";
      return `
        <g class="day-col" data-idx="${i}">
          <rect x="${x}" y="${pad.top}" width="${barW}" height="${plotH}" fill="transparent" />
          ${segs.join("")}
          ${lbl}
        </g>`;
    });

    wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${yTicks.join("")}${bars.join("")}</svg>`;

    wrap.querySelectorAll(".day-col").forEach((el) => {
      el.addEventListener("mouseenter", (e) => {
        const d = daily[Number(el.dataset.idx)];
        const fmt = trendMetric === "volume" ? fmtUsdc : fmtInt;
        tooltip.innerHTML =
          `<strong>${d.date}</strong><br>` +
          `Human: ${fmt(getVal(d, "human"))}<br>` +
          `Agent: ${fmt(getVal(d, "agent"))}<br>` +
          `Script: ${fmt(getVal(d, "script"))}<br>` +
          `Insufficient: ${fmt(getVal(d, "insufficient_data"))}`;
        tooltip.hidden = false;
      });
      el.addEventListener("mousemove", (e) => {
        const rect = wrap.closest(".panel").getBoundingClientRect();
        tooltip.style.left = Math.min(rect.width - 170, Math.max(12, e.clientX - rect.left + 12)) + "px";
        tooltip.style.top = Math.max(12, e.clientY - rect.top - 70) + "px";
      });
      el.addEventListener("mouseleave", () => {
        tooltip.hidden = true;
      });
    });
  }

  function renderFacilitators(facilitators) {
    const tbody = document.getElementById("facilitatorTableBody");
    const select = document.getElementById("filterFacilitator");
    tbody.innerHTML = facilitators
      .map((f) => {
        const tot = Math.max(1, f.payments);
        const hPct = ((f.human / tot) * 100).toFixed(1);
        const aPct = ((f.agent / tot) * 100).toFixed(1);
        const sPct = ((f.script / tot) * 100).toFixed(1);
        const iPct = (((f.insufficient_data || 0) / tot) * 100).toFixed(1);
        return `
          <tr>
            <td><strong>${f.name}</strong></td>
            <td class="num">${fmtInt(f.payments)}</td>
            <td class="num">${fmtUsdc(f.usdc_volume)}</td>
            <td class="num">${fmtInt(f.unique_payers)}</td>
            <td>
              <div class="mini-bar" title="Human ${hPct}% / Agent ${aPct}% / Script ${sPct}% / Insufficient ${iPct}%">
                <div class="share-seg-human" style="width:${hPct}%"></div>
                <div class="share-seg-agent" style="width:${aPct}%"></div>
                <div class="share-seg-script" style="width:${sPct}%"></div>
                <div class="share-seg-insufficient_data" style="width:${iPct}%"></div>
              </div>
            </td>
          </tr>`;
      })
      .join("");

    facilitators.forEach((f) => {
      const opt = document.createElement("option");
      opt.value = f.name;
      opt.textContent = f.name;
      select.appendChild(opt);
    });
  }

  function renderTopPayTo(items) {
    document.getElementById("payToTableBody").innerHTML = items
      .slice(0, 15)
      .map(
        (p) => `
          <tr>
            <td class="addr"><a href="${basescan(p.pay_to)}" target="_blank" rel="noopener">${shortAddr(p.pay_to)}</a></td>
            <td>${badgeHtml(p.dominant_class)}</td>
            <td class="num">${fmtInt(p.payments)}</td>
            <td class="num">${fmtUsdc(p.usdc_volume)}</td>
            <td class="num">${fmtInt(p.unique_payers)}</td>
          </tr>`
      )
      .join("");
  }

  function renderPayersTable() {
    const clsFilter = document.getElementById("filterClass").value;
    const facFilter = document.getElementById("filterFacilitator").value;
    const search = document.getElementById("filterSearch").value.trim().toLowerCase();

    const filtered = allPayers.filter((p) => {
      if (clsFilter !== "all" && p.class !== clsFilter) return false;
      if (facFilter !== "all" && p.facilitator !== facFilter && !(p.facilitators || []).includes(facFilter)) return false;
      if (search && !p.address.toLowerCase().includes(search)) return false;
      return true;
    });

    const visible = filtered.slice(0, 50);
    document.getElementById("payersTableBody").innerHTML = visible
      .map(
        (p) => `
          <tr>
            <td class="addr"><a href="${basescan(p.address)}" target="_blank" rel="noopener">${shortAddr(p.address)}</a></td>
            <td>${badgeHtml(p.class)}</td>
            <td class="num">${p.class === "insufficient_data" ? "—" : Math.round(p.confidence * 100) + "%"}</td>
            <td class="num">${fmtInt(p.payments)}</td>
            <td class="num">${fmtUsdc(p.usdc_volume)}</td>
            <td class="addr">${p.wallet_type} · n=${fmtInt(p.non_x402_tx_count)}</td>
            <td>${p.facilitator}</td>
            <td class="reason-list">${(p.reasons || []).slice(0, 2).join("; ")}</td>
          </tr>`
      )
      .join("");

    document.getElementById("payersFooter").textContent =
      `Showing ${visible.length} of ${fmtInt(filtered.length)} matching payers (${fmtInt(allPayers.length)} total indexed)`;
  }

  const REMOTE_DATA_BASE =
    "https://raw.githubusercontent.com/cipherhouse-hq/x402-traffic-classifier/main/public/data";

  async function fetchJsonWithFallback(filename) {
    const urls = [`${REMOTE_DATA_BASE}/${filename}`, `/data/${filename}`];
    for (const url of urls) {
      try {
        const resp = await fetch(url, { cache: "no-cache" });
        if (resp && resp.ok) {
          return await resp.json();
        }
      } catch {
        // Fall through to next source
      }
    }
    return null;
  }

  async function init() {
    const [dashData, payersData] = await Promise.all([
      fetchJsonWithFallback("dashboard.json"),
      fetchJsonWithFallback("payers.json"),
    ]);
    if (!dashData) {
      throw new Error("Unable to load dashboard.json from GitHub or local fallback");
    }
    dashboardData = dashData;
    if (payersData && Array.isArray(payersData.payers)) {
      allPayers = payersData.payers;
    } else {
      allPayers = dashboardData.sample_payers || [];
    }

    renderOverview(dashboardData);
    renderDailyChart(dashboardData.daily_trend);
    renderFacilitators(dashboardData.facilitators);
    renderTopPayTo(dashboardData.top_pay_to);
    renderPayersTable();

    document.getElementById("trendToggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-metric]");
      if (!btn) return;
      trendMetric = btn.dataset.metric;
      document.querySelectorAll("#trendToggle button").forEach((b) => b.classList.toggle("active", b === btn));
      renderDailyChart(dashboardData.daily_trend);
    });

    ["filterClass", "filterFacilitator", "filterSearch"].forEach((id) => {
      document.getElementById(id).addEventListener("input", renderPayersTable);
      document.getElementById(id).addEventListener("change", renderPayersTable);
    });
  }

  init().catch((err) => {
    document.getElementById("windowBadge").textContent = "Error loading dataset";
    console.error(err);
  });
})();
