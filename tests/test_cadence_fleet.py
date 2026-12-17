"""Preview cadence + fleet rules (flag CADENCE_FLEET_RULE, default off)."""
from __future__ import annotations

import contextlib
import inspect
import io
import json
import random
import unittest
from collections import Counter
from pathlib import Path

from src import cadence_fleet as cf

ROOT = Path(__file__).resolve().parent.parent
SELLER = "0x8b29dabd6fbb5a09dacbc7978eaed66a8540721d"
CUSTODIAL = "0x3dd6f35c88f3ae22feccbde524caf9874aab1af7"
EXCHANGE = "0x05e3a758fdd29d28435019ac453297ea37b61b62"
T0 = 1_796_000_000


def hourly(n=120, jitter=40, amount=0.02, downtime=(), seed=1, start=T0):
    rng = random.Random(seed)
    out, t = [], start
    for i in range(n):
        out.append((t, amount))
        t += 3600 + rng.randint(-jitter, jitter) + (36_000 if i in downtime else 0)
    return out


def wallet(i):
    return "0x" + f"{i:040x}"


def row(addr, cls, payments=10):
    return {"address": addr, "class": cls, "confidence": 0.5, "payments": payments, "reasons": ["r"], "scores": {}}


class TestPairCadence(unittest.TestCase):
    def test_hourly_with_downtime_passes(self):
        st = cf.pair_cadence_stats(hourly(downtime=(10, 50, 90)))
        self.assertTrue(cf.passes_cadence(st), st)
        self.assertAlmostEqual(st["median_gap_sec"] / 3600, 1.0, places=1)

    def test_sample_window_gaps_fail(self):
        # What the 1% sample shows for an hourly payer: one payment per window, 12/15/96 h apart.
        gaps = [12 * 3600, 15 * 3600, 96 * 3600, 12 * 3600, 15 * 3600, 12 * 3600]
        ev, t = [], T0
        for g in gaps:
            ev.append((t, 0.02))
            t += g
        self.assertFalse(cf.passes_cadence(cf.pair_cadence_stats(ev)))

    def test_burst_fails(self):
        self.assertFalse(cf.passes_cadence(cf.pair_cadence_stats([(T0 + 5 * i, 0.02) for i in range(200)])))

    def test_varied_amount_fails(self):
        ev = [(t, 0.02 if i % 3 else 0.05) for i, (t, _) in enumerate(hourly())]
        self.assertFalse(cf.passes_cadence(cf.pair_cadence_stats(ev)))

    def test_short_span_fails(self):
        self.assertFalse(cf.passes_cadence(cf.pair_cadence_stats(hourly(n=60))))  # 2.5 days

    def test_irregular_fails(self):
        rng = random.Random(3)
        ev, t = [], T0
        for _ in range(150):
            ev.append((t, 0.02))
            t += rng.randint(600, 14_400)
        self.assertFalse(cf.passes_cadence(cf.pair_cadence_stats(ev)))


