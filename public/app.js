(() => {
  const REMOTE_DATA_BASE =
    "https://raw.githubusercontent.com/cipherhouse-hq/x402-traffic-classifier/main/public/data";

  const CLASS_META = {
    operator_test: { label: "Operator test", color: "#5B8E8A", ink: "#78ABA7" },
    script: { label: "Script", color: "#E0963E", ink: "#E0963E" },
    agent: { label: "Agent", color: "#6A8242", ink: "#89A35B" },
    human: { label: "Human", color: "#B2C0CC", ink: "#B2C0CC" },
    insufficient_data: { label: "Insufficient data", color: "#6E6A61", ink: "#A39E93" },
  };

  const state = {
    dashboard: null,
    payers: [],
    sellersByAddr: new Map(),
    metric: "payments",
    monthlyMetric: "payers",
    classFilter: "all",
    facilitatorFilter: "all",
    searchQuery: "",
    visibleRows: 40,
  };

  const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");
  const fmtPct = (v, digits = 1) => `${(Number(v || 0) * 100).toFixed(digits)}%`;
  const fmtShareRoundHalfUp = (count, total) => {
    const c = Math.max(0, Math.trunc(Number(count || 0)));
    const t = Math.max(0, Math.trunc(Number(total || 0)));
    if (t <= 0) return "0.0%";
    return `${(Math.floor((c * 1000 + Math.floor(t / 2)) / t) / 10).toFixed(1)}%`;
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

  function fmtShortDate(isoDate) {
    const [y, m, day] = String(isoDate || "").split("-").map(Number);
    if (!y || !m || !day) return isoDate;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${months[m - 1]} ${day}`;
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

  function dominantClassOf(row) {
    const candidates = [
      ["operator_test", Number(row.operator_test || 0)],
      ["script", Number(row.script || 0)],
      ["agent", Number(row.agent || 0)],
      ["human", Number(row.human || 0)],
    ].sort((a, b) => b[1] - a[1]);
    if (candidates[0][1] > 0) return candidates[0][0];
    return "insufficient_data";
  }

  function buildDailySparkSeries(dates, filterFn) {
    const idxByDate = new Map(dates.map((d, i) => [d, i]));
    const buckets = new Array(dates.length).fill(0);
    for (const p of state.payers) {
      if (!filterFn(p)) continue;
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
    const max = Math.max(...values, 0.0001);
    const n = values.length;
    const stroke = (CLASS_META[cls] || CLASS_META.insufficient_data).color;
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

  function renderMixBar(counts) {
    const op = Number(counts.operator_test || 0);
    const h = Number(counts.human || 0);
    const a = Number(counts.agent || 0);
    const s = Number(counts.script || 0);
    const u = Number(counts.insufficient_data || 0);
    const total = op + h + a + s + u || 1;
    return `<div class="mix-bar" title="Operator test ${fmtPct(op / total, 0)} · Script ${fmtPct(s / total, 0)} · Agent ${fmtPct(a / total, 0)} · Human ${fmtPct(h / total, 0)} · Insufficient ${fmtPct(u / total, 0)}">
      <span class="mix-seg-operator_test" style="width:${(op / total) * 100}%"></span>
      <span class="mix-seg-script" style="width:${(s / total) * 100}%"></span>
      <span class="mix-seg-agent" style="width:${(a / total) * 100}%"></span>
      <span class="mix-seg-human" style="width:${(h / total) * 100}%"></span>
      <span class="mix-seg-insufficient_data" style="width:${(u / total) * 100}%"></span>
    </div>`;
  }

  function renderClassBadge(cls) {
    const m = CLASS_META[cls] || CLASS_META.insufficient_data;
    return `<span class="class-label class-${esc(cls)}"><span class="swatch swatch-${esc(cls)}"></span>${esc(m.label)}</span>`;
  }

  function renderMiniSparkSvg(values, stroke) {
    const w = 64;
    const h = 18;
    const pad = 2;
    const max = Math.max(...values, 0.0001);
    const n = values.length;
    if (!n) return "";
    const pts = values.map((v, i) => {
      const x = pad + (n > 1 ? (i / (n - 1)) * (w - pad * 2) : 0);
      const y = h - pad - (v / max) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
      <polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"></polyline>
    </svg>`;
  }

  function renderHeaderAndStats() {
    const { meta, totals, daily_trend: trend } = state.dashboard;
    const c = totals.classes;
    const dataAsOfUtc = fmtUtcTimestamp(meta.generated_at);
    const badgeEl = document.getElementById("dataAsOfBadge");
    if (badgeEl) badgeEl.textContent = `Data as of ${dataAsOfUtc}`;

    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    const setHtml = (id, html) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = html;
    };

    set(
      "contextSummary",
      `${fmtPct(c.script.payers_share)} of classified payer addresses (${fmtInt(c.script.payers)} / ${fmtInt(totals.classified_payers)}) behave like scripts · ${meta.coverage_pct}% sample of ${fmtInt(meta.total_blocks_scanned)} blocks`
    );

    const dates = trend.map((d) => d.date);
    const scriptSeries = trend.map((d) => Number(d.script_payments || 0) / Math.max(1, Number(d.total_payments || 1)));
    const payerSeries = buildDailySparkSeries(dates, () => true);
    const paySeries = trend.map((d) => Number(d.total_payments || 0));
    const volSeries = trend.map((d) => Number(d.total_volume || 0));
    const agentSeries = trend.map((d) => Number(d.agent_payments || 0) / Math.max(1, Number(d.total_payments || 1)));

    set("kpiScriptShare", fmtPct(c.script.payers_share));
    set("kpiScriptSub", `${fmtInt(c.script.payers)} of ${fmtInt(totals.classified_payers)} classified`);
    setHtml("sparkScript", renderMiniSparkSvg(scriptSeries, CLASS_META.script.color));

    set("kpiPayers", fmtInt(totals.unique_payers));
    set("kpiPayersSub", `${fmtInt(totals.classified_payers)} classified · ${fmtInt(c.insufficient_data.payers)} ≤ 2 txs`);
    setHtml("sparkPayers", renderMiniSparkSvg(payerSeries, "#A39E93"));

    set("kpiPayments", fmtInt(totals.total_payments));
    set("kpiPaymentsSub", `${fmtInt(totals.classified_payments)} classified · ${fmtInt(c.insufficient_data.payments)} ≤ 2 txs`);
    setHtml("sparkPayments", renderMiniSparkSvg(paySeries, CLASS_META.script.color));

    set("kpiVolume", fmtUsd(totals.total_usdc_volume));
    set("kpiVolumeSub", `Avg ${fmtUsd(totals.total_usdc_volume / Math.max(1, totals.total_payments))} per tx`);
    setHtml("sparkVolume", renderMiniSparkSvg(volSeries, "#B2C0CC"));

    const opPayers = Number(c.operator_test?.payers || 0);
    set("kpiAgentShare", fmtPct(c.agent.payments / Math.max(1, totals.total_payments)));
    set("kpiAgentSub", `payer addresses: ${fmtInt(c.agent.payers)} agent · ${fmtInt(opPayers)} operator test · ${fmtInt(c.human.payers)} human`);
    setHtml("sparkAgent", renderMiniSparkSvg(agentSeries, CLASS_META.agent.ink));

    const footnote = document.getElementById("chartFootnote");
    if (footnote) {
      footnote.innerHTML =
        `${esc(meta.coverage_pct)}% sample of ${fmtInt(meta.total_blocks_scanned)} blocks (${fmtInt(totals.classified_payers)} classified of ${fmtInt(totals.unique_payers)} payer addresses); ` +
        `strip sparklines show 30-day sample cadence; labels are behaviour estimates, not identities. <a href="#methodology">How we classify</a>`;
    }
    set("footerMeta", `Base mainnet · USDC EIP-3009${/^(?:[3-9]|\d{2,})\.|^2\.(?:[1-9]|\d{2,})/.test(String(meta.heuristic_version || "")) ? " + upto" : ""} · Heuristic v${meta.heuristic_version}`);
  }

  function renderStackedChart() {
    const wrap = document.getElementById("dailyChartWrap");
    const tooltip = document.getElementById("chartTooltip");
    const phoneStrip = document.getElementById("phoneSeriesStrip");
    if (!wrap || !state.dashboard) return;

    const trend = state.dashboard.daily_trend || [];
    const { totals } = state.dashboard;
    const isVol = state.metric === "volume";

    const opCls = totals.classes.operator_test || { usdc_volume: 0, payments: 0 };
    const keys = isVol
      ? [
          { id: "operator_test", k: "operator_test_volume", share: opCls.usdc_volume / Math.max(0.0001, totals.total_usdc_volume) },
          { id: "script", k: "script_volume", share: totals.classes.script.usdc_volume / Math.max(0.0001, totals.total_usdc_volume) },
          { id: "agent", k: "agent_volume", share: totals.classes.agent.usdc_volume / Math.max(0.0001, totals.total_usdc_volume) },
          { id: "human", k: "human_volume", share: totals.classes.human.usdc_volume / Math.max(0.0001, totals.total_usdc_volume) },
          { id: "insufficient_data", k: "insufficient_data_volume", share: totals.classes.insufficient_data.usdc_volume / Math.max(0.0001, totals.total_usdc_volume) },
        ]
      : [
          { id: "operator_test", k: "operator_test_payments", share: opCls.payments / Math.max(1, totals.total_payments) },
          { id: "script", k: "script_payments", share: totals.classes.script.payments / Math.max(1, totals.total_payments) },
          { id: "agent", k: "agent_payments", share: totals.classes.agent.payments / Math.max(1, totals.total_payments) },
          { id: "human", k: "human_payments", share: totals.classes.human.payments / Math.max(1, totals.total_payments) },
          { id: "insufficient_data", k: "insufficient_data_payments", share: totals.classes.insufficient_data.payments / Math.max(1, totals.total_payments) },
        ];

    const shareUnitLabel = isVol ? "of USDC" : "of payments";
    if (phoneStrip) {
      phoneStrip.innerHTML =
        `<span class="muted-pct">Share ${shareUnitLabel}:</span>` +
        keys
          .slice()
          .reverse()
          .map(
            (s) =>
              `<span class="class-label class-${s.id}"><span class="swatch swatch-${s.id}"></span>${CLASS_META[s.id].label} ${fmtPct(s.share)}</span>`
          )
          .join("");
    }

    const containerW = Math.max(320, Math.round(wrap.clientWidth || 1160));
    const isPhone = containerW <= 600;
    const W = containerW;
    const H = isPhone ? 224 : 320;
    const margin = isPhone
      ? { top: 12, right: 10, bottom: 30, left: 38 }
      : { top: 14, right: 176, bottom: 30, left: 48 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const stacked = trend.map((d) => {
      let acc = 0;
      const layers = {};
      for (const s of keys) {
        const val = Number(d[s.k] || 0);
        layers[s.id] = [acc, acc + val, val];
        acc += val;
      }
      return { date: d.date, total: acc, layers };
    });

    const maxY = Math.max(...stacked.map((d) => d.total), 1);
    const niceStep = isVol
      ? maxY > 800
        ? 250
        : maxY > 80
          ? 25
          : 10
      : maxY > 2500
        ? 1000
        : maxY > 500
          ? 200
          : 100;
    const yTop = Math.ceil(maxY / niceStep) * niceStep;

    const xAt = (i) => margin.left + (stacked.length > 1 ? (i / (stacked.length - 1)) * plotW : 0);
    const yAt = (v) => margin.top + plotH - (v / yTop) * plotH;

    const yTicks = [];
    for (let v = 0; v <= yTop; v += niceStep) yTicks.push(v);

    const gridLines = yTicks
      .map((v) => {
        const y = yAt(v).toFixed(1);
        const lbl = isVol ? `$${v}` : fmtInt(v);
        return `<line x1="${margin.left}" y1="${y}" x2="${W - margin.right}" y2="${y}" stroke="#2B2A26" stroke-width="1" />
          <text x="${margin.left - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" fill="#B5B0A4" font-size="12" font-family="Instrument Sans, sans-serif">${lbl}</text>`;
      })
      .join("");

    const areaPaths = keys
      .map((s) => {
        const topPts = stacked.map((d, i) => `${xAt(i).toFixed(1)},${yAt(d.layers[s.id][1]).toFixed(1)}`);
        const botPts = stacked
          .slice()
          .reverse()
          .map((d, idx) => {
            const i = stacked.length - 1 - idx;
            return `${xAt(i).toFixed(1)},${yAt(d.layers[s.id][0]).toFixed(1)}`;
          });
        const fill = s.id === "insufficient_data" ? "url(#hatch-insuff-dark)" : CLASS_META[s.id].color;
        const opacity = s.id === "insufficient_data" ? "1" : "0.78";
        const stroke = s.id === "insufficient_data" ? "#6E6A61" : CLASS_META[s.id].color;
        return `<path d="M ${topPts.join(" L ")} L ${botPts.join(" L ")} Z" fill="${fill}" fill-opacity="${opacity}" stroke="${stroke}" stroke-width="1.2" />`;
      })
      .join("");

    const xTickIndices = isPhone
      ? [0, Math.floor((stacked.length - 1) / 2), stacked.length - 1]
      : [0, 7, 14, 21, stacked.length - 1];
    const xTicks = xTickIndices
      .map((i) => {
        const x = xAt(i).toFixed(1);
        const anchor = i === 0 ? "start" : i === stacked.length - 1 ? "end" : "middle";
        return `<text x="${x}" y="${H - 6}" text-anchor="${anchor}" fill="#B5B0A4" font-size="12" font-family="Instrument Sans, sans-serif">${fmtShortDate(stacked[i].date)}</text>`;
      })
      .join("");

    let rightLabels = "";
    if (!isPhone && stacked.length > 0) {
      const last = stacked[stacked.length - 1];
      const rawLabels = keys.map((s) => {
        const [y0, y1] = last.layers[s.id];
        const midY = yAt((y0 + y1) / 2);
        return {
          id: s.id,
          targetY: midY,
          y: midY,
          text: `${CLASS_META[s.id].label} · ${fmtPct(s.share)}`,
          ink: CLASS_META[s.id].ink,
          color: CLASS_META[s.id].color,
        };
      });
      rawLabels.sort((a, b) => a.targetY - b.targetY);
      const minGap = 22;
      for (let i = 1; i < rawLabels.length; i++) {
        if (rawLabels[i].y < rawLabels[i - 1].y + minGap) rawLabels[i].y = rawLabels[i - 1].y + minGap;
      }
      const maxLabelY = margin.top + plotH - 4;
      if (rawLabels[rawLabels.length - 1].y > maxLabelY) {
        rawLabels[rawLabels.length - 1].y = maxLabelY;
        for (let i = rawLabels.length - 2; i >= 0; i--) {
          if (rawLabels[i].y > rawLabels[i + 1].y - minGap) rawLabels[i].y = rawLabels[i + 1].y - minGap;
        }
      }
      const xEnd = W - margin.right;
      const legendHeaderY = Math.max(12, rawLabels[0].y - 20);
      const legendHeader = `<text x="${xEnd + 14}" y="${legendHeaderY.toFixed(1)}" fill="#8A857A" font-size="11" font-weight="500" font-family="Instrument Sans, sans-serif">Share ${shareUnitLabel}</text>`;
      rightLabels =
        legendHeader +
        rawLabels
          .map((lb) => {
            const swatchFill = lb.id === "insufficient_data" ? "url(#hatch-insuff-dark)" : lb.color;
            return `<line x1="${xEnd}" y1="${lb.targetY.toFixed(1)}" x2="${xEnd + 10}" y2="${lb.y.toFixed(1)}" stroke="#4A4740" stroke-width="1" />
            <rect x="${xEnd + 14}" y="${(lb.y - 5).toFixed(1)}" width="8" height="8" fill="${swatchFill}" stroke="${lb.id === "insufficient_data" ? "#6E6A61" : "none"}" />
            <text x="${xEnd + 27}" y="${(lb.y + 3).toFixed(1)}" fill="${lb.ink}" font-size="12" font-weight="500" font-family="Instrument Sans, sans-serif">${lb.text}</text>`;
          })
          .join("");
    }

    const hitRects = stacked
      .map((d, i) => {
        const sliceW = plotW / Math.max(1, stacked.length - 1);
        const x = Math.max(margin.left, xAt(i) - sliceW / 2);
        const rw = i === 0 || i === stacked.length - 1 ? sliceW / 2 : sliceW;
        return `<rect class="chart-hit" data-idx="${i}" x="${x.toFixed(1)}" y="${margin.top}" width="${Math.max(4, rw).toFixed(1)}" height="${plotH}" fill="transparent" />`;
      })
      .join("");

    wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="30-day stacked area chart of Base x402 settlements by payer class">
      <defs>
        <pattern id="hatch-insuff-dark" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill="#262522" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="#6E6A61" stroke-width="2" />
        </pattern>
      </defs>
      ${gridLines}
      ${areaPaths}
      <line id="chartHoverLine" x1="0" y1="${margin.top}" x2="0" y2="${margin.top + plotH}" stroke="#EDEAE2" stroke-width="1" stroke-dasharray="3,3" opacity="0" />
      ${xTicks}
      ${rightLabels}
      ${hitRects}
    </svg>`;

    const hoverLine = wrap.querySelector("#chartHoverLine");
    wrap.querySelectorAll(".chart-hit").forEach((rect) => {
      rect.addEventListener("mouseenter", () => {
        const idx = Number(rect.getAttribute("data-idx"));
        const d = stacked[idx];
        const x = xAt(idx);
        if (hoverLine) {
          hoverLine.setAttribute("x1", x.toFixed(1));
          hoverLine.setAttribute("x2", x.toFixed(1));
          hoverLine.setAttribute("opacity", "0.75");
        }
        const fmtVal = (v) => (isVol ? fmtUsd(v) : fmtInt(v));
        tooltip.innerHTML =
          `<div><strong>${d.date}</strong> · ${fmtVal(d.total)}</div>` +
          keys
            .slice()
            .reverse()
            .map((s) => `<div>${CLASS_META[s.id].label}: ${fmtVal(d.layers[s.id][2])}</div>`)
            .join("");
        tooltip.hidden = false;
        const leftPos = x > W * 0.62 ? Math.max(8, x - 190) : x + 12;
        tooltip.style.left = `${leftPos}px`;
        tooltip.style.top = `${margin.top + 8}px`;
      });
    });

    wrap.addEventListener("mouseleave", () => {
      if (hoverLine) hoverLine.setAttribute("opacity", "0");
      tooltip.hidden = true;
    });
  }

  function fmtChainTime(seconds, compact = false) {
    const s = Number(seconds || 0);
    if (s <= 0) return "—";
    const mins = Math.round(s / 60);
    return compact ? `${fmtInt(mins)}m` : `${fmtInt(mins)} min`;
  }

  function wilsonCi95(k, n) {
    if (!n || n <= 0) return { low: 0, high: 0, half_width: 0 };
    const z = 1.96;
    const p = Math.max(0, Math.min(1, k / n));
    const z2 = z * z;
    const denom = 1 + z2 / n;
    const center = (p + z2 / (2 * n)) / denom;
    const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
    const low = Math.max(0, center - half);
    const high = Math.min(1, center + half);
    return { low, high, half_width: (high - low) / 2 };
  }

  function getMonthCi95(m, cls, sharesKey) {
    const pre = m?.ci_95?.[cls]?.[sharesKey];
    if (pre && typeof pre.low === "number" && typeof pre.high === "number") return pre;
    const isPayers = sharesKey.startsWith("payer_");
    const counts = (isPayers ? m.payer_counts : m.settlement_counts) || {};
    const total = isPayers
      ? sharesKey === "payer_shares_classified" && cls !== "insufficient_data"
        ? Number(m.classified_payers || 0)
        : Number(m.unique_payers || 0)
      : Number(m.total_payments || 0);
    return wilsonCi95(Number(counts[cls] || 0), total);
  }

  function intervalsOverlap(a, b) {
    if (!a || !b) return false;
    return Math.max(Number(a.low), Number(b.low)) <= Math.min(Number(a.high), Number(b.high));
  }

  function fmtMonthShort(ym, isPartial, includeYear) {
    const [y, m] = String(ym || "").split("-").map(Number);
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    if (!y || !m) return String(ym || "");
    const base = includeYear ? `${names[m - 1]} '${String(y).slice(-2)}` : names[m - 1];
    return isPartial ? `${base}*` : base;
  }

  function renderMonthlyChart() {
    const section = document.getElementById("monthlyTrendSection");
    const wrap = document.getElementById("monthlyChartWrap");
    const tooltip = document.getElementById("monthlyChartTooltip");
    const phoneStrip = document.getElementById("monthlyPhoneStrip");
    const subEl = document.getElementById("monthlyTrendSub");
    const footEl = document.getElementById("monthlyChartFootnote");
    if (!section || !wrap || !state.dashboard) return;

    const months = Array.isArray(state.dashboard.monthly_trend) ? state.dashboard.monthly_trend : [];
    if (!months.length) {
      section.hidden = true;
      return;
    }
    section.hidden = false;

    const isPayers = state.monthlyMetric === "payers";
    const sharesKey = isPayers ? "payer_shares_classified" : "settlement_shares_all";
    const clsSharesKey = isPayers ? "payer_shares_classified" : "settlement_shares_classified";
    const countsKey = isPayers ? "payer_counts" : "settlement_counts";
    const order = isPayers
      ? ["operator_test", "script", "agent", "human"]
      : ["operator_test", "script", "agent", "human", "insufficient_data"];

    if (subEl) {
      subEl.textContent = isPayers
        ? "Monthly share of classified Base x402 payer addresses by behavioural class"
        : "Monthly share of all sampled Base x402 settlements by behavioural class";
    }

    const takeawayEl = document.getElementById("monthlyTrendTakeaway");
    const octNoteEl = document.getElementById("monthlyOctNote");
    const MT = window.MonthlyText;
    if (takeawayEl && MT) {
      // Generated from monthly_trend only: range, outlier months, trend and method changes.
      const tk = MT.takeaway(months, isPayers, getMonthCi95);
      takeawayEl.textContent = tk.text;
      if (octNoteEl) {
        const om = isPayers && tk.outlier && tk.outlier.dir === "lower" ? tk.outlier.month : null;
        const topScript = om?.top_pay_to_by_class?.script?.[0] || null;
        const scriptTotal = Number(om?.payer_counts?.script || 0);
        const topCount = Number(topScript?.payer_count || 0);
        if (om && topScript && scriptTotal > 0 && topCount > 0 && topCount / scriptTotal >= 0.25) {
          const topSharePct = Math.round((topCount / scriptTotal) * 100);
          const amtLabel = fmtUsd(Number(topScript.modal_amount || 0));
          const modalShare = Number(topScript.modal_amount_share || 0);
          const modalPhrase =
            modalShare >= 0.95
              ? `fixed ${amtLabel}`
              : `modal ${amtLabel} (${Math.round(modalShare * 100)}% of that seller's script payers)`;
          octNoteEl.textContent =
            `${MT.monthLabel(om)} difference: ${fmtInt(topCount)} of ${fmtInt(scriptTotal)} script-like payers (${topSharePct}%) ` +
            `sent ${modalPhrase} payments to one seller.`;
          octNoteEl.hidden = false;
        } else {
          octNoteEl.hidden = true;
        }
      }
    }
    const methodBounds = MT ? MT.boundaries(months) : [];
    const headRules = (state.dashboard.meta && state.dashboard.meta.rules) || [];
    const headMissing = MT ? MT.notInBars(months, headRules) : [];
    const methodNoteEl = document.getElementById("monthlyMethodNote");
    if (methodNoteEl) {
      const notes = methodBounds.map(
        (b) => `Dashed line: method change between ${MT.monthLabel(b.prev)} and ${MT.monthLabel(b.cur)} (${MT.monthLabel(b.cur)} ${b.change}). Bars on either side are not compared.`
      );
      if (headMissing.length) notes.push(MT.headlineNote(months, headRules));
      methodNoteEl.textContent = notes.join(" ");
      methodNoteEl.hidden = notes.length === 0;
    }

    const latest = months[months.length - 1];
    const latestShares = latest[sharesKey] || {};
    if (phoneStrip) {
      phoneStrip.innerHTML = order
        .slice()
        .reverse()
        .map(
          (id) =>
            `<span class="class-label class-${id}"><span class="swatch swatch-${id}"></span>${CLASS_META[id].label} ${fmtPct(latestShares[id] || 0)}</span>`
        )
        .join("");
    }

    const fmtPpDelta = (curVal, prevVal) => {
      const pp = (Number(curVal || 0) - Number(prevVal || 0)) * 100;
      if (Math.abs(pp) < 0.05) return "0.0pp";
      return `${pp > 0 ? "+" : ""}${pp.toFixed(1)}pp`;
    };

    const tableSharesKey = isPayers ? "payer_shares_classified" : "settlement_shares_all";
    const momRow = document.getElementById("monthlyMomRow");
    const momNote = document.getElementById("monthlyMomNote");
    if (momRow) {
      if (months.length >= 2 && MT && !MT.comparable(months[months.length - 2], latest)) {
        const prevM = months[months.length - 2];
        const curLbl = fmtMonthShort(latest.month, latest.is_partial, false);
        const prevLbl = fmtMonthShort(prevM.month, prevM.is_partial, false);
        momRow.innerHTML = `<span class="monthly-mom-label">vs prior month (${esc(curLbl)} vs ${esc(prevLbl)}):</span><span class="monthly-mom-item">not compared, method change (${esc(curLbl)} ${esc(MT.methodChange(prevM, latest))})</span>`;
        momRow.hidden = false;
        if (momNote) momNote.hidden = true;
      } else if (months.length >= 2) {
        const prevM = months[months.length - 2];
        const prevShares = prevM[sharesKey] || {};
        const curLbl = fmtMonthShort(latest.month, latest.is_partial, false);
        const prevLbl = fmtMonthShort(prevM.month, prevM.is_partial, false);
        const itemsHtml = order
          .slice()
          .reverse()
          .map((id) => {
            const ciKey = id === "insufficient_data" ? sharesKey : tableSharesKey;
            const curVal = (latest[ciKey] || {})[id];
            const prevVal = (prevM[ciKey] || {})[id];
            const curCi = getMonthCi95(latest, id, ciKey);
            const prevCi = getMonthCi95(prevM, id, ciKey);
            const overlapTag = intervalsOverlap(curCi, prevCi) ? `<span class="ci-range">&nbsp;(intervals overlap)</span>` : "";
            return `<span class="monthly-mom-item class-${id}"><span class="swatch swatch-${id}"></span>${CLASS_META[id].label} ${fmtPpDelta(curVal, prevVal)}${overlapTag}</span>`;
          })
          .join("");
        momRow.innerHTML = `<span class="monthly-mom-label">vs prior month (${esc(curLbl)} vs ${esc(prevLbl)}):</span>${itemsHtml}`;
        momRow.hidden = false;
        if (momNote) momNote.hidden = false;
      } else {
        momRow.hidden = true;
        if (momNote) momNote.hidden = true;
      }
    }

    const captionEl = document.getElementById("monthlySampleCaption");
    if (captionEl) {
      const closedMonths = months.filter((m) => !m.is_partial);
      const partial = months.find((m) => m.is_partial);
      const covs = closedMonths.map((m) => Number(m.coverage_pct || 0)).filter((v) => v > 0);
      const minCov = covs.length ? Math.min(...covs).toFixed(2) : "0.22";
      const maxCov = covs.length ? Math.max(...covs).toFixed(2) : "0.23";
      const covRange = minCov === maxCov ? `${minCov}%` : `${minCov}-${maxCov}%`;
      const mins = closedMonths[0] ? Math.round(Number(closedMonths[0].seconds_sampled || 6000) / 60) : 100;
      const partialBit = partial
        ? `; ${fmtMonthShort(partial.month, true, false)} ${Number(partial.coverage_pct || 0).toFixed(2)}%, month to date`
        : "";
      captionEl.textContent = `Each month: ${mins} min of chain time (${covRange} of the month${partialBit})`;
    }

    if (footEl) {
      const partial = months.find((m) => m.is_partial);
      const partialLbl = partial ? fmtMonthShort(partial.month, true, false) : "Dec*";
      footEl.textContent =
        `Method v2, Dec 2026: all months use v2 rules and block-header timestamps. ` +
        (MT && MT.allHave(months, "fleet_rule") ? `The same-funder fleet rule is applied to every month. ` : "") +
        `95% intervals use a payer-clustered bootstrap (2,000 reps) for settlement shares and Wilson intervals over classified payers for payer-address shares; ` +
        `${partialLbl} is month-to-date. Heuristic estimate, not an accusation.`;
    }

    const sampleTbody = document.getElementById("monthlySampleTableBody");
    if (sampleTbody) {
      sampleTbody.innerHTML = months
        .map((m) => {
          const shares = m[tableSharesKey] || {};
          const agentCi = getMonthCi95(m, "agent", tableSharesKey);
          const ciSpan = `${(agentCi.low * 100).toFixed(1)}–${(agentCi.high * 100).toFixed(1)}%`;
          const mLabelDesktop = `${fmtMonthShort(m.month, m.is_partial, true)}${m.is_partial ? " (MTD)" : ""}`;
          const mLabelMobile = fmtMonthShort(m.month, m.is_partial, false);
          return `<tr>
            <td><strong class="lbl-desktop">${esc(mLabelDesktop)}</strong><strong class="lbl-mobile">${esc(mLabelMobile)}</strong></td>
            <td class="num"><span class="lbl-desktop">${fmtInt(m.classified_payers)} of ${fmtInt(m.unique_payers)}</span><span class="lbl-mobile">${fmtInt(m.classified_payers)}</span></td>
            <td class="num">${fmtPct(shares.agent || 0)} <span class="ci-range">(${esc(ciSpan)})</span></td>
            <td class="num">${fmtPct(shares.script || 0)}</td>
            <td class="num monthly-col-desktop-only">${fmtPct(shares.human || 0)}</td>
            <td class="num monthly-col-desktop-only">${fmtPct(shares.operator_test || 0)}</td>
          </tr>`;
        })
        .join("");
    }

    const containerW = Math.max(320, Math.round(wrap.clientWidth || 1160));
    const isPhone = containerW <= 600;
    const W = containerW;
    // Room above the plot for the label of the right-edge method line, only when that line is drawn.
    const headLabelRoom = headMissing.length ? 20 : 0;
    const H = (isPayers ? (isPhone ? 256 : 292) : isPhone ? 242 : 278) + headLabelRoom;
    const margin = isPayers
      ? isPhone
        ? { top: 14, right: 8, bottom: 54, left: 38 }
        : { top: 16, right: 176, bottom: 54, left: 48 }
      : isPhone
        ? { top: 14, right: 8, bottom: 42, left: 38 }
        : { top: 16, right: 176, bottom: 40, left: 48 };
    margin.top += headLabelRoom;
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;

    const yAt = (share) => margin.top + plotH - Math.max(0, Math.min(1, share)) * plotH;
    const yTicks = [0, 0.25, 0.5, 0.75, 1];
    const gridLines = yTicks
      .map((v) => {
        const y = yAt(v).toFixed(1);
        return `<line x1="${margin.left}" y1="${y}" x2="${W - margin.right}" y2="${y}" stroke="#2B2A26" stroke-width="1" />
          <text x="${margin.left - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" fill="#B5B0A4" font-size="${isPhone ? 11 : 12}" font-family="Instrument Sans, sans-serif">${Math.round(v * 100)}%</text>`;
      })
      .join("");

    const slotW = plotW / months.length;
    const barW = isPhone ? Math.min(34, Math.max(22, slotW * 0.68)) : Math.min(76, Math.max(38, slotW * 0.54));

    const barGroups = months
      .map((m, i) => {
        const cx = margin.left + slotW * (i + 0.5);
        const x = cx - barW / 2;
        const shares = m[sharesKey] || {};
        let acc = 0;
        const segs = [];
        const directLbls = [];

        for (const id of order) {
          const val = Number(shares[id] || 0);
          const y0 = yAt(acc);
          const y1 = yAt(acc + val);
          const segH = Math.max(0, y0 - y1);
          acc += val;

          const fill = id === "insufficient_data" ? "url(#hatch-monthly-insuff)" : CLASS_META[id].color;
          const opacity = id === "insufficient_data" ? "1" : "0.86";
          const stroke = id === "insufficient_data" ? "#6E6A61" : "#141413";
          if (segH > 0.4) {
            segs.push(
              `<rect x="${x.toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${segH.toFixed(1)}" fill="${fill}" fill-opacity="${opacity}" stroke="${stroke}" stroke-width="0.75" />`
            );
          }

          const minH = isPhone ? 18 : 20;
          if (segH >= minH && val >= 0.075) {
            const midY = (y0 + y1) / 2 + 4;
            const txt = isPhone ? `${Math.round(val * 100)}%` : fmtPct(val, 1);
            if (id === "insufficient_data") {
              directLbls.push(
                `<text x="${cx.toFixed(1)}" y="${midY.toFixed(1)}" text-anchor="middle" fill="#EDEAE2" stroke="#141413" stroke-width="3.5" paint-order="stroke" stroke-linejoin="round" font-size="${isPhone ? 11 : 12}" font-weight="500" font-family="Instrument Sans, sans-serif">${txt}</text>`
              );
            } else {
              const txtFill = id === "agent" ? "#EDEAE2" : "#141413";
              directLbls.push(
                `<text x="${cx.toFixed(1)}" y="${midY.toFixed(1)}" text-anchor="middle" fill="${txtFill}" font-size="${isPhone ? 11 : 12}" font-weight="600" font-family="Instrument Sans, sans-serif">${txt}</text>`
              );
            }
          }
        }

        const mLbl = fmtMonthShort(m.month, m.is_partial, !isPhone);
        const nLbl = `n ${fmtInt(m.classified_payers)}`;
        const unclsCount = Number((m.payer_counts || {}).insufficient_data ?? Math.max(0, (m.unique_payers || 0) - (m.classified_payers || 0)));
        const unclsLine = isPayers
          ? `<text x="${cx.toFixed(1)}" y="${(margin.top + plotH + 47).toFixed(1)}" text-anchor="middle" fill="#8A857A" font-size="${isPhone ? 10 : 11}" font-family="Instrument Sans, sans-serif">${esc(isPhone ? `+${fmtInt(unclsCount)}` : `+${fmtInt(unclsCount)} not classified`)}</text>`
          : "";
        const subFontSize = isPhone ? 11 : 12;

        return `<g class="monthly-bar-group" data-midx="${i}" tabindex="0" role="button" aria-label="${esc(m.month)} monthly breakdown">
          ${segs.join("")}
          <rect class="monthly-bar-outline" x="${x.toFixed(1)}" y="${margin.top}" width="${barW.toFixed(1)}" height="${plotH}" fill="transparent" stroke="transparent" stroke-width="1.2" />
          ${directLbls.join("")}
          <text x="${cx.toFixed(1)}" y="${(margin.top + plotH + 17).toFixed(1)}" text-anchor="middle" fill="#EDEAE2" font-size="12" font-weight="500" font-family="Instrument Sans, sans-serif">${esc(mLbl)}</text>
          <text x="${cx.toFixed(1)}" y="${(margin.top + plotH + 33).toFixed(1)}" text-anchor="middle" fill="#A39E93" font-size="${subFontSize}" font-family="Instrument Sans, sans-serif">${esc(nLbl)}</text>
          ${unclsLine}
        </g>`;
      })
      .join("");

    let rightLabels = "";
    if (!isPhone && months.length > 0) {
      let acc = 0;
      const rawLabels = order.map((id) => {
        const val = Number(latestShares[id] || 0);
        const midY = yAt(acc + val / 2);
        acc += val;
        return {
          id,
          targetY: midY,
          y: midY,
          text: `${CLASS_META[id].label} · ${fmtPct(val)}`,
          ink: CLASS_META[id].ink,
          color: CLASS_META[id].color,
        };
      });
      rawLabels.sort((a, b) => a.targetY - b.targetY);
      const minGap = 22;
      for (let i = 1; i < rawLabels.length; i++) {
        if (rawLabels[i].y < rawLabels[i - 1].y + minGap) rawLabels[i].y = rawLabels[i - 1].y + minGap;
      }
      const maxLabelY = margin.top + plotH - 4;
      if (rawLabels[rawLabels.length - 1].y > maxLabelY) {
        rawLabels[rawLabels.length - 1].y = maxLabelY;
        for (let i = rawLabels.length - 2; i >= 0; i--) {
          if (rawLabels[i].y > rawLabels[i + 1].y - minGap) rawLabels[i].y = rawLabels[i + 1].y - minGap;
        }
      }
      const xEnd = W - margin.right;
      const lastBarRight = margin.left + slotW * (months.length - 0.5) + barW / 2;
      rightLabels = rawLabels
        .map((lb) => {
          const swatchFill = lb.id === "insufficient_data" ? "url(#hatch-monthly-insuff)" : lb.color;
          return `<line x1="${lastBarRight.toFixed(1)}" y1="${lb.targetY.toFixed(1)}" x2="${(xEnd + 10).toFixed(1)}" y2="${lb.y.toFixed(1)}" stroke="#4A4740" stroke-width="1" />
            <rect x="${(xEnd + 14).toFixed(1)}" y="${(lb.y - 5).toFixed(1)}" width="8" height="8" fill="${swatchFill}" stroke="${lb.id === "insufficient_data" ? "#6E6A61" : "none"}" />
            <text x="${(xEnd + 27).toFixed(1)}" y="${(lb.y + 3).toFixed(1)}" fill="${lb.ink}" font-size="12" font-weight="500" font-family="Instrument Sans, sans-serif">${lb.text}</text>`;
        })
        .join("");
    }

    wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="100% stacked monthly share chart of Base x402 ${isPayers ? "payer addresses" : "settlements"} by behavioural class">
      <defs>
        <pattern id="hatch-monthly-insuff" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill="#262522" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="#6E6A61" stroke-width="2" />
        </pattern>
      </defs>
      ${gridLines}
      ${barGroups}
      ${methodBounds
        .map((b) => {
          const xb = (margin.left + slotW * b.index).toFixed(1);
          return `<line class="monthly-method-line" x1="${xb}" y1="${margin.top - 6}" x2="${xb}" y2="${margin.top + plotH + 4}" stroke="#EDEAE2" stroke-width="1.5" stroke-dasharray="4 4"><title>Method change: ${esc(MT.monthLabel(b.cur))} ${esc(b.change)}</title></line>`;
        })
        .join("")}
      ${headMissing.length
        ? (() => {
            const xh = W - margin.right + (isPhone ? 0 : 6);
            const ruleNames = headMissing.map((r) => MT.RULE_SHORT_LABELS[r] || MT.RULE_LABELS[r] || r).join(", ");
            // Label sits above the plot at the top of the line, right-aligned to it, so it never covers a bar or the class labels.
            return `<g class="monthly-method-head">
              <text class="monthly-method-label" x="${(xh + (isPhone ? 0 : 4)).toFixed(1)}" y="${(margin.top - 10).toFixed(1)}" text-anchor="end" fill="#A39E93" font-size="${isPhone ? 11 : 12}" font-family="Instrument Sans, sans-serif">30-day figures: ${esc(ruleNames)}</text>
              <line class="monthly-method-line" x1="${xh.toFixed(1)}" y1="${margin.top - 6}" x2="${xh.toFixed(1)}" y2="${margin.top + plotH + 4}" stroke="#EDEAE2" stroke-width="1.5" stroke-dasharray="4 4"><title>Method change after the last bar: the 30-day figures add the ${esc(headMissing.map((r) => MT.RULE_LABELS[r] || r).join(", "))}</title></line>
            </g>`;
          })()
        : ""}
      ${rightLabels}
    </svg>`;

    const showTip = (idx) => {
      const m = months[idx];
      if (!m || !tooltip) return;
      const prevM = idx > 0 ? months[idx - 1] : null;
      const shares = m[sharesKey] || {};
      const prevShares = prevM ? prevM[sharesKey] || {} : null;
      const clsShares = m[clsSharesKey] || {};
      const counts = m[countsKey] || {};
      const unit = isPayers ? "payer addresses" : "txs";
      const cx = margin.left + slotW * (idx + 0.5);
      const rowsHtml = order
        .slice()
        .reverse()
        .map((id) => {
          const allPct = fmtPct(shares[id] || 0);
          const cnt = fmtInt(counts[id] || 0);
          const delta = !prevShares
            ? " (first month)"
            : MT && !MT.comparable(prevM, m)
              ? " (method change, not compared)"
              : ` (${fmtPpDelta(shares[id], prevShares[id])} vs prior mo)`;
          const clsExtra = id !== "insufficient_data" ? ` · ${fmtPct(clsShares[id] || 0)} cls` : "";
          return `<div>${CLASS_META[id].label}: ${allPct}${delta} · ${cnt} ${unit}${clsExtra}</div>`;
        })
        .join("");
      const agentCi = getMonthCi95(m, "agent", tableSharesKey);
      const ciKind = isPayers ? "Wilson 95% CI (classified)" : "95% bootstrap CI";
      const agentCiStr = `${ciKind} ${(agentCi.low * 100).toFixed(1)}–${(agentCi.high * 100).toFixed(1)}%`;
      tooltip.innerHTML =
        `<div><strong>${esc(m.month)}${m.is_partial ? " (MTD)" : ""}</strong> · ${esc(fmtChainTime(m.seconds_sampled))} (${Number(m.coverage_pct || 0).toFixed(2)}%)</div>` +
        `<div>${fmtInt(m.classified_payers)} of ${fmtInt(m.unique_payers)} classified payers · ${fmtInt(m.total_payments)} txs · Agent ${esc(agentCiStr)}</div>` +
        rowsHtml;
      tooltip.hidden = false;
      const tipW = 280;
      const leftPos = cx > W * 0.52 ? Math.max(8, cx - tipW - 10) : Math.min(W - tipW - 8, cx + 14);
      tooltip.style.left = `${leftPos}px`;
      tooltip.style.top = `${margin.top + 6}px`;
    };

    wrap.querySelectorAll(".monthly-bar-group").forEach((grp) => {
      const idx = Number(grp.getAttribute("data-midx"));
      grp.addEventListener("mouseenter", () => showTip(idx));
      grp.addEventListener("focus", () => showTip(idx));
      grp.addEventListener("click", () => showTip(idx));
    });

    wrap.addEventListener("mouseleave", () => {
      if (tooltip) tooltip.hidden = true;
    });
  }

  const ORGANIC_SIGNALS = [
    { label: "Same tiny amount, repeated", prefixes: ["Uniform micropayments"] },
    { label: "Pays one address in a loop", prefixes: ["Single-endpoint loop"] },
    { label: "Payments under 90 s apart", prefixes: ["Rapid automated burst"] },
    { label: "Fixed amount on a fixed schedule", prefixes: ["Cron-like hour concentration", "Regular fixed-amount single-payTo cadence"] },
    { label: "Regular gaps (CV ≤ 0.45, 8+ payments)", prefixes: ["Mechanical cadence"] },
  ];

  function renderOrganicShare() {
    const body = document.getElementById("organicSignalsBody");
    if (!body) return;
    const { meta, totals } = state.dashboard;
    const c = totals.classes;
    const organicPayers = Number(c.human.payers || 0) + Number(c.agent.payers || 0);
    const organicShare = Number(c.human.payers_share || 0) + Number(c.agent.payers_share || 0);
    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    set("organicShare", fmtPct(organicShare));
    set(
      "organicSub",
      `${fmtInt(organicPayers)} of ${fmtInt(totals.classified_payers)} classified payer addresses (${fmtInt(c.agent.payers)} agent, ${fmtInt(c.human.payers)} human), in our sample`
    );

    const classified = state.payers.filter((p) => p.class && p.class !== "insufficient_data");
    const fired = (prefixes) =>
      classified.filter((p) => (p.reasons || []).some((r) => prefixes.some((pre) => String(r).startsWith(pre)))).length;
    const nearConstant =
      meta.near_constant_cadence_payers != null
        ? Number(meta.near_constant_cadence_payers)
        : classified.filter((p) => p.gap_cv != null && Number(p.payments) >= 8 && Number(p.gap_cv) < 0.01).length;
    const hasConfound = classified.some((p) => Object.prototype.hasOwnProperty.call(p, "funder_confound"));
    const confound = hasConfound ? classified.filter((p) => p.funder_confound).length : null;
    const conc = totals.payer_concentration;
    let top10 = conc && conc.top10_payer_share != null ? Number(conc.top10_payer_share) : null;
    if (top10 == null && state.payers.length) {
      const counts = state.payers.map((p) => Number(p.payments || 0)).sort((a, b) => b - a);
      top10 = counts.slice(0, 10).reduce((a, b) => a + b, 0) / Math.max(1, Number(totals.total_payments || 0));
    }

    const rows = [
      ["Funding traces to the seller", fmtInt(c.operator_test?.payers || 0), "Counted out (operator test)", false],
      ...ORGANIC_SIGNALS.map((s) => [s.label, fmtInt(fired(s.prefixes)), "Adds to the script score", false]),
      ["Near-constant gaps (CV under 1%)", fmtInt(nearConstant), "Adds to the script score", false],
      // Shown only when the fleet rule ran (preview flag); counts payers it moved.
      ...(fired(["Same-funder fleet"]) > 0
        ? [["Wallet group with one funder, seller, amount and schedule", fmtInt(fired(["Same-funder fleet"])), "Moves agent to script", false]]
        : []),
      [
        "Shared funder is an exchange, facilitator or router",
        confound == null ? "–" : fmtInt(confound),
        "Not counted out: custodial wallets fund many users",
        true,
      ],
      ["Top 10 payers’ share of settlements", top10 == null ? "–" : fmtPct(top10), "Context only", true],
    ];
    body.innerHTML = rows
      .map(
        ([label, value, effect, muted]) => `<tr${muted ? ' class="row-muted"' : ""}>
          <th scope="row" class="sticky-col">${esc(label)}</th>
          <td class="num">${esc(value)}</td>
          <td>${esc(effect)}</td>
        </tr>`
      )
      .join("");
  }

  function renderClassTable() {
    const tbody = document.getElementById("classTableBody");
    if (!tbody) return;
    const c = state.dashboard.totals.classes;
    const ordered = ["script", "agent", "human", "operator_test", "insufficient_data"];
    tbody.innerHTML = ordered
      .map((id) => {
        const row = c[id] || { payers: 0, payers_share: 0, payments: 0, payments_share: 0, usdc_volume: 0, avg_confidence: 0 };
        const isInsuff = id === "insufficient_data";
        return `<tr class="${isInsuff ? "row-muted" : ""}">
          <td>${renderClassBadge(id)}${isInsuff ? " (&le; 2 txs)" : ""}</td>
          <td class="num">${fmtInt(row.payers)}</td>
          <td class="num">${isInsuff ? `${fmtPct(row.payers_share)} of all` : fmtPct(row.payers_share)}</td>
          <td class="num">${fmtInt(row.payments)}</td>
          <td class="num">${isInsuff ? `${fmtPct(row.payments_share)} of all` : fmtPct(row.payments_share)}</td>
          <td class="num">${fmtUsd(row.usdc_volume)}</td>
          <td class="num">${isInsuff ? "Excluded" : `${Math.round(row.avg_confidence * 100)}%`}</td>
        </tr>`;
      })
      .join("");
  }

  function renderFacilitatorsAndSellers() {
    const dates = (state.dashboard.daily_trend || []).map((d) => d.date);

    const fBody = document.getElementById("facilitatorTableBody");
    if (fBody) {
      fBody.innerHTML = (state.dashboard.facilitators || [])
        .map((f) => {
          const dom = dominantClassOf(f);
          const spark = buildDailySparkSeries(dates, (p) => (p.facilitators || [p.facilitator]).includes(f.name));
          return `<tr>
            <td>${esc(f.name)}</td>
            <td>${renderSparklineSvg(spark, dom)}</td>
            <td class="num">${fmtInt(f.payments)}</td>
            <td class="num">${fmtUsd(f.usdc_volume)}</td>
            <td>${renderMixBar(f)}</td>
          </tr>`;
        })
        .join("");
    }

    const sBody = document.getElementById("payToTableBody");
    if (sBody) {
      const rows = (state.dashboard.top_pay_to || []).slice(0, 6);
      sBody.innerHTML = rows
        .map((r) => {
          const seller = state.sellersByAddr.get(String(r.pay_to || "").toLowerCase());
          const dom = r.dominant_class || dominantClassOf(r);
          const spark = buildDailySparkSeries(dates, (p) => String(p.top_pay_to || "").toLowerCase() === String(r.pay_to || "").toLowerCase());
          const label = seller && seller.name
            ? `<span class="seller-name">${esc(seller.name)}</span><span class="seller-addr mono">${shortAddr(r.pay_to)}</span>`
            : `<a class="mono" href="https://basescan.org/address/${esc(r.pay_to)}" target="_blank" rel="noopener noreferrer">${shortAddr(r.pay_to)}</a>`;
          const topPayerAddr = String((seller && seller.top_payer) || r.top_payer || "").toLowerCase();
          const topPayerShare = Number(
            seller && seller.top_payer_share != null ? seller.top_payer_share : r.top_payer_share ?? 0
          );
          const topPayerPctStr =
            seller && Number(seller.settlements || 0) > 0 && seller.top_payer_settlements != null
              ? fmtShareRoundHalfUp(seller.top_payer_settlements, seller.settlements)
              : fmtPct(topPayerShare);
          const topPayerHtml = topPayerAddr
            ? `<div class="top-payer-pct">${topPayerPctStr}</div>
               <div class="top-payer-addr mono"><a href="https://basescan.org/address/${esc(topPayerAddr)}" target="_blank" rel="noopener noreferrer" aria-label="View top payer ${esc(topPayerAddr)} on BaseScan" title="${esc(topPayerAddr)}">${shortAddr(topPayerAddr)}</a></div>`
            : "—";
          return `<tr>
            <th scope="row" class="sticky-col">${label}</th>
            <td>${renderSparklineSvg(spark, dom)}</td>
            <td>${renderClassBadge(dom)}</td>
            <td class="num">${fmtInt(r.payments)}</td>
            <td class="num">${fmtInt(r.unique_payers)}</td>
            <td class="num">${topPayerHtml}</td>
          </tr>`;
        })
        .join("");
    }
  }

  function renderPayersTable() {
    const tbody = document.getElementById("payersTableBody");
    const footer = document.getElementById("payersFooter");
    if (!tbody) return;

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.payers.filter((p) => {
      if (state.classFilter !== "all" && p.class !== state.classFilter) return false;
      if (state.facilitatorFilter !== "all") {
        const facs = p.facilitators || [p.facilitator];
        if (!facs.includes(state.facilitatorFilter)) return false;
      }
      if (q && !String(p.address || "").toLowerCase().includes(q)) return false;
      return true;
    });

    const shown = filtered.slice(0, state.visibleRows);
    tbody.innerHTML = shown
      .map((p) => {
        const conf = p.class === "insufficient_data" ? "—" : `${Math.round(Number(p.confidence || 0) * 100)}%`;
        const signals = (p.reasons || []).slice(0, 2).join(" · ");
        return `<tr>
          <td><a class="mono" href="https://basescan.org/address/${esc(p.address)}" target="_blank" rel="noopener noreferrer">${shortAddr(p.address)}</a></td>
          <td>${renderClassBadge(p.class)}</td>
          <td class="num">${conf}</td>
          <td class="num">${fmtInt(p.payments)}</td>
          <td class="num">${fmtUsd(p.usdc_volume)}</td>
          <td>${esc(String(p.wallet_type || "eoa").toUpperCase())} · nonce ${fmtInt(p.non_x402_tx_count)}</td>
          <td>${esc(p.facilitator || "—")}</td>
          <td><div class="signals-text">${esc(signals)}</div></td>
        </tr>`;
      })
      .join("");

    if (footer) {
      footer.innerHTML = `<span>Showing ${fmtInt(shown.length)} of ${fmtInt(filtered.length)} matching payer addresses</span>` +
        (shown.length < filtered.length
          ? `<button type="button" class="btn-ghost" id="loadMorePayers">Show 40 more</button>`
          : "");
      const btn = document.getElementById("loadMorePayers");
      if (btn) {
        btn.addEventListener("click", () => {
          state.visibleRows += 40;
          renderPayersTable();
        });
      }
    }
  }

  function renderMethodology() {
    const meta = (state.dashboard && state.dashboard.meta) || {};
    const methodDataEl = document.getElementById("methodDataText");
    if (methodDataEl && meta.windows_sampled) {
      const winSec = meta.window_seconds || 500;
      methodDataEl.textContent =
        `Rolling ${meta.window_days || 30}-day figures use ${fmtInt(meta.windows_sampled)} stratified ${winSec}s windows ` +
        `(${fmtInt(meta.total_blocks_scanned)} blocks, ${meta.coverage_pct}% coverage) over Base USDC ${(meta.settlement_schemes || []).includes("upto") ? "AuthorizationUsed and x402 upto-proxy settlement logs" : "AuthorizationUsed logs"} from ` +
        `${fmtInt(meta.facilitator_registry_count)} registered x402 facilitators. ` +
        `Closed monthly bars each sample 30 stratified 200s windows (100 min, 0.22-0.23% of the month), ` +
        `with 95% payer-clustered bootstrap intervals on settlement shares and Wilson intervals on classified payer shares.`;
    }
    const tbody = document.getElementById("rulesTableBody");
    if (!tbody) return;
    const rules = state.dashboard.heuristics || [];
    tbody.innerHTML = rules
      .map(
        (r) => `<tr>
          <td><strong>${esc(r.signal)}</strong></td>
          <td>${esc(r.description)}</td>
        </tr>`
      )
      .join("");
  }

  function bindControls() {
    const toggle = document.getElementById("trendToggle");
    if (toggle) {
      toggle.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.metric = btn.getAttribute("data-metric") || "payments";
          toggle.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
          renderStackedChart();
        });
      });
    }

    const monthlyToggle = document.getElementById("monthlyMetricToggle");
    if (monthlyToggle) {
      monthlyToggle.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.monthlyMetric = btn.getAttribute("data-monthly-metric") || "settlements";
          monthlyToggle.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
          renderMonthlyChart();
        });
      });
    }

    const chips = document.getElementById("classFilterChips");
    if (chips) {
      chips.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.classFilter = btn.getAttribute("data-class") || "all";
          state.visibleRows = 40;
          chips.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
          renderPayersTable();
        });
      });
    }

    const facSelect = document.getElementById("filterFacilitator");
    if (facSelect && state.dashboard) {
      for (const f of state.dashboard.facilitators || []) {
        const opt = document.createElement("option");
        opt.value = f.name;
        opt.textContent = `${f.name} (${fmtInt(f.payments)})`;
        facSelect.appendChild(opt);
      }
      facSelect.addEventListener("change", () => {
        state.facilitatorFilter = facSelect.value;
        state.visibleRows = 40;
        renderPayersTable();
      });
    }

    const search = document.getElementById("filterSearch");
    if (search) {
      search.addEventListener("input", () => {
        state.searchQuery = search.value;
        state.visibleRows = 40;
        renderPayersTable();
      });
    }

    let resizeTimer;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        renderStackedChart();
        renderMonthlyChart();
      }, 120);
    });
  }

  async function init() {
    const [dashboard, payersData, sellersData] = await Promise.all([
      fetchJsonWithFallback("dashboard.json"),
      fetchJsonWithFallback("payers.json"),
      fetchJsonWithFallback("sellers.json"),
    ]);
    if (!dashboard) return;
    state.dashboard = dashboard;
    state.payers = Array.isArray(payersData?.payers) ? payersData.payers : [];
    if (Array.isArray(sellersData?.sellers)) {
      for (const s of sellersData.sellers) {
        state.sellersByAddr.set(String(s.pay_to || "").toLowerCase(), s);
      }
    }

    renderHeaderAndStats();
    renderStackedChart();
    renderMonthlyChart();
    renderOrganicShare();
    renderClassTable();
    renderFacilitatorsAndSellers();
    bindControls();
    renderPayersTable();
    renderMethodology();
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
