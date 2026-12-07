"""Static per-seller HTML page and SVG badge generator for CipherHouse x402 ranking.

Reads the same sellers.json payload produced by the refresh pipeline and writes:
  - public/seller/<pay_to>/index.html  (one stable URL per ranked seller)
  - public/badge/<pay_to>.svg          (light/dark-safe embeddable SVG badge)
"""
from __future__ import annotations

import html
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CANONICAL_ORIGIN = "https://cipherhouse-x402-classifier.pages.dev"

CLASS_SPECS: tuple[tuple[str, str, str, str], ...] = (
    ("human", "Human-like", "#B2C0CC", "#B2C0CC"),
    ("agent", "Agent-like", "#6A8242", "#89A35B"),
    ("script", "Script-like", "#E0963E", "#E0963E"),
    ("operator_test", "Operator test", "#5B8E8A", "#78ABA7"),
    ("insufficient_data", "Insufficient data", "#6E6A61", "#A39E93"),
)

BADGE_SHORT_LABEL = {
    "human": "human",
    "agent": "agent",
    "script": "script",
    "operator_test": "op-test",
    "insufficient_data": "insuff. data",
}

BADGE_DOT_COLOR = {
    "human": "#B2C0CC",
    "agent": "#89A35B",
    "script": "#E0963E",
    "operator_test": "#78ABA7",
    "insufficient_data": "#A39E93",
}


def format_utc_label(iso_str: str) -> str:
    dt = datetime.fromisoformat(str(iso_str).replace("Z", "+00:00")).astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%d %H:%M:%S UTC")


def short_addr(addr: str) -> str:
    a = str(addr or "")
    if len(a) > 12:
        return f"{a[:6]}…{a[-4:]}"
    return a or "—"


def fmt_int(n: Any) -> str:
    return f"{int(n or 0):,}"


def fmt_pct(share: Any, digits: int = 1) -> str:
    return f"{float(share or 0.0) * 100:.{digits}f}%"


def fmt_usd(val: Any) -> str:
    v = float(val or 0.0)
    if v >= 1000:
        return f"${v:,.2f}"
    if v >= 1:
        return f"${v:.2f}"
    if v >= 0.01:
        return f"${v:.3f}"
    return f"${v:.4f}"


def pick_badge_highlight(seller: dict[str, Any]) -> tuple[str, int]:
    """Select the primary class and rounded integer percentage for the seller badge.

    Prefers the highest classified class (human/agent/script/operator_test) when its
    share of all payers is at least 20%, otherwise reports insufficient_data honestly.
    """
    shares = seller.get("payer_shares") or {}
    classified_keys = ("human", "agent", "script", "operator_test")
    best_cls = max(classified_keys, key=lambda k: float(shares.get(k, 0.0)))
    best_val = float(shares.get(best_cls, 0.0))

    if best_val >= 0.20:
        return best_cls, int(round(best_val * 100))

    insuff_val = float(shares.get("insufficient_data", 0.0))
    if insuff_val > 0 or best_val <= 0:
        return "insufficient_data", int(round(insuff_val * 100))
    return best_cls, int(round(best_val * 100))