class TestFleet(unittest.TestCase):
    def _stats(self, n):
        return {(wallet(i), SELLER): cf.pair_cadence_stats(hourly(seed=i, start=T0 + 97 * i)) for i in range(n)}

    def test_custodial_funder_defines_fleet(self):
        stats = self._stats(25)
        funders = cf.eligible_fleet_funders({wallet(i): {CUSTODIAL} for i in range(25)}, {CUSTODIAL: "custodial_or_router"})
        fleets = cf.detect_fleets(stats, funders)
        self.assertEqual(len(fleets), 25)
        info = fleets[wallet(0)]
        self.assertEqual((info["funder"], info["seller"], info["amount_usdc"], info["wallets"]), (CUSTODIAL, SELLER, 0.02, 25))

    def test_below_min_wallets_no_fleet(self):
        stats = self._stats(cf.FLEET_MIN_WALLETS - 1)
        funders = {wallet(i): {CUSTODIAL} for i in range(cf.FLEET_MIN_WALLETS - 1)}
        self.assertEqual(cf.detect_fleets(stats, funders), {})

    def test_exchange_and_facilitator_funders_never_define_fleet(self):
        pf = {wallet(i): {EXCHANGE} for i in range(25)}
        self.assertEqual(cf.eligible_fleet_funders(pf, {EXCHANGE: "exchange"}), {})
        self.assertEqual(cf.eligible_fleet_funders(pf, {}, blocked={EXCHANGE}), {})

    def test_different_schedule_not_in_fleet(self):
        stats = self._stats(25)
        two_hourly = [(T0 + 7200 * i, 0.02) for i in range(60)]
        self.assertTrue(cf.passes_cadence(cf.pair_cadence_stats(two_hourly)))
        stats[(wallet(99), SELLER)] = cf.pair_cadence_stats(two_hourly)
        funders = {wallet(i): {CUSTODIAL} for i in list(range(25)) + [99]}
        fleets = cf.detect_fleets(stats, funders)
        self.assertNotIn(wallet(99), fleets)

    def test_overlay_moves_agent_only(self):
        stats = self._stats(25)
        funders = {wallet(i): {CUSTODIAL} for i in range(25)}
        fleets = cf.detect_fleets(stats, funders)
        rows = [row(wallet(0), "agent"), row(wallet(1), "human"), row(wallet(2), "script"),
                row(wallet(3), "operator_test"), row(wallet(4), "insufficient_data", 2)]
        out = {r["address"]: r for r in cf.apply_overlay(rows, stats, fleets, enabled=True)}
        self.assertEqual(out[wallet(0)]["class"], "script")
        self.assertEqual(out[wallet(1)]["class"], "script")
        self.assertEqual(out[wallet(2)]["class"], "script")
        self.assertEqual(out[wallet(3)]["class"], "operator_test")
        self.assertEqual(out[wallet(4)]["class"], "insufficient_data")
        self.assertEqual(out[wallet(0)]["cadence_fleet"]["class_before"], "agent")
        self.assertTrue(out[wallet(0)]["reasons"][0].startswith("Same-funder fleet"))

    def test_overlay_keeps_every_prior_reason(self):
        stats = self._stats(25)
        fleets = cf.detect_fleets(stats, {wallet(i): {CUSTODIAL} for i in range(25)})
        r = row(wallet(0), "agent")
        r["reasons"] = [f"signal {i}" for i in range(7)] + ["Dependent-call proxy: x"]
        out = cf.apply_overlay([r], stats, fleets, enabled=True)[0]
        self.assertEqual(out["reasons"][1:], r["reasons"])

    def test_cadence_without_fleet_never_moves(self):
        # All four conditions are required together: a fixed schedule alone (no shared-funder fleet)
        # is annotated only, even when that pair is all of the payer's sampled payments.
        a = wallet(7)
        stats = {(a, SELLER): cf.pair_cadence_stats(hourly())}
        out = cf.apply_overlay([row(a, "agent", payments=10)], stats, {}, enabled=True)[0]
        self.assertEqual(out["class"], "agent")
        self.assertIn("cadence_fleet", out)
        self.assertIsNone(out["cadence_fleet"]["fleet"])
        self.assertFalse(hasattr(cf, "CADENCE_DOMINANT_PAIR_SHARE"))

    def test_fleet_min_wallets_read_at_call_time(self):
        stats = self._stats(25)
        funders = {wallet(i): {CUSTODIAL} for i in range(25)}
        old = cf.FLEET_MIN_WALLETS
        try:
            cf.FLEET_MIN_WALLETS = 30
            self.assertEqual(cf.detect_fleets(stats, funders), {})
        finally:
            cf.FLEET_MIN_WALLETS = old

    def test_overlay_does_not_mutate_input(self):
        rows = [row(wallet(0), "agent")]
        before = json.dumps(rows, sort_keys=True)
        cf.apply_overlay(rows, self._stats(25), cf.detect_fleets(self._stats(25), {wallet(i): {CUSTODIAL} for i in range(25)}), enabled=True)
        self.assertEqual(json.dumps(rows, sort_keys=True), before)


