"""Exchange / custodial funders: fresh fan-out distributors never count; established ones do; same-scope counts."""
import json
import tempfile
import unittest
from pathlib import Path

from src.funding import (HIGH_NONCE_FUNDER_CUTOFF, MAX_PAYTO_OUTGOING_RECIPIENTS, MAX_UNRELATED_FUNDER_FANOUT,
                         MIN_ESTABLISHED_FUNDER_NONCE,
                         report_exchange_candidates, resolve_operator_test_links, wide_fanout_funders)
from src.seller_reports import source_type

SELLER = "0x" + "a" * 40
OTHERS = ["0x" + c * 40 for c in "bcdef"]
DIST = "0x" + "47" * 20  # a fleet's own distributor: nonce 0, one upstream
HOT = "0x" + "e1" * 20   # exchange hot wallet
LO, HI = 1_000, 2_000


def addr(prefix: str, i: int) -> str:
    return "0x" + prefix + f"{i:0{40 - len(prefix)}x}"


class NoRpc:
    supports_request_options = True

    def __getattr__(self, name):
        def fail(*a, **k):
            raise AssertionError(f"unexpected RPC call {name}")
        return fail


def settlement(payer, pay_to, i):
    return {"tx_hash": f"0x{i:064x}", "payer": payer, "pay_to": pay_to, "timestamp": 1_790_000_000 + i,
            "block_number": LO + 1, "amount_usdc": 0.01, "facilitator": "x"}


def run_trace(settlements, funder_of, nonces):
    payers = {s["payer"] for s in settlements}
    sellers = {s["pay_to"] for s in settlements}
    rng = [[LO, HI]]
    funders = set(funder_of.values())
    cache = {
        "version": 1,
        "payer_incoming": {p: {"ranges": rng, "funders": [funder_of[p]] if p in funder_of else []} for p in payers},
        "pay_to_outgoing": {s: {"ranges": rng, "recipients": []} for s in sellers},
        "funder_to_payto": {f"{f}:{s}": {"ranges": rng, "funded": False} for f in funders for s in sellers},
        "nonces": {**{a: 0 for a in payers | sellers}, **nonces},
    }
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "funder_cache.json"
        path.write_text(json.dumps(cache))
        return resolve_operator_test_links(NoRpc(), settlements, {"0x" + "f" * 40: "F"}, LO, HI,
                                           cache_path=path, max_seconds=60, retry_backoff=())


