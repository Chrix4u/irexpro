#!/usr/bin/env python3
"""IREX-ATI-001 R3 — Representative-database fixture builder (TEST TOOLING).

** APG-006 SECURITY-CLOSURE EXTENSION (2026-12-26 round 2): adversarial
   scope cases + export-scope registration. **

** APG-006 EXTENSION (2026-12-26): lifecycle-window regression cases + the
   §3 enrichment fields (spread, slippage, M5 history, APG/ATI shadow
   decisions). See the APG-006 block in the case list below. **

Populates an iRexPro database (full production migration chain) with a
deterministic, fully-known set of broker connections, trades, intents,
capital allocations and M1 candles so that the actual-trade export
(ati1-actual-trade-forensics-export.sql) can be validated end-to-end against
ground truth.

Candle model (matches production semantics): the broker-native quote
collector writes ONE M1 row per (connection, instrument, minute) — the
export therefore reads each trade's first 240 post-entry NATIVE minutes from
a shared per-pair stream. The fixture inserts exactly the union of per-trade
windows (spaced apart by construction), one walk per trade window starting
at the trade's entry, plus deliberate special cases:

  * t00 window has 300 native minutes  → exercises the export LIMIT 240 cap
  * t01 window mixes sources            → every 3rd minute is
    'metaapi-rpc-sampled' (those minutes MUST NOT be exported; the exported
    candle array is legitimately non-contiguous)
  * one trade has take_profit NULL     → exported; the analyzer skips it with
    NO_ORIGINAL_SL_TP (cross-layer check)
  * one route value contains quotes and backslashes → RC-4 regression guard
    (COPY text format would have corrupted this row's JSON)
  * skip cases: NO_ORIGINAL_SL / NO_CONFIRMED_CLOSE (closed_at set, exit NULL
    — a NULL closed_at never enters the window predicate) / NO_ENTRY_PRICE /
    NO_POST_ENTRY_CANDLES (pre-entry candles only)
  * exclusions: out-of-window close, OPEN status, non-ctrader broker

APG-006 §2 lifecycle-window regression cases (eligibility predicate must use
the SAME 240-minute time window as candle aggregation):
  * s-nocandles decoy  — the trade's ONLY post-entry native quote sits at
    opened+241min (OUTSIDE the 240-minute window). It must NOT qualify the
    otherwise-empty lifecycle for export (NO_POST_ENTRY_CANDLES).
  * b-incl240          — candles +1..+240min exactly: the +240 boundary minute
    is INSIDE the window (inclusive) for BOTH eligibility and aggregation;
    exported with exactly 240 M1 candles, the last at opened+240min.
  * b-atopen           — the only candles sit at opened-5..opened minutes
    (the last EXACTLY at opened_at): strictly-pre-entry and at-entry candles
    must NOT qualify the lifecycle and must never leak into any array
    (look-ahead prevention at the boundary).
  * b-gap              — candles +1..+30 and +91..+150 (a 60-minute mid-window
    gap): the exported array must be non-contiguous but complete and ordered;
    a far-future decoy candle at +300min must not appear.
  * b-empty            — no candle rows at all for this trade's connection /
    instrument: a genuinely empty lifecycle is skipped cleanly.

APG-006 §3 enrichment fields populated for the exported fixture trades:
per-candle bid/ask/spread (bid_close/ask_close/spread_close + M1
last_positive_*), M5 broker-native candle history within the same 240-minute
window, entry slippage (fill vs requested entry price) on the b-cases, and
APG/ATI shadow decision evidence rows for b-incl240 / b-gap.

APG-006 SECURITY-CLOSURE adversarial scope cases (unauthorized accounts
must NEVER appear in any export — SC-1/SC-2):
  * conn-demo / conn-live   registered (owner A, active) — the positive set
  * conn-mt5                NOT registered (also non-ctrader)
  * conn-other              ANOTHER USER's cTrader connection (owner B,
                            complete, in-window trade + candles) — invisible
  * conn-revoked            owner A, registered then REVOKED — invisible
  * conn-expired            owner A, registered with a PAST expires_at —
                            invisible
  * conn-deleted            owner A, registered but broker_connections row
                            soft-deleted (deleted_at) — invisible
  * the stderr summary must count NONE of the four adversarial trades
    (closed_trades_in_window stays 32) — identical scope restrictions on
    summary queries and exported lifecycle records (SC-2)

Validation axes covered (see ati1-export-validation.py): trade counts,
timestamps, realized P&L, commissions, candle coverage, missing data,
DEMO/LIVE distinguishability, JSON escaping integrity, pseudonymized
identifiers, adversarial absence, scope summary.

Usage (superuser on the representative DB — TEST DATA ONLY, never production):
  python3 scripts/apg/ati1-export-fixture.py \
    --socket-dir /tmp --port 5543 --user z \
    --database irexpro_r3_export_test \
    --ground-truth /tmp/ati1-fixture-ground-truth.json

Deterministic (fixed seed). Only rows belonging to the fixture users
(owner A + adversarial owner B, fixed UUIDs) are touched; re-running
replaces the previous fixture.
"""
from __future__ import annotations

import argparse
import json
import random
import uuid
from datetime import datetime, timedelta, timezone

try:
    import pg8000.native
except ImportError:  # pragma: no cover
    raise SystemExit('pg8000 required: pip install pg8000')

FIXTURE_USER = '11111111-1111-4111-8111-111111111111'
OTHER_USER = '22222222-2222-4222-8222-222222222222'  # adversarial owner B
SEED = 20261226
WINDOW_FROM = datetime(2026, 12, 1, tzinfo=timezone.utc)
WINDOW_TO = datetime(2026, 12, 20, tzinfo=timezone.utc)

INSTRUMENTS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF']
BASE_PRICES = {'EURUSD': 1.0850, 'GBPUSD': 1.2650, 'USDJPY': 151.20,
               'AUDUSD': 0.6550, 'USDCAD': 1.3450, 'USDCHF': 0.8920}
ROUTE_ODD = 'M1_"ODD"_ROUTE\\X'   # RC-4 regression: quotes + backslash
SOURCE_NATIVE = 'ctrader-broker-native'
SOURCE_META = 'metaapi-rpc-sampled'

# native minutes per trade window (t00 exceeds the 240 export cap; t01 mixes
# sources: every 3rd minute metaapi-sampled → 160 native)
WINDOW_MINUTES = [300, 240, 200, 160, 140, 120, 110, 100, 90, 80, 75, 70,
                  65, 60, 55, 50, 45, 40, 35, 30, 25, 20, 10, 5]


def pip_size(instrument: str) -> float:
    return 0.01 if 'JPY' in instrument else 0.0001


def round_price(p: float, instrument: str) -> float:
    return round(p, 3 if 'JPY' in instrument else 5)


def iso(dt: datetime) -> str:
    return dt.strftime('%Y-%m-%dT%H:%M:%SZ')


def expected_route(metadata) -> str | None:
    if not metadata:
        return None
    mm = (metadata.get('multimodel_plan_b_route') or '').strip()
    if mm:
        return mm
    m1 = (metadata.get('m1_tactical_route') or '').strip()
    if not m1:
        return None
    return {'M1_TREND_CONTINUATION': 'TREND_CONTINUATION',
            'M1_CONFIRMED_REVERSAL': 'CONFIRMED_REVERSAL',
            'M1_EARLY_TRANSITION': 'EARLY_TRANSITION'}.get(m1, m1)


