import unittest

from src.funding import evaluate_operator_test
from src.log_parser import BATCH_SETTLEMENT_ADDRESSES, TOPIC_TRANSFER, USDC_BASE, build_settlement_from_tx

ESCROW = "0x4020074e9df2ce1dee5a9c1b5c3f541d02a10003"
COLLECTOR = "0x4020806089470a89826cb9fb1f4059150b550004"
FAC = "0x" + "f" * 40
BUYER = "0x" + "1" * 40
SELLER = "0x" + "2" * 40


def _build(payer: str, pay_to: str):
    log = {"address": USDC_BASE, "topics": [TOPIC_TRANSFER, "0x" + "0" * 24 + payer[2:], "0x" + "0" * 24 + pay_to[2:]],
           "data": hex(1_000_000)}
    return build_settlement_from_tx(
        {"tx_hash": "0x1", "block_number": 1, "authorizer": payer},
        {"from": FAC, "to": ESCROW, "input": "0x"}, 1, {FAC: "Fac"}, receipt={"logs": [log]})


class BatchSettlementTest(unittest.TestCase):
    def test_contracts_are_never_payer_or_seller(self) -> None:
        self.assertIsNotNone(_build(BUYER, SELLER))
        for contract in BATCH_SETTLEMENT_ADDRESSES:
            self.assertIsNone(_build(BUYER, contract))
            self.assertIsNone(_build(contract, SELLER))

    def test_escrow_is_not_a_shared_funder(self) -> None:
        for contract in (ESCROW, COLLECTOR):
            self.assertIsNone(evaluate_operator_test(BUYER, {SELLER}, {contract}, {SELLER: {contract}}, {SELLER: {contract}}))


if __name__ == "__main__":
    unittest.main()