class CandidateRuleTests(unittest.TestCase):
    def test_fresh_distributor_with_many_payers_is_not_exchange(self):
        # The r/x402 sample case: nonce 0, 36 funded payers, all paying one seller, no linked seller.
        payers = {addr("1", i) for i in range(36)}
        c = report_exchange_candidates({DIST: 0}, {DIST: payers}, {}, {}, {SELLER: payers})
        self.assertEqual(c, set())
        self.assertEqual(source_type(SELLER, [DIST], exchanges=c), "other")

    def test_high_nonce_wide_fanout_is_exchange(self):
        payers = {addr("2", i) for i in range(MAX_UNRELATED_FUNDER_FANOUT + 5)}
        seller_payers = {s: {p for i, p in enumerate(sorted(payers)) if i % 5 == k} for k, s in enumerate(OTHERS)}
        c = report_exchange_candidates({HOT: HIGH_NONCE_FUNDER_CUTOFF}, {HOT: payers}, {}, {}, seller_payers)
        self.assertEqual(c, {HOT})
        self.assertEqual(source_type(OTHERS[0], [HOT], exchanges=c), "exchange")

    def test_established_wide_fanout_funder_stays_custodial(self):
        # The 0x3dd6 shape: nonce 25,092, far more than 20 unrelated sampled payers.
        payers = {addr("3", i) for i in range(40)}
        sp = {s: {p for i, p in enumerate(sorted(payers)) if i % 5 == k} for k, s in enumerate(OTHERS)}
        self.assertEqual(report_exchange_candidates({HOT: 25_092}, {HOT: payers}, {}, {}, sp), {HOT})

    def test_fresh_distributor_never_counts_on_fanout(self):
        many = {addr("3", i) for i in range(MAX_UNRELATED_FUNDER_FANOUT + 30)}
        sp = {SELLER: many}
        for n in range(MIN_ESTABLISHED_FUNDER_NONCE):
            self.assertEqual(report_exchange_candidates({DIST: n}, {DIST: many}, {}, {}, sp), set(), n)
        wide_out = {DIST: set(range(MAX_PAYTO_OUTGOING_RECIPIENTS + 1))}
        self.assertEqual(report_exchange_candidates({DIST: 1}, {DIST: {addr("4", 0)}}, wide_out, {}, sp), set())
        self.assertEqual(report_exchange_candidates({DIST: MIN_ESTABLISHED_FUNDER_NONCE}, {DIST: many}, {}, {}, sp), {DIST})

    def test_high_nonce_alone_still_counts_and_few_payers_do_not(self):
        few = {addr("4", i) for i in range(3)}
        sp = {SELLER: few}
        self.assertEqual(report_exchange_candidates({HOT: HIGH_NONCE_FUNDER_CUTOFF}, {HOT: few}, {}, {}, sp), {HOT})
        self.assertEqual(report_exchange_candidates({HOT: 25_092}, {HOT: few}, {}, {}, sp), set())

    def test_payers_outside_the_sample_do_not_count(self):
        # 12/14 scope lesson: the fan-out count and the related set come from the same sample.
        in_sample = {addr("5", i) for i in range(10)}
        rolled_out = {addr("6", i) for i in range(40)}
        sp = {SELLER: in_sample}
        self.assertEqual(report_exchange_candidates({HOT: 25_092}, {HOT: in_sample | rolled_out}, {}, {}, sp), set())
        self.assertEqual(wide_fanout_funders({HOT: in_sample | rolled_out}, in_sample), set())

    def test_seller_funded_established_funder_still_counts(self):
        # 0x3dd6 shape: a seller funds it, it funds the seller's payers; still a custodial funder.
        payers = {addr("7", i) for i in range(MAX_UNRELATED_FUNDER_FANOUT + 5)}
        c = report_exchange_candidates({HOT: 25_092}, {HOT: payers}, {SELLER: {HOT}}, {}, {SELLER: payers})
        self.assertEqual(c, {HOT})


class TraceTests(unittest.TestCase):
    def test_trace_labels_hot_wallet_but_not_fleet_distributor(self):
        fleet = [addr("1", i) for i in range(36)]
        crowd = [addr("2", i) for i in range(30)]
        sts = [settlement(p, SELLER, i) for i, p in enumerate(fleet)]
        sts += [settlement(p, OTHERS[i % 4], 100 + i) for i, p in enumerate(crowd)]
        funder_of = {**{p: DIST for p in fleet}, **{p: HOT for p in crowd}}
        res = run_trace(sts, funder_of, {DIST: 0, HOT: 2_000_000})
        self.assertFalse(res["partial"])
        self.assertEqual(res["exchange_candidates"], {HOT})
        conf = res["funder_confounds"]
        self.assertNotIn(fleet[0], conf)
        self.assertEqual(conf[crowd[0]]["kind"], "custodial_or_router")

    def test_trace_looks_up_nonce_of_wide_fanout_funder(self):
        crowd = [addr("2", i) for i in range(30)]
        sts = [settlement(p, OTHERS[i % 4], i) for i, p in enumerate(crowd)]

        class NonceRpc(NoRpc):
            asked = []

            def batch(self, calls, **k):
                self.asked.extend(c[1][0] for c in calls)
                return [hex(2_000_000) for _ in calls]

        rpc = NonceRpc()
        rng = [[LO, HI]]
        sellers = set(OTHERS[:4])
        cache = {"version": 1,
                 "payer_incoming": {p: {"ranges": rng, "funders": [HOT]} for p in crowd},
                 "pay_to_outgoing": {s: {"ranges": rng, "recipients": []} for s in sellers},
                 "funder_to_payto": {f"{HOT}:{s}": {"ranges": rng, "funded": False} for s in sellers},
                 "nonces": {a: 0 for a in set(crowd) | sellers}}
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "funder_cache.json"
            path.write_text(json.dumps(cache))
            res = resolve_operator_test_links(rpc, sts, {}, LO, HI, cache_path=path, max_seconds=60, retry_backoff=())
        self.assertEqual(rpc.asked, [HOT])
        self.assertEqual(res["exchange_candidates"], {HOT})


if __name__ == "__main__":
    unittest.main()
