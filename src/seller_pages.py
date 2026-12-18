"""Static per-seller HTML page, SVG badge, and 1200x630 OG PNG card generator
for CipherHouse x402 ranking.

Reads the same sellers.json payload produced by the refresh pipeline and writes:
  - public/seller/<pay_to>/index.html  (one stable URL per ranked seller)
  - public/seller/<pay_to>/og.png      (1200x630 static OG share card)
  - public/badge/<pay_to>.svg          (light/dark-safe embeddable SVG badge)
  - public/sellers/og.png              (1200x630 site-level ranking OG card)
"""
from __future__ import annotations

import html
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

from src.log_parser import settlement_scope_label

CANONICAL_ORIGIN = "https://x402.ratingplay.cc"

OG_WIDTH = 1200
OG_HEIGHT = 630

# OG safe area: all text strictly inside x 120..1080, y 63..567
OG_SAFE_LEFT = 120
OG_SAFE_RIGHT = 1080
OG_SAFE_TOP = 63
OG_SAFE_BOTTOM = 567
OG_TITLE_FONT_SIZE = 60

# Unified order across page bar, page table, OG card bar, OG card columns, and ranking bar:
# script, agent, insufficient_data, operator_test, human
CLASS_ORDER: tuple[str, ...] = (
    "script",
    "agent",
    "insufficient_data",
    "operator_test",
    "human",
)

CLASS_SPECS: tuple[tuple[str, str, str, str], ...] = (
    ("script", "Script-like", "#E0963E", "#E0963E"),
    ("agent", "Agent-like", "#6A8242", "#89A35B"),
    ("insufficient_data", "Insufficient data", "#6E6A61", "#A39E93"),
    ("operator_test", "Operator test", "#5B8E8A", "#78ABA7"),
    ("human", "Human-like", "#B2C0CC", "#B2C0CC"),
)

CARD_COL_LABEL: dict[str, str] = {
    "script": "Script",
    "agent": "Agent",
    "insufficient_data": "Insufficient",
    "operator_test": "Operator test",
    "human": "Human",
}

RANKING_SHORT_CLASS: dict[str, str] = {
    "script": "Script",
    "agent": "Agent",
    "insufficient_data": "Insufficient",
    "operator_test": "Op test",
    "human": "Human",
}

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

# CipherHouse dark carbon palette (mirrors public/styles.css)
PALETTE = {
    "bg": "#141413",
    "surface": "#1B1A18",
    "ink": "#EDEAE2",
    "ink_muted": "#A39E93",
    "hairline": "#2B2A26",
    "hairline_strong": "#3A3833",
    "accent": "#E0963E",
    "insuff_fill": "#262522",
    "insuff_stripe": "#6E6A61",
}


def format_utc_label(iso_str: str) -> str:
    dt = datetime.fromisoformat(str(iso_str).replace("Z", "+00:00")).astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%d %H:%M:%S UTC")


def format_window_label(start_date: str, end_date: str) -> str:
    """Format ISO YYYY-MM-DD dates into a compact human window label, e.g. 'Nov 10 - Dec 9, 2026'."""
    s_raw = str(start_date or "").strip()[:10]
    e_raw = str(end_date or "").strip()[:10]
    if not s_raw or not e_raw:
        return f"{s_raw} - {e_raw}".strip(" -") or "Rolling window"
    try:
        sd = datetime.strptime(s_raw, "%Y-%m-%d")
        ed = datetime.strptime(e_raw, "%Y-%m-%d")
    except ValueError:
        return f"{s_raw} - {e_raw}"

    s_month = sd.strftime("%b")
    e_month = ed.strftime("%b")
    if sd.year == ed.year:
        return f"{s_month} {sd.day} - {e_month} {ed.day}, {ed.year}"
    return f"{s_month} {sd.day}, {sd.year} - {e_month} {ed.day}, {ed.year}"


def short_addr(addr: str) -> str:
    a = str(addr or "")
    if len(a) > 12:
        return f"{a[:6]}…{a[-4:]}"
    return a or "—"


def fmt_int(n: Any) -> str:
    return f"{int(n or 0):,}"


