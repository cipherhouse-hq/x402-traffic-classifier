"""Site-wide 1200x630 share card (public/og.png) built from public/data/dashboard.json.

Pure Pillow with the vendored Instrument Sans (assets/fonts, OFL), so CI renders it the
same way every day with no browser and no network. Every word and number on the card comes
from card_spec(), which is also embedded in the PNG (tEXt "cipherhouse-og") together with
the input it was built from, so tests can check the image against its data.

The card never names a seller or prints a seller address: it uses only aggregate totals
and the daily payment mix.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import sys
from datetime import date
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, features
from PIL.PngImagePlugin import PngInfo

ROOT = Path(__file__).resolve().parents[1]
FONT_PATH = ROOT / "assets" / "fonts" / "InstrumentSans-Variable.ttf"
META_KEY = "cipherhouse-og"
SPEC_VERSION = 2

WIDTH, HEIGHT = 1200, 630
SAFE = 80  # designer-approved safe margin on all four sides
HEADLINE_PX = 60
HEADLINE_MIN_PX = 56
BODY_PX = 32
BODY_MIN_PX = 26
MIN_CHART_W = 520

PALETTE = {
    "bg": "#141413",
    "ink": "#EDEAE2",
    "ink_muted": "#A39E93",
    "hairline": "#2B2A26",
    "hairline_strong": "#3A3833",
    "operator_test": "#5B8E8A",
    "script": "#E0963E",
    "agent": "#6A8242",
    "human": "#B2C0CC",
    "insuff_fill": "#262522",
    "insuff_stripe": "#6E6A61",
}

CLASSES = ["operator_test", "human", "agent", "script", "insufficient_data"]
SUBJECT = {
    "human": "Human-like payers",
    "agent": "Agent-like payers",
    "script": "Script-like payers",
    "operator_test": "Operator-test-like payers",
    "insufficient_data": "Payers with insufficient data",
}
LEGEND_NAME = {
    "operator_test": "Operator test",
    "human": "Human",
    "agent": "Agent",
    "script": "Script",
    "insufficient_data": "Insufficient data",
}
MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def fmt_int(n: int) -> str:
    return f"{int(n):,}"


def fmt_pct(num: int, den: int) -> str:
    return f"{100 * num / den:.1f}%" if den else "0.0%"


def fmt_day(iso: str) -> str:
    d = date.fromisoformat(iso)
    return f"{MONTHS[d.month - 1]} {d.day}"


def build_input(dashboard: dict[str, Any]) -> dict[str, Any]:
    """Reduce dashboard.json to the aggregate numbers the card is drawn from."""
    meta = dashboard["meta"]
    totals = dashboard["totals"]
    days = []
    for row in dashboard["daily_trend"]:
        counts = {k: int(row.get(f"{k}_payments") or 0) for k in CLASSES}
        days.append({"date": row["date"], **counts, "total": int(row.get("total_payments") or 0)})
    # Window = first to last day with sampled payments. Dates come from block header
    # timestamps (meta.timestamp_source); a trailing day the sampler has not reached yet
    # is not part of the observed window.
    seen = [i for i, d in enumerate(days) if d["total"] > 0]
    if not seen:
        raise ValueError("dashboard has no sampled payments")
    days = days[seen[0] : seen[-1] + 1]
    class_payments = {k: int(totals["classes"][k]["payments"]) for k in CLASSES}
    total_payments = int(totals["total_payments"])
    if sum(class_payments.values()) != total_payments:
        raise ValueError("class payments do not add up to total_payments")
    if sum(d["total"] for d in days) != total_payments:
        raise ValueError("daily_trend payments do not add up to total_payments")
    return {
        "generated_at": meta["generated_at"],
        "timestamp_source": meta.get("timestamp_source"),
        "total_payments": total_payments,
        "unique_payers": int(totals["unique_payers"]),
        "class_payments": class_payments,
        "days": days,
    }


def input_sha256(data: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def card_spec(data: dict[str, Any]) -> dict[str, Any]:
    """Every string drawn on the card, derived only from build_input() output."""
    total = data["total_payments"]
    ranked = sorted(CLASSES, key=lambda k: (-data["class_payments"][k], CLASSES.index(k)))
    lead = ranked[0]
    first, last = data["days"][0]["date"], data["days"][-1]["date"]
    window_days = (date.fromisoformat(last) - date.fromisoformat(first)).days + 1
    spec = {
        "lead_class": lead,
        "headline": [SUBJECT[lead], f"made {fmt_pct(data['class_payments'][lead], total)} of payments"],
        "kicker": "Base x402, our block sample",
        "brand": "CipherHouse",
        "stats": [
            [fmt_int(window_days), "days"],
            [fmt_int(total), "payments"],
            [fmt_int(data["unique_payers"]), "payers"],
        ],
        "window_days": window_days,
        "first_day": first,
        "last_day": last,
        "axis": [fmt_day(first), fmt_day(last)],
        "legend": [[k, LEGEND_NAME[k], fmt_pct(data["class_payments"][k], total)] for k in ranked],
    }
    spec["font_px"] = fit_sizes(spec)
    return spec


def spec_strings(spec: dict[str, Any]) -> list[str]:
    out = list(spec["headline"]) + [spec["kicker"], spec["brand"]] + list(spec["axis"])
    out += [f"{n} {w}" for n, w in spec["stats"]]
    out += [f"{name} {pct}" for _, name, pct in spec["legend"]]
    return out


def _font(px: int, weight: int) -> ImageFont.FreeTypeFont:
    f = ImageFont.truetype(str(FONT_PATH), px)
    f.set_variation_by_axes([100, weight])
    return f


def _hatch(draw: ImageDraw.ImageDraw, box: tuple[int, int, int, int]) -> None:
    x0, y0, x1, y1 = box
    if x1 <= x0 or y1 <= y0:
        return
    draw.rectangle(box, fill=PALETTE["insuff_fill"])
    layer = Image.new("L", (x1 - x0 + 1, y1 - y0 + 1), 0)
    ld = ImageDraw.Draw(layer)
    h = y1 - y0
    for off in range(-h, x1 - x0 + h, 8):
        ld.line([(off, h), (off + h, 0)], fill=255, width=2)
    draw.bitmap((x0, y0), layer, fill=PALETTE["insuff_stripe"])


def _swatch(draw: ImageDraw.ImageDraw, key: str, box: tuple[int, int, int, int]) -> None:
    if key == "insufficient_data":
        _hatch(draw, box)
    else:
        draw.rectangle(box, fill=PALETTE[key])


def fit_sizes(spec: dict[str, Any]) -> dict[str, int]:
    """Largest headline (60..56px) and body (32..26px) sizes that fit the safe box."""
    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    inner = WIDTH - 2 * SAFE
    head = next(
        (px for px in range(HEADLINE_PX, HEADLINE_MIN_PX - 1, -1)
         if all(probe.textlength(t, font=_font(px, 600)) <= inner for t in spec["headline"])),
        None,
    )
    if head is None:
        raise ValueError(f"headline does not fit at {HEADLINE_MIN_PX}px: {spec['headline']!r}")
    for body in range(BODY_PX, BODY_MIN_PX - 1, -1):
        f = _font(body, 400)
        legend_w = round(body * 1.125) + max(
            probe.textlength(f"{name} {pct}", font=f) for _, name, pct in spec["legend"])
        stats_w = probe.textlength(" · ".join(f"{n} {w}" for n, w in spec["stats"]), font=_font(body, 600))
        top_w = probe.textlength(spec["kicker"], font=f) + probe.textlength(spec["brand"], font=f) + 80
        if inner - legend_w - body >= MIN_CHART_W and stats_w <= inner and top_w <= inner:
            return {"headline": head, "body": body}
    raise ValueError("body text does not fit at the minimum size")


def ink_width(draw: ImageDraw.ImageDraw, s: str, font: Any) -> float:
    """Right edge of the drawn glyphs when the text starts at x=0 (may be fractional)."""
    return draw.textbbox((0, 0), s, font=font, anchor="ls")[2]


def right_aligned_x(right: float, width: float) -> int:
    """Rule for every right-aligned element: x0 = floor(right - width), so the ink can
    never cross `right`, however FreeType rounds the width on this machine."""
    return math.floor(right - width)


def render(data: dict[str, Any], boxes: list | None = None) -> Image.Image:
    """Draw the card. If boxes is a list, every drawn element's (name, bbox) is appended."""
    spec = card_spec(data)
    sizes = spec["font_px"]
    img = Image.new("RGB", (WIDTH, HEIGHT), PALETTE["bg"])
    draw = ImageDraw.Draw(img)
    body = sizes["body"]
    regular = _font(body, 400)
    semibold = _font(body, 600)
    headline = _font(sizes["headline"], 600)
    left, right, top, bottom = SAFE, WIDTH - SAFE, SAFE, HEIGHT - SAFE
    rec = boxes if boxes is not None else []

    def text(xy, s, font, fill, anchor="ls"):
        draw.text(xy, s, font=font, fill=fill, anchor=anchor)
        rec.append((s, draw.textbbox(xy, s, font=font, anchor=anchor)))

    def rect(name, box, key=None, fill=None):
        if key:
            _swatch(draw, key, box)
        else:
            draw.rectangle(box, fill=fill)
        rec.append((name, tuple(box)))

    # Body-text vertical metrics from the font: cap height and descender at this size.
    cap = -draw.textbbox((0, 0), "H", font=regular, anchor="ls")[1]
    desc = draw.textbbox((0, 0), "gpy", font=regular, anchor="ls")[3]
    h_cap = -draw.textbbox((0, 0), "H", font=headline, anchor="ls")[1]
    h_desc = draw.textbbox((0, 0), "gpy", font=headline, anchor="ls")[3]

    # Top row: what this is on the left, the mark on the right.
    row1 = top + cap + 2
    text((left, row1), spec["kicker"], regular, PALETTE["ink_muted"])
    bx = right_aligned_x(right, ink_width(draw, spec["brand"], regular))
    text((bx, row1), spec["brand"], regular, PALETTE["ink_muted"])
    sq, gap = round(body * 0.31), 3
    mx, my = int(bx - 14 - (2 * sq + gap)), row1 - (2 * sq + gap)
    for (dx, dy), color in zip(
        [(0, 0), (sq + gap, 0), (0, sq + gap), (sq + gap, sq + gap)],
        [PALETTE["script"], PALETTE["agent"], PALETTE["human"], PALETTE["insuff_stripe"]],
    ):
        rect("mark", [mx + dx, my + dy, mx + dx + sq - 1, my + dy + sq - 1], fill=color)

    # Headline: the overall finding, as an estimate.
    pitch = round(sizes["headline"] * 1.1)
    h1 = row1 + desc + 30 + h_cap
    for i, line in enumerate(spec["headline"]):
        text((left, h1 + i * pitch), line, headline, PALETTE["ink"])

    # Stats: numbers in ink, units muted.
    stats_y = h1 + pitch + h_desc + 14 + cap
    x = left
    for i, (num, word) in enumerate(spec["stats"]):
        if i:
            text((x + 6, stats_y), "·", regular, PALETTE["ink_muted"])
            x += 6 + draw.textlength("·", font=regular) + 6
        text((x, stats_y), num, semibold, PALETTE["ink"])
        x += draw.textlength(num + " ", font=semibold)
        text((x, stats_y), word, regular, PALETTE["ink_muted"])
        x += draw.textlength(word, font=regular)

    # Legend column on the right, chart takes the rest of the width.
    order = [k for k, _, _ in spec["legend"]]
    sw = round(body * 0.7)
    legend_w = round(body * 1.125) + max(
        draw.textlength(name + " ", font=regular) + ink_width(draw, pct, regular)
        for _, name, pct in spec["legend"])
    lx = right_aligned_x(right, legend_w)
    c_left, c_right = left, lx - body
    c_top = stats_y + desc + 28
    axis_y = bottom - desc
    c_bottom = axis_y - cap - 14

    # Chart: daily payment mix, 100% stacked, legend order bottom-up.
    n = len(data["days"])
    slot = (c_right - c_left) / n
    for i, day in enumerate(data["days"]):
        x0 = round(c_left + i * slot) + 1
        x1 = round(c_left + (i + 1) * slot) - 1
        if not day["total"]:
            continue
        acc, y_prev = 0, c_bottom
        for k in order:
            acc += day[k]
            y = c_bottom - round((c_bottom - c_top) * acc / day["total"])
            if y < y_prev:
                rect(f"bar {day['date']} {k}", (x0, y, x1, y_prev - (0 if y_prev == c_bottom else 1)), key=k)
            y_prev = y
    draw.line([(c_left, c_bottom + 1), (c_right, c_bottom + 1)], fill=PALETTE["hairline_strong"], width=2)
    rec.append(("baseline", (c_left, c_bottom, c_right, c_bottom + 2)))

    a_first, a_last = spec["axis"]
    text((c_left, axis_y), a_first, regular, PALETTE["ink_muted"])
    text((right_aligned_x(c_right, ink_width(draw, a_last, regular)), axis_y), a_last, regular, PALETTE["ink_muted"])

    # Legend with each class's share of all payments, spread from chart top to the axis row.
    first_base, last_base = c_top + cap, axis_y
    step = (last_base - first_base) / max(1, len(order) - 1)
    for i, (key, name, pct) in enumerate(spec["legend"]):
        base = round(first_base + step * i)
        rect(f"swatch {key}", (lx, base - sw, lx + sw - 1, base - 1), key=key)
        color = PALETTE["script"] if key == spec["lead_class"] else PALETTE["ink"]
        tx = lx + round(body * 1.125)
        text((tx, base), name, regular, color)
        text((tx + draw.textlength(name + " ", font=regular), base), pct, regular, PALETTE["ink_muted"])
    return img


