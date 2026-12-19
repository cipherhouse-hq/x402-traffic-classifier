"""Unit tests for scripts/check_lookback_span.py."""
from __future__ import annotations

import unittest
from pathlib import Path

from scripts.check_lookback_span import lookback_blocks, span_message

ROOT = Path(__file__).resolve().parent.parent


class TestLookbackSpan(unittest.TestCase):
    def test_reads_block_count_from_the_lookup_source(self) -> None:
        source = (ROOT / "public" / "lookup" / "settlements.js").read_text(encoding="utf-8")
        self.assertEqual(lookback_blocks(source), 30 * 432000)

    def test_warns_only_beyond_one_hour(self) -> None:
        month = 30 * 86400
        for span in (month, month + 3600, month - 3600):
            self.assertNotIn("::warning::", span_message(span))
        for span in (month + 3601, month - 3601):
            self.assertIn("::warning::", span_message(span))