class Fixture:
    def __init__(self, conn):
        self.conn = conn
        self.rng = random.Random(SEED)
        self.gt = {
            'fixtureUser': FIXTURE_USER, 'seed': SEED,
            'windowFrom': iso(WINDOW_FROM), 'windowTo': iso(WINDOW_TO),
            'connections': {}, 'trades': {}, 'expected': {},
        }

    # ── connections ────────────────────────────────────────────────────────
    def create_connections(self):
        # (key, broker_id, name, account_type, owner_user, deleted)
        specs = [
            ('conn-demo',    'pepperstone-ctrader', 'Pepperstone cTrader', 'DEMO', FIXTURE_USER, None),
            ('conn-live',    'pepperstone-ctrader', 'Pepperstone cTrader', 'LIVE', FIXTURE_USER, None),
            ('conn-mt5',     'direct-mt5',          'Direct MT5',          'DEMO', FIXTURE_USER, None),
            # APG-006 security closure — adversarial connections:
            ('conn-other',   'pepperstone-ctrader', 'Pepperstone cTrader', 'DEMO', OTHER_USER,  None),
            ('conn-revoked', 'icmarkets-ctrader',   'ICMarkets cTrader',   'LIVE', FIXTURE_USER, None),
            ('conn-expired', 'pepperstone-ctrader', 'Pepperstone cTrader', 'DEMO', FIXTURE_USER, None),
            ('conn-deleted', 'ctrader',             'cTrader',             'DEMO', FIXTURE_USER,
             datetime(2026, 12, 26, 0, 0, tzinfo=timezone.utc)),
        ]
        for key, broker_id, name, acct, owner, deleted in specs:
            cid = str(uuid.uuid5(uuid.NAMESPACE_URL, f'irexpro-r3:{key}'))
            self.conn.run(
                """INSERT INTO broker.broker_connections
                     (id, user_id, broker_id, broker_name, account_type, status, deleted_at)
                   VALUES (:id, :u, :b, :n, :a, 'CONNECTED', :deleted_at)""",
                id=cid, u=owner, b=broker_id, n=name, a=acct, deleted_at=deleted)
            self.gt['connections'][key] = {
                'id': cid, 'brokerId': broker_id, 'accountType': acct,
                'owner': owner, 'deleted': deleted is not None}
            self.gt.setdefault('identifiersToScrub', []).append(cid)

    # ── APG-006 security closure: export-scope registration ────────────────
    def register_scope(self, conn_key: str, expires=None, revoked_at=None,
                       owner=FIXTURE_USER, authorized_at=None):
        """Register a connection in trading.apg_research_export_scope (the
        fixture writes directly as superuser; the operator path via
        01a-register-export-scope.sql is exercised by the regression
        pipeline separately)."""
        conn_id = self.gt['connections'][conn_key]['id']
        self.conn.run(
            """INSERT INTO trading.apg_research_export_scope
                 (owner_user_id, broker_connection_id, authorized_by, reason,
                  authorized_at, expires_at, revoked_at, data_from, data_to)
               VALUES (:u, :c, 'ati1-export-fixture', 'APG-006 security-closure regression fixture',
                       :auth, :exp, :rev, '2026-11-01T00:00:00Z', '2027-01-01T00:00:00Z')
               ON CONFLICT (broker_connection_id) DO UPDATE SET
                 owner_user_id = EXCLUDED.owner_user_id,
                 authorized_at = EXCLUDED.authorized_at,
                 expires_at = EXCLUDED.expires_at,
                 revoked_at = EXCLUDED.revoked_at,
                 data_from = EXCLUDED.data_from,
                 data_to = EXCLUDED.data_to""",
            u=owner, c=conn_id, exp=expires, rev=revoked_at,
            auth=authorized_at or datetime(2026, 12, 20, 0, 0, tzinfo=timezone.utc))

    def build_scope(self):
        """Positive scope: the owner's DEMO+LIVE cTrader connections.
        Adversarial: revoked / expired / deleted registrations and the OTHER
        USER's connection (never registered)."""
        self.register_scope('conn-demo')
        self.register_scope('conn-live')
        self.register_scope('conn-revoked',
                            revoked_at=datetime(2026, 12, 26, 0, 0, tzinfo=timezone.utc))
        self.register_scope('conn-expired',
                            expires=datetime(2026, 12, 25, 0, 0, tzinfo=timezone.utc))
        self.register_scope('conn-deleted')
        # conn-mt5 (non-ctrader) and conn-other (owner B) stay UNREGISTERED

    # ── candles (shared per-pair stream; per-trade windows) ────────────────
    def insert_trade_window(self, conn_id: str, instrument: str,
                            opened: datetime, minutes: int, entry: float,
                            drift: float, meta_every_3rd=False):
        """Insert `minutes` M1 candles at opened+1..opened+minutes.

        One row per minute (the table's unique key is (connection, instrument,
        timeframe, bucket_time) — source is NOT part of it, mirroring
        production where a minute is written by exactly one collector).
        APG-006: every row now also carries bid_close/ask_close/spread_close
        and (M1-only) last_positive_* — the §3 spread fields.
        Returns (rows_inserted, native_rows).
        """
        pip = pip_size(instrument)
        spread = round(0.8 * pip, 6)
        price = entry
        native = 0
        for i in range(1, minutes + 1):
            t = opened + timedelta(minutes=i)
            o = price
            wiggle = self.rng.uniform(0.2, 1.6) * pip * self.rng.choice([-1, 1])
            c = round_price(o + wiggle + drift * pip, instrument)
            h = round_price(max(o, c) + self.rng.uniform(0.1, 0.8) * pip, instrument)
            l = round_price(min(o, c) - self.rng.uniform(0.1, 0.8) * pip, instrument)
            src = SOURCE_META if (meta_every_3rd and i % 3 == 0) else SOURCE_NATIVE
            if src == SOURCE_NATIVE:
                native += 1
            self.conn.run(
                """INSERT INTO market_data.provider_quote_candles
                     (connection_id, instrument, timeframe, source, bucket_time,
                      open, high, low, close, bid_close, ask_close, spread_close,
                      sample_count, first_sample_at, last_sample_at,
                      positive_quote_sample_count, last_quote_sample_at,
                      last_positive_bid, last_positive_ask, last_positive_spread,
                      last_positive_sample_at)
                   VALUES (:cid, :inst, 'M1', :src, :t, :o, :h, :l, :c,
                           :bid, :ask, :spread, 12, :t, :t, 12, :t,
                           :bid, :ask, :spread, :t)""",
                cid=conn_id, inst=instrument, src=src, t=t, o=o, h=h, l=l, c=c,
                bid=round_price(c - spread / 2, instrument),
                ask=round_price(c + spread / 2, instrument),
                spread=spread)
            price = c
        return minutes, native

    def insert_m5_window(self, conn_id: str, instrument: str,
                         opened: datetime, minutes: int, entry: float):
        """Insert M5 broker-native candles at opened+5..opened+minutes (5-min
        steps), the §3 M5 history within the same 240-minute export window.
        Returns the number of M5 rows inserted (min(minutes, 240) // 5)."""
        pip = pip_size(instrument)
        spread = round(0.8 * pip, 6)
        price = entry
        rows = 0
        for i in range(5, min(minutes, 240) + 1, 5):
            t = opened + timedelta(minutes=i)
            o = price
            wiggle = self.rng.uniform(0.4, 3.2) * pip * self.rng.choice([-1, 1])
            c = round_price(o + wiggle, instrument)
            h = round_price(max(o, c) + self.rng.uniform(0.2, 1.4) * pip, instrument)
            l = round_price(min(o, c) - self.rng.uniform(0.2, 1.4) * pip, instrument)
            self.conn.run(
                """INSERT INTO market_data.provider_quote_candles
                     (connection_id, instrument, timeframe, source, bucket_time,
                      open, high, low, close, bid_close, ask_close, spread_close,
                      sample_count, first_sample_at, last_sample_at,
                      positive_quote_sample_count, last_quote_sample_at)
                   VALUES (:cid, :inst, 'M5', 'ctrader-broker-native', :t, :o, :h,
                           :l, :c, :bid, :ask, :spread, 60, :t, :t, 60, :t)""",
                cid=conn_id, inst=instrument, t=t, o=o, h=h, l=l, c=c,
                bid=round_price(c - spread / 2, instrument),
                ask=round_price(c + spread / 2, instrument),
                spread=spread)
            price = c
            rows += 1
        return rows

    def insert_single_candle(self, conn_id: str, instrument: str,
                             t: datetime, price: float, timeframe: str = 'M1'):
        """Insert ONE broker-native candle at an exact timestamp (boundary and
        decoy cases). Returns the bucket timestamp."""
        pip = pip_size(instrument)
        spread = round(0.8 * pip, 6)
        wiggle = 0.5 * pip
        self.conn.run(
            """INSERT INTO market_data.provider_quote_candles
                 (connection_id, instrument, timeframe, source, bucket_time,
                  open, high, low, close, bid_close, ask_close, spread_close,
                  sample_count, first_sample_at, last_sample_at,
                  positive_quote_sample_count, last_quote_sample_at)
               VALUES (:cid, :inst, :tf, 'ctrader-broker-native', :t, :o, :h, :l,
                       :c, :bid, :ask, :spread, 12, :t, :t, 12, :t)""",
            cid=conn_id, inst=instrument, tf=timeframe, t=t,
            o=round_price(price - wiggle, instrument),
            h=round_price(price + wiggle, instrument),
            l=round_price(price - 2 * wiggle, instrument),
            c=round_price(price, instrument),
            bid=round_price(price - spread / 2, instrument),
            ask=round_price(price + spread / 2, instrument),
            spread=spread)
        return t

    # ── APG/ATI shadow decision evidence (§3) ──────────────────────────────
    def create_apg_decision(self, trade_key: str, trade_id: str, at_minute: int,
                            situation: str, action: str, mode: str = 'SHADOW',
                            base: datetime | None = None):
        base = base or datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)
        did = str(uuid.uuid5(uuid.NAMESPACE_URL, f'irexpro-r3:apgd:{trade_key}:{at_minute}'))
        self.gt.setdefault('identifiersToScrub', []).append(did)
        self.conn.run(
            """INSERT INTO trading.apg_decision_evidence
                 (id, decision_id, position_id, trade_id, user_id, account_key,
                  account_type, account_currency, broker_id, instrument,
                  feature_schema_version, features, lifecycle_state,
                  situation_class, detector_confidence, recovery_probabilities,
                  selected_action, reason_codes, operating_mode, execution_status,
                  tick_observed_at, recorded_at)
               VALUES (:id, :did, :pid, :tid, :u, 'r3-fixture-account', 'DEMO',
                       'USD', 'pepperstone-ctrader', 'AUDUSD', 'apg006-fixture-v1',
                       :features::jsonb, :lifecycle::jsonb, :sit, 0.72,
                       :recovery::jsonb, :action, :reasons::jsonb, :mode,
                       'RECORD_ONLY', :tick, :rec)""",
            id=did, did=f'r3-apg-decision-{trade_key}-{at_minute}',
            pid=f'r3-position-{trade_key}', tid=trade_id, u=FIXTURE_USER,
            sit=situation, action=action, mode=mode,
            features=json.dumps({'fixture': True}),
            lifecycle=json.dumps({'fixture': True}),
            recovery=json.dumps({'HOLD': 0.4, 'TIGHTEN': 0.6}),
            reasons=json.dumps(['FIXTURE_SHADOW_ROW']),
            tick=base + timedelta(minutes=at_minute),
            rec=base + timedelta(minutes=at_minute))
        return did

    def create_ati_decision(self, trade_key: str, trade_id: str, at_minute: int,
                            family: str, action: str, reason: str,
                            base: datetime | None = None):
        base = base or datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)
        did = str(uuid.uuid5(uuid.NAMESPACE_URL, f'irexpro-r3:atid:{trade_key}:{at_minute}'))
        self.gt.setdefault('identifiersToScrub', []).append(did)
        self.conn.run(
            """INSERT INTO trading.ati_decision_evidence
                 (id, decision_id, position_id, trade_id, instrument, account_type,
                  lifecycle_state, family, action, reason, explanation,
                  operating_mode, execution_status, tick_observed_at, recorded_at)
               VALUES (:id, :did, :pid, :tid, 'AUDUSD', 'DEMO',
                       :lifecycle::jsonb, :family, :action, :reason,
                       'fixture shadow row', 'SHADOW', 'RECORD_ONLY',
                       :tick, :rec)""",
            id=did, did=f'r3-ati-decision-{trade_key}-{at_minute}',
            pid=f'r3-position-{trade_key}', tid=trade_id,
            family=family, action=action, reason=reason,
            lifecycle=json.dumps({'fixture': True}),
            tick=base + timedelta(minutes=at_minute),
            rec=base + timedelta(minutes=at_minute))
        return did

    # ── intents + allocations ──────────────────────────────────────────────
    def create_intent(self, trade_key: str, conn_id: str, instrument: str,
                      direction: str, opened: datetime, metadata, lot: float):
        iid = str(uuid.uuid5(uuid.NAMESPACE_URL, f'irexpro-r3:intent:{trade_key}'))
        self.gt.setdefault('identifiersToScrub', []).append(iid)
        self.conn.run(
            """INSERT INTO trading.trade_intents
                 (id, user_id, intent_key, signal_id, signal_generated_at,
                  broker_connection_id, instrument, direction, requested_lot_size,
                  expires_at, authority_generation, metadata, status)
               VALUES (:id, :u, :k, :s, :sg, :bc, :inst, :d, :lot, :exp, 1, :meta, 'EXECUTED')""",
            id=iid, u=FIXTURE_USER, k=f'r3-{trade_key}', s=f'sig-{trade_key}',
            sg=opened - timedelta(seconds=30), bc=conn_id, inst=instrument,
            d=direction, lot=lot, exp=opened + timedelta(minutes=5),
            meta=json.dumps(metadata) if metadata is not None else None)
        return iid

    def create_allocation(self, trade_key: str, intent_id: str, conn_id: str,
                          instrument: str, direction: str, lot: float,
                          final_risk: float):
        aid = str(uuid.uuid5(uuid.NAMESPACE_URL, f'irexpro-r3:alloc:{trade_key}'))
        self.gt.setdefault('identifiersToScrub', []).append(aid)
        self.conn.run(
            """INSERT INTO trading.capital_allocations
                 (id, user_id, trade_intent_id, broker_connection_id,
                  logical_account_key, account_currency, instrument, direction,
                  allocated_lots, allocated_capital, sizing_inputs, status)
               VALUES (:id, :u, :ti, :bc, :lak, 'USD', :inst, :d, :lot, :cap, :si, 'RELEASED')""",
            id=aid, u=FIXTURE_USER, ti=intent_id, bc=conn_id,
            lak=f'r3-{trade_key}-account', inst=instrument, d=direction,
            lot=lot, cap=lot * 100000.0,
            si=json.dumps({'finalRiskAtStop': final_risk}))
        return aid

    # ── trades ─────────────────────────────────────────────────────────────
    def create_trade(self, key: str, conn_key: str, instrument: str,
                     direction: str, opened: datetime, hold_min: int, lot: float,
                     entry: float, stop, tp, exit_price, realized, commission,
                     swap, close_reason, status='CLOSED',
                     closed: 'datetime|None' = None, no_close=False,
                     mfe=0.0, mae=0.0, giveback=0.0,
                     fill_price=None, requested_entry=None, currency='USD',
                     intent_id=None):
        conn_id = self.gt['connections'][conn_key]['id']
        tid = str(uuid.uuid5(uuid.NAMESPACE_URL, f'irexpro-r3:trade:{key}'))
        self.gt.setdefault('identifiersToScrub', []).append(tid)
        closed_at = None if no_close else (closed or (opened + timedelta(minutes=hold_min)))
        self.conn.run(
            """INSERT INTO trading.trades
                 (id, user_id, broker_connection_id, idempotency_key, instrument,
                  direction, lot_size, requested_entry_price, fill_price, stop_loss,
                  take_profit, status, exit_price, realised_pnl, commission, swap,
                  close_reason, account_currency, opened_at, closed_at,
                  max_favorable_pnl, max_adverse_pnl, profit_giveback, trade_intent_id)
               VALUES (:id, :u, :bc, :ik, :inst, :d, :lot, :req, :fill, :sl, :tp,
                       :status, :exit, :pnl, :comm, :swap, :cr, :cur, :open, :close,
                       :mfe, :mae, :gb, :ti)""",
            id=tid, u=FIXTURE_USER, bc=conn_id, ik=f'r3-{key}', inst=instrument,
            d=direction, lot=lot, req=requested_entry, fill=fill_price, sl=stop,
            tp=tp, status=status, exit=exit_price, pnl=realized, comm=commission,
            swap=swap, cr=close_reason, cur=currency, open=opened, close=closed_at,
            mfe=mfe, mae=mae, gb=giveback, ti=intent_id)
        return tid, closed_at

    # ── fixture body ───────────────────────────────────────────────────────
    def build(self):
        self.cleanup()
        self.create_connections()
        self.build_scope()

        gt_trades = {}
        exported_demo = exported_live = 0
        skip_counts = {}
        rng = self.rng

        outcomes = (['winner'] * 9 + ['initially_profitable_loser'] * 8 +
                    ['never_profitable_loser'] * 7)
        rng.shuffle(outcomes)
        route_kinds = (['multimodel'] * 12 + ['m1'] * 7 + ['m1_odd'] * 1 +
                       ['none'] * 4)

        # per (conn, instrument) occupancy for the non-overlap assertion
        pair_windows = {}

        for i in range(24):
            key = f't{i:02d}'
            conn_key = 'conn-demo' if i % 12 < 7 else 'conn-live'
            instrument = INSTRUMENTS[i % 6]
            direction = 'BUY' if i % 3 else 'SELL'
            opened = datetime(2026, 12, 2 + (i % 17), 8 + (i % 9),
                              (i * 7) % 60, tzinfo=timezone.utc)
            lot = round(rng.choice([0.10, 0.20, 0.35, 0.50, 1.00, 2.00]), 2)
            outcome = outcomes[i]

            pip = pip_size(instrument)
            entry = round_price(BASE_PRICES[instrument] +
                                rng.uniform(-30, 30) * pip, instrument)
            sign = 1 if direction == 'BUY' else -1
            stop_dist = rng.uniform(8, 20) * pip
            stop = round_price(entry - sign * stop_dist, instrument)
            tp = None
            if key != 't23':  # t23: no take profit (analyzer NO_ORIGINAL_SL_TP case)
                tp = round_price(entry + sign * stop_dist * rng.uniform(1.2, 2.2),
                                 instrument)

            if outcome == 'winner':
                exit_price = round_price(
                    entry + sign * stop_dist * rng.uniform(0.5, 1.4), instrument)
                drift = sign * rng.uniform(0.05, 0.25)
                close_reason = 'TAKE_PROFIT_HIT'
            elif outcome == 'initially_profitable_loser':
                exit_price = round_price(
                    entry - sign * stop_dist * rng.uniform(0.3, 0.9), instrument)
                drift = sign * rng.uniform(0.15, 0.45)
                close_reason = 'AI_CLOSE_SIGNAL'
            else:
                exit_price = round_price(entry - sign * stop_dist, instrument)
                drift = -sign * rng.uniform(0.10, 0.35)
                close_reason = 'STOP_LOSS_HIT'

            minutes = WINDOW_MINUTES[i]
            # non-overlap assertion per (conn, instrument): shared-stream model
            # with spaced windows (production streams are continuous; only the
            # union of windows matters for the export)
            occ = pair_windows.setdefault((conn_key, instrument), [])
            for s, e in occ:
                assert not (opened < e and (opened + timedelta(minutes=minutes + 5)) > s), \
                    f'fixture windows overlap on {conn_key}/{instrument} for {key}'
            occ.append((opened, opened + timedelta(minutes=minutes + 5)))

            conn_id = self.gt['connections'][conn_key]['id']
            rows, native = self.insert_trade_window(
                conn_id, instrument, opened, minutes, entry, drift,
                meta_every_3rd=(key == 't01'))
            # APG-006 §3: M5 broker-native history within the same window
            m5_rows = self.insert_m5_window(conn_id, instrument, opened,
                                            minutes, entry)

            r_multiple = ((exit_price - entry) * sign) / stop_dist
            realized = round(r_multiple * 50.0, 2)
            commission = None if key == 't05' else round(-rng.uniform(3.0, 9.0), 2)
            swap = None if key in ('t05', 't09') else round(-rng.uniform(0.0, 1.5), 2)
            mfe = round(abs(exit_price - entry) / pip * (1.1 if outcome == 'winner' else 0.4), 2)
            mae = round(abs(exit_price - entry) / pip * 0.5, 2)

            route_kind = route_kinds[i]
            metadata = None
            if route_kind == 'multimodel':
                metadata = {'multimodel_plan_b_route': f'PLAN_B_SLEEVE_{i % 4}',
                            'finalRiskAtStop': None}
            elif route_kind == 'm1':
                metadata = {'m1_tactical_route':
                            ['M1_TREND_CONTINUATION', 'M1_CONFIRMED_REVERSAL',
                             'M1_EARLY_TRANSITION', 'M1_OTHER'][i % 4]}
            elif route_kind == 'm1_odd':
                metadata = {'m1_tactical_route': ROUTE_ODD}
            intent_id = None
            if route_kind != 'none':
                intent_id = self.create_intent(key, conn_id, instrument, direction,
                                               opened, metadata, lot)

            expected_risk = None
            if i % 3 != 0 and intent_id:
                expected_risk = round(rng.uniform(20, 120), 2)
                self.create_allocation(key, intent_id, conn_id, instrument,
                                       direction, lot, expected_risk)
            elif intent_id and route_kind == 'multimodel':
                metadata['finalRiskAtStop'] = round(rng.uniform(20, 120), 2)
                expected_risk = metadata['finalRiskAtStop']
                self.conn.run('UPDATE trading.trade_intents SET metadata = :m WHERE id = :id',
                              m=json.dumps(metadata), id=intent_id)

            hold = max(3, min(minutes, rng.randint(4, 90)))
            tid, closed_at = self.create_trade(
                key=key, conn_key=conn_key, instrument=instrument,
                direction=direction, opened=opened, hold_min=hold, lot=lot,
                entry=entry, stop=stop, tp=tp, exit_price=exit_price,
                realized=realized, commission=commission, swap=swap,
                close_reason=close_reason, mfe=mfe, mae=mae,
                giveback=round(mfe * 0.4, 2),
                fill_price=entry, requested_entry=entry,
                currency='EUR' if key == 't07' else 'USD',
                intent_id=intent_id)

            gt_trades[tid] = {
                'tradeKey': key, 'lifecycleId': f'actual-{tid}',
                'instrument': instrument, 'direction': direction,
                'accountType': 'DEMO' if conn_key == 'conn-demo' else 'LIVE',
                'exported': True, 'skipReason': None,
                'openedAtISO': iso(opened), 'closedAtISO': iso(closed_at),
                'entry': entry, 'stop': stop, 'tp': tp, 'exitPrice': exit_price,
                'realized': realized, 'commission': commission, 'swap': swap,
                'lot': lot, 'closeReason': close_reason,
                'initialRisk': expected_risk,
                'strategyRoute': expected_route(metadata),
                'candleCount': min(native, 240),
                'candlesRaw': rows,
                'nativeCandleCount': native,
                'm5CandleCount': m5_rows,
                'candleSpread': round(0.8 * pip, 6),
                'requestedEntry': entry,
                'fillPrice': entry,
                'slippageSigned': 0.0,
                'apgShadowCount': 0,
                'atiShadowCount': 0,
                'mixedSource': key == 't01',
                'accountCurrency': 'EUR' if key == 't07' else 'USD',
            }
            if conn_key == 'conn-demo':
                exported_demo += 1
            else:
                exported_live += 1

        # ── skip-reason / exclusion cases ──────────────────────────────────
        # NOTE: the export window predicate is on closed_at, so a trade whose
        # closed_at is NULL never enters the window at all — NO_CONFIRMED_CLOSE
        # is reachable only via exit_price IS NULL with closed_at set.
        skip_cases = [
            ('s-nosl', 'conn-demo', 'NO_ORIGINAL_SL', dict(stop=None)),
            ('s-noclose', 'conn-live', 'NO_CONFIRMED_CLOSE', dict(exit_price=None)),
            ('s-noentry', 'conn-demo', 'NO_ENTRY_PRICE',
             dict(fill_price=None, requested_entry=None)),
            ('s-nocandles', 'conn-live', 'NO_POST_ENTRY_CANDLES',
             dict(pre_entry_candles_only=True)),
        ]
        for key, conn_key, reason, kw in skip_cases:
            instrument = 'EURUSD'
            opened = datetime(2026, 12, 18, 10, 0, tzinfo=timezone.utc)
            entry, stop, tp = 1.0810, 1.0790, 1.0830
            if kw.get('pre_entry_candles_only'):
                conn_id = self.gt['connections'][conn_key]['id']
                # candles strictly BEFORE opened_at (2026-12-17 22:00 → 09:59)
                walk_start = opened - timedelta(minutes=720)
                price = entry
                pip = pip_size(instrument)
                for i in range(720):
                    t = walk_start + timedelta(minutes=i + 1)
                    o = price
                    c = round_price(o + self.rng.uniform(0.2, 1.6) * pip *
                                    self.rng.choice([-1, 1]), instrument)
                    h = round_price(max(o, c) + self.rng.uniform(0.1, 0.8) * pip, instrument)
                    l = round_price(min(o, c) - self.rng.uniform(0.1, 0.8) * pip, instrument)
                    self.conn.run(
                        """INSERT INTO market_data.provider_quote_candles
                             (connection_id, instrument, timeframe, source, bucket_time,
                              open, high, low, close, sample_count, first_sample_at,
                              last_sample_at, positive_quote_sample_count, last_quote_sample_at)
                           VALUES (:cid, :inst, 'M1', :src, :t, :o, :h, :l, :c, 12, :t, :t, 12, :t)""",
                        cid=conn_id, inst=instrument, src=SOURCE_NATIVE, t=t,
                        o=o, h=h, l=l, c=c)
                    price = c
                # A later native quote exists, but is OUTSIDE the 240-minute
                # export window. It must not qualify this trade for export.
                self.insert_trade_window(conn_id, instrument,
                                         opened + timedelta(minutes=240),
                                         1, entry, 0.0)
            tid, closed_at = self.create_trade(
                key=key, conn_key=conn_key, instrument=instrument, direction='BUY',
                opened=opened, hold_min=30, lot=0.5, entry=entry,
                stop=kw.get('stop', stop), tp=tp,
                exit_price=kw.get('exit_price', 1.0805), realized=-25.0,
                commission=-5.0, swap=-0.2, close_reason='MANUAL_CLOSE',
                no_close=bool(kw.get('no_close')),
                fill_price=kw.get('fill_price', entry),
                requested_entry=kw.get('requested_entry', entry))
            gt_trades[tid] = {
                'tradeKey': key, 'lifecycleId': f'actual-{tid}',
                'instrument': instrument, 'direction': 'BUY',
                'accountType': 'DEMO' if conn_key == 'conn-demo' else 'LIVE',
                'exported': False, 'skipReason': reason,
                'openedAtISO': iso(opened), 'candleCount': 0,
            }
            skip_counts[reason] = skip_counts.get(reason, 0) + 1

        # ── APG-006 §2 lifecycle-window regression cases ────────────────────
        # b-incl240: inclusive +240-minute boundary (eligibility AND aggregation)
        b_open = datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)
        b_entry = 0.65500
        conn_id = self.gt['connections']['conn-demo']['id']
        pip = pip_size('AUDUSD')
        self.insert_trade_window(conn_id, 'AUDUSD', b_open, 240, b_entry, 0.0)
        m5_rows = self.insert_m5_window(conn_id, 'AUDUSD', b_open, 240, b_entry)
        b_fill = round_price(b_entry + 0.5 * pip, 'AUDUSD')  # adverse BUY slippage
        tid, closed_at = self.create_trade(
            key='b-incl240', conn_key='conn-demo', instrument='AUDUSD',
            direction='BUY', opened=b_open, hold_min=30, lot=0.30,
            entry=b_entry, stop=0.65380, tp=0.65680, exit_price=0.65590,
            realized=41.5, commission=-4.2, swap=-0.1,
            close_reason='AI_CLOSE_SIGNAL', fill_price=b_fill,
            requested_entry=b_entry)
        self.create_apg_decision('b-incl240', tid, 10, 'PEAK_GIVEBACK_RISK', 'TIGHTEN_TRAIL')
        self.create_apg_decision('b-incl240', tid, 22, 'RECOVERY', 'HOLD')
        self.create_ati_decision('b-incl240', tid, 15, 'ATH', 'MAINTAIN', 'trend_intact')
        gt_trades[tid] = {
            'tradeKey': 'b-incl240', 'lifecycleId': f'actual-{tid}',
            'instrument': 'AUDUSD', 'direction': 'BUY', 'accountType': 'DEMO',
            'exported': True, 'skipReason': None,
            'openedAtISO': iso(b_open), 'closedAtISO': iso(closed_at),
            'entry': b_fill, 'stop': 0.65380, 'tp': 0.65680,
            'exitPrice': 0.65590, 'realized': 41.5, 'commission': -4.2,
            'swap': -0.1, 'lot': 0.30, 'closeReason': 'AI_CLOSE_SIGNAL',
            'accountCurrency': 'USD', 'initialRisk': None, 'strategyRoute': None,
            'candleCount': 240, 'candlesRaw': 240, 'nativeCandleCount': 240,
            'm5CandleCount': m5_rows,
            'candleSpread': round(0.8 * pip, 6),
            'boundaryCase': 'inclusive240',
            'requestedEntry': b_entry, 'fillPrice': b_fill,
            'slippageSigned': round(0.5 * pip, 6),
            'apgShadowCount': 2, 'atiShadowCount': 1,
        }
        exported_demo += 1

        # b-atopen: only pre-entry/at-entry candles — must NOT qualify (look-ahead)
        a_open = datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)
        a_entry = 0.65500
        conn_id = self.gt['connections']['conn-live']['id']
        for m in range(5, -1, -1):  # opened-5 .. opened (inclusive) — 6 candles
            self.insert_single_candle(conn_id, 'AUDUSD',
                                      a_open - timedelta(minutes=m), a_entry)
        tid, closed_at = self.create_trade(
            key='b-atopen', conn_key='conn-live', instrument='AUDUSD',
            direction='SELL', opened=a_open, hold_min=25, lot=0.20,
            entry=a_entry, stop=0.65620, tp=0.65340, exit_price=0.65560,
            realized=-18.0, commission=-3.5, swap=0.0,
            close_reason='STOP_LOSS_HIT', fill_price=a_entry,
            requested_entry=a_entry)
        gt_trades[tid] = {
            'tradeKey': 'b-atopen', 'lifecycleId': f'actual-{tid}',
            'instrument': 'AUDUSD', 'direction': 'SELL', 'accountType': 'LIVE',
            'exported': False, 'skipReason': 'NO_POST_ENTRY_CANDLES',
            'boundaryCase': 'at-open-excluded', 'candleCount': 0,
        }
        skip_counts['NO_POST_ENTRY_CANDLES'] = skip_counts.get('NO_POST_ENTRY_CANDLES', 0) + 1

        # b-gap: mid-window 60-minute gap + far-future decoy at +300min
        g_open = datetime(2026, 12, 19, 12, 0, tzinfo=timezone.utc)
        g_entry = 1.34500
        conn_id = self.gt['connections']['conn-demo']['id']
        self.insert_trade_window(conn_id, 'USDCAD', g_open, 30, g_entry, 0.05)
        self.insert_trade_window(conn_id, 'USDCAD',
                                 g_open + timedelta(minutes=90), 60, g_entry, -0.05)
        m5_rows = self.insert_m5_window(conn_id, 'USDCAD', g_open, 240, g_entry)
        self.insert_single_candle(conn_id, 'USDCAD',
                                  g_open + timedelta(minutes=300), g_entry)  # decoy
        g_fill = round_price(g_entry + 0.4 * pip_size('USDCAD'), 'USDCAD')
        tid, closed_at = self.create_trade(
            key='b-gap', conn_key='conn-demo', instrument='USDCAD',
            direction='SELL', opened=g_open, hold_min=100, lot=0.40,
            entry=g_entry, stop=1.34680, tp=1.34280, exit_price=1.34420,
            realized=28.0, commission=-4.0, swap=-0.1,
            close_reason='AI_CLOSE_SIGNAL', fill_price=g_fill,
            requested_entry=g_entry)
        self.create_ati_decision('b-gap', tid, 20, 'PST', 'MAINTAIN',
                                 'swing_target_intact', base=g_open)
        gt_trades[tid] = {
            'tradeKey': 'b-gap', 'lifecycleId': f'actual-{tid}',
            'instrument': 'USDCAD', 'direction': 'SELL', 'accountType': 'DEMO',
            'exported': True, 'skipReason': None,
            'openedAtISO': iso(g_open), 'closedAtISO': iso(closed_at),
            'entry': g_fill, 'stop': 1.34680, 'tp': 1.34280,
            'exitPrice': 1.34420, 'realized': 28.0, 'commission': -4.0,
            'swap': -0.1, 'lot': 0.40, 'closeReason': 'AI_CLOSE_SIGNAL',
            'accountCurrency': 'USD', 'initialRisk': None, 'strategyRoute': None,
            'candleCount': 90, 'candlesRaw': 90, 'nativeCandleCount': 90,
            'm5CandleCount': m5_rows,
            'candleSpread': round(0.8 * pip_size('USDCAD'), 6),
            'gapCase': True,
            'requestedEntry': g_entry, 'fillPrice': g_fill,
            'slippageSigned': round(-0.4 * pip_size('USDCAD'), 6),
            'apgShadowCount': 0, 'atiShadowCount': 1,
        }
        exported_demo += 1

        # b-empty: no candle rows at all — clean skip, empty lifecycle handling
        e_open = datetime(2026, 12, 19, 12, 0, tzinfo=timezone.utc)
        tid, closed_at = self.create_trade(
            key='b-empty', conn_key='conn-live', instrument='USDCAD',
            direction='BUY', opened=e_open, hold_min=45, lot=0.15,
            entry=1.34500, stop=1.34320, tp=1.34720, exit_price=1.34410,
            realized=-22.0, commission=-3.0, swap=0.0,
            close_reason='STOP_LOSS_HIT', fill_price=1.34500,
            requested_entry=1.34500)
        gt_trades[tid] = {
            'tradeKey': 'b-empty', 'lifecycleId': f'actual-{tid}',
            'instrument': 'USDCAD', 'direction': 'BUY', 'accountType': 'LIVE',
            'exported': False, 'skipReason': 'NO_POST_ENTRY_CANDLES',
            'candleCount': 0,
        }
        skip_counts['NO_POST_ENTRY_CANDLES'] = skip_counts.get('NO_POST_ENTRY_CANDLES', 0) + 1

        # out-of-window CLOSED complete trade (Nov) — not counted at all
        tid, _ = self.create_trade(
            key='s-outwindow', conn_key='conn-demo', instrument='GBPUSD',
            direction='SELL', opened=datetime(2026, 11, 14, 9, 0, tzinfo=timezone.utc),
            hold_min=1440, lot=0.5, entry=1.2700, stop=1.2720, tp=1.2660,
            exit_price=1.2690, realized=42.0, commission=-6.0, swap=-0.3,
            close_reason='TAKE_PROFIT_HIT',
            closed=datetime(2026, 11, 15, 9, 0, tzinfo=timezone.utc))
        conn_id = self.gt['connections']['conn-demo']['id']
        self.insert_trade_window(conn_id, 'GBPUSD',
                                 datetime(2026, 11, 14, 9, 0, tzinfo=timezone.utc),
                                 60, 1.2700, 0.0)
        gt_trades[tid] = {'tradeKey': 's-outwindow', 'lifecycleId': f'actual-{tid}',
                          'accountType': 'DEMO', 'exported': False,
                          'skipReason': 'OUT_OF_WINDOW', 'candleCount': 0}

        # OPEN trade in window — not counted (status filter)
        tid, _ = self.create_trade(
            key='s-open', conn_key='conn-demo', instrument='USDJPY',
            direction='BUY', opened=datetime(2026, 12, 19, 7, 0, tzinfo=timezone.utc),
            hold_min=0, lot=0.2, entry=151.00, stop=150.80, tp=151.40,
            exit_price=None, realized=None, commission=None, swap=None,
            close_reason=None, status='OPEN', no_close=True)
        gt_trades[tid] = {'tradeKey': 's-open', 'lifecycleId': f'actual-{tid}',
                          'accountType': 'DEMO', 'exported': False,
                          'skipReason': 'NOT_CLOSED', 'candleCount': 0}

        # complete CLOSED trade on the MT5 connection — excluded by broker filter
        tid, _ = self.create_trade(
            key='s-mt5', conn_key='conn-mt5', instrument='EURUSD',
            direction='BUY', opened=datetime(2026, 12, 19, 9, 0, tzinfo=timezone.utc),
            hold_min=30, lot=0.3, entry=1.0830, stop=1.0810, tp=1.0860,
            exit_price=1.0850, realized=18.0, commission=-4.0, swap=-0.1,
            close_reason='TAKE_PROFIT_HIT')
        gt_trades[tid] = {'tradeKey': 's-mt5', 'lifecycleId': f'actual-{tid}',
                          'accountType': 'DEMO', 'exported': False,
                          'skipReason': 'NON_CTRADER_BROKER', 'candleCount': 0}

        # ── APG-006 SECURITY-CLOSURE priority-window case (02-export path) ───
        # A complete CLOSED trade INSIDE the 2026-12-21..23 priority window on
        # a registered connection, with three post-entry checkpoint shadow
        # observations. It is OUTSIDE the ati1/apg4 export window (Dec 1-20)
        # so the §2 expectations above are unchanged; the APG-002 priority
        # CSV must export exactly this trade (pseudonymized) and its
        # checkpoints.
        p_open = datetime(2026, 12, 21, 10, 0, tzinfo=timezone.utc)
        p_entry = 0.89300  # USDCHF
        conn_id = self.gt['connections']['conn-demo']['id']
        self.insert_trade_window(conn_id, 'USDCHF', p_open, 60, p_entry, 0.02)
        p_tid, _ = self.create_trade(
            key='p-priority', conn_key='conn-demo', instrument='USDCHF',
            direction='SELL', opened=p_open, hold_min=45, lot=0.30,
            entry=p_entry, stop=p_entry + 0.00100, tp=p_entry - 0.00200,
            exit_price=p_entry - 0.00090, realized=27.0,
            commission=-4.1, swap=0.0, close_reason='AI_CLOSE_SIGNAL',
            fill_price=p_entry, requested_entry=p_entry)
        for cm, state, prob, cur_r, act in (
                (5, 'GIVEBACK_WATCH', 0.61, 0.42, 'MAINTAIN'),
                (15, 'RECOVERY', 0.38, 0.71, 'MAINTAIN'),
                (30, 'TREND_INTACT', 0.22, 0.94, 'MAINTAIN')):
            oid = str(uuid.uuid5(uuid.NAMESPACE_URL,
                                 f'irexpro-r3:pese:p-priority:{cm}'))
            self.gt.setdefault('identifiersToScrub', []).append(oid)
            self.conn.run(
                """INSERT INTO trading.post_entry_shadow_observations
                     (id, user_id, trade_id, trade_intent_id,
                      execution_broker_connection_id, artifact,
                      checkpoint_minutes, checkpoint_at, evaluated_at, state,
                      reason, probability, threshold, current_r,
                      eligible_profit_state, action, response,
                      execution_authority, modifies_execution)
                   VALUES (:id, :u, :tid, :ti, :bc, 'APG_POST_ENTRY_SHADOW',
                           :cm, :cat, :cat, :state, 'fixture checkpoint',
                           :prob, 0.5, :cur_r, true, :act,
                           '{"fixture": true}'::jsonb, 'NONE', false)""",
                id=oid, u=FIXTURE_USER, tid=p_tid,
                ti=str(uuid.uuid5(uuid.NAMESPACE_URL, 'irexpro-r3:intent:p-priority')),
                bc=conn_id, cm=cm, cat=p_open + timedelta(minutes=cm),
                state=state, prob=prob, cur_r=cur_r, act=act)
        gt_trades[p_tid] = {
            'tradeKey': 'p-priority', 'lifecycleId': f'actual-{p_tid}',
            'instrument': 'USDCHF', 'direction': 'SELL', 'accountType': 'DEMO',
            'exported': False, 'skipReason': 'OUT_OF_WINDOW',
            'priorityWindowTrade': True, 'checkpointCount': 3,
            'candleCount': 60,
        }

        # ── APG-006 SECURITY-CLOSURE adversarial scope cases ─────────────────
        # Four COMPLETE, in-window, cTrader trades that are fully exportable
        # in every respect EXCEPT authorization. Under the pre-closure design
        # (broker-family filter only) ALL FOUR would have been counted and
        # exported; under SC-1/SC-2 they are invisible to every view, every
        # summary count, and every export file.
        adversarial = [
            # (key, conn_key, account_type, why it must be invisible)
            ('x-other',   'conn-other',   'DEMO', 'UNREGISTERED_OTHER_USER'),
            ('x-revoked', 'conn-revoked', 'LIVE', 'REGISTRATION_REVOKED'),
            ('x-expired', 'conn-expired', 'DEMO', 'REGISTRATION_EXPIRED'),
            ('x-deleted', 'conn-deleted', 'DEMO', 'CONNECTION_SOFT_DELETED'),
        ]
        for i, (key, conn_key, acct, why) in enumerate(adversarial):
            opened = datetime(2026, 12, 19, 14, 0 + i * 5, tzinfo=timezone.utc)
            entry = 0.89200 + i * 0.00020  # USDCHF base
            conn_id = self.gt['connections'][conn_key]['id']
            # full 90-minute native candle history — a genuinely exportable
            # lifecycle if the scope were broken
            self.insert_trade_window(conn_id, 'USDCHF', opened, 90, entry, 0.03)
            self.insert_m5_window(conn_id, 'USDCHF', opened, 90, entry)
            tid, closed_at = self.create_trade(
                key=key, conn_key=conn_key, instrument='USDCHF',
                direction='BUY', opened=opened, hold_min=40, lot=0.25,
                entry=entry, stop=entry - 0.00090, tp=entry + 0.00180,
                exit_price=entry + 0.00060, realized=16.5,
                commission=-3.8, swap=0.0, close_reason='AI_CLOSE_SIGNAL',
                fill_price=entry, requested_entry=entry)
            gt_trades[tid] = {
                'tradeKey': key, 'lifecycleId': f'actual-{tid}',
                'instrument': 'USDCHF', 'direction': 'BUY', 'accountType': acct,
                'exported': False, 'skipReason': 'OUT_OF_SCOPE',
                'adversarialReason': why, 'candleCount': 90,
            }

        self.gt['trades'] = gt_trades
        self.gt['expected'] = {
            'closedTradesInWindow': 24 + len(skip_cases) + 4,
            'exported': 26,
            'exportedDemo': exported_demo,
            'exportedLive': exported_live,
            'skipped': len(skip_cases) + 2,
            'skipCounts': skip_counts,
            'candleCap': 240,
            'oddRouteValue': ROUTE_ODD,
            'takeProfitNullTradeKey': 't23',
            'mixedSourceTradeKey': 't01',
            'capTradeKey': 't00',
            # APG-006 §2 regression keys
            'decoyTradeKey': 's-nocandles',      # only quote at +241min → skipped
            'boundaryTradeKey': 'b-incl240',     # +240min boundary inclusive
            'atOpenTradeKey': 'b-atopen',        # candle AT opened_at → excluded
            'gapTradeKey': 'b-gap',              # mid-window gap + +300min decoy
            'emptyTradeKey': 'b-empty',          # zero candle rows → clean skip
            # APG-006 security-closure regression keys
            'adversarialTradeKeys': ['x-other', 'x-revoked',
                                     'x-expired', 'x-deleted'],
            'adversarialReasons': {
                'x-other':   'UNREGISTERED_OTHER_USER',
                'x-revoked': 'REGISTRATION_REVOKED',
                'x-expired': 'REGISTRATION_EXPIRED',
                'x-deleted': 'CONNECTION_SOFT_DELETED',
            },
            'priorityWindowTradeKey': 'p-priority',   # 2026-12-21..23 window
            'priorityCheckpointCount': 3,
            'scope': {
                'registeredTotal': 5,     # demo, live, revoked, expired, deleted
                'revokedTotal': 1,
                'expiredTotal': 1,
                'authorizedConnections': 2,   # demo + live only
                'authorizedDemo': 1,
                'authorizedLive': 1,
            },
        }
        return self.gt

    def cleanup(self):
        """Remove previous fixture rows (fixture users only: owner A and the
        adversarial owner B).

        The APG/ATI evidence tables are append-only in production (triggers
        trg_apg_evidence_append_only / trg_ati_evidence_append_only block
        DELETE). This is a TEST fixture on a representative database run as
        superuser, so the cleanup bypasses the triggers for the session via
        session_replication_role = replica (superuser-only; no such bypass
        exists or is needed for the read-only export role)."""
        for u in (FIXTURE_USER, OTHER_USER):
            self.conn.run("SET session_replication_role = replica")
            self.conn.run(
                "DELETE FROM trading.apg_decision_evidence WHERE trade_id IN "
                "(SELECT id FROM trading.trades WHERE user_id = :u)", u=u)
            self.conn.run(
                "DELETE FROM trading.ati_decision_evidence WHERE trade_id IN "
                "(SELECT id FROM trading.trades WHERE user_id = :u)", u=u)
            self.conn.run(
                "DELETE FROM trading.post_entry_shadow_observations WHERE user_id = :u", u=u)
            self.conn.run(
                "DELETE FROM trading.ensemble_post_entry_shadow_observations WHERE user_id = :u", u=u)
            self.conn.run("SET session_replication_role = DEFAULT")
            self.conn.run(
                "DELETE FROM market_data.provider_quote_candles WHERE connection_id IN "
                "(SELECT id FROM broker.broker_connections WHERE user_id = :u)", u=u)
            self.conn.run("DELETE FROM trading.capital_allocations WHERE user_id = :u", u=u)
            self.conn.run("DELETE FROM trading.trade_intents WHERE user_id = :u", u=u)
            self.conn.run("DELETE FROM trading.trades WHERE user_id = :u", u=u)
        # scope registrations cascade with their connections (FK ON DELETE
        # CASCADE); sweep any stragglers defensively (superuser, test DB only).
        # Tolerate a fresh database where 01-create-readonly-role.sql has not
        # created the scope table yet (the pipeline always creates it first).
        has_scope = self.conn.run(
            "SELECT to_regclass('trading.apg_research_export_scope') IS NOT NULL AS ok")
        if has_scope and has_scope[0][0]:
            self.conn.run(
                "DELETE FROM trading.apg_research_export_scope WHERE "
                "owner_user_id IN (:a, :b)", a=FIXTURE_USER, b=OTHER_USER)
        self.conn.run("DELETE FROM broker.broker_connections WHERE user_id IN (:a, :b)",
                      a=FIXTURE_USER, b=OTHER_USER)


