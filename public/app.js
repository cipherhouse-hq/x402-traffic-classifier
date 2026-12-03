(() => {
  const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");
  const fmtUsdc = (n) => {
    const v = Number(n || 0);
    if (v >= 1000) return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 2 });
    if (v >= 1) return "$" + v.toFixed(2);
    return "$" + v.toFixed(4);
  };
  const fmtPct = (v) => (Number(v || 0) * 100).toFixed(1) + "%";
  const shortAddr = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "");
  const basescan = (a) => `https://basescan.org/address/${a}`;

  let dashboardData = null;
  let allPayers = [];
  let trendMetric = "payments";

  function badgeHtml(cls) {
    return `<span class="badge badge-${cls}">${cls}</span>`;
  }

  function renderOverview(data) {
    const { meta, totals, facilitators } = data;
    document.getElementById("windowBadge").textContent =
      `${meta.start_date} → ${meta.end_date} (${meta.window_days}d rolling · ${meta.coverage_pct}% sampled)`;

    document.getElementById("kpiPayers").textContent = fmtInt(totals.unique_payers);
    document.getElementById("kpiPayersSub").textContent =
      `${fmtInt(totals.classes.human.payers)} human · ${fmtInt(totals.classes.agent.payers)} agent · ${fmtInt(totals.classes.script.payers)} script`;

    document.getElementById("kpiPayments").textContent = fmtInt(totals.total_payments);
    document.getElementById("kpiPaymentsSub").textContent =
      `From ${fmtInt(meta.raw_auth_logs_scanned)} EIP-3009 logs across ${fmtInt(meta.total_blocks_scanned)} blocks`;

    document.getElementById("kpiVolume").textContent = fmtUsdc(totals.total_usdc_volume);
    document.getElementById("kpiVolumeSub").textContent =
      `Avg ${fmtUsdc(totals.total_payments ? totals.total_usdc_volume / totals.total_payments : 0)} / settlement`;

    document.getElementById("kpiFacilitators").textContent = `${facilitators.length} / ${meta.facilitator_registry_count}`;
    document.getElementById("kpiFacilitatorsSub").textContent =
      `${meta.facilitator_address_count} known relayer addresses tracked`;

    // Share bar
    const bar = document.getElementById("paymentsShareBar");
    bar.innerHTML = ["human", "agent", "script"]
      .map((c) => {
        const pct = (totals.classes[c].payments_share * 100).toFixed(2);
        return `<div class="share-seg-${c}" style="width:${pct}%" title="${c}: ${pct}%"></div>`;
      })
      .join("");

    // Class cards
    const labels = {
      human: "Likely Human",
      agent: "Likely AI Agent",
      script: "Likely Automated Script",
    };
    document.getElementById("classCards").innerHTML = ["human", "agent", "script"]
      .map((c) => {
        const s = totals.classes[c];
        return `
          <div class="class-card">
            <div class="class-card-head">
              <strong>${labels[c]}</strong>
              ${badgeHtml(c)}
            </div>
            <div class="class-stat-row"><span>Unique Payers</span><span>${fmtInt(s.payers)} (${fmtPct(s.payers_share)})</span></div>
            <div class="class-stat-row"><span>Settlements</span><span>${fmtInt(s.payments)} (${fmtPct(s.payments_share)})</span></div>
            <div class="class-stat-row"><span>USDC Volume</span><span>${fmtUsdc(s.usdc_volume)} (${fmtPct(s.volume_share)})</span></div>
            <div class="class-stat-row"><span>Avg Heuristic Conf.</span><span>${Math.round(s.avg_confidence * 100)}%</span></div>
          </div>`;
      })
      .join("");

    // Methodology text & rules
    document.getElementById("methodDataText").innerHTML =
      `We query public Base mainnet JSON-RPC (<code>eth_getLogs</code>) for USDC (<code>${shortAddr(meta.usdc_contract)}</code>) ` +
      `<code>AuthorizationUsed</code> events across ${meta.windows_sampled} stratified windows (${fmtInt(meta.total_blocks_scanned)} blocks, ` +
      `${meta.coverage_pct}% of the ${meta.window_days}-day rolling window). Transactions are filtered to ${meta.facilitator_address_count} ` +
      `relayer addresses across ${meta.facilitator_registry_count} facilitators sourced from <code>${meta.facilitator_source}</code>.`;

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
      `Base Mainnet · Block ${fmtInt(meta.latest_block)} · Updated ${meta.generated_at} · Heuristic v${meta.heuristic_version}`;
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
    const totals = daily.map((d) => getVal(d, "human") + getVal(d, "agent") + getVal(d, "script"));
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
          `Script: ${fmt(getVal(d, "script"))}`;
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
        return `
          <tr>
            <td><strong>${f.name}</strong></td>
            <td class="num">${fmtInt(f.payments)}</td>
            <td class="num">${fmtUsdc(f.usdc_volume)}</td>
            <td class="num">${fmtInt(f.unique_payers)}</td>
            <td>
              <div class="mini-bar" title="Human ${hPct}% / Agent ${aPct}% / Script ${sPct}%">
                <div class="share-seg-human" style="width:${hPct}%"></div>
                <div class="share-seg-agent" style="width:${aPct}%"></div>
                <div class="share-seg-script" style="width:${sPct}%"></div>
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
            <td class="num">${Math.round(p.confidence * 100)}%</td>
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

  async function init() {
    const [dashResp, payersResp] = await Promise.all([
      fetch("/data/dashboard.json"),
      fetch("/data/payers.json").catch(() => null),
    ]);
    dashboardData = await dashResp.json();
    if (payersResp && payersResp.ok) {
      const pd = await payersResp.json();
      allPayers = pd.payers || dashboardData.sample_payers || [];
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