def fmt_pct_round_half_up(count: int, total: int, digits: int = 1) -> str:
    if total <= 0 or count <= 0:
        return "0%" if digits == 0 else f"{0:.{digits}f}%"
    scale = 10**digits
    scaled = (int(count) * 100 * scale + int(total) // 2) // int(total)
    return f"{scaled}%" if digits == 0 else f"{scaled / scale:.{digits}f}%"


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


def compute_distinct_split(seller: dict[str, Any]) -> dict[str, Any]:
    """Compute the exact split of ALL distinct payer addresses (including insufficient_data).

    Matches the seller page and badge basis. Uses largest-remainder rounding to 0.1%
    when distinct_payers > 0 so all five displayed percentages sum to exactly 100.0%.
    """
    payer_counts = seller.get("payer_counts") or {}
    counts = {k: int(payer_counts.get(k, 0) or 0) for k in CLASS_ORDER}
    distinct_total = sum(counts.values())
    if distinct_total <= 0:
        distinct_total = int(seller.get("distinct_payers") or 0)
    classified_total = sum(counts[k] for k in CLASS_ORDER if k != "insufficient_data")

    if distinct_total <= 0:
        return {
            "distinct_payers": 0,
            "classified_payers": 0,
            "insufficient_data": 0,
            "counts": counts,
            "shares": {k: 0.0 for k in CLASS_ORDER},
            "pct_tenths": {k: 0 for k in CLASS_ORDER},
            "pct_labels": {k: "0.0%" for k in CLASS_ORDER},
        }

    raw_shares = {k: counts[k] / distinct_total for k in CLASS_ORDER}
    pct_tenths = {k: int((counts[k] * 1000 + distinct_total // 2) // distinct_total) for k in CLASS_ORDER}

    return {
        "distinct_payers": distinct_total,
        "classified_payers": classified_total,
        "insufficient_data": counts["insufficient_data"],
        "counts": counts,
        "shares": raw_shares,
        "pct_tenths": pct_tenths,
        "pct_labels": {k: f"{pct_tenths[k] / 10:.1f}%" for k in CLASS_ORDER},
    }


def format_ranking_row_summary(seller: dict[str, Any]) -> str:
    """Format the concise right-hand text for a row on the ranking OG card.

    Rows with 0 classified payers read '<N> payers, not enough data yet'.
    Otherwise returns only the single largest class on distinct-payer basis (e.g. 'Script 100%').
    """
    split = compute_distinct_split(seller)
    distinct = split["distinct_payers"]
    classified = split["classified_payers"]
    if classified <= 0:
        unit = "payer" if distinct == 1 else "payers"
        return f"{fmt_int(distinct)} {unit}, not enough data yet"
    top_key = max(CLASS_ORDER, key=lambda k: (split["shares"][k], split["counts"][k]))
    pct_int = int(round(split["shares"][top_key] * 100))
    return f"{RANKING_SHORT_CLASS[top_key]} {pct_int}%"


def build_share_url(pay_to: str, canonical_origin: str = CANONICAL_ORIGIN) -> str:
    addr = str(pay_to or "").lower().strip()
    origin = str(canonical_origin).rstrip("/")
    return f"{origin}/seller/{addr}/?utm_source=share"


def build_badge_link_url(pay_to: str, canonical_origin: str = CANONICAL_ORIGIN) -> str:
    addr = str(pay_to or "").lower().strip()
    origin = str(canonical_origin).rstrip("/")
    return f"{origin}/seller/{addr}/?ref=badge&utm_source=share"


def build_badge_markdown(seller: dict[str, Any], canonical_origin: str = CANONICAL_ORIGIN) -> str:
    pay_to = str(seller.get("pay_to") or "").lower().strip()
    origin = str(canonical_origin).rstrip("/")
    cls_key, cls_pct = pick_badge_highlight(seller)
    cls_short = BADGE_SHORT_LABEL.get(cls_key, "insuff. data")
    badge_url = f"{origin}/badge/{pay_to}.svg"
    embed_link = build_badge_link_url(pay_to, origin)
    return f"[![x402 payers: {cls_pct}% {cls_short} — CipherHouse]({badge_url})]({embed_link})"


def build_seller_card_data(
    seller: dict[str, Any],
    meta: dict[str, Any],
    total_ranked: int,
) -> dict[str, Any]:
    """Build all verified text fields for a seller OG card and social meta description.

    Uses distinct payer addresses (including insufficient_data) so the card, page, and
    badge always share the same denominator.
    """
    pay_to = str(seller["pay_to"]).lower().strip()
    display_name = str(seller.get("name") or short_addr(pay_to))
    rank = int(seller.get("rank") or 0)
    split = compute_distinct_split(seller)
    window_label = format_window_label(str(meta.get("start_date") or ""), str(meta.get("end_date") or ""))
    coverage_pct = meta.get("coverage_pct")
    coverage_str = f"{coverage_pct}% of Base blocks" if coverage_pct is not None else "Base block sample"

    distinct = split["distinct_payers"]
    classified = split["classified_payers"]
    pcts = split["pct_labels"]

    subhead = f"{fmt_int(distinct)} distinct payer addresses · {fmt_int(classified)} classified"
    split_summary = " · ".join(f"{CARD_COL_LABEL[k]} {pcts[k]}" for k in CLASS_ORDER)

    if classified > 0:
        og_description = (
            f"{display_name} ({short_addr(pay_to)}) distinct payers in our sample "
            f"({window_label}): {split_summary}. "
            f"{subhead} ({coverage_str})."
        )
    else:
        og_description = (
            f"{display_name} ({short_addr(pay_to)}): {fmt_int(distinct)} payers, not enough data yet "
            f"in our sample ({window_label}, {coverage_str})."
        )

    return {
        "pay_to": pay_to,
        "display_name": display_name,
        "short_address": short_addr(pay_to),
        "rank": rank,
        "total_ranked": total_ranked,
        "window_label": window_label,
        "coverage_str": coverage_str,
        "subhead": subhead,
        "split": split,
        "split_summary": split_summary,
        "og_title": f"{display_name} — Base x402 Seller #{rank} — CipherHouse",
        "og_description": og_description,
    }


def _find_font(candidates: list[str], size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in candidates:
        if path and os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default()


def _load_og_fonts() -> dict[str, ImageFont.FreeTypeFont | ImageFont.ImageFont]:
    """Load deterministic sans/bold/mono fonts (prefers matplotlib bundled DejaVu)."""
    mpl_ttf: Path | None = None
    try:
        import matplotlib

        mpl_ttf = Path(matplotlib.get_data_path()) / "fonts" / "ttf"
    except Exception:
        mpl_ttf = None

    def _candidates(mpl_name: str, win_names: list[str], linux_paths: list[str]) -> list[str]:
        out: list[str] = []
        if mpl_ttf is not None:
            out.append(str(mpl_ttf / mpl_name))
        for p in linux_paths:
            out.append(p)
        win_dir = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
        for name in win_names:
            out.append(str(win_dir / name))
        return out

    sans_paths = _candidates(
        "DejaVuSans.ttf",
        ["segoeui.ttf", "arial.ttf"],
        ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"],
    )
    bold_paths = _candidates(
        "DejaVuSans-Bold.ttf",
        ["segoeuib.ttf", "arialbd.ttf"],
        ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"],
    )
    mono_paths = _candidates(
        "DejaVuSansMono.ttf",
        ["consola.ttf", "cour.ttf"],
        ["/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"],
    )

    return {
        "brand": _find_font(bold_paths, 20),
        "meta": _find_font(sans_paths, 17),
        "title": _find_font(bold_paths, OG_TITLE_FONT_SIZE),
        "rank": _find_font(bold_paths, 24),
        "subtitle": _find_font(sans_paths, 20),
        "mono": _find_font(mono_paths, 18),
        "section": _find_font(sans_paths, 16),
        "pct": _find_font(bold_paths, 34),
        "label": _find_font(bold_paths, 16),
        "sub": _find_font(sans_paths, 16),
        "row": _find_font(sans_paths, 18),
        "row_bold": _find_font(bold_paths, 18),
        "footer": _find_font(sans_paths, 16),
    }


def _truncate_text(draw: ImageDraw.ImageDraw, text: str, font: Any, max_width: int) -> str:
    if draw.textlength(text, font=font) <= max_width:
        return text
    ellipsis = "…"
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if draw.textlength(text[:mid] + ellipsis, font=font) <= max_width:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo].rstrip() + ellipsis


def _draw_wordmark(draw: ImageDraw.ImageDraw, x: int, y: int, fonts: dict[str, Any]) -> None:
    sq = 8
    gap = 3
    draw.rectangle([x, y + 2, x + sq, y + 2 + sq], fill="#E0963E")
    draw.rectangle([x + sq + gap, y + 2, x + 2 * sq + gap, y + 2 + sq], fill="#6A8242")
    draw.rectangle([x, y + 2 + sq + gap, x + sq, y + 2 + 2 * sq + gap], fill="#B2C0CC")
    draw.rectangle([x + sq + gap, y + 2 + sq + gap, x + 2 * sq + gap, y + 2 + 2 * sq + gap], fill="#6E6A61")
    draw.text((x + 28, y), "CipherHouse", font=fonts["brand"], fill=PALETTE["ink"])


def _draw_hatched_rect(
    draw: ImageDraw.ImageDraw,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    fill: str = PALETTE["insuff_fill"],
    stripe: str = PALETTE["insuff_stripe"],
    step: int = 8,
) -> None:
    """Draw a diagonal-hatched rectangle for insufficient_data segments/swatches."""
    if x1 <= x0 or y1 <= y0:
        return
    draw.rectangle([x0, y0, x1, y1], fill=fill)
    h = y1 - y0
    # Draw 45-degree diagonal lines clipped strictly to [x0, x1] x [y0, y1]
    for offset in range(-h, (x1 - x0) + h, step):
        lx0 = x0 + offset
        ly0 = y1
        lx1 = x0 + offset + h
        ly1 = y0
        # Clip segment to box [x0, x1]
        if lx0 < x0:
            dy = x0 - lx0
            lx0 = x0
            ly0 = y1 - dy
        if lx1 > x1:
            dy = lx1 - x1
            lx1 = x1
            ly1 = y0 + dy
        if lx0 <= x1 and lx1 >= x0 and ly0 >= y0 and ly1 <= y1:
            draw.line([(lx0, ly0), (lx1, ly1)], fill=stripe, width=2)


def _draw_stacked_bar(
    draw: ImageDraw.ImageDraw,
    x0: int,
    y0: int,
    width: int,
    height: int,
    shares: dict[str, float],
) -> None:
    """Draw a crisp flat stacked bar in unified CLASS_ORDER with hatched insufficient_data."""
    x1 = x0 + width
    y1 = y0 + height
    draw.rectangle([x0, y0, x1, y1], fill=PALETTE["insuff_fill"], outline=PALETTE["hairline_strong"], width=1)
    color_by_key = {k: fill for k, _, fill, _ in CLASS_SPECS}
    cur_x = float(x0 + 1)
    inner_w = float(width - 2)
    non_zero = [k for k in CLASS_ORDER if shares.get(k, 0.0) > 0]
    for idx, k in enumerate(non_zero):
        seg_w = shares[k] * inner_w
        next_x = float(x1 - 1) if idx == len(non_zero) - 1 else min(float(x1 - 1), cur_x + seg_w)
        ix0, ix1 = round(cur_x), round(next_x)
        if ix1 > ix0:
            if k == "insufficient_data":
                _draw_hatched_rect(draw, ix0, y0 + 1, ix1, y1 - 1, step=7)
            else:
                draw.rectangle([ix0, y0 + 1, ix1, y1 - 1], fill=color_by_key[k])
        cur_x = next_x


def _atomic_write_png(path: Path, img: Image.Image) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp.png")
    img.save(tmp, format="PNG", optimize=True)
    os.replace(tmp, path)


def render_seller_og_png(
    seller: dict[str, Any],
    meta: dict[str, Any],
    total_ranked: int,
    out_path: Path,
) -> dict[str, Any]:
    """Render a 1200x630 static PNG share card for one x402 seller inside safe area x 120..1080, y 63..567."""
    card = build_seller_card_data(seller, meta, total_ranked)
    fonts = _load_og_fonts()

    img = Image.new("RGB", (OG_WIDTH, OG_HEIGHT), PALETTE["bg"])
    draw = ImageDraw.Draw(img)

    left = OG_SAFE_LEFT
    right = OG_SAFE_RIGHT
    safe_w = right - left  # 960px

    draw.rectangle([1, 1, OG_WIDTH - 2, OG_HEIGHT - 2], outline=PALETTE["hairline"], width=1)

    # Header inside safe area (y >= 63)
    _draw_wordmark(draw, left, 68, fonts)
    top_right = "Base mainnet · x402 payer classifier"
    tr_w = draw.textlength(top_right, font=fonts["meta"])
    draw.text((right - tr_w, 70), top_right, font=fonts["meta"], fill=PALETTE["ink_muted"])
    draw.line([(left, 104), (right, 104)], fill=PALETTE["hairline"], width=1)

    # Title (60px bold) on one line beside rank
    rank_full = f"Rank #{card['rank']} of {fmt_int(card['total_ranked'])}"
    rank_compact = f"#{card['rank']} of {fmt_int(card['total_ranked'])}"
    full_title_w = draw.textlength(card["display_name"], font=fonts["title"])
    rank_full_w = draw.textlength(rank_full, font=fonts["rank"])
    rank_compact_w = draw.textlength(rank_compact, font=fonts["rank"])

    if full_title_w + 20 + rank_full_w <= safe_w:
        rank_label, rank_w = rank_full, rank_full_w
    else:
        rank_label, rank_w = rank_compact, rank_compact_w

    max_title_w = int(safe_w - rank_w - 20)
    title_text = _truncate_text(draw, card["display_name"], fonts["title"], max_title_w)
    draw.text((left, 118), title_text, font=fonts["title"], fill=PALETTE["ink"])
    draw.text((right - rank_w, 148), rank_label, font=fonts["rank"], fill=PALETTE["accent"])

    # Subhead: distinct payer addresses + classified count
    draw.text((left, 198), card["subhead"], font=fonts["subtitle"], fill=PALETTE["ink_muted"])

    # Main 5-class breakdown panel (distinct payer basis)
    panel_top = 240
    panel_bottom = 508
    draw.rectangle(
        [left, panel_top, right, panel_bottom],
        fill=PALETTE["surface"],
        outline=PALETTE["hairline_strong"],
        width=1,
    )

    inner_x = left + 24
    inner_right = right - 24
    inner_w = inner_right - inner_x  # 912px
    split = card["split"]

    # Stacked bar in unified CLASS_ORDER
    bar_y = panel_top + 26
    bar_h = 34
    _draw_stacked_bar(draw, inner_x, bar_y, inner_w, bar_h, split["shares"])

    # 5 columns in unified CLASS_ORDER: script, agent, insufficient_data, operator_test, human
    col_top = bar_y + bar_h + 30
    col_w = inner_w / 5.0
    spec_map = {k: (fill, ink) for k, _, fill, ink in CLASS_SPECS}
    for idx, key in enumerate(CLASS_ORDER):
        fill_hex, ink_hex = spec_map[key]
        label = CARD_COL_LABEL[key]
        cx = int(inner_x + idx * col_w)
        if idx > 0:
            draw.line([(cx - 10, col_top), (cx - 10, panel_bottom - 24)], fill=PALETTE["hairline"], width=1)
        # Swatch (hatched for insufficient_data)
        if key == "insufficient_data":
            _draw_hatched_rect(draw, cx, col_top + 3, cx + 12, col_top + 15, step=5)
            draw.rectangle([cx, col_top + 3, cx + 12, col_top + 15], outline=PALETTE["insuff_stripe"], width=1)
        else:
            draw.rectangle([cx, col_top + 3, cx + 12, col_top + 15], fill=fill_hex)
        draw.text((cx + 18, col_top), label, font=fonts["label"], fill=ink_hex)
        draw.text((cx, col_top + 34), split["pct_labels"][key], font=fonts["pct"], fill=PALETTE["ink"])
        cnt = split["counts"][key]
        draw.text((cx, col_top + 84), fmt_int(cnt), font=fonts["sub"], fill=PALETTE["ink_muted"])

    # Footer inside safe area (y <= 567, no footer URL)
    draw.line([(left, 526), (right, 526)], fill=PALETTE["hairline"], width=1)
    footer_left = f"{card['short_address']} · 30-day sample, {card['window_label']} UTC · {card['coverage_str']}"
    draw.text((left, 540), footer_left, font=fonts["footer"], fill=PALETTE["ink_muted"])

    _atomic_write_png(out_path, img)
    return card


def render_ranking_og_png(sellers_payload: dict[str, Any], out_path: Path) -> None:
    """Render a 1200x630 site-level OG share card for /sellers inside safe area x 120..1080, y 63..567."""
    meta = sellers_payload.get("meta") or {}
    sellers = sellers_payload.get("sellers") or []
    fonts = _load_og_fonts()

    window_label = format_window_label(str(meta.get("start_date") or ""), str(meta.get("end_date") or ""))
    coverage_pct = meta.get("coverage_pct")
    displayed = int(meta.get("displayed_sellers") or len(sellers))
    observed = int(meta.get("total_sellers_observed") or len(sellers))
    min_payers = int(meta.get("min_payers") or 5)

    img = Image.new("RGB", (OG_WIDTH, OG_HEIGHT), PALETTE["bg"])
    draw = ImageDraw.Draw(img)

    left = OG_SAFE_LEFT
    right = OG_SAFE_RIGHT

    draw.rectangle([1, 1, OG_WIDTH - 2, OG_HEIGHT - 2], outline=PALETTE["hairline"], width=1)

    # Header inside safe area
    _draw_wordmark(draw, left, 68, fonts)
    top_right = f"{window_label} · {coverage_pct}% of Base blocks"
    tr_w = draw.textlength(top_right, font=fonts["meta"])
    draw.text((right - tr_w, 70), top_right, font=fonts["meta"], fill=PALETTE["ink_muted"])
    draw.line([(left, 104), (right, 104)], fill=PALETTE["hairline"], width=1)

    # Title at 60px bold
    draw.text((left, 114), "Top Base x402 sellers", font=fonts["title"], fill=PALETTE["ink"])
    deck = (
        f"{fmt_int(displayed)} ranked sellers (≥ {min_payers} payers) · "
        f"{fmt_int(observed)} observed in our sample"
    )
    draw.text((left, 188), deck, font=fonts["subtitle"], fill=PALETTE["ink_muted"])

    # Top-5 ranking table panel
    panel_top = 226
    panel_bottom = 520
    draw.rectangle(
        [left, panel_top, right, panel_bottom],
        fill=PALETTE["surface"],
        outline=PALETTE["hairline_strong"],
        width=1,
    )

    inner_x = left + 22
    inner_right = right - 22
    hdr_y = panel_top + 16
    col_seller_x = inner_x + 42
    col_payers_right = inner_x + 448
    col_bar_x = inner_x + 474
    bar_w = 260
    col_label_x = col_bar_x + bar_w + 16

    draw.text((inner_x, hdr_y), "#", font=fonts["section"], fill=PALETTE["ink_muted"])
    draw.text((col_seller_x, hdr_y), "Seller", font=fonts["section"], fill=PALETTE["ink_muted"])
    p_hdr = "Distinct payers"
    draw.text((col_payers_right - draw.textlength(p_hdr, font=fonts["section"]), hdr_y), p_hdr, font=fonts["section"], fill=PALETTE["ink_muted"])
    draw.text((col_bar_x, hdr_y), "Payer mix in our sample", font=fonts["section"], fill=PALETTE["ink_muted"])
    draw.line([(inner_x, hdr_y + 26), (inner_right, hdr_y + 26)], fill=PALETTE["hairline_strong"], width=1)

    row_y = hdr_y + 38
    row_h = 48
    for idx, s in enumerate(sellers[:5]):
        rank = int(s.get("rank") or (idx + 1))
        name = _truncate_text(draw, str(s.get("name") or short_addr(s.get("pay_to", ""))), fonts["row_bold"], 270)
        split = compute_distinct_split(s)
        distinct_str = fmt_int(split["distinct_payers"])
        row_summary = format_ranking_row_summary(s)

        draw.text((inner_x, row_y), f"#{rank}", font=fonts["row"], fill=PALETTE["accent"])
        draw.text((col_seller_x, row_y), name, font=fonts["row_bold"], fill=PALETTE["ink"])
        draw.text(
            (col_payers_right - draw.textlength(distinct_str, font=fonts["row"]), row_y),
            distinct_str,
            font=fonts["row"],
            fill=PALETTE["ink"],
        )

        if split["classified_payers"] <= 0:
            draw.text((col_bar_x, row_y), row_summary, font=fonts["row"], fill=PALETTE["ink_muted"])
        else:
            _draw_stacked_bar(draw, col_bar_x, row_y + 3, bar_w, 16, split["shares"])
            lbl = _truncate_text(draw, row_summary, fonts["row"], inner_right - col_label_x)
            draw.text((col_label_x, row_y), lbl, font=fonts["row"], fill=PALETTE["ink"])

        row_y += row_h
        if idx < min(len(sellers), 5) - 1:
            draw.line([(inner_x, row_y - 11), (inner_right, row_y - 11)], fill=PALETTE["hairline"], width=1)

    # Footer inside safe area (y <= 567)
    footer_left = "Base mainnet USDC EIP-3009 · Heuristic estimates on distinct payer addresses in our sample"
    draw.text((left, 538), footer_left, font=fonts["footer"], fill=PALETTE["ink_muted"])

    _atomic_write_png(out_path, img)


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
    origin = str(canonical_origin).rstrip("/")
    pay_to = str(seller["pay_to"]).lower().strip()
    card = build_seller_card_data(seller, meta, total_ranked)
    display_name = card["display_name"]
    rank = card["rank"]
    distinct_payers = int(seller.get("distinct_payers") or 0)
    returning_payers = int(seller.get("returning_payers") or 0)
    returning_share = float(seller.get("returning_payers_share") or 0.0)
    settlements = int(seller.get("settlements") or 0)
    classified_settlements = int(seller.get("classified_settlements") or 0)
    top_payer_settlements = int(seller.get("top_payer_settlements") or 0)
    top_payer_sub = (
        f' · top payer <span id="sellerTopPayerShare">{fmt_pct_round_half_up(top_payer_settlements, settlements, 1)}</span>'
        if seller.get("top_payer") and settlements > 0
        else ""
    )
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
    heuristic_version = str(meta.get("heuristic_version") or "2.1.0")

    payer_counts = seller.get("payer_counts") or {}
    payer_shares = seller.get("payer_shares") or {}
    settlement_counts = seller.get("settlement_counts") or {}
    settlement_shares = seller.get("settlement_shares") or {}

    cls_key, cls_pct = pick_badge_highlight(seller)
    cls_short = BADGE_SHORT_LABEL.get(cls_key, "insuff. data")

    canonical_url = f"{origin}/seller/{pay_to}/"
    og_image_url = f"{origin}/seller/{pay_to}/og.png"
    badge_url = f"{origin}/badge/{pay_to}.svg"
    share_url = build_share_url(pay_to, origin)
    embed_link = build_badge_link_url(pay_to, origin)

    md_snippet = build_badge_markdown(seller, origin)
    html_snippet = (
        f'<a href="{embed_link}" target="_blank" rel="noopener noreferrer">'
        f'<img src="{badge_url}" alt="x402 payers: {cls_pct}% {cls_short} — CipherHouse" height="24" />'
        f"</a>"
    )

    page_title = card["og_title"]
    page_desc = card["og_description"]

    # Unified visual & table order: script, agent, insufficient_data, operator_test, human
    split = compute_distinct_split(seller)
    settlement_total = sum(int(settlement_counts.get(k, 0) or 0) for k in CLASS_ORDER) or settlements
    label_by_key = {c[0]: c[1] for c in CLASS_SPECS}
    bar_segments = "\n            ".join(
        f'<span class="mix-seg-{k}" style="width:{split["shares"][k] * 100:.2f}%" '
        f'title="{html.escape(label_by_key[k])}: {split["pct_labels"][k]}"></span>'
        for k in CLASS_ORDER
    )

    rows_html_parts: list[str] = []
    for key, label, _fill, _ink in CLASS_SPECS:
        p_cnt = split["counts"][key]
        p_pct_str = split["pct_labels"][key]
        s_cnt = int(settlement_counts.get(key, 0) or 0)
        s_pct_str = fmt_pct_round_half_up(s_cnt, settlement_total, 1)
        row_cls = ' class="row-muted"' if key == "insufficient_data" else ""
        rows_html_parts.append(
            f"            <tr{row_cls}>\n"
            f'              <th scope="row" class="cell-primary" data-label="Behaviour class"><span class="class-label class-{key}"><span class="swatch swatch-{key}"></span>{html.escape(label)}</span></th>\n'
            f'              <td class="num" data-label="Payer addresses">{fmt_int(p_cnt)} <span class="muted-pct">({p_pct_str})</span></td>\n'
            f'              <td class="num" data-label="Settlements">{fmt_int(s_cnt)} <span class="muted-pct">({s_pct_str})</span></td>\n'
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
  <meta property="og:image" content="{html.escape(og_image_url, quote=True)}" />
  <meta property="og:image:width" content="{OG_WIDTH}" />
  <meta property="og:image:height" content="{OG_HEIGHT}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="{html.escape(page_title, quote=True)}" />
  <meta name="twitter:description" content="{html.escape(page_desc, quote=True)}" />
  <meta name="twitter:image" content="{html.escape(og_image_url, quote=True)}" />
  <link rel="canonical" href="{html.escape(canonical_url, quote=True)}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600&family=Roboto+Mono:wght@400;500&display=swap" />
  <link rel="stylesheet" href="/styles.css" />
  <script defer src="https://analytics.ratingplay.cc/script.js" data-website-id="609dc5ec-318d-47c8-9d76-6c12f71d0797" data-domains="x402.ratingplay.cc,cipherhouse-x402-classifier.pages.dev" data-before-send="buyIntentFilter"></script>
  <script src="/buy-filter.js"></script>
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
          <a class="nav-link" href="/lookup/">Seller lookup</a>
        </nav>
      </div>
      <div class="topbar-right">
        <div class="meta-badge" id="dataAsOfBadge">Data as of {html.escape(data_as_of)}</div>
        <a class="btn-primary" href="/sellers">All sellers</a>
      </div>
    </div>
  </header>

  <main class="container page-top">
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
          <button type="button" class="btn-ghost copy-btn" data-copy-target="sellerAddress" aria-label="Copy seller address {pay_to}">Copy address</button>
        </div>
        <div class="seller-share-row" role="group" aria-label="Share this seller">
          <button type="button" class="btn-ghost share-btn" data-share-type="link" data-copy-text="{html.escape(share_url, quote=True)}" aria-label="Copy share link for {html.escape(display_name, quote=True)}">Copy link</button>
          <button type="button" class="btn-ghost share-btn" data-share-type="badge" data-copy-text="{html.escape(md_snippet, quote=True)}" aria-label="Copy badge markdown for {html.escape(display_name, quote=True)}">Copy badge markdown</button>
          <span class="sr-only" id="copyStatus" aria-live="polite"></span>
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
          <div class="stat-sub">{fmt_int(returning_payers)} returning ({fmt_pct_round_half_up(returning_payers, distinct_payers, 1)})</div>
        </div>
        <div class="stat-cell">
          <div class="stat-label">Settlements in window</div>
          <div class="stat-line"><span class="stat-value">{fmt_int(settlements)}</span></div>
          <div class="stat-sub">{fmt_int(classified_settlements)} classified{top_payer_sub}</div>
        </div>
        <div class="stat-cell">
          <div class="stat-label">USDC volume</div>
          <div class="stat-line"><span class="stat-value">{fmt_usd(usdc_volume)}</span></div>
          <div class="stat-sub">Base mainnet EIP-3009</div>
        </div>
      </div>
    </section>

    <section class="lookup-panel lookup-entry-panel" aria-label="Check your own payTo">
      <label class="lookup-entry-label" for="lookupEntryInput">Check your own payTo</label>
      <form class="lookup-form" id="lookupEntryForm" data-lookup-entry="seller" novalidate>
        <input
          id="lookupEntryInput"
          class="lookup-input mono"
          type="text"
          name="address"
          placeholder="0x... your Base payTo address"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
        />
        <button type="submit" class="btn-primary lookup-submit">Scan address</button>
      </form>
      <p class="lookup-validation" id="lookupEntryError" role="alert" hidden></p>
    </section>

    <section class="data-section" aria-label="Payer behaviour mix">
      <div class="section-head">
        <div>
          <h2>Payer behaviour mix</h2>
          <p class="section-sub">Share of distinct payer addresses and settlements observed for this payTo endpoint in our sample.</p>
        </div>
        <a class="section-link" href="/sellers#method">Method and limits &rarr;</a>
      </div>

      <div class="mix-bar mix-bar-lg" role="img" aria-label="Payer address share bar">
        {bar_segments}
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">Behaviour class</th>
              <th scope="col" class="num">Payer addresses</th>
              <th scope="col" class="num">Settlements</th>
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
              <button type="button" class="btn-ghost copy-btn" data-copy-target="embedMarkdown" data-share-type="badge">Copy badge markdown</button>
            </div>
            <pre class="snippet-code"><code id="embedMarkdown">{html.escape(md_snippet)}</code></pre>
          </div>

          <div class="snippet-block">
            <div class="snippet-head">
              <span class="snippet-label">HTML</span>
              <button type="button" class="btn-ghost copy-btn" data-copy-target="embedHtml" data-share-type="badge">Copy</button>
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
        <span>Base mainnet &middot; {html.escape(settlement_scope_label(heuristic_version))} &middot; Heuristic v{html.escape(heuristic_version)}</span>
      </div>
      <div class="footer-row">
        <span class="footer-links"><span>Contact: <a href="mailto:cipherhouse@ratingplay.cc">cipherhouse@ratingplay.cc</a></span></span>
      </div>
    </div>
  </footer>

  <script>
    (() => {{
      const statusEl = document.getElementById("copyStatus");

      function sendShareClickBeacon(shareType) {{
        if (!shareType) return;
        const payload = JSON.stringify({{ type: shareType }});
        try {{
          if (navigator.sendBeacon) {{
            navigator.sendBeacon("/api/share-click", payload);
            return;
          }}
          fetch("/api/share-click", {{
            method: "POST",
            headers: {{ "Content-Type": "application/json" }},
            body: payload,
            keepalive: true,
          }}).catch(() => {{}});
        }} catch {{
          // Non-blocking metrics event
        }}
      }}

      async function copyText(text, fallbackEl) {{
        if (navigator.clipboard && navigator.clipboard.writeText) {{
          await navigator.clipboard.writeText(text);
          return true;
        }}
        if (fallbackEl) {{
          const range = document.createRange();
          range.selectNodeContents(fallbackEl);
          const sel = window.getSelection();
          if (sel) {{
            sel.removeAllRanges();
            sel.addRange(range);
          }}
        }}
        return false;
      }}

      document.querySelectorAll(".copy-btn, .share-btn").forEach((btn) => {{
        btn.addEventListener("click", async () => {{
          const id = btn.getAttribute("data-copy-target");
          const el = id ? document.getElementById(id) : null;
          const direct = btn.getAttribute("data-copy-text");
          const text = direct !== null ? direct : (el ? el.textContent || "" : "");
          if (!text) return;

          const shareType = btn.getAttribute("data-share-type");
          if (shareType) sendShareClickBeacon(shareType);

          const prev = btn.dataset.origLabel || btn.textContent;
          btn.dataset.origLabel = prev;
          try {{
            await copyText(text, el);
            btn.textContent = "Copied";
            btn.classList.add("is-copied");
            if (statusEl) statusEl.textContent = "Copied to clipboard";
            clearTimeout(btn._copyTimer);
            btn._copyTimer = setTimeout(() => {{
              btn.textContent = prev;
              btn.classList.remove("is-copied");
            }}, 1600);
          }} catch {{
            // Ignore clipboard errors in restricted contexts
          }}
        }});
      }});
    }})();
  </script>
  <script type="module" src="/lookup-entry.js"></script>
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
) -> dict[str, Any]:
    """Generate per-seller HTML pages, SVG badges, per-seller OG PNGs, and ranking OG PNG."""
    meta = sellers_payload.get("meta") or {}
    sellers = sellers_payload.get("sellers") or []
    total_ranked = len(sellers)

    pages: list[Path] = []
    badges: list[Path] = []
    og_images: list[Path] = []

    for seller in sellers:
        pay_to = str(seller.get("pay_to") or "").lower().strip()
        if not pay_to.startswith("0x") or len(pay_to) != 42:
            continue

        page_path = public_dir / "seller" / pay_to / "index.html"
        og_path = public_dir / "seller" / pay_to / "og.png"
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
        render_seller_og_png(
            seller=seller,
            meta=meta,
            total_ranked=total_ranked,
            out_path=og_path,
        )
        pages.append(page_path)
        badges.append(badge_path)
        og_images.append(og_path)

    ranking_og_path = public_dir / "sellers" / "og.png"
    render_ranking_og_png(sellers_payload, ranking_og_path)

    return {
        "pages": pages,
        "badges": badges,
        "og_images": og_images,
        "ranking_og": ranking_og_path,
    }


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    sellers_json = root / "public" / "data" / "sellers.json"
    payload = json.loads(sellers_json.read_text(encoding="utf-8"))
    result = generate_seller_assets(payload, root / "public")
    print(
        f"[seller_pages] Generated {len(result['pages'])} seller pages, "
        f"{len(result['badges'])} SVG badges, {len(result['og_images'])} seller OG cards, "
        f"and {result['ranking_og'].name}.",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
