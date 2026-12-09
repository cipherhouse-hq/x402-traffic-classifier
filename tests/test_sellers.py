import unittest

from src.sellers import aggregate_sellers, build_sellers_dataset


def _mk_settlement(pay_to, payer, amount, ts, facilitator="Coinbase CDP"):
    return {
        "pay_to": pay_to,
        "payer": payer,
        "amount_usdc": amount,
        "timestamp": ts,
        "facilitator": facilitator,
    }


class TestSellerAggregation(unittest.TestCase):
    def test_aggregates_shares_volume_timestamps_and_directory(self):
        seller_a = "0x1111111111111111111111111111111111111111"
        seller_b = "0x2222222222222222222222222222222222222222"
        seller_small = "0x3333333333333333333333333333333333333333"

        class_by_payer = {
            "0xp1": "human",
            "0xp2": "human",
            "0xp3": "agent",
            "0xp4": "script",
            "0xp5": "insufficient_data",
            "0xp6": "script",
        }

        settlements = [
            # seller_a: 5 distinct payers (2 human, 1 agent, 1 script, 1 insufficient)
            # 10 settlements: 2 human, 2 agent, 5 script, 1 insufficient
            _mk_settlement(seller_a, "0xp1", 1.5, 1733000000),
            _mk_settlement(seller_a, "0xp2", 2.0, 1733003600),
            _mk_settlement(seller_a, "0xp3", 0.5, 1733007200),
            _mk_settlement(seller_a, "0xp3", 0.5, 1733007300),
            _mk_settlement(seller_a, "0xp4", 0.01, 1733010000),
            _mk_settlement(seller_a, "0xp4", 0.01, 1733010060),
            _mk_settlement(seller_a, "0xp4", 0.01, 1733010120),
            _mk_settlement(seller_a, "0xp4", 0.01, 1733010180),
            _mk_settlement(seller_a, "0xp4", 0.01, 1733010240),
            _mk_settlement(seller_a, "0xp5", 0.25, 1733020000, facilitator="PayAI"),
            # seller_b: 5 distinct payers (0 human, 1 agent, 3 script, 1 insufficient) -> ties payers with seller_a, lower human share
            _mk_settlement(seller_b, "0xp3", 0.1, 1733001000),
            _mk_settlement(seller_b, "0xp4", 0.1, 1733002000),
            _mk_settlement(seller_b, "0xp6", 0.1, 1733003000),
            _mk_settlement(seller_b, "0xp5", 0.1, 1733004000),
            _mk_settlement(seller_b, "0xp7_unknown_cls", 0.1, 1733005000),
            # seller_small: only 2 distinct payers -> filtered out by min_payers=5
            _mk_settlement(seller_small, "0xp1", 5.0, 1733000100),
            _mk_settlement(seller_small, "0xp2", 5.0, 1733000200),
        ]

        directory = {
            seller_a: {
                "name": "Acme x402 API",
                "url": "https://acme.example.com",
                "source": "Coinbase CDP x402 Bazaar",
            },
            seller_b: {
                "name": "Bad Scheme Seller",
                "url": "javascript:alert(1)",
                "source": "Untrusted",
            },
        }

        res = aggregate_sellers(settlements, class_by_payer, directory=directory, min_payers=5, limit=25)
        self.assertEqual(res["summary"]["total_sellers_observed"], 3)
        self.assertEqual(res["summary"]["qualifying_sellers"], 2)
        self.assertEqual(res["summary"]["hidden_below_min_payers"], 1)
        self.assertEqual(len(res["sellers"]), 2)

        # Tie-break on human-like payer share puts seller_a (#1) ahead of seller_b (#2)
        first, second = res["sellers"]
        self.assertEqual(first["rank"], 1)
        self.assertEqual(first["pay_to"], seller_a)
        self.assertEqual(first["name"], "Acme x402 API")
        self.assertEqual(first["url"], "https://acme.example.com")
        self.assertEqual(first["distinct_payers"], 5)
        self.assertEqual(first["settlements"], 10)
        self.assertAlmostEqual(first["usdc_volume"], 4.8, places=4)
        self.assertEqual(
            first["payer_shares"],
            {"operator_test": 0.0, "human": 0.4, "agent": 0.2, "script": 0.2, "insufficient_data": 0.2},
        )
        self.assertEqual(
            first["settlement_shares"],
            {"operator_test": 0.0, "human": 0.2, "agent": 0.2, "script": 0.5, "insufficient_data": 0.1},
        )
        self.assertEqual(first["returning_payers"], 0)
        self.assertEqual(first["returning_payers_share"], 0.0)
        self.assertEqual(first["facilitators"], ["Coinbase CDP", "PayAI"])
        self.assertLess(first["first_seen"], first["last_seen"])

        # Non-https URL is stripped to None
        self.assertEqual(second["rank"], 2)
        self.assertEqual(second["pay_to"], seller_b)
        self.assertIsNone(second["url"])

    def test_top_limit_caps_at_25(self):
        settlements = []
        class_by_payer = {}
        for i in range(30):
            seller = f"0x{i + 1:040x}"
            for j in range(5 + (i % 4)):
                payer = f"0x{(i + 1) * 100 + j:040x}"
                class_by_payer[payer] = "human" if j == 0 else "script"
                settlements.append(_mk_settlement(seller, payer, 0.05, 1733000000 + j * 60))

        ds = build_sellers_dataset(
            settlements=settlements,
            class_by_payer=class_by_payer,
            meta_base={"generated_at": "2026-12-04T12:00:00+00:00", "window_days": 30},
            min_payers=5,
            limit=25,
        )
        self.assertEqual(ds["meta"]["qualifying_sellers"], 30)
        self.assertEqual(ds["meta"]["displayed_sellers"], 25)
        self.assertEqual(len(ds["sellers"]), 25)
        self.assertEqual(ds["sellers"][0]["rank"], 1)
        self.assertEqual(ds["sellers"][-1]["rank"], 25)
        # Sorted descending by distinct_payers
        payer_counts = [s["distinct_payers"] for s in ds["sellers"]]
        self.assertEqual(payer_counts, sorted(payer_counts, reverse=True))

    def test_returning_payers_and_operator_test_bucket(self):
        seller = "0x9999999999999999999999999999999999999999"
        # Day 1 = 2026-11-20 12:00 UTC, Day 2 = 2026-11-21 12:00 UTC
        day1 = 1795176000
        day2 = day1 + 86400
        class_by_payer = {
            "0xp1": "operator_test",
            "0xp2": "agent",
            "0xp3": "script",
            "0xp4": "human",
            "0xp5": "insufficient_data",
        }
        settlements = [
            # p1 pays on day1 and day2 (returning + operator_test)
            _mk_settlement(seller, "0xp1", 0.01, day1),
            _mk_settlement(seller, "0xp1", 0.01, day2),
            # p2 pays twice on day1 only (NOT returning)
            _mk_settlement(seller, "0xp2", 0.05, day1),
            _mk_settlement(seller, "0xp2", 0.05, day1 + 3600),
            # p3 pays on day1 and day2 (returning)
            _mk_settlement(seller, "0xp3", 0.01, day1),
            _mk_settlement(seller, "0xp3", 0.01, day2),
            # p4 and p5 pay once
            _mk_settlement(seller, "0xp4", 1.0, day1),
            _mk_settlement(seller, "0xp5", 0.1, day1),
        ]
        res = aggregate_sellers(settlements, class_by_payer, min_payers=5, limit=25)
        row = res["sellers"][0]
        self.assertEqual(row["distinct_payers"], 5)
        self.assertEqual(row["returning_payers"], 2)
        self.assertEqual(row["returning_payers_share"], 0.4)
        self.assertEqual(row["payer_counts"]["operator_test"], 1)
        self.assertEqual(row["settlement_counts"]["operator_test"], 2)
        self.assertEqual(row["payer_shares"]["operator_test"], 0.2)
        self.assertEqual(row["settlement_shares"]["operator_test"], 0.25)

    def test_shared_payto_labeled_as_multi_agent_house_address(self):
        payapi_house = "0xFFc458dB291b4ABcE020fE3de4f91F2770E537b1"
        base_ts = 1795165200
        settlements = [
            _mk_settlement(payapi_house, f"0xp{i}", 0.002, base_ts + i * 60)
            for i in range(6)
        ]
        class_by_payer = {f"0xp{i}": "agent" for i in range(6)}
        # Even if a single-API directory entry exists for this address, shared_payto label takes precedence
        directory = {
            payapi_house.lower(): {
                "name": "currency.payapi.market",
                "url": "https://currency.payapi.market",
                "source": "Coinbase CDP x402 Bazaar",
            }
        }
        res = aggregate_sellers(settlements, class_by_payer, directory=directory, min_payers=5, limit=25)
        self.assertEqual(len(res["sellers"]), 1)
        row = res["sellers"][0]
        self.assertEqual(row["pay_to"], payapi_house.lower())
        self.assertEqual(row["name"], "Multi-agent house address (60 agents share it)")
        self.assertTrue(row["is_shared_payto"])
        self.assertEqual(row["shared_agent_count"], 60)
        self.assertEqual(row["url"], "https://payapi.market")

    def test_top_payer_share_basic_and_ties(self):
        seller_tie = "0xaaaa000000000000000000000000000000000001"
        p_b = "0xbbbb000000000000000000000000000000000002"
        p_a = "0xaaaa000000000000000000000000000000000001"
        p_c = "0xcccc000000000000000000000000000000000003"
        # p_b and p_a both have 3 settlements; p_c has 2 -> tie broken by lexicographically smallest (p_a)
        settlements = [
            _mk_settlement(seller_tie, p_b, 0.1, 1795176000),
            _mk_settlement(seller_tie, p_b, 0.1, 1795176060),
            _mk_settlement(seller_tie, p_b, 0.1, 1795176120),
            _mk_settlement(seller_tie, p_a, 0.1, 1795176180),
            _mk_settlement(seller_tie, p_a, 0.1, 1795176240),
            _mk_settlement(seller_tie, p_a, 0.1, 1795176300),
            _mk_settlement(seller_tie, p_c, 0.1, 1795176360),
            _mk_settlement(seller_tie, p_c, 0.1, 1795176420),
        ]
        res = aggregate_sellers(settlements, {p_a: "human", p_b: "agent", p_c: "script"}, min_payers=2, limit=25)
        row = res["sellers"][0]
        self.assertEqual(row["settlements"], 8)
        self.assertEqual(row["top_payer"], p_a)
        self.assertEqual(row["top_payer_settlements"], 3)
        self.assertAlmostEqual(row["top_payer_share"], 0.375, places=4)

    def test_top_payer_share_single_payer(self):
        seller = "0x1234000000000000000000000000000000000001"
        payer = "0x9999000000000000000000000000000000000009"
        settlements = [
            _mk_settlement(seller, payer, 0.5, 1795176000 + i * 60)
            for i in range(4)
        ]
        res = aggregate_sellers(settlements, {payer: "operator_test"}, min_payers=1, limit=25)
        row = res["sellers"][0]
        self.assertEqual(row["top_payer"], payer)
        self.assertEqual(row["top_payer_settlements"], 4)
        self.assertEqual(row["top_payer_share"], 1.0)

    def test_top_payer_share_window_edges_and_exclusions(self):
        seller = "0x5555000000000000000000000000000000000001"
        w_start = 1795000000
        w_end = w_start + 30 * 86400
        p_in_1 = "0x1111000000000000000000000000000000000001"
        p_in_2 = "0x2222000000000000000000000000000000000002"
        p_out = "0x3333000000000000000000000000000000000003"
        settlements = [
            # Outside window (must be excluded)
            _mk_settlement(seller, p_out, 1.0, w_start - 1),
            _mk_settlement(seller, p_out, 1.0, w_start - 100),
            _mk_settlement(seller, p_out, 1.0, w_end + 1),
            # Exact window edges (must be included)
            _mk_settlement(seller, p_in_1, 1.0, w_start),
            _mk_settlement(seller, p_in_1, 1.0, w_end),
            _mk_settlement(seller, p_in_2, 1.0, w_start + 1000),
        ]
        res = aggregate_sellers(
            settlements,
            {p_in_1: "human", p_in_2: "agent", p_out: "script"},
            min_payers=2,
            limit=25,
            window_start_ts=w_start,
            window_end_ts=w_end,
        )
        row = res["sellers"][0]
        self.assertEqual(row["distinct_payers"], 2)
        self.assertEqual(row["settlements"], 3)
        self.assertEqual(row["top_payer"], p_in_1)
        self.assertEqual(row["top_payer_settlements"], 2)
        self.assertAlmostEqual(row["top_payer_share"], 0.6667, places=4)


if __name__ == "__main__":
    unittest.main()
