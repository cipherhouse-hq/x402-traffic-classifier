import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from src.seller_pages import (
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
    "name": None,
    "url": None,
    "directory_source": None,
    "distinct_payers": 22,
    "returning_payers": 0,
    "returning_payers_share": 0.0,
    "classified_payers": 0,
    "settlements": 24,
    "classified_settlements": 0,
    "usdc_volume": 2.4,
    "first_seen": "2026-11-07T00:43:14+00:00",
    "last_seen": "2026-12-01T00:50:30+00:00",
    "facilitators": ["Ultravioleta DAO"],
    "dominant_payer_class": "insufficient_data",
    "payer_counts": {"operator_test": 0, "human": 0, "agent": 0, "script": 0, "insufficient_data": 22},
    "payer_shares": {"operator_test": 0.0, "human": 0.0, "agent": 0.0, "script": 0.0, "insufficient_data": 1.0},
    "settlement_counts": {"operator_test": 0, "human": 0, "agent": 0, "script": 0, "insufficient_data": 24},
    "settlement_shares": {"operator_test": 0.0, "human": 0.0, "agent": 0.0, "script": 0.0, "insufficient_data": 1.0},
    "rank": 4,
}


class TestSellerPages(unittest.TestCase):
    def test_pick_badge_highlight(self):
        self.assertEqual(pick_badge_highlight(SAMPLE_SELLER_AGENT), ("agent", 51))
        self.assertEqual(pick_badge_highlight(SAMPLE_SELLER_UNCLASSIFIED), ("insufficient_data", 100))

    def test_badge_svg_is_valid_xml_and_light_dark_safe(self):
        svg = render_seller_badge_svg(SAMPLE_SELLER_AGENT)
        root = ET.fromstring(svg)
        self.assertTrue(root.tag.endswith("svg"))
        self.assertIn("51% agent", svg)
        self.assertIn("CipherHouse", svg)
        self.assertIn("stroke=\"#4A4740\"", svg)
        self.assertNotIn("ratingplay", svg.lower())
        self.assertNotIn("quietstack", svg.lower())

    def test_seller_page_html_contents_and_brand_hygiene(self):
        page = render_seller_page_html(SAMPLE_SELLER_AGENT, SAMPLE_META, total_ranked=12)
        self.assertIn("Clash of Coins", page)
        self.assertIn("0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d", page)
        self.assertIn("Rank #3 of 12", page)
        self.assertIn("Estimates from published heuristics, not identities.", page)
        self.assertIn("/sellers#method", page)
        self.assertIn("href=\"/sellers\"", page)
        self.assertIn("/badge/0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d.svg", page)
        self.assertIn("?ref=badge", page)
        self.assertIn("Data as of 2026-12-06 01:06:41 UTC", page)
        self.assertNotIn("ratingplay", page.lower())
        self.assertNotIn("quietstack", page.lower())

    def test_generate_seller_assets_writes_pages_and_badges(self):
        payload = {
            "meta": SAMPLE_META,
            "sellers": [SAMPLE_SELLER_AGENT, SAMPLE_SELLER_UNCLASSIFIED],
        }
        with tempfile.TemporaryDirectory() as tmp:
            out = generate_seller_assets(payload, Path(tmp))
            self.assertEqual(len(out["pages"]), 2)
            self.assertEqual(len(out["badges"]), 2)
            for p in out["pages"]:
                self.assertTrue(p.exists())
                self.assertEqual(p.name, "index.html")
            for b in out["badges"]:
                self.assertTrue(b.exists())
                ET.fromstring(b.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
