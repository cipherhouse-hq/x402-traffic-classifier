"""Fan-out faucet filter: funded payers outside the current sample are unknown, not unrelated."""
import json
import tempfile
import unittest
from pathlib import Path

from src.funding import MAX_UNRELATED_FUNDER_FANOUT, resolve_operator_test_links, unrelated_funded_payers

SELLER = "0x" + "a" * 40
OTHER_SELLER = "0x" + "b" * 40
WALLET = "0x" + "3d" * 20  # seller-funded intermediary, the 0x3dd6... shape
FACILITATOR = "0x" + "f" * 40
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


def run_trace(settlements, funded_by_wallet, seller_recipients):
    """Run the real trace on a fully cached fixture, so no RPC is needed."""
    payers = {s["payer"] for s in settlements}
    rng = [[LO, HI]]
    cache = {
        "version": 1,
        "payer_incoming": {p: {"ranges": rng, "funders": [WALLET] if p in funded_by_wallet else []}
                           for p in payers | set(funded_by_wallet)},
        "pay_to_outgoing": {SELLER: {"ranges": rng, "recipients": sorted(seller_recipients)},
                            OTHER_SELLER: {"ranges": rng, "recipients": []}},
        "funder_to_payto": {f"{WALLET}:{pt}": {"ranges": rng, "funded": False} for pt in (SELLER, OTHER_SELLER)},
        "nonces": {a: 0 for a in payers | set(funded_by_wallet) | {SELLER, OTHER_SELLER, WALLET}},
    }
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "funder_cache.json"
        path.write_text(json.dumps(cache))
        res = resolve_operator_test_links(NoRpc(), settlements, {FACILITATOR: "F"}, LO, HI,
                                          cache_path=path, max_seconds=60, retry_backoff=())
    return res


class UnrelatedFundedPayersTests(unittest.TestCase):
    def test_payers_outside_sample_are_ignored(self):
        funded = {"p1", "p2", "gone1", "gone2"}
        self.assertEqual(unrelated_funded_payers(funded, {"p1", "p2"}, {"p1", "p2", "x"}), set())

    def test_sampled_payers_of_other_sellers_count(self):
        funded = {"p1", "q1", "q2"}
        self.assertEqual(unrelated_funded_payers(funded, {"p1"}, {"p1", "q1", "q2"}), {"q1", "q2"})


class FanoutScopeTraceTests(unittest.TestCase):
    def test_seller_funded_wallet_with_rolled_out_payers_stays_operator_test(self):
        # Seller -> WALLET -> 30 sampled payers of SELLER only, plus 29 funded payers no longer in the sample.
        in_sample = [addr("1", i) for i in range(30)]
        rolled_out = [addr("2", i) for i in range(MAX_UNRELATED_FUNDER_FANOUT + 9)]
        sts = [settlement(p, SELLER, i) for i, p in enumerate(in_sample)]
        res = run_trace(sts, set(in_sample) | set(rolled_out), seller_recipients={WALLET})
        self.assertFalse(res["partial"])
        self.assertEqual(len(res["matches"]), 30)
        m = res["matches"][in_sample[0]]
        self.assertEqual((m.rule, m.pay_to, m.funder), ("single_seller_first_hop", SELLER, WALLET))

    def test_real_faucet_with_sampled_unrelated_payers_is_excluded(self):
        # WALLET funds 5 payers of SELLER and 25 sampled payers of an unrelated seller: a faucet.
        mine = [addr("1", i) for i in range(5)]
        others = [addr("3", i) for i in range(MAX_UNRELATED_FUNDER_FANOUT + 5)]
        sts = [settlement(p, SELLER, i) for i, p in enumerate(mine)]
        sts += [settlement(p, OTHER_SELLER, 100 + i) for i, p in enumerate(others)]
        res = run_trace(sts, set(mine) | set(others), seller_recipients={WALLET})
        self.assertFalse(res["partial"])
        self.assertEqual(res["matches"], {})


if __name__ == "__main__":
    unittest.main()
