"""The closed-month backfill: resumable, published only when complete, never blocks the daily data."""
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from scripts import backfill_month as bf
from src import monthly, netpolicy
from src.indexer import RpcClient
from src.netpolicy import RpcRefused

ROOT = Path(__file__).resolve().parent.parent


class BackfillTest(unittest.TestCase):
    def setUp(self):
        netpolicy.reset()
        self.addCleanup(netpolicy.reset)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.sent = []

    def provider(self, client, payload, timeout=None, deadline=None):
        items = payload if isinstance(payload, list) else [payload]
        self.sent += items
        out = [{"id": i["id"], "result": {"number": "0x10", "timestamp": "0x20", "p": i["params"]}} for i in items]
        return out if isinstance(payload, list) else out[0]

    def run_backfill(self, sample, budget=60):
        history = self.dir / "history.json"
        with mock.patch.object(RpcClient, "call", lambda *a, **k: self.provider(*a, **k)), \
                mock.patch.object(bf, "missing_month", return_value=(2026, 12)), \
                mock.patch.object(bf.monthly, "sample_historical_month", sample):
            code = bf.main(["--budget-seconds", str(budget), "--history-file", str(history),
                            "--cache-dir", str(self.dir)])
        return code, history

    def test_saved_replies_are_not_asked_again_and_batches_are_small(self):
        sizes = []
        real = self.provider

        def provider(client, payload, **kwargs):
            sizes.append(len(payload) if isinstance(payload, list) else 1)
            return real(client, payload, **kwargs)

        calls = [("eth_getTransactionByHash", [str(n)]) for n in range(25)]
        with mock.patch.object(RpcClient, "call", provider):
            first = bf.SavedRpcClient(self.dir / "c.jsonl", 60).batch(calls, chunk_size=50, workers=1)
            again = bf.SavedRpcClient(self.dir / "c.jsonl", 60).batch(calls, chunk_size=50, workers=1)
        self.assertEqual(first, again)
        self.assertEqual(sum(sizes), 25)
        self.assertLessEqual(max(sizes), bf.MAX_BATCH)

    def test_unfinished_or_refused_month_publishes_nothing_and_keeps_progress(self):
        def refused(rpc, *args, **kwargs):
            rpc.single("eth_getLogs", [{"n": 1}])
            raise RpcRefused("HTTP 429")

        def over_budget(rpc, *args, **kwargs):
            rpc.stop_at = 0
            rpc.single("eth_getLogs", [{"n": 2}])

        for sample, code in ((refused, 1), (over_budget, 0)):
            got, history = self.run_backfill(sample)
            self.assertEqual(got, code)
            self.assertFalse(history.exists())
        self.assertTrue((self.dir / "monthly_rpc_2026-12.jsonl").read_text(encoding="utf-8"))
        self.assertEqual([i["method"] for i in self.sent], ["eth_getBlockByNumber", "eth_getLogs"])

    def test_complete_month_is_written_and_cache_removed(self):
        code, history = self.run_backfill(lambda *a, **k: {"month": "2026-12", "total_payments": 1})
        self.assertEqual(code, 0)
        self.assertIn("2026-12", json.loads(history.read_text(encoding="utf-8"))["months"])
        self.assertFalse((self.dir / "monthly_rpc_2026-12.jsonl").exists())

    def test_real_sampling_path_resumes_and_keeps_ranges_small(self):
        """A made-up chain (0.2 s blocks, no settlements); stops after 40 calls, then finishes."""
        head = 90_000_000
        head_ts = int(datetime(2027, 1, 1, 22, tzinfo=timezone.utc).timestamp())
        spans, asked, limit = [], [], [40]

        def provider(client, payload, **kwargs):
            out = []
            for i in payload if isinstance(payload, list) else [payload]:
                if len(asked) >= limit[0]:
                    raise bf.BudgetSpent("stop")
                asked.append(json.dumps([i["method"], i["params"]]))
                if i["method"] == "eth_getLogs":
                    f = i["params"][0]
                    spans.append(int(f["toBlock"], 16) - int(f["fromBlock"], 16) + 1)
                    result = []
                else:
                    tag = i["params"][0]
                    n = head if tag == "latest" else int(tag, 16)
                    result = {"number": hex(n), "timestamp": hex(head_ts - (head - n) // 5)}
                out.append({"id": i["id"], "result": result})
            return out if isinstance(payload, list) else out[0]

        def run():
            with mock.patch.object(RpcClient, "call", provider), \
                    mock.patch.object(bf, "missing_month", return_value=(2026, 12)):
                return bf.main(["--history-file", str(self.dir / "h.json"), "--cache-dir", str(self.dir)])

        self.assertEqual(run(), 0)
        self.assertFalse((self.dir / "h.json").exists())
        limit[0] = 10**6
        self.assertEqual(run(), 0)
        month = json.loads((self.dir / "h.json").read_text(encoding="utf-8"))["months"]["2026-12"]
        self.assertFalse(month["is_partial"])
        self.assertEqual(len(asked), len(set(asked)))
        self.assertLessEqual(max(spans), 1_000)

    def test_only_december_is_missing_on_1_january(self):
        months = monthly.load_monthly_history(ROOT / "data" / "monthly_history.json")
        now = datetime(2027, 1, 1, 22, tzinfo=timezone.utc)
        self.assertEqual(bf.missing_month(months, now), (2026, 12))

    def test_daily_build_sends_nothing_for_closed_months_and_hides_an_unfinished_one(self):
        history = self.dir / "history.json"
        history.write_bytes((ROOT / "data" / "monthly_history.json").read_bytes())
        january = int(datetime(2027, 1, 1, 22, tzinfo=timezone.utc).timestamp())
        rpc = mock.Mock()
        with mock.patch.object(monthly, "sample_historical_month") as sample:
            months = monthly.update_monthly_history(
                rpc, {}, 80_000_000, january, [], {}, [], block_time_index=mock.Mock(
                    find_block_at_timestamp=mock.Mock(return_value=79_000_000)),
                history_path=history, allow_backfill=False)
        sample.assert_not_called()
        self.assertEqual(rpc.mock_calls, [])
        self.assertEqual([m["month"] for m in months if m["month"] >= "2026-11"], ["2026-11", "2027-01"])

    def test_backfill_runs_after_the_publish_and_cannot_fail_the_job(self):
        wf = (ROOT / ".github/workflows/daily-refresh.yml").read_text(encoding="utf-8")
        step = wf[wf.index("- name: Backfill the last closed month"):]
        self.assertLess(wf.index("- name: Deploy data commit"), wf.index("- name: Backfill the last closed month"))
        self.assertIn("continue-on-error: true", step.split("run:")[0])
        indexer = (ROOT / "src/indexer.py").read_text(encoding="utf-8")
        self.assertIn("allow_backfill=False", indexer)


if __name__ == "__main__":
    unittest.main()