def render_seller_badge_svg(seller: dict[str, Any]) -> str:
    """Render a compact, light-and-dark-safe SVG badge for a single seller."""
    cls, pct = pick_badge_highlight(seller)
    short_label = BADGE_SHORT_LABEL.get(cls, "insuff. data")
    dot_color = BADGE_DOT_COLOR.get(cls, "#A39E93")

    left_text = "x402 payers"
    right_text = f"{pct}% {short_label} · CipherHouse"
    aria_label = f"x402 payers: {pct}% {short_label} — CipherHouse"

    # Generous character width estimate for Verdana 11px bold so text never touches border
    left_w = 24 + int(round(len(left_text) * 6.8)) + 12
    right_w = 18 + int(round(len(right_text) * 7.1)) + 16
    total_w = left_w + right_w
    h = 24

    left_x = 24
    dot_cx = left_w + 10
    right_x = left_w + 18

    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{total_w}" height="{h}" '
        f'viewBox="0 0 {total_w} {h}" role="img" aria-label="{html.escape(aria_label, quote=True)}">\n'
        f'  <title>{html.escape(aria_label)}</title>\n'
        f'  <clipPath id="b">\n'
        f'    <rect width="{total_w}" height="{h}" rx="4" fill="#fff"/>\n'
        f'  </clipPath>\n'
        f'  <g clip-path="url(#b)">\n'
        f'    <rect width="{left_w}" height="{h}" fill="#141413"/>\n'
        f'    <rect x="{left_w}" width="{right_w}" height="{h}" fill="#22211E"/>\n'
        f'    <line x1="{left_w}" y1="0" x2="{left_w}" y2="{h}" stroke="#3A3833" stroke-width="1"/>\n'
        f'  </g>\n'
        f'  <rect x="0.5" y="0.5" width="{total_w - 1}" height="{h - 1}" rx="3.5" '
        f'fill="none" stroke="#4A4740" stroke-width="1"/>\n'
        f'  <g transform="translate(8,7)" aria-hidden="true">\n'
        f'    <rect x="0" y="0" width="4" height="4" fill="#E0963E"/>\n'
        f'    <rect x="5" y="0" width="4" height="4" fill="#6A8242"/>\n'
        f'    <rect x="0" y="5" width="4" height="4" fill="#B2C0CC"/>\n'
        f'    <rect x="5" y="5" width="4" height="4" fill="#6E6A61"/>\n'
        f'  </g>\n'
        f'  <circle cx="{dot_cx}" cy="{h // 2}" r="3.5" fill="{dot_color}"/>\n'
        f'  <g font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11" '
        f'text-rendering="geometricPrecision">\n'
        f'    <text x="{left_x}" y="15.5" fill="#C9C5BB" font-weight="500">{html.escape(left_text)}</text>\n'
        f'    <text x="{right_x}" y="15.5" fill="#F2EFE8" font-weight="600">{html.escape(right_text)}</text>\n'
        f'  </g>\n'
        f'</svg>\n'
    )