def main():
    ap = argparse.ArgumentParser(description='ATI-001 R3 representative fixture builder')
    ap.add_argument('--socket-dir', default='/tmp')
    ap.add_argument('--host', help='TCP host for a disposable test database (default: Unix socket)')
    ap.add_argument('--port', type=int, default=5543)
    ap.add_argument('--user', default='z')
    ap.add_argument('--password', default='')
    ap.add_argument('--database', default='irexpro_r3_export_test')
    ap.add_argument('--ground-truth', required=True)
    args = ap.parse_args()

    transport = ({'host': args.host, 'port': args.port} if args.host else
                 {'unix_sock': f'{args.socket_dir}/.s.PGSQL.{args.port}'})
    conn = pg8000.native.Connection(
        args.user, **transport,
        database=args.database, password=args.password or None, timeout=60)
    try:
        conn.run('BEGIN')
        fx = Fixture(conn)
        gt = fx.build()
        conn.run('COMMIT')
    except Exception:
        conn.run('ROLLBACK')
        raise
    finally:
        conn.close()

    with open(args.ground_truth, 'w') as f:
        json.dump(gt, f, indent=2)
    exp = gt['expected']
    print(f"fixture built: {exp['exported']} exportable "
          f"(DEMO {exp['exportedDemo']} / LIVE {exp['exportedLive']}), "
          f"{exp['skipped']} in-window skips {exp['skipCounts']}, "
          f"+3 exclusions (out-of-window / OPEN / non-ctrader)")
    print(f"ground truth -> {args.ground_truth}")


if __name__ == '__main__':
    main()
