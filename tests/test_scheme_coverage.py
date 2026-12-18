import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "scheme_coverage", Path(__file__).resolve().parents[1] / "scripts" / "scheme_coverage.py"
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

META = {
    "start_date": "2026-11-18", "end_date": "2026-12-17", "window_start_block": 58848125,
    "latest_block": 71800975, "total_blocks_scanned": 150060, "window_total_blocks": 12952851,
    "generated_at": "2026-12-18T00:18:36+00:00",
}
TOTALS = {"total_payments": 90760}


class SchemeCoverageTest(unittest.TestCase):
    def test_eip3009_estimate_uses_block_coverage(self):
        self.assertAlmostEqual(mod.eip3009_estimate(100, 10, 1000), 10000)
        # Item-782 inputs: 90,760 sampled / 1.16% coverage ~ 7.83M.
        est = mod.eip3009_estimate(90760, 150060, 12952851)
        self.assertAlmostEqual(est, 7_834_205, delta=1)

    def test_eip3009_estimate_rejects_bad_inputs(self):
        for args in [(1, 0, 10), (1, 10, 0), (-1, 1, 10), (1, 11, 10)]:
            with self.assertRaises(ValueError):
                mod.eip3009_estimate(*args)

    def test_share_matches_item_782(self):
        est = mod.eip3009_estimate(90760, 150060, 12952851)
        s = mod.compute_share(60419, 82697, est)
        self.assertAlmostEqual(s["uncounted_vs_eip3009"], 143116 / est)
        self.assertAlmostEqual(s["uncounted_vs_eip3009"], 0.01827, places=4)
        self.assertAlmostEqual(s["exact_permit2"] + s["upto_permit2"], s["uncounted_vs_eip3009"])
        self.assertAlmostEqual(s["uncounted_of_all"], 143116 / (143116 + est))
        with self.assertRaises(ValueError):
            mod.compute_share(1, 1, 0)

    def test_warning_threshold_is_strictly_above_two_percent(self):
        self.assertFalse(mod.should_warn(0.0183))
        self.assertFalse(mod.should_warn(0.02))
        self.assertTrue(mod.should_warn(0.0201))

    def test_warning_line_only_above_threshold(self):
        below = mod.build_result(META, TOTALS, {"exact_permit2": 60419, "upto_permit2": 82697}, {})
        self.assertIsNone(mod.warning_line(below))
        self.assertIn("1.83%", mod.summary_line(below))
        above = mod.build_result(META, TOTALS, {"exact_permit2": 100000, "upto_permit2": 82697}, {})
        line = mod.warning_line(above)
        self.assertTrue(line.startswith("::warning "))
        self.assertIn("2.33%", line)
        self.assertIn("100,000", line)

    def test_result_shape(self):
        r = mod.build_result(META, TOTALS, {"exact_permit2": 3, "upto_permit2": 4}, {"seconds": 1})
        self.assertTrue(r["internal"])
        self.assertEqual(r["window"]["start_block"], 58848125)
        self.assertEqual(r["window"]["end_block"], 71800975)
        self.assertEqual(r["counts"]["uncounted_txs"], 7)
        self.assertEqual(r["counts"]["eip3009_sampled_settlements"], 90760)
        self.assertIn("extrapolation", r["method"])

    def test_fetch_counts_distinct_txs_per_proxy(self):
        ex, up = mod.PROXIES["exact_permit2"], mod.PROXIES["upto_permit2"]
        calls = []

        def fake_range(rpc, addrs, lo, hi, deadline):
            calls.append((lo, hi))
            if lo != 0:
                return []
            return [
                {"address": ex.upper().replace("0X", "0x"), "transactionHash": "0xAA"},
                {"address": ex, "transactionHash": "0xaa"},  # second log, same tx
                {"address": up, "transactionHash": "0xbb"},
                {"address": up, "transactionHash": "0xcc"},
                {"address": "0x0000000000000000000000000000000000000001", "transactionHash": "0xdd"},
            ]

        counts = mod.fetch_proxy_tx_counts(None, 0, mod.CHUNK_BLOCKS * 2, deadline=0, workers=1,
                                           get_range=fake_range)
        self.assertEqual(counts, {"exact_permit2": 1, "upto_permit2": 2})
        self.assertEqual(calls[0], (0, mod.CHUNK_BLOCKS - 1))
        self.assertEqual(calls[-1], (mod.CHUNK_BLOCKS * 2, mod.CHUNK_BLOCKS * 2))
        self.assertEqual(len(calls), 3)


if __name__ == "__main__":
    unittest.main()