def render_seller_page_html(
    seller: dict[str, Any],
    meta: dict[str, Any],
    total_ranked: int,
    canonical_origin: str = CANONICAL_ORIGIN,
) -> str:
    """Render a standalone, static HTML page for a single ranked x402 seller."""
    pay_to = str(seller["pay_to"]).lower()
    display_name = seller.get("name") or short_addr(pay_to)
    rank = int(seller.get("rank") or 0)
    distinct_payers = int(seller.get("distinct_payers") or 0)
    returning_payers = int(seller.get("returning_payers") or 0)
    returning_share = float(seller.get("returning_payers_share") or 0.0)
    settlements = int(seller.get("settlements") or 0)
    classified_settlements = int(seller.get("classified_settlements") or 0)
    usdc_volume = float(seller.get("usdc_volume") or 0.0)
    facilitators = ", ".join(seller.get("facilitators") or []) or "Registered x402 facilitators"
    first_seen = str(seller.get("first_seen") or "")[:10]
    last_seen = str(seller.get("last_seen") or "")[:10]

    generated_at_iso = str(meta.get("generated_at") or "")
    data_as_of = format_utc_label(generated_at_iso) if generated_at_iso else "Unknown"
    start_date = str(meta.get("start_date") or "")
    end_date = str(meta.get("end_date") or "")
    window_days = int(meta.get("window_days") or 30)
    coverage_pct = meta.get("coverage_pct")
    heuristic_version = str(meta.get("heuristic_version") or "2.0.0")

    payer_counts = seller.get("payer_counts") or {}
    payer_shares = seller.get("payer_shares") or {}
    settlement_counts = seller.get("settlement_counts") or {}
    settlement_shares = seller.get("settlement_shares") or {}

    cls_key, cls_pct = pick_badge_highlight(seller)
    cls_short = BADGE_SHORT_LABEL.get(cls_key, "insuff. data")

    canonical_url = f"{canonical_origin}/seller/{pay_to}/"
    badge_url = f"{canonical_origin}/badge/{pay_to}.svg"
    embed_link = f"{canonical_url}?ref=badge"

    md_snippet = f"[![x402 payers: {cls_pct}% {cls_short} — CipherHouse]({badge_url})]({embed_link})"
    html_snippet = (
        f'<a href="{embed_link}" target="_blank" rel="noopener noreferrer">'
        f'<img src="{badge_url}" alt="x402 payers: {cls_pct}% {cls_short} — CipherHouse" height="24" />'
        f"</a>"
    )

    page_title = f"{display_name} — Base x402 Seller #{rank} — CipherHouse"
    page_desc = (
        f"Base mainnet x402 payer mix for {display_name} ({short_addr(pay_to)}): "
        f"rank #{rank}, {fmt_int(distinct_payers)} distinct payer addresses, "
        f"{fmt_int(settlements)} settlements, {fmt_usd(usdc_volume)} USDC."
    )

    # Stacked bar segments in visual order: script, agent, human, insufficient_data, operator_test
    bar_order = ("script", "agent", "human", "insufficient_data", "operator_test")
    bar_segments = "\n            ".join(
        f'<span class="mix-seg-{k}" style="width:{float(payer_shares.get(k, 0.0)) * 100:.2f}%" '
        f'title="{html.escape(dict((c[0], c[1]) for c in CLASS_SPECS)[k])}: {fmt_pct(payer_shares.get(k, 0.0))}"></span>'
        for k in bar_order
    )

    # Breakdown table rows
    rows_html_parts: list[str] = []
    for key, label, _fill, _ink in CLASS_SPECS:
        p_cnt = int(payer_counts.get(key, 0))
        p_shr = float(payer_shares.get(key, 0.0))
        s_cnt = int(settlement_counts.get(key, 0))
        s_shr = float(settlement_shares.get(key, 0.0))
        row_cls = ' class="row-muted"' if key == "insufficient_data" else ""
        rows_html_parts.append(
            f"            <tr{row_cls}>\n"
            f'              <td class="cell-primary" data-label="Behaviour class"><span class="class-label class-{key}"><span class="swatch swatch-{key}"></span>{html.escape(label)}</span></td>\n'
            f'              <td class="num" data-label="Payer addresses">{fmt_int(p_cnt)} <span class="muted-pct">({fmt_pct(p_shr)})</span></td>\n'
            f'              <td class="num" data-label="Settlements">{fmt_int(s_cnt)} <span class="muted-pct">({fmt_pct(s_shr)})</span></td>\n'
            f"            </tr>"
        )
    rows_html = "\n".join(rows_html_parts)

    external_links: list[str] = []
    if seller.get("url"):
        safe_url = html.escape(str(seller["url"]), quote=True)
        host_display = str(seller["url"]).replace("https://", "").rstrip("/")
        external_links.append(
            f'<a class="seller-ext-link" href="{safe_url}" target="_blank" rel="noopener noreferrer">{html.escape(host_display)} &#8599;</a>'
        )
    external_links.append(
        f'<a class="seller-ext-link" href="https://basescan.org/address/{pay_to}" target="_blank" rel="noopener noreferrer">BaseScan &#8599;</a>'
    )
    if seller.get("directory_source"):
        external_links.append(
            f'<span class="seller-meta-sep">Directory: {html.escape(str(seller["directory_source"]))}</span>'
        )
    ext_links_html = "\n          ".join(external_links)

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{html.escape(page_title)}</title>
  <meta name="description" content="{html.escape(page_desc, quote=True)}" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="{html.escape(canonical_url, quote=True)}" />
  <meta property="og:title" content="{html.escape(page_title, quote=True)}" />
  <meta property="og:description" content="{html.escape(page_desc, quote=True)}" />
  <meta property="og:image" content="{html.escape(canonical_origin, quote=True)}/og.png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="{html.escape(page_title, quote=True)}" />
  <meta name="twitter:description" content="{html.escape(page_desc, quote=True)}" />
  <meta name="twitter:image" content="{html.escape(canonical_origin, quote=True)}/og.png" />
  <link rel="canonical" href="{html.escape(canonical_url, quote=True)}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600&family=Roboto+Mono:wght@400;500&display=swap" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <header class="site-header">
    <div class="container topbar">
      <div class="topbar-left">
        <a class="wordmark" href="/">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect x="1" y="1" width="5" height="5" fill="#E0963E" />
            <rect x="8" y="1" width="5" height="5" fill="#6A8242" />
            <rect x="1" y="8" width="5" height="5" fill="#B2C0CC" />
            <rect x="8" y="8" width="5" height="5" fill="#6E6A61" />
          </svg>
          <span>CipherHouse</span>
        </a>
        <nav class="site-nav" aria-label="Primary">
          <a class="nav-link" href="/">Payer overview</a>
          <a class="nav-link active" href="/sellers">Top sellers</a>
          <a class="nav-link" href="/weekly/">Weekly</a>
        </nav>
      </div>
      <div class="topbar-right">
        <div class="meta-badge" id="dataAsOfBadge">Data as of {html.escape(data_as_of)}</div>
        <a class="btn-primary" href="/sellers">All sellers</a>
      </div>
    </div>
  </header>

  <main class="container">
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <a href="/sellers">&larr; Back to seller ranking</a>
    </nav>

    <div class="seller-hero">
      <div class="seller-hero-main">
        <div class="seller-title-row">
          <h1>{html.escape(display_name)}</h1>
          <span class="seller-rank-tag">Rank #{rank} of {fmt_int(total_ranked)}</span>
        </div>
        <div class="seller-addr-row">
          <code class="mono seller-full-addr" id="sellerAddress">{pay_to}</code>
          <button type="button" class="btn-ghost copy-btn" data-copy-target="sellerAddress">Copy address</button>
        </div>
        <div class="seller-meta-row">
          {ext_links_html}
        </div>
        <p class="context-summary">
          {window_days}-day window ({html.escape(start_date)} to {html.escape(end_date)}) &middot;
          {html.escape(str(coverage_pct))}% stratified Base sample &middot;
          Active {html.escape(first_seen)} to {html.escape(last_seen)} &middot;
          Facilitator: {html.escape(facilitators)}
        </p>
      </div>
    </div>

    <section class="dashboard-frame" aria-label="Seller headline metrics">
      <div class="stats-strip cols-4">
        <div class="stat-cell">
          <div class="stat-label">Seller rank</div>
          <div class="stat-line"><span class="stat-value">#{rank}</span></div>
          <div class="stat-sub">of {fmt_int(total_ranked)} qualifying sellers</div>
        </div>
        <div class="stat-cell">
          <div class="stat-label">Distinct payer addresses</div>
          <div class="stat-line"><span class="stat-value">{fmt_int(distinct_payers)}</span></div>
          <div class="stat-sub">{fmt_int(returning_payers)} returning ({fmt_pct(returning_share)})</div>
        </div>
        <div class="stat-cell">
          <div class="stat-label">Settlements in window</div>
          <div class="stat-line"><span class="stat-value">{fmt_int(settlements)}</span></div>
          <div class="stat-sub">{fmt_int(classified_settlements)} classified</div>
        </div>
        <div class="stat-cell">
          <div class="stat-label">USDC volume</div>
          <div class="stat-line"><span class="stat-value">{fmt_usd(usdc_volume)}</span></div>
          <div class="stat-sub">Base mainnet EIP-3009</div>
        </div>
      </div>
    </section>

    <section class="data-section" aria-label="Payer behaviour mix">
      <div class="section-head">
        <div>
          <h2>Payer behaviour mix</h2>
          <p class="section-sub">Share of distinct payer addresses and settlements observed for this payTo endpoint.</p>
        </div>
        <a class="section-link" href="/sellers#method">Method and limits &rarr;</a>
      </div>

      <div class="mix-bar mix-bar-lg" role="img" aria-label="Payer address share bar">
        {bar_segments}
      </div>

      <div class="table-wrap">
        <table class="data-table mobile-card-table">
          <thead>
            <tr>
              <th>Behaviour class</th>
              <th class="num">Payer addresses</th>
              <th class="num">Settlements</th>
            </tr>
          </thead>
          <tbody>
{rows_html}
          </tbody>
        </table>
      </div>

      <p class="method-note">
        Estimates from published heuristics, not identities. Counts measure distinct public Base payer addresses in a rolling {window_days}-day sample, not individuals or companies.
        <a href="/sellers#method">Read the seller method</a> or inspect the <a href="/#method">full rule set</a>.
      </p>
    </section>

    <section class="data-section" id="badge" aria-label="Embeddable seller badge">
      <div class="section-head">
        <div>
          <h2>Embed this badge</h2>
          <p class="section-sub">Links back to this seller page and updates with the daily Base x402 refresh.</p>
        </div>
        <a class="section-link" href="/badge/{pay_to}.svg" target="_blank" rel="noopener">Open raw SVG &rarr;</a>
      </div>

      <div class="badge-grid">
        <div class="badge-preview-col">
          <div class="badge-surface badge-surface-dark">
            <span class="badge-surface-label">Dark background</span>
            <img src="/badge/{pay_to}.svg" alt="x402 payers: {cls_pct}% {html.escape(cls_short)} — CipherHouse" height="24" />
          </div>
          <div class="badge-surface badge-surface-light">
            <span class="badge-surface-label">Light background</span>
            <img src="/badge/{pay_to}.svg" alt="x402 payers: {cls_pct}% {html.escape(cls_short)} — CipherHouse" height="24" />
          </div>
        </div>

        <div class="embed-snippets-col">
          <div class="snippet-block">
            <div class="snippet-head">
              <span class="snippet-label">Markdown (GitHub README / docs)</span>
              <button type="button" class="btn-ghost copy-btn" data-copy-target="embedMarkdown">Copy</button>
            </div>
            <pre class="snippet-code"><code id="embedMarkdown">{html.escape(md_snippet)}</code></pre>
          </div>

          <div class="snippet-block">
            <div class="snippet-head">
              <span class="snippet-label">HTML</span>
              <button type="button" class="btn-ghost copy-btn" data-copy-target="embedHtml">Copy</button>
            </div>
            <pre class="snippet-code"><code id="embedHtml">{html.escape(html_snippet)}</code></pre>
          </div>
        </div>
      </div>
    </section>
  </main>

  <footer class="site-footer">
    <div class="container footer-grid">
      <div class="footer-row">
        <span>CipherHouse &mdash; Public onchain analytics for Base x402 settlements</span>
        <span class="footer-links">
          <a href="https://github.com/cipherhouse-hq" target="_blank" rel="noopener noreferrer">GitHub</a>
          <a href="https://x.com/cipher__house" target="_blank" rel="noopener noreferrer">@cipher__house</a>
          <a href="https://cipherhouse-hq.github.io/" target="_blank" rel="noopener noreferrer">Hub</a>
          <a href="https://github.com/cipherhouse-hq/x402-traffic-classifier/issues" target="_blank" rel="noopener noreferrer">Contact</a>
        </span>
      </div>
      <div class="footer-row">
        <span class="footer-links">
          <span>Data and API:</span>
          <a href="/data/sellers.json" target="_blank" rel="noopener">sellers.json</a>
          <a href="/data/dashboard.json" target="_blank" rel="noopener">dashboard.json</a>
          <a href="/api/metrics" target="_blank" rel="noopener">/api/metrics</a>
        </span>
        <span>Base mainnet &middot; USDC EIP-3009 &middot; Heuristic v{html.escape(heuristic_version)}</span>
      </div>
    </div>
  </footer>

  <script>
    (() => {{
      document.querySelectorAll(".copy-btn").forEach((btn) => {{
        btn.addEventListener("click", async () => {{
          const id = btn.getAttribute("data-copy-target");
          const el = id ? document.getElementById(id) : null;
          if (!el) return;
          const text = el.textContent || "";
          const prev = btn.textContent;
          try {{
            await navigator.clipboard.writeText(text);
            btn.textContent = "Copied";
            setTimeout(() => {{ btn.textContent = prev; }}, 1600);
          }} catch {{
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            if (sel) {{
              sel.removeAllRanges();
              sel.addRange(range);
            }}
          }}
        }});
      }});
    }})();
  </script>
