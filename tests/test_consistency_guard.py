import unittest

from scripts.refresh import check_operator_test_drop


class TestConsistencyGuard(unittest.TestCase):
    def _make_dash(self, op_payers: int) -> dict:
        return {"totals": {"classes": {"operator_test": {"payers": op_payers}}}}

    def test_fails_when_operator_test_drops_over_50_pct_without_reason(self):
        prev = self._make_dash(714)
        curr = self._make_dash(46)
        with self.assertRaises(RuntimeError):
            check_operator_test_drop(prev, curr, reason=None)

    def test_allows_drop_over_50_pct_with_recorded_reason(self):
        prev = self._make_dash(714)
        curr = self._make_dash(46)
        check_operator_test_drop(prev, curr, reason="AX1 stopped funding payers in window")

    def test_allows_small_drop_without_reason(self):
        prev = self._make_dash(714)
        curr = self._make_dash(690)
        check_operator_test_drop(prev, curr, reason=None)


if __name__ == "__main__":
    unittest.main()
