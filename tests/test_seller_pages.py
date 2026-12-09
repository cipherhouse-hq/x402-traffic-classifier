import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from PIL import Image

from src.seller_pages import (
    CLASS_ORDER,
    CLASS_SPECS,
    OG_HEIGHT,
    OG_TITLE_FONT_SIZE,
    OG_WIDTH,
    build_badge_link_url,
    build_badge_markdown,
    build_seller_card_data,
    build_share_url,
    compute_distinct_split,
    format_ranking_row_summary,
    format_window_label,
    generate_seller_assets,
    pick_badge_highlight,
    render_seller_badge_svg,
    render_seller_page_html,
)


SAMPLE_META = {
    "brand": "CipherHouse",
    "generated_at": "2026-12-06T01:06:41+00:00",
    "window_days": 30,
    "start_date": "2026-11-07",
    "end_date": "2026-12-06",
    "coverage_pct": 1.14,
    "heuristic_version": "2.0.0",
    "displayed_sellers": 2,
    "total_sellers_observed": 50,
    "min_payers": 5,
}

SAMPLE_SELLER_AGENT = {
    "pay_to": "0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d",
    "name": "Clash of Coins",
    "url": "https://x402.clashofcoins.com",
    "directory_source": "Coinbase CDP x402 Bazaar",
    "distinct_payers": 277,
    "returning_payers": 102,
    "returning_payers_share": 0.3682,
    "classified_payers": 176,
    "settlements": 403,
    "classified_settlements": 302,
    "usdc_volume": 7.908,
    "first_seen": "2026-11-06T12:43:06+00:00",
    "last_seen": "2026-12-05T15:49:04+00:00",
    "facilitators": ["Coinbase CDP"],
    "dominant_payer_class": "agent",
    "payer_counts": {"operator_test": 0, "human": 0, "agent": 140, "script": 36, "insufficient_data": 101},
    "payer_shares": {"operator_test": 0.0, "human": 0.0, "agent": 0.5054, "script": 0.13, "insufficient_data": 0.3646},
    "settlement_counts": {"operator_test": 0, "human": 0, "agent": 232, "script": 70, "insufficient_data": 101},
    "settlement_shares": {"operator_test": 0.0, "human": 0.0, "agent": 0.5757, "script": 0.1737, "insufficient_data": 0.2506},
    "rank": 3,
}

SAMPLE_SELLER_UNCLASSIFIED = {
    "pay_to": "0xcc1984e79726e7a0ae2b9df2ac9e79fb4983930e",
    "name": "Keyring Agent",
    "url": None,
    "directory_source": None,
    "distinct_payers": 699,
    "returning_payers": 0,
    "returning_payers_share": 0.0,
    "classified_payers": 0,
    "settlements": 699,
    "classified_settlements": 0,
    "usdc_volume": 34.95,
    "first_seen": "2026-11-07T00:43:14+00:00",
    "last_seen": "2026-12-01T00:50:30+00:00",
    "facilitators": ["Ultravioleta DAO"],
    "dominant_payer_class": "insufficient_data",
    "payer_counts": {"operator_test": 0, "human": 0, "agent": 0, "script": 0, "insufficient_data": 699},
    "payer_shares": {"operator_test": 0.0, "human": 0.0, "agent": 0.0, "script": 0.0, "insufficient_data": 1.0},
    "settlement_counts": {"operator_test": 0, "human": 0, "agent": 0, "script": 0, "insufficient_data": 699},
    "settlement_shares": {"operator_test": 0.0, "human": 0.0, "agent": 0.0, "script": 0.0, "insufficient_data": 1.0},
    "rank": 4,
}


