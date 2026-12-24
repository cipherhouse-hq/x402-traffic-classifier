"""Refused requests are sent once and stop the run; only a timeout or dropped connection is retried."""
import http.client
import io
import json
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from src import netpolicy, sellers
from src.indexer import RpcClient
from src.netpolicy import RpcError, RpcRefused

OK = json.dumps({"jsonrpc": "2.0", "id": 1, "result": "0x1"}).encode()


def reply(status=200, body=OK):
    return mock.Mock(status=status, read=mock.Mock(return_value=body))


class Conn:
    """Stands in for every HTTP connection; no test here opens a socket."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.sent = 0

    def request(self, *args, **kwargs):
        self.sent += 1

    def getresponse(self):
        answer = self.answers.pop(0)
        if isinstance(answer, BaseException):
            raise answer
        return answer


class NetPolicyTest(unittest.TestCase):
    def setUp(self):
        netpolicy.reset()
        self.addCleanup(netpolicy.reset)
        patcher = mock.patch.object(netpolicy, "REQUEST_INTERVAL_SECONDS", 0.0)
        patcher.start()
        self.addCleanup(patcher.stop)

    def client(self, *answers):
        rpc = RpcClient(["https://first.test", "https://second.test"])
        conn = Conn(*answers)
        self.urls = []
        rpc._get_conn = lambda url, timeout: (self.urls.append(url) or conn, "/")
        return rpc, conn

    def test_refusals_are_sent_once_and_close_the_host(self):
        refusals = {
            "429": reply(429, b"slow down"),
            "403": reply(403, b"Archive requests require a personal token"),
            "400 limit": reply(400, b"block range limit exceeded"),
            "rate error": reply(body=b'{"id":1,"error":{"code":-32005,"message":"rate limit"}}'),
            "batch item": reply(body=b'[{"id":0,"error":{"code":-32000,"message":"over capacity"}}]'),
            "challenge": reply(body=b"<html>captcha</html>"),
        }
        for name, answer in refusals.items():
            with self.subTest(name):
                netpolicy.reset()
                rpc, conn = self.client(answer)
                payload = [{"id": 0}] if name == "batch item" else {"id": 1}
                with mock.patch("builtins.print") as log, self.assertRaises(RpcRefused):
                    rpc.call(payload)
                self.assertIn("::error title=RPC REFUSED::first.test", log.call_args.args[0])
                with self.assertRaises(RpcRefused):
                    rpc.call(payload)
                self.assertEqual((conn.sent, set(self.urls)), (1, {"https://first.test"}))

    def test_batch_is_not_split_after_a_refusal(self):
        rpc, conn = self.client(reply(429))
        with self.assertRaises(RpcRefused):
            rpc.batch([("eth_getCode", [])] * 8, chunk_size=8, workers=1)
        self.assertEqual(conn.sent, 1)

    def test_missing_or_null_batch_reply_ends_the_run(self):
        bodies = {
            "missing": b'[{"id":0,"result":"0x"}]',
            "null": b'[{"id":0,"result":"0x"},{"id":1,"result":null}]',
        }
        for name, body in bodies.items():
            with self.subTest(name):
                netpolicy.reset()
                rpc, conn = self.client(reply(body=body))
                with mock.patch("builtins.print"), self.assertRaisesRegex(RpcError, "missing or null"):
                    rpc.batch([("eth_getCode", [])] * 2, chunk_size=2, workers=1)
                self.assertEqual(conn.sent, 1)

    def test_timeout_or_drop_is_retried_once_on_the_same_url(self):
        for first in (TimeoutError("t"), http.client.RemoteDisconnected("d"), reply(504, b"")):
            with self.subTest(repr(first)):
                netpolicy.reset()
                rpc, conn = self.client(first, reply())
                self.assertEqual(rpc.single("eth_blockNumber", []), "0x1")
                self.assertEqual((conn.sent, set(self.urls)), (2, {"https://first.test"}))

    def test_second_drop_and_server_error_end_the_run(self):
        for answers, sent in (((ConnectionResetError(), TimeoutError()), 2), ((reply(500, b"oops"),), 1),
                              ((OSError("no route"),), 1)):
            netpolicy.reset()
            rpc, conn = self.client(*answers)
            with self.assertRaises(RpcError):
                rpc.call({"id": 1})
            self.assertEqual(conn.sent, sent)

    def test_requests_are_paced_per_host_and_by_batch_size(self):
        now = [100.0]
        waits = []

        def sleep(sec):
            waits.append(round(sec, 3))
            now[0] += sec

        with mock.patch.object(netpolicy, "REQUEST_INTERVAL_SECONDS", 0.5), \
                mock.patch.object(netpolicy.time, "monotonic", lambda: now[0]), \
                mock.patch.object(netpolicy.time, "sleep", sleep):
            netpolicy.pace("h", calls=80)
            netpolicy.pace("h")
            netpolicy.pace("h")
        self.assertEqual(waits, [2.0, 0.5])

    def test_refused_seller_directory_raises_after_one_request(self):
        err = urllib.error.HTTPError("https://x.test", 429, "no", {}, io.BytesIO())
        with mock.patch.object(sellers.urllib.request, "urlopen", side_effect=err) as opened:
            with self.assertRaises(RpcRefused):
                sellers.fetch_cdp_seller_directory(["0x" + "1" * 40])
        self.assertEqual(opened.call_count, 1)

    def test_refused_indexer_run_leaves_published_data_alone(self):
        from src import indexer

        with tempfile.TemporaryDirectory() as td, \
                mock.patch.object(indexer.RpcClient, "_get_conn", lambda self, url, t: (Conn(reply(429)), "/")):
            with self.assertRaises(RpcRefused):
                indexer.run_index(out_dir=Path(td), cache_file=Path(td) / "window_cache.json")
            self.assertEqual(list(Path(td).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
