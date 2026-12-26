import importlib.util
import unittest
from pathlib import Path
from types import SimpleNamespace

SPEC = importlib.util.spec_from_file_location(
    'ati_forensics', Path(__file__).resolve().parents[3] / 'scripts/apg/ati-actual-trade-forensics.py'
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
ARGS = SimpleNamespace(cost_scale=1.0, actual_policy='A', horizons=[1, 2, 3], counter_horizons=[1, 2])


def candle(minute, price, high=None, low=None):
    return {'t': f'2026-12-21T08:{minute:02}:00Z', 'o': price, 'c': price,
            'h': price if high is None else high, 'l': price if low is None else low}


def life(**overrides):
    record = {
        'lifecycleId': 'synthetic-test', 'instrument': 'EURUSD', 'direction': 'BUY',
        'entryPrice': 1.1, 'stopLoss': 1.099, 'takeProfit': 1.11,
        'openedAtISO': '2026-12-21T08:00:00Z', 'accountCurrency': 'USD', 'accountType': 'DEMO',
        'candles': [candle(1, 1.0999), candle(2, 1.0998), candle(3, 1.105),
                    candle(4, 1.109), candle(5, 1.109)],
        'actualClosedAtISO': '2026-12-21T08:03:10Z', 'actualClosePrice': 1.0998,
        'actualRealizedPnl': -10, 'actualCommission': -2, 'actualSwap': 1, 'initialRiskPnl': 10,
    }
    record.update(overrides)
    return record


class ForensicsTimelineTest(unittest.TestCase):
    def test_excludes_close_bar_and_future_profit(self):
        row, reason = MODULE.analyze_lifecycle(life(), ARGS, {}, {})
        self.assertIsNone(reason)
        self.assertEqual(row['pathCandlesBeforeExit'], 2)
        self.assertEqual(row['mfeR'], 0)
        self.assertFalse(row['initiallyProfitableLoser'])
        self.assertEqual(row['realizedSource'], 'ACTUAL_PRICE_PROXY')
        self.assertEqual(row['actualLedgerNetPnl'], -11)
        self.assertEqual(row['actualLedgerNetRUnverified'], -1.1)
        self.assertAlmostEqual(row['realizedExitMinute'], 3 + 10 / 60)
        self.assertEqual(row['holdingGrid']['1']['exitMin'], 1)

    def test_missing_cost_does_not_invent_ledger_result(self):
        row, reason = MODULE.analyze_lifecycle(life(actualCommission=None), ARGS, {}, {})
        self.assertIsNone(reason)
        self.assertIsNone(row['actualLedgerNetPnl'])
        self.assertIsNone(row['actualLedgerNetRUnverified'])

    def test_gap_cannot_be_treated_as_next_minute(self):
        row, reason = MODULE.analyze_lifecycle(life(
            actualClosedAtISO='2026-12-21T08:07:30Z',
            candles=[candle(1, 1.0999), candle(6, 1.101), candle(7, 1.109)]
        ), ARGS, {}, {})
        self.assertIsNone(reason)
        self.assertFalse(row['continuousCandleWindow'])
        self.assertEqual(row['firstNetProfitMinute'], 7)
        self.assertEqual(row['holdingGrid']['2']['status'], 'INSUFFICIENT_TIMED_DATA')
        self.assertEqual(row['counterGrid']['1']['status'], 'NO_POST_EXIT_CANDLES')

    def test_replay_barrier_has_no_post_exit_or_same_bar_extreme(self):
        record = life()
        for key in ('actualClosedAtISO', 'actualClosePrice'):
            del record[key]
        row, reason = MODULE.analyze_lifecycle(record, ARGS,
            {'synthetic-test': {'exited': True, 'exitR': -1.05, 'exitMinute': 2, 'exitReason': 'SL'}}, {})
        self.assertIsNone(reason)
        self.assertEqual(row['pathCandlesBeforeExit'], 2)
        self.assertEqual(row['mfeR'], 0)

    def test_incomplete_actual_exit_is_not_replay_fallback(self):
        row, reason = MODULE.analyze_lifecycle(life(actualClosePrice=None), ARGS, {}, {})
        self.assertIsNone(row)
        self.assertEqual(reason, 'MISSING_ACTUAL_EXIT')


if __name__ == '__main__':
    unittest.main()