class TestSellerPages(unittest.TestCase):
    def test_pick_badge_highlight(self):
        self.assertEqual(pick_badge_highlight(SAMPLE_SELLER_AGENT), ("agent", 51))
        self.assertEqual(pick_badge_highlight(SAMPLE_SELLER_UNCLASSIFIED), ("insufficient_data", 100))

    def test_format_window_label(self):
        self.assertEqual(format_window_label("2026-11-08", "2026-12-07"), "Nov 8 - Dec 7, 2026")
        self.assertEqual(format_window_label("2025-12-15", "2026-01-14"), "Dec 15, 2025 - Jan 14, 2026")

    def test_unified_class_order_and_distinct_basis_card_text(self):
        expected_order = ("script", "agent", "insufficient_data", "operator_test", "human")
        self.assertEqual(CLASS_ORDER, expected_order)
        self.assertEqual(tuple(c[0] for c in CLASS_SPECS), expected_order)
        self.assertGreaterEqual(OG_TITLE_FONT_SIZE, 60)

        # Distinct payer basis: all 5 classes including insufficient_data sum to 100.0%
        split = compute_distinct_split(SAMPLE_SELLER_AGENT)
        self.assertEqual(split["distinct_payers"], 277)
        self.assertEqual(split["classified_payers"], 176)
        self.assertEqual(split["insufficient_data"], 101)
        self.assertEqual(sum(split["pct_tenths"].values()), 1000)
        self.assertAlmostEqual(sum(split["shares"].values()), 1.0, places=6)
        self.assertEqual(split["pct_labels"]["script"], "13.0%")
        self.assertEqual(split["pct_labels"]["agent"], "50.5%")
        self.assertEqual(split["pct_labels"]["insufficient_data"], "36.5%")

        card = build_seller_card_data(SAMPLE_SELLER_AGENT, SAMPLE_META, total_ranked=12)
        self.assertEqual(card["window_label"], "Nov 7 - Dec 6, 2026")
        self.assertEqual(card["subhead"], "277 distinct payer addresses · 176 classified")
        self.assertIn("in our sample", card["og_description"])
        # Order in split_summary matches script -> agent -> insufficient -> operator test -> human
        self.assertEqual(
            card["split_summary"],
            "Script 13.0% · Agent 50.5% · Insufficient 36.5% · Operator test 0.0% · Human 0.0%",
        )

    def test_ranking_row_summary_for_classified_and_zero_classified_sellers(self):
        self.assertEqual(format_ranking_row_summary(SAMPLE_SELLER_AGENT), "Agent 51%")
        self.assertEqual(
            format_ranking_row_summary(SAMPLE_SELLER_UNCLASSIFIED),
            "699 payers, not enough data yet",
        )
        zero_card = build_seller_card_data(SAMPLE_SELLER_UNCLASSIFIED, SAMPLE_META, total_ranked=12)
        self.assertEqual(zero_card["subhead"], "699 distinct payer addresses · 0 classified")
        self.assertEqual(zero_card["split"]["pct_labels"]["insufficient_data"], "100.0%")
        self.assertIn("699 payers, not enough data yet", zero_card["og_description"])

    def test_share_url_and_badge_markdown_building(self):
        addr = SAMPLE_SELLER_AGENT["pay_to"]
        self.assertEqual(
            build_share_url(addr),
            f"https://cipherhouse-x402-classifier.pages.dev/seller/{addr}/?utm_source=share",
        )
        self.assertEqual(
            build_badge_link_url(addr),
            f"https://cipherhouse-x402-classifier.pages.dev/seller/{addr}/?ref=badge&utm_source=share",
        )
        md = build_badge_markdown(SAMPLE_SELLER_AGENT)
        self.assertIn(f"/badge/{addr}.svg", md)
        self.assertIn(f"/seller/{addr}/?ref=badge&utm_source=share", md)
        self.assertIn("51% agent", md)

    def test_badge_svg_is_valid_xml_and_light_dark_safe(self):
        svg = render_seller_badge_svg(SAMPLE_SELLER_AGENT)
        root = ET.fromstring(svg)
        self.assertTrue(root.tag.endswith("svg"))
        self.assertIn("51% agent", svg)
        self.assertIn("CipherHouse", svg)
        self.assertIn("stroke=\"#4A4740\"", svg)
        self.assertNotIn("ratingplay", svg.lower())
        self.assertNotIn("quietstack", svg.lower())

    def test_seller_page_html_contents_order_and_share_controls(self):
        page = render_seller_page_html(SAMPLE_SELLER_AGENT, SAMPLE_META, total_ranked=12)
        addr = SAMPLE_SELLER_AGENT["pay_to"]
        self.assertIn("Clash of Coins", page)
        self.assertIn(addr, page)
        self.assertIn("Rank #3 of 12", page)
        self.assertIn("Estimates from published heuristics, not identities.", page)
        self.assertIn("/sellers#method", page)
        self.assertIn("href=\"/sellers\"", page)
        self.assertIn(f"/badge/{addr}.svg", page)
        self.assertIn(f"/seller/{addr}/og.png", page)
        self.assertIn("twitter:card\" content=\"summary_large_image\"", page)
        self.assertIn("?ref=badge&amp;utm_source=share", page)
        self.assertIn("?utm_source=share", page)
        self.assertIn("Copy link", page)
        self.assertIn("Copy badge markdown", page)
        self.assertIn('scope="col"', page)
        self.assertIn('scope="row"', page)
        self.assertIn("Data as of 2026-12-06 01:06:41 UTC", page)
        self.assertIn("mailto:cipherhouse@ratingplay.cc", page)
        self.assertNotIn("quietstack", page.lower())

        # Table rows appear in unified order: script, agent, insufficient_data, operator_test, human
        positions = [
            page.index("class-script"),
            page.index("class-agent"),
            page.index("class-insufficient_data"),
            page.index("class-operator_test"),
            page.index("class-human"),
        ]
        self.assertEqual(positions, sorted(positions))

    def test_generate_seller_assets_writes_pages_badges_and_og_pngs_under_300kb(self):
        payload = {
            "meta": SAMPLE_META,
            "sellers": [SAMPLE_SELLER_AGENT, SAMPLE_SELLER_UNCLASSIFIED],
        }
        with tempfile.TemporaryDirectory() as tmp:
            out = generate_seller_assets(payload, Path(tmp))
            self.assertEqual(len(out["pages"]), 2)
            self.assertEqual(len(out["badges"]), 2)
            self.assertEqual(len(out["og_images"]), 2)
            for p in out["pages"]:
                self.assertTrue(p.exists())
                self.assertEqual(p.name, "index.html")
            for b in out["badges"]:
                self.assertTrue(b.exists())
                ET.fromstring(b.read_text(encoding="utf-8"))
            for og in out["og_images"]:
                self.assertTrue(og.exists())
                self.assertLess(og.stat().st_size, 300_000)
                with Image.open(og) as im:
                    self.assertEqual(im.size, (OG_WIDTH, OG_HEIGHT))
                    self.assertEqual(im.format, "PNG")
            self.assertTrue(out["ranking_og"].exists())
            self.assertLess(out["ranking_og"].stat().st_size, 300_000)
            with Image.open(out["ranking_og"]) as im:
                self.assertEqual(im.size, (OG_WIDTH, OG_HEIGHT))
                self.assertEqual(im.format, "PNG")


if __name__ == "__main__":
    unittest.main()