class TestFlagOffGuard(unittest.TestCase):
    """The live output must not change unless CADENCE_FLEET_RULE is enabled."""

    def test_flag_default_off(self):
        self.assertFalse(cf.flag_enabled({}))
        self.assertFalse(cf.flag_enabled({cf.FLAG_ENV: "0"}))
        self.assertTrue(cf.flag_enabled({cf.FLAG_ENV: "1"}))

    def test_flag_off_output_identical_to_current_payers_json(self):
        path = ROOT / "public" / "data" / "payers.json"
        raw = path.read_text(encoding="utf-8")
        payers = json.loads(raw)["payers"]
        # Real-looking inputs that WOULD move payers if the flag were on.
        agents = [p["address"] for p in payers if p["class"] == "agent"][:30]
        stats = {(a, SELLER): cf.pair_cadence_stats(hourly(seed=i)) for i, a in enumerate(agents)}
        fleets = cf.detect_fleets(stats, {a: {CUSTODIAL} for a in agents})
        out = cf.apply_overlay(payers, stats, fleets, enabled=False)
        self.assertEqual(json.dumps(out, sort_keys=True), json.dumps(payers, sort_keys=True))
        if len(agents) >= cf.FLEET_MIN_WALLETS:
            on = cf.apply_overlay(payers, stats, fleets, enabled=True)
            self.assertNotEqual(json.dumps(on, sort_keys=True), json.dumps(payers, sort_keys=True))

    def test_indexer_hook_is_gated_and_ci_enables_it_only_on_the_indexer_step(self):
        from src import indexer

        src = inspect.getsource(indexer.run_index)
        hook = src.index("cadence_fleet.run_preview(")
        gate = src.rfind("if fleet_rule_on:", 0, hook)
        self.assertIn("fleet_rule_on = cadence_fleet.flag_enabled()", src)
        self.assertGreater(gate, 0)
        # Production turns the rule on for the indexer step only: not job-wide, so the unit tests
        # (including the flag-off golden test) never see it; refresh.py never sets it itself.
        wf = (ROOT / ".github" / "workflows" / "daily-refresh.yml").read_text(encoding="utf-8")
        self.assertEqual(wf.count(cf.FLAG_ENV), 1)
        steps = wf.split("      - name: ")
        with_flag = [st.splitlines()[0] for st in steps if cf.FLAG_ENV in st]
        self.assertEqual(with_flag, ["Run x402 Base indexer and validate output"])
        self.assertIn(f'{cf.FLAG_ENV}: "1"', wf)
        self.assertNotIn(cf.FLAG_ENV, wf.split("steps:")[0])
        self.assertNotIn(cf.FLAG_ENV, (ROOT / "scripts" / "refresh.py").read_text(encoding="utf-8"))


class FakeRpc:
    """eth_getLogs over an in-memory list of (payer, seller, block, ts, amount) transfers."""

    def __init__(self, transfers, omit_ts_blocks=(), headers=None):
        self.transfers = transfers
        self.omit_ts_blocks = set(omit_ts_blocks)
        self.headers = headers or {}
        self.calls = 0
        self.header_calls = 0

    def single(self, method, params):
        self.calls += 1
        if method == "eth_getBlockByNumber":
            self.header_calls += 1
            ts = self.headers.get(int(params[0], 16))
            return {"number": params[0], "timestamp": hex(ts)} if ts is not None else None
        q = params[0]
        frm = {t[-40:] for t in (q["topics"][1] if isinstance(q["topics"][1], list) else [q["topics"][1]])}
        to = {t[-40:] for t in (q["topics"][2] if isinstance(q["topics"][2], list) else [q["topics"][2]])}
        lo, hi = int(q["fromBlock"], 16), int(q["toBlock"], 16)
        out = []
        for p, s, b, ts, a in self.transfers:
            if p[2:] in frm and s[2:] in to and lo <= b <= hi:
                lg = {"topics": ["0x0", "0x" + "0" * 24 + p[2:], "0x" + "0" * 24 + s[2:]], "blockNumber": hex(b),
                      "blockTimestamp": hex(ts), "data": hex(int(round(a * 1e6))), "transactionHash": "0x1", "logIndex": "0x0"}
                if b in self.omit_ts_blocks:
                    del lg["blockTimestamp"]
                out.append(lg)
        return out


