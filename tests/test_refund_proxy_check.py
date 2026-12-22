import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "refund_proxy_check", Path(__file__).resolve().parents[1] / "scripts" / "refund_proxy_check.py"
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

META = {"window_start_block": 0, "latest_block": mod.CHUNK_BLOCKS * 2}


def fake(logs):
    calls = []

    def get_range(rpc, addrs, lo, hi, deadline, topics):
        calls.append((addrs, lo, hi, topics))
        return logs if lo == 0 else []

    return get_range, calls


class RefundProxyCheckTest(unittest.TestCase):
    def test_reads_every_block_for_transfers_into_the_proxy(self):
        get_range, calls = fake([])
        r = mod.find_proxy_payments(None, 0, mod.CHUNK_BLOCKS * 2, 0, workers=1, get_range=get_range)
        self.assertEqual((r["hit"], r["payments"]), (False, 0))
        self.assertEqual([(lo, hi) for _, lo, hi, _ in calls],
                         [(0, 49998), (49999, 99997), (99998, 99998)])
        self.assertEqual(calls[0][0], [mod.USDC_BASE])
        self.assertEqual(calls[0][3][2], "0x000000000000000000000000" + mod.REFUND_PROXY[2:])
        self.assertNotIn("::warning", mod.report_line(r))

    def test_hit_is_flagged(self):
        get_range, _ = fake([{"transactionHash": "0xAA"}, {"transactionHash": "0xaa"}, {"transactionHash": "0xbb"}])
        r = mod.find_proxy_payments(None, 0, 10, 0, workers=1, get_range=get_range)
        self.assertEqual((r["hit"], r["payments"], r["txs"]), (True, 3, 2))
        line = mod.report_line(r)
        self.assertTrue(line.startswith("::warning title=REFUND PROXY HIT::3 USDC payments (2 txs)"))
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get("GITHUB_STEP_SUMMARY")
            os.environ["GITHUB_STEP_SUMMARY"] = path = os.path.join(tmp, "s.md")
            try:
                mod.publish(r)
                self.assertTrue(Path(path).read_text(encoding="utf-8").startswith("**REFUND PROXY HIT** 3 USDC"))
            finally:
                os.environ.pop("GITHUB_STEP_SUMMARY")
                if old is not None:
                    os.environ["GITHUB_STEP_SUMMARY"] = old

    def test_unread_window_is_not_reported_as_zero(self):
        class Down:
            def call(self, *a, **k):
                raise RuntimeError("archive limit")

        r = mod.check_window(Down(), META, deadline=float("inf"))
        self.assertIsNone(r["hit"])
        self.assertIn("REFUND PROXY CHECK FAILED", mod.report_line(r))


if __name__ == "__main__":
    unittest.main()
