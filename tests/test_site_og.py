"""public/og.png must say what the data it was built from says."""

import contextlib
import io
import json
import math
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image, ImageChops

from src import site_og

ROOT = Path(__file__).resolve().parents[1]
OG = ROOT / "public" / "og.png"
DASHBOARD = ROOT / "public" / "data" / "dashboard.json"
SELLERS = ROOT / "public" / "data" / "sellers.json"


def read_meta(path: Path) -> dict:
    with Image.open(path) as img:
        img.load()
        raw = img.text.get(site_og.META_KEY)
    if raw is None:
        raise AssertionError(f"{path} has no {site_og.META_KEY} metadata; run python -m src.site_og")
    return json.loads(raw)


class SiteOgCardTest(unittest.TestCase):
    def setUp(self):
        self.meta = read_meta(OG)
        self.dashboard = json.loads(DASHBOARD.read_text(encoding="utf-8"))

    def test_size(self):
        with Image.open(OG) as img:
            self.assertEqual(img.size, (1200, 630))

    def test_text_matches_its_own_input(self):
        data = self.meta["input"]
        self.assertEqual(self.meta["input_sha256"], site_og.input_sha256(data))
        self.assertEqual(self.meta["spec"], site_og.card_spec(data))

    def test_input_matches_dashboard(self):
        if self.meta["generated_at"] != self.dashboard["meta"]["generated_at"]:
            # The refresh keeps the previous card when a render fails; it must be older data.
            self.assertLess(self.meta["generated_at"], self.dashboard["meta"]["generated_at"])
            self.skipTest("og.png is from an earlier refresh (render failed and kept the old card)")
        self.assertEqual(self.meta["input"], site_og.build_input(self.dashboard))

    def test_numbers_against_dashboard(self):
        if self.meta["generated_at"] != self.dashboard["meta"]["generated_at"]:
            self.skipTest("og.png is from an earlier refresh")
        spec = self.meta["spec"]
        totals = self.dashboard["totals"]
        classes = totals["classes"]
        lead = max(classes, key=lambda k: classes[k]["payments"])
        pct = f"{100 * classes[lead]['payments'] / totals['total_payments']:.1f}%"
        self.assertEqual(spec["lead_class"], lead)
        self.assertIn(pct, spec["headline"][1])
        self.assertTrue(spec["headline"][0].endswith("-like payers"), "labels are estimates")
        self.assertEqual(spec["stats"][1][0], f"{totals['total_payments']:,}")
        self.assertEqual(spec["stats"][2][0], f"{totals['unique_payers']:,}")
        dated = [r["date"] for r in self.dashboard["daily_trend"] if r["total_payments"] > 0]
        self.assertEqual((spec["first_day"], spec["last_day"]), (dated[0], dated[-1]))
        self.assertEqual(self.dashboard["meta"]["timestamp_source"], "block_header")

    def test_pixels_match_metadata(self):
        if self.meta["render_env"] != site_og.env_versions():
            self.skipTest(f"rendered with {self.meta['render_env']}, here {site_og.env_versions()}")
        expected = site_og.render(self.meta["input"])
        with Image.open(OG) as img:
            self.assertIsNone(ImageChops.difference(img.convert("RGB"), expected).getbbox())

    def test_no_seller_names_or_addresses(self):
        text = " ".join(site_og.spec_strings(self.meta["spec"]))
        self.assertNotRegex(text, re.compile(r"0x[0-9a-fA-F]{4,}"))
        sellers = json.loads(SELLERS.read_text(encoding="utf-8")).get("sellers") or []
        for s in sellers:
            for key in ("name", "display_name", "label"):
                name = s.get(key)
                if isinstance(name, str) and len(name) > 3 and not name.startswith("0x"):
                    self.assertNotIn(name, text)

    def test_font_sizes(self):
        sizes = self.meta["spec"]["font_px"]
        self.assertTrue(56 <= sizes["headline"] <= 68, sizes)
        self.assertGreaterEqual(sizes["body"], 26, sizes)
        self.assertEqual(len(self.meta["spec"]["headline"]), 2)

    def test_every_element_inside_80px_safe_box(self):
        safe = site_og.SAFE
        self.assertEqual(safe, 80)
        x_max, y_max = site_og.WIDTH - safe, site_og.HEIGHT - safe
        boxes = []
        site_og.render(self.meta["input"], boxes)
        self.assertGreater(len(boxes), 20)
        for name, (x0, y0, x1, y1) in boxes:
            # Whole pixels: an element covers floor(x0)..ceil(x1).
            x0, y0, x1, y1 = math.floor(x0), math.floor(y0), math.ceil(x1), math.ceil(y1)
            self.assertTrue(safe <= x0 and safe <= y0 and x1 <= x_max and y1 <= y_max,
                            f"{name!r} at {(x0, y0, x1, y1)} leaves the {safe}px safe box")
        # And in the shipped file: nothing but background outside the box.
        with Image.open(OG) as img:
            rgb = img.convert("RGB")
        bg = Image.new("RGB", rgb.size, site_og.PALETTE["bg"])
        inner = Image.new("L", rgb.size, 255)
        inner.paste(0, (safe, safe, x_max, y_max))
        outside = ImageChops.multiply(ImageChops.difference(rgb, bg).convert("L"), inner)
        self.assertIsNone(outside.getbbox(), "pixels drawn outside the safe box")


class SiteOgFailureTest(unittest.TestCase):
    def test_render_failure_keeps_previous_card(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "og.png"
            out.write_bytes(b"previous")
            # Capture stdout so the expected ::warning:: line is not a CI annotation.
            buf = io.StringIO()
            with mock.patch.object(site_og, "render", side_effect=RuntimeError("boom")), \
                    contextlib.redirect_stdout(buf):
                self.assertEqual(site_og.main(["--dashboard", str(DASHBOARD), "--out", str(out)]), 0)
            self.assertIn("::warning::og.png render failed", buf.getvalue())
            self.assertEqual(out.read_bytes(), b"previous")
            self.assertFalse((Path(tmp) / "og.png.tmp").exists())

    def test_bad_data_keeps_previous_card(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "dashboard.json"
            bad.write_text("{}", encoding="utf-8")
            out = Path(tmp) / "og.png"
            out.write_bytes(b"previous")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.assertEqual(site_og.main(["--dashboard", str(bad), "--out", str(out)]), 0)
            self.assertIn("::warning::og.png render failed", buf.getvalue())
            self.assertEqual(out.read_bytes(), b"previous")

    def test_changed_number_changes_card(self):
        data = site_og.build_input(json.loads(DASHBOARD.read_text(encoding="utf-8")))
        bumped = json.loads(json.dumps(data))
        bumped["unique_payers"] += 1
        self.assertNotEqual(site_og.card_spec(data)["stats"], site_og.card_spec(bumped)["stats"])
        self.assertIsNotNone(ImageChops.difference(site_og.render(data), site_og.render(bumped)).getbbox())


if __name__ == "__main__":
    unittest.main()
