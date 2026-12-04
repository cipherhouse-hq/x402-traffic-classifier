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
  const fmtShortDate = (iso) => (iso ? String(iso).slice(0, 10) : "—");
  const shortAddr = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "");
  const basescan = (a) => `https://basescan.org/address/${a}`;
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const REMOTE_DATA_BASE =
    "https://raw.githubusercontent.com/cipherhouse-hq/x402-traffic-classifier/main/public/data";

  let dataset = null;
  let sortMode = "payers"; // "payers" | "human"
  let shareBasis = "payers"; // "payers" | "settlements"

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

  function sortedSellers(rows) {
    const copy = rows.slice();
    if (sortMode === "human") {
      copy.sort(
        (a, b) =>
          (b.payer_shares?.human || 0) - (a.payer_shares?.human || 0) ||
          (b.settlement_shares?.human || 0) - (a.settlement_shares?.human || 0) ||
          b.distinct_payers - a.distinct_payers ||
          b.settlements - a.settlements ||
          a.pay_to.localeCompare(b.pay_to)
      );
    } else {
      copy.sort(
        (a, b) =>
          b.distinct_payers - a.distinct_payers ||
          (b.payer_shares?.human || 0) - (a.payer_shares?.human || 0) ||
          b.settlements - a.settlements ||
          b.usdc_volume - a.usdc_volume ||
          a.pay_to.localeCompare(b.pay_to)
      );
    }
    return copy.slice(0, 25);
  }

  function renderHeaderAndKpis(data) {
    const { meta, sellers } = data;
    const dataAsOfUtc = fmtUtcTimestamp(meta.generated_at);
    const dataAsOfEl = document.getElementById("dataAsOfBadge");
    if (dataAsOfEl) {
      dataAsOfEl.textContent = `Data as of ${dataAsOfUtc}`;
    }

    document.getElementById("windowBadge").textContent =
      `${meta.start_date} to ${meta.end_date} (${meta.window_days}d rolling · ${meta.coverage_pct}% sampled)`;

    const displayed = sellers.slice(0, 25);
    const namedCount = displayed.filter((s) => s.name).length;
    const totalSettlements = displayed.reduce((acc, s) => acc + Number(s.settlements || 0), 0);
    const totalVolume = displayed.reduce((acc, s) => acc + Number(s.usdc_volume || 0), 0);

    document.getElementById("kpiRanked").textContent = fmtInt(displayed.length);
    document.getElementById("kpiRankedSub").textContent =
      `>= ${meta.min_payers} payers · ${fmtInt(meta.hidden_below_min_payers)} hidden below floor`;

    document.getElementById("kpiNamed").textContent = `${fmtInt(namedCount)} / ${fmtInt(displayed.length)}`;
    document.getElementById("kpiNamedSub").textContent = "Matched in public x402 directories";

    document.getElementById("kpiSettlements").textContent = fmtInt(totalSettlements);
    document.getElementById("kpiSettlementsSub").textContent =
      `Across top ${displayed.length} qualifying sellers`;

    document.getElementById("kpiVolume").textContent = fmtUsdc(totalVolume);
    document.getElementById("kpiVolumeSub").textContent = "Base mainnet EIP-3009 USDC";

    document.getElementById("rankingSub").textContent =
      `Showing top ${displayed.length} of ${fmtInt(meta.qualifying_sellers)} qualifying sellers (>= ${meta.min_payers} distinct payers; ${fmtInt(meta.hidden_below_min_payers)} smaller addresses hidden to reduce noise).`;

    document.getElementById("footerMeta").textContent =
      `Base Mainnet · Block ${fmtInt(meta.latest_block)} · Data as of ${dataAsOfUtc} · Heuristic v${meta.heuristic_version}`;
  }

  function renderTable() {
    if (!dataset) return;
    const rows = sortedSellers(dataset.sellers || []);
    const tbody = document.getElementById("sellersTableBody");
    const mixHeader = document.getElementById("mixColHeader");
    if (mixHeader) {
      mixHeader.textContent =
        shareBasis === "settlements"
          ? "Settlement Mix (H / A / S / Insuff)"
          : "Payer Mix (H / A / S / Insuff)";
    }

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="panel-sub">No sellers met the minimum payer threshold in this window.</td></tr>`;
      document.getElementById("sellersFooter").textContent = "";
      return;
    }

    tbody.innerHTML = rows
      .map((s, idx) => {
        const shares = shareBasis === "settlements" ? s.settlement_shares : s.payer_shares;
        const hPct = (Number(shares.human || 0) * 100).toFixed(1);
        const aPct = (Number(shares.agent || 0) * 100).toFixed(1);
        const sPct = (Number(shares.script || 0) * 100).toFixed(1);
        const iPct = (Number(shares.insufficient_data || 0) * 100).toFixed(1);

        const payerTip = `Payers — Human ${fmtPct(s.payer_shares.human)}, Agent ${fmtPct(s.payer_shares.agent)}, Script ${fmtPct(s.payer_shares.script)}, Insufficient ${fmtPct(s.payer_shares.insufficient_data)}`;
        const settleTip = `Settlements — Human ${fmtPct(s.settlement_shares.human)}, Agent ${fmtPct(s.settlement_shares.agent)}, Script ${fmtPct(s.settlement_shares.script)}, Insufficient ${fmtPct(s.settlement_shares.insufficient_data)}`;

        const sellerHtml = s.name
          ? `${
              s.url
                ? `<a class="seller-name" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" data-outbound="seller">${esc(s.name)}</a>`
                : `<span class="seller-name">${esc(s.name)}</span>`
            }
             <div class="seller-sub">
               <a href="${basescan(s.pay_to)}" target="_blank" rel="noopener noreferrer" data-outbound="basescan">${shortAddr(s.pay_to)}</a>
               <span>${esc(s.directory_source || "Public directory")}</span>
             </div>`
          : `<a class="addr" href="${basescan(s.pay_to)}" target="_blank" rel="noopener noreferrer" data-outbound="basescan">${shortAddr(s.pay_to)}</a>
             <div class="seller-sub"><span>Unlisted on directories · Basescan</span></div>`;

        const humanPrimary = fmtPct(s.payer_shares.human);
        const humanSecondary = `${fmtPct(s.settlement_shares.human)} of txs`;

        return `
          <tr>
            <td class="rank-num" data-label="Rank">${idx + 1}</td>
            <td class="seller-cell" data-label="Seller">${sellerHtml}</td>
            <td class="num" data-label="Distinct Payers">${fmtInt(s.distinct_payers)}</td>
            <td class="num" data-label="Human-like">
              <span class="metric-stack">
                <strong>${humanPrimary}</strong>
                <span class="sub-num">${humanSecondary}</span>
              </span>
            </td>
            <td class="mix-cell" data-label="${shareBasis === "settlements" ? "Settlement Mix" : "Payer Mix"}">
              <div class="mix-bar" title="${esc(payerTip)} | ${esc(settleTip)}">
                <div class="share-seg-human" style="width:${hPct}%"></div>
                <div class="share-seg-agent" style="width:${aPct}%"></div>
                <div class="share-seg-script" style="width:${sPct}%"></div>
                <div class="share-seg-insufficient_data" style="width:${iPct}%"></div>
              </div>
              <div class="mix-text">H ${hPct}% · A ${aPct}% · S ${sPct}% · I ${iPct}%</div>
            </td>
            <td class="num" data-label="Settlements">${fmtInt(s.settlements)}</td>
            <td class="num" data-label="USDC Volume">${fmtUsdc(s.usdc_volume)}</td>
            <td class="date-range" data-label="First / Last Seen">${fmtShortDate(s.first_seen)} .. ${fmtShortDate(s.last_seen)}</td>
          </tr>`;
      })
      .join("");

    const sortLabel = sortMode === "human" ? "human-like payer share" : "distinct payers";
    const basisLabel = shareBasis === "settlements" ? "settlements" : "distinct payers";
    document.getElementById("sellersFooter").textContent =
      `Ranked by ${sortLabel} · Cohort bar shows share of ${basisLabel} · ${rows.length} sellers displayed (${fmtInt(dataset.meta.total_sellers_observed)} total observed)`;
  }

  async function fetchJsonWithFallback(filename) {
    const urls = [`${REMOTE_DATA_BASE}/${filename}`, `/data/${filename}`];
    for (const url of urls) {
      try {
        const resp = await fetch(url, { cache: "no-cache" });
        if (resp && resp.ok) {
          return await resp.json();
        }
      } catch {
        // Fall through to local fallback
      }
    }
    return null;
  }

  async function init() {
    const data = await fetchJsonWithFallback("sellers.json");
    if (!data || !Array.isArray(data.sellers)) {
      throw new Error("Unable to load sellers.json from GitHub or local fallback");
    }
    dataset = data;
    renderHeaderAndKpis(dataset);
    renderTable();

    document.getElementById("sellerSortToggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-sort]");
      if (!btn) return;
      sortMode = btn.dataset.sort;
      document.querySelectorAll("#sellerSortToggle button").forEach((b) => b.classList.toggle("active", b === btn));
      renderTable();
    });

    document.getElementById("shareBasisToggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-basis]");
      if (!btn) return;
      shareBasis = btn.dataset.basis;
      document.querySelectorAll("#shareBasisToggle button").forEach((b) => b.classList.toggle("active", b === btn));
      renderTable();
    });

    document.getElementById("sellersTableBody").addEventListener("click", (e) => {
      const link = e.target.closest("a[data-outbound]");
      if (!link) return;
      sendOutboundClickBeacon();
    });
  }

  init().catch((err) => {
    document.getElementById("windowBadge").textContent = "Error loading seller dataset";
    document.getElementById("sellersTableBody").innerHTML =
      `<tr><td colspan="8" class="panel-sub">Unable to load sellers.json. Please retry shortly.</td></tr>`;
    console.error(err);
  });
})();