def env_versions() -> dict[str, str]:
    import PIL

    return {"pillow": PIL.__version__, "freetype": str(features.version("freetype2"))}


def png_metadata(data: dict[str, Any]) -> dict[str, Any]:
    return {
        "spec_version": SPEC_VERSION,
        "generated_at": data["generated_at"],
        "input_sha256": input_sha256(data),
        "input": data,
        "spec": card_spec(data),
        "render_env": env_versions(),
    }


def write_card(dashboard_path: Path, out_path: Path) -> dict[str, Any]:
    """Render to a temp file, check it, then replace out_path atomically."""
    data = build_input(json.loads(dashboard_path.read_text(encoding="utf-8")))
    img = render(data)
    meta = png_metadata(data)
    info = PngInfo()
    info.add_text(META_KEY, json.dumps(meta, sort_keys=True, separators=(",", ":")))
    tmp = out_path.with_name(out_path.name + ".tmp")
    img.save(tmp, format="PNG", pnginfo=info, optimize=True)
    with Image.open(tmp) as check:
        if check.size != (WIDTH, HEIGHT) or META_KEY not in check.text:
            raise ValueError("rendered card failed its own check")
    os.replace(tmp, out_path)
    return meta


def main(argv: list[str] | None = None) -> int:
    """CLI used by the daily refresh. Never fails the refresh: on error the previous
    og.png stays in place and a GitHub Actions warning is printed."""
    import argparse

    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--dashboard", type=Path, default=ROOT / "public" / "data" / "dashboard.json")
    p.add_argument("--out", type=Path, default=ROOT / "public" / "og.png")
    args = p.parse_args(argv)
    try:
        meta = write_card(args.dashboard, args.out)
    except Exception as exc:  # noqa: BLE001 - the refresh must keep going
        tmp = args.out.with_name(args.out.name + ".tmp")
        tmp.unlink(missing_ok=True)
        print(f"::warning::og.png render failed, keeping the previous card: {exc!r}")
        return 0
    spec = meta["spec"]
    print(f"og.png: {' '.join(spec['headline'])} | " + " · ".join(f"{n} {w}" for n, w in spec["stats"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