</body>
</html>
"""


def _atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def generate_seller_assets(
    sellers_payload: dict[str, Any],
    public_dir: Path,
    canonical_origin: str = CANONICAL_ORIGIN,
) -> dict[str, list[Path]]:
    """Generate per-seller HTML pages and SVG badges under public_dir."""
    meta = sellers_payload.get("meta") or {}
    sellers = sellers_payload.get("sellers") or []
    total_ranked = len(sellers)

    pages: list[Path] = []
    badges: list[Path] = []

    for seller in sellers:
        pay_to = str(seller.get("pay_to") or "").lower().strip()
        if not pay_to.startswith("0x") or len(pay_to) != 42:
            continue

        page_path = public_dir / "seller" / pay_to / "index.html"
        badge_path = public_dir / "badge" / f"{pay_to}.svg"

        page_html = render_seller_page_html(
            seller=seller,
            meta=meta,
            total_ranked=total_ranked,
            canonical_origin=canonical_origin,
        )
        badge_svg = render_seller_badge_svg(seller)

        _atomic_write_text(page_path, page_html)
        _atomic_write_text(badge_path, badge_svg)
        pages.append(page_path)
        badges.append(badge_path)

    return {"pages": pages, "badges": badges}


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    sellers_json = root / "public" / "data" / "sellers.json"
    payload = json.loads(sellers_json.read_text(encoding="utf-8"))
    result = generate_seller_assets(payload, root / "public")
    print(
        f"[seller_pages] Generated {len(result['pages'])} seller pages and {len(result['badges'])} SVG badges.",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