class TestRunPreview(unittest.TestCase):
    def test_pipeline_glue_end_to_end(self):
        latest = 2_000_000
        transfers, sett, rows = [], [], []
        for i in range(22):
            a = wallet(i)
            for k, (ts, amt) in enumerate(hourly(seed=i, start=T0 + 50 * i)):
                transfers.append((a, SELLER, latest - 1_000_000 + k * 3600, ts, amt))
            sett += [{"payer": a, "pay_to": SELLER, "amount_usdc": 0.02, "timestamp": T0 + d * 43200} for d in range(3)]
            rows.append(row(a, "agent" if i % 2 else "script", payments=3))
        rpc = FakeRpc(transfers)
        out = cf.run_preview(rpc, rows, sett, {wallet(i): {CUSTODIAL} for i in range(22)},
                             {CUSTODIAL: "custodial_or_router"}, blocked_funders=set(), latest_block=latest, blocks_per_sec=5.0)
        self.assertGreater(rpc.calls, 0)
        self.assertEqual(Counter(r["class"] for r in out), Counter({"script": 22}))
        self.assertEqual(out[1]["cadence_fleet"]["fleet"]["wallets"], 22)

    def test_missing_block_timestamp_is_filled_or_counted(self):
        a = wallet(1)
        ev = hourly(n=30)
        transfers = [(a, SELLER, 1000 + k, ts, amt) for k, (ts, amt) in enumerate(ev)]
        omit = {1000, 1001, 1002}
        headers = {1000: ev[0][0], 1001: ev[1][0]}  # block 1002's header is unavailable
        rpc = FakeRpc(transfers, omit_ts_blocks=omit, headers=headers)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            hist = cf.fetch_pair_histories(rpc, {(a, SELLER)}, 0, 5000)
        self.assertEqual(len(hist[(a, SELLER)]), 29)
        self.assertIn((ev[0][0], 0.02), hist[(a, SELLER)])
        self.assertEqual(rpc.header_calls, 3)
        self.assertIn("3 pair logs had no blockTimestamp; 2 filled from block headers, 1 dropped", buf.getvalue())

    def test_small_sellers_share_one_query_and_unwanted_pairs_are_dropped(self):
        big = [wallet(i) for i in range(1, 23)]
        smalls = ["0x" + f"{0xA0 + k:040x}" for k in range(3)]
        lone = [wallet(100 + k) for k in range(3)]
        ev = hourly(n=10)
        transfers = [(a, SELLER, 1000 + j, ts, amt) for a in big for j, (ts, amt) in enumerate(ev)]
        transfers += [(lone[k], smalls[k], 2000 + j, ts, amt) for k in range(3) for j, (ts, amt) in enumerate(ev)]
        transfers += [(lone[0], smalls[1], 3000, ev[0][0], 1.0)]  # payer and seller both wanted, pair not
        pairs = {(a, SELLER) for a in big} | {(lone[k], smalls[k]) for k in range(3)}
        rpc = FakeRpc(transfers)
        hist = cf.fetch_pair_histories(rpc, pairs, 0, 9999, chunk_blocks=10_000)
        self.assertEqual(rpc.calls, 2)  # one query for SELLER (22 payers), one shared by the three small sellers
        self.assertEqual(set(hist), pairs)
        self.assertTrue(all(len(v) == 10 for v in hist.values()))
        self.assertNotIn((lone[0], smalls[1]), hist)


if __name__ == "__main__":
    unittest.main()
