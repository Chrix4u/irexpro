import { Injectable, Logger, Optional } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import {
  BrokerAccountInfo,
  BrokerBalance,
  BrokerCloseAllResult,
  BrokerClosedTrade,
  BrokerConnectionResult,
  BrokerConnectionTestResult,
  BrokerInstrument,
  BrokerMode,
  BrokerOrderModification,
  BrokerOrderRequest,
  BrokerOrderResult,
  BrokerOrderState,
  BrokerPosition,
  BrokerPrice,
  BrokerTradePathDiagnostics,
  DecryptedBrokerCredentials,
  IBrokerAdapter,
  OHLCV,
  RequiredMarginParams,
} from '../interfaces/broker-adapter.interface';
import type { OrderCapabilityDeclaration } from '../interfaces/order-capability';
import { BrokerAdapterError, BrokerErrorCode } from '../interfaces/broker-adapter.errors';
import { ProviderDispatchCertainty } from '../interfaces/provider-dispatch-certainty';
import { PaperBrokerStateService } from '../services/paper-broker-state.service';
import { LivePaperMarketDataService } from '../services/live-paper-market-data.service';

/**
 * PaperBrokerAdapter — safe simulated broker for paper trading only.
 *
 * PAPER_ONLY:
 * - Never calls any external broker API.
 * - Never places real orders.
 * - Deterministic simulation (no Math.random, no Date.now — clock-injected).
 * - Cannot be enabled for live trading.
 * - liveTradingEnabled is always false.
 *
 * Sprint 50 PR-4 — HONEST PROVIDER STATE: the adapter tracks the orders and
 * positions it "fills" in-memory so its read surface (listOrders/
 * getOrderById/getOpenPositions/getPositionById/getClosedTrades/closeOrder)
 * reflects the simulated account truthfully. Reconciliation against a paper
 * connection therefore observes real (simulated) provider state.
 *
 * Sprint 51 PR-7 — CONTRACT-SUITE HARDENING: every data operation fails
 * closed with BrokerAdapterError(NOT_CONNECTED) before connect(), matching
 * the shared adapter contract suite (Directive §AN #1). The resting order
 * state carries the caller's clientOrderId (idempotencyKey fallback) so
 * idempotency passthrough is observable on the read surface.
 *
 * Sprint 56 paper-lifecycle (merged onto the new-main interface): the
 * adapter runs a REALISTIC, fully deterministic order lifecycle. Note that
 * capabilities are owned by the broker CATALOG (Directive §M) — the adapter
 * declares none itself; it truthfully implements the trading surface the
 * catalog attributes to it.
 *
 * ENGINE SEMANTICS (documented contract of the simulation):
 * - Single instrument EURUSD (bid/ask, 5 digits, fixed 1-pip spread).
 * - Determinism rules: the price walk is a fixed documented step sequence
 *   (constructor-injectable for specs); time comes from an injectable clock
 *   (default: fixed epoch + 1s per tick); ALL money math is exact BigInt
 *   decimal-string math — never floats, never Date.now, never Math.random.
 * - MARKET orders fill immediately at the quote MID — the deterministic
 *   '1.10005' paper fill pinned by the adapter's historical contract.
 *   Manual closes (closeOrder/closeAllOrders) also execute at the mid, so
 *   an open-and-close with no intervening tick books exactly flat P&L.
 * - LIMIT/STOP/STOP_LIMIT place WORKING orders (PENDING result) evaluated on
 *   every market tick: BUY LIMIT fills when ask ≤ limitPrice, SELL LIMIT when
 *   bid ≥ limitPrice, BUY STOP when ask ≥ stopPrice, SELL STOP when bid ≤
 *   stopPrice; STOP_LIMIT triggers like STOP and then fills like LIMIT — if
 *   the price moves away before the limit fill the order stays working (the
 *   honest stop-limit miss).
 * - Working-order fills execute at the prevailing quote side (BUY fills at
 *   the ask, SELL at the bid — never worse than a resting limit).
 * - SL/TP close exactly at the protection level (resting orders; the sim
 *   does not model stop-gap slippage on protection levels).
 * - Only getCurrentPrice() advances the market (one deterministic tick + one
 *   second of simulated time, then the evaluation engine runs). Account and
 *   position reads are pure snapshots — they never move the market, and
 *   placing orders never ticks it either.
 * - Per tick: existing positions' SL/TP are evaluated first (SL before TP —
 *   conservative), then working orders in placement order. A position created
 *   by a fill this tick is first evaluated on the NEXT tick.
 * - One order = one position (no netting, no VWAP on partial adds). Partial
 *   closes reduce the position and book a closed trade for the reduced part.
 * - Balance starts at 10,000.00 USD; realized P&L adjusts the balance;
 *   equity = balance + Σ rounded unrealized (the books reconcile); margin =
 *   units × entry price / 100 locked at fill, consistent with
 *   getRequiredMargin's lot × contractSize × price / leverage formula;
 *   money is rendered at 2 fractional digits (half-up).
 * - Margin realism: MARKET orders that cannot be covered by free margin fail
 *   closed with INSUFFICIENT_MARGIN; WORKING orders that cannot be covered at
 *   fill time transition to a terminal REJECTED state (no caller to notify).
 * - Idempotency: TRUE dedupe — a repeat placeOrder with the same
 *   clientOrderId (or idempotencyKey when no clientOrderId is supplied)
 *   returns the ORIGINAL placement result verbatim (no new order, no new
 *   fill). The key is stored on the internal order record and embedded in
 *   its synthesized comment field.
 * - cancelOrder is a CONCRETE method (not part of IBrokerAdapter — the
 *   interface carries no cancel surface; harnesses and specs narrow to the
 *   concrete class to cancel a pending order). Unknown/non-working ids map
 *   to POSITION_NOT_FOUND with a clear message (the BrokerErrorCode set has
 *   no ORDER_NOT_FOUND — documented honest choice, same mapping as the
 *   OANDA sibling).
 * - closeOrder on an unknown id fails honestly with a REJECTED result (no
 *   silent success); working-order ids are rejected with a pointer to
 *   cancelOrder.
 * - closeAllOrders closes POSITIONS only (kill-switch semantics: open
 *   exposure), books them as closeReason SYSTEM, and leaves working orders
 *   untouched — cancelOrder is the honest path for those.
 * - Connection lifecycle: paper-account state persists for the adapter
 *   instance's lifetime; reconnects (e.g. periodic health checks) never wipe
 *   orders, positions, history, or balance.
 *
 * Use cases:
 * - Paper-mode end-to-end signal pipeline tests
 * - Development/CI testing without real broker credentials
 * - Verifying the Strategy → Risk → Execution → Reconciliation pathway
 *
 * See: docs/architecture/09-broker-integration-architecture.md
 */

// ─── Deterministic simulation constants ──────────────────────────────────────

const PAPER_INSTRUMENT = 'EURUSD';
const PAPER_ACCOUNT_ID = 'paper-account-001';
const PAPER_CURRENCY = 'USD';
const PAPER_LEVERAGE = 100;
const PAPER_STARTING_BALANCE = '10000.00';
/** Money is rendered at 2 fractional digits (account currency, half-up). */
const PAPER_MONEY_SCALE = 2;
/** Price scale for EURUSD (5-digit pricing). */
const PAPER_PRICE_SCALE = 5;
/** Fixed 1-pip spread (in price-scale units): bid 1.10000 / ask 1.10010. */
const PAPER_SPREAD_UNITS = 10n;
/**
 * Default deterministic tick step sequence: alternating +2 / −1 pips per tick
 * (net +0.5 pips per tick — a slow upward drift). The feed is
 * constructor-injectable, so specs script falling sequences to exercise the
 * mirrored SELL-side paths.
 */
const PAPER_TICK_STEPS_UNITS = [20n, -10n];
/** Each market tick advances simulated time by one second. */
const PAPER_TICK_DURATION_MS = 1_000;
const PAPER_TIMEFRAME_MS: Record<string, number> = {
  M1: 60_000,
  M5: 5 * 60_000,
  M15: 15 * 60_000,
  M30: 30 * 60_000,
  H1: 60 * 60_000,
  H4: 4 * 60 * 60_000,
  D1: 24 * 60 * 60_000,
};
/** Fixed deterministic clock epoch (no Date.now — CI-stable). */
const PAPER_CLOCK_BASE_EPOCH_MS = Date.UTC(2024, 0, 2, 3, 4, 5);
const PAPER_CONTRACT_SIZE = '100000';
const PAPER_MIN_LOT = '0.01';
const PAPER_MAX_LOT = '100.00';
/** One lot = 100,000 units; one lot step (0.01) = 1,000 units. */
const PAPER_UNITS_PER_LOT = 100_000n;
const PAPER_UNITS_PER_LOT_STEP = 1_000n;

/** The normalized order kinds of the Sprint 50 PR-3 order model. */
type PaperOrderKind = NonNullable<BrokerOrderRequest['orderKind']>;

const PAPER_ORDER_KINDS: readonly PaperOrderKind[] = ['MARKET', 'LIMIT', 'STOP', 'STOP_LIMIT'];

// ─── Injectable simulation seams (feed + clock) ───────────────────────────────

/** A bid/ask quote as decimal strings (5-digit EURUSD pricing). */
export interface PaperQuote {
  bid: string;
  ask: string;
  /** Mark observation metadata when known. */
  timestamp?: Date;
  /** Mark provenance for live, candle-fallback, or deterministic simulation. */
  source?: 'STREAM' | 'REST_M5' | 'PROVIDER' | 'SIMULATED';
}

/**
 * Deterministic price feed seam. The adapter drives the market through
 * tick(); quote() is a pure read of the current (prevailing) quote.
 */
export abstract class PaperPriceFeed {
  /** Current quote without advancing the walk (pure read). */
  abstract quote(): PaperQuote;
  /** Advance the walk one deterministic step and return the new quote. */
  abstract tick(): PaperQuote;
}

/**
 * Default price feed: the classic 1.10000/1.10010 quote with a documented
 * deterministic step sequence (alternating +2/−1 pips per tick).
 */
export class DeterministicPaperPriceFeed extends PaperPriceFeed {
  private bidUnits = 110_000n; // 1.10000 in price-scale units
  private stepIndex = 0;

  quote(): PaperQuote {
    return this.format();
  }

  tick(): PaperQuote {
    this.bidUnits += PAPER_TICK_STEPS_UNITS[this.stepIndex % PAPER_TICK_STEPS_UNITS.length]!;
    this.stepIndex += 1;
    return this.format();
  }

  restoreTickCounter(tickCounter: number): void {
    if (!Number.isSafeInteger(tickCounter) || tickCounter < 0) {
      throw new Error('Paper feed tick counter must be a non-negative safe integer');
    }
    const cycleLength = PAPER_TICK_STEPS_UNITS.length;
    const cycleSum = PAPER_TICK_STEPS_UNITS.reduce((sum, step) => sum + step, 0n);
    const completeCycles = Math.floor(tickCounter / cycleLength);
    const remainder = tickCounter % cycleLength;
    let bidUnits = 110_000n + cycleSum * BigInt(completeCycles);
    for (let index = 0; index < remainder; index += 1) {
      bidUnits += PAPER_TICK_STEPS_UNITS[index]!;
    }
    this.bidUnits = bidUnits;
    this.stepIndex = tickCounter;
  }

  private format(): PaperQuote {
    return {
      bid: formatScaledDecimal(this.bidUnits, PAPER_PRICE_SCALE),
      ask: formatScaledDecimal(this.bidUnits + PAPER_SPREAD_UNITS, PAPER_PRICE_SCALE),
    };
  }
}

interface PaperReplayRow {
  timestamp: Date;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  tickVolume: string;
  spreadPoints: string;
  priceDigits: number;
}

/** Optional real-market USDJPY M1 replay for Research PAPER UAT only. */
class CsvReplayPaperPriceFeed extends PaperPriceFeed {
  readonly instrument = 'USDJPY';
  private readonly rows: PaperReplayRow[];
  private readonly startCursor: number;
  private cursor: number;

  constructor(path: string, replayStartIso: string) {
    super();
    const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/);
    if (lines.length < 3) throw new Error('Paper replay CSV has insufficient rows');
    const headers = lines[0]!.split(',');
    const idx = Object.fromEntries(headers.map((h, i) => [h.trim(), i]));
    const required = [
      'timestamp',
      'open',
      'high',
      'low',
      'close',
      'volume',
      'tick_volume',
      'spread_points',
      'price_digits',
    ];
    for (const name of required)
      if (idx[name] === undefined) throw new Error(`Paper replay CSV missing ${name}`);
    this.rows = lines
      .slice(1)
      .filter(Boolean)
      .map((line) => {
        const c = line.split(',');
        return {
          timestamp: new Date(c[idx.timestamp]!),
          open: c[idx.open]!,
          high: c[idx.high]!,
          low: c[idx.low]!,
          close: c[idx.close]!,
          volume: c[idx.volume] || c[idx.tick_volume] || '0',
          tickVolume: c[idx.tick_volume] || c[idx.volume] || '0',
          spreadPoints: c[idx.spread_points] || '0',
          priceDigits: Number(c[idx.price_digits] || '3'),
        };
      });
    const replayStart = new Date(replayStartIso).getTime();
    const first = this.rows.findIndex((row) => row.timestamp.getTime() >= replayStart);
    if (first <= 0) throw new Error('Paper replay start requires prior context row');
    this.cursor = first - 1;
    this.startCursor = this.cursor;
  }

  quote(): PaperQuote {
    return this.quoteFor(this.rows[this.cursor]!);
  }
  tick(): PaperQuote {
    if (this.cursor < this.rows.length - 1) this.cursor += 1;
    return this.quote();
  }
  restoreTickCounter(tickCounter: number): void {
    if (!Number.isSafeInteger(tickCounter) || tickCounter < 0) {
      throw new Error('Paper replay tick counter must be a non-negative safe integer');
    }
    this.cursor = Math.min(this.rows.length - 1, this.startCursor + tickCounter);
  }
  now(): Date {
    return new Date(this.rows[this.cursor]!.timestamp);
  }
  digits(): number {
    return this.rows[this.cursor]!.priceDigits;
  }

  ohlcv(timeframe: string, count: number): OHLCV[] {
    const spacingMs = PAPER_TIMEFRAME_MS[timeframe];
    if (!spacingMs)
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `Unsupported paper-market timeframe: ${timeframe}`,
      );
    const source = this.rows.slice(0, this.cursor + 1);
    const buckets = new Map<number, PaperReplayRow[]>();
    for (const row of source) {
      const key = Math.floor(row.timestamp.getTime() / spacingMs) * spacingMs;
      const bucket = buckets.get(key) ?? [];
      bucket.push(row);
      buckets.set(key, bucket);
    }
    const requiredRows = Math.max(1, Math.trunc(spacingMs / 60_000));
    return Array.from(buckets.entries())
      .sort((a, b) => a[0] - b[0])
      .filter(([, rows]) => rows.length === requiredRows)
      .slice(-count)
      .map(([key, rows]) => {
        const first = rows[0]!,
          last = rows[rows.length - 1]!;
        const high = Math.max(...rows.map((r) => Number(r.high)));
        const low = Math.min(...rows.map((r) => Number(r.low)));
        const volume = rows.reduce((sum, r) => sum + Number(r.volume || 0), 0);
        const ticks = rows.reduce((sum, r) => sum + Number(r.tickVolume || 0), 0);
        return {
          timestamp: new Date(key),
          open: first.open,
          high: high.toFixed(last.priceDigits),
          low: low.toFixed(last.priceDigits),
          close: last.close,
          volume: String(volume),
          tickVolume: String(ticks),
          spreadPoints: last.spreadPoints,
          priceDigits: last.priceDigits,
          brokerTime: last.timestamp.toISOString(),
        };
      });
  }

  private quoteFor(row: PaperReplayRow): PaperQuote {
    const digits = row.priceDigits;
    const mid = Number(row.close);
    const spread = Number(row.spreadPoints || '0') * 10 ** -digits;
    const renderDigits = Math.min(8, digits + 1);
    return {
      bid: (mid - spread / 2).toFixed(renderDigits),
      ask: (mid + spread / 2).toFixed(renderDigits),
    };
  }
}

/** Deterministic clock seam (no Date.now anywhere in the engine). */
export abstract class PaperClock {
  /** Current simulated time (pure read). */
  abstract now(): Date;
  /** Advance simulated time by `ms` milliseconds. */
  abstract advance(ms: number): void;
}

/** Default clock: fixed epoch, advanced only by market ticks (1s per tick). */
export class DeterministicPaperClock extends PaperClock {
  private offsetMs = 0;

  now(): Date {
    return new Date(PAPER_CLOCK_BASE_EPOCH_MS + this.offsetMs);
  }

  advance(ms: number): void {
    this.offsetMs += Math.max(0, Math.trunc(ms));
  }

  restoreTickCounter(tickCounter: number): void {
    if (!Number.isSafeInteger(tickCounter) || tickCounter < 0) {
      throw new Error('Paper clock tick counter must be a non-negative safe integer');
    }
    this.offsetMs = tickCounter * PAPER_TICK_DURATION_MS;
  }
}

// ─── Exact decimal-string arithmetic (BigInt only — never floats) ─────────────

interface ScaledDecimal {
  digits: bigint;
  scale: number;
  negative: boolean;
}

function parseScaledDecimal(value: string, field: string, code: BrokerErrorCode): ScaledDecimal {
  if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value.trim())) {
    throw new BrokerAdapterError(code, `Field "${field}" is not a decimal string: "${value}".`);
  }
  const trimmed = value.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart, fracPart = ''] = unsigned.split('.');
  return { digits: BigInt(intPart + fracPart), scale: fracPart.length, negative };
}

function formatScaledDecimal(digits: bigint, scale: number): string {
  const negative = digits < 0n;
  const abs = negative ? -digits : digits;
  if (scale === 0) {
    return (negative ? '-' : '') + abs.toString();
  }
  const pow = 10n ** BigInt(scale);
  const whole = abs / pow;
  const frac = (abs % pow).toString().padStart(scale, '0');
  return (negative ? '-' : '') + whole.toString() + '.' + frac;
}

function signedDigits(d: ScaledDecimal): bigint {
  return d.negative ? -d.digits : d.digits;
}

function alignScales(
  a: ScaledDecimal,
  b: ScaledDecimal,
): { digitsA: bigint; digitsB: bigint; scale: number } {
  const scale = Math.max(a.scale, b.scale);
  return {
    digitsA: a.digits * 10n ** BigInt(scale - a.scale),
    digitsB: b.digits * 10n ** BigInt(scale - b.scale),
    scale,
  };
}

/** Exact addition of two decimal strings. */
function addDecimalStrings(a: string, b: string): string {
  const sa = parseScaledDecimal(a, 'a', BrokerErrorCode.BROKER_SERVER_ERROR);
  const sb = parseScaledDecimal(b, 'b', BrokerErrorCode.BROKER_SERVER_ERROR);
  const { digitsA, digitsB, scale } = alignScales(sa, sb);
  return formatScaledDecimal(
    (sa.negative ? -digitsA : digitsA) + (sb.negative ? -digitsB : digitsB),
    scale,
  );
}

/** Exact subtraction of two decimal strings. */
function subtractDecimalStrings(a: string, b: string): string {
  const sa = parseScaledDecimal(a, 'a', BrokerErrorCode.BROKER_SERVER_ERROR);
  const sb = parseScaledDecimal(b, 'b', BrokerErrorCode.BROKER_SERVER_ERROR);
  const { digitsA, digitsB, scale } = alignScales(sa, sb);
  return formatScaledDecimal(
    (sa.negative ? -digitsA : digitsA) - (sb.negative ? -digitsB : digitsB),
    scale,
  );
}

/** Exact multiplication of two decimal strings (scales add). */
function multiplyDecimalStrings(a: string, b: string): string {
  const sa = parseScaledDecimal(a, 'a', BrokerErrorCode.BROKER_SERVER_ERROR);
  const sb = parseScaledDecimal(b, 'b', BrokerErrorCode.BROKER_SERVER_ERROR);
  const product = sa.digits * sb.digits;
  return formatScaledDecimal(sa.negative !== sb.negative ? -product : product, sa.scale + sb.scale);
}

/** Numeric comparison of two decimal strings: −1 | 0 | 1 (sign-aware, exact). */
function compareDecimalStrings(a: string, b: string): number {
  const sa = parseScaledDecimal(a, 'a', BrokerErrorCode.BROKER_SERVER_ERROR);
  const sb = parseScaledDecimal(b, 'b', BrokerErrorCode.BROKER_SERVER_ERROR);
  const { digitsA, digitsB } = alignScales(sa, sb);
  const va = sa.negative ? -digitsA : digitsA;
  const vb = sb.negative ? -digitsB : digitsB;
  if (va < vb) return -1;
  if (va > vb) return 1;
  return 0;
}

/** True for '', '0', '0.00' — the "no SL/TP" convention. */
function isZeroLevel(value: string): boolean {
  try {
    return parseScaledDecimal(value, 'level', BrokerErrorCode.INVALID_PRICE).digits === 0n;
  } catch {
    return false;
  }
}

/**
 * Round a decimal string half-up (on magnitude) at `scale` fractional digits.
 * Always emits exactly `scale` fractional digits (padded) — money rendering.
 */
function roundHalfUpAtScale(value: string, scale: number): string {
  const parsed = parseScaledDecimal(value, 'value', BrokerErrorCode.BROKER_SERVER_ERROR);
  if (parsed.scale > scale) {
    const pow = 10n ** BigInt(parsed.scale - scale);
    const whole = parsed.digits / pow;
    const remainder = parsed.digits % pow;
    const bumped = remainder * 2n >= pow ? whole + 1n : whole;
    return formatScaledDecimal(parsed.negative ? -bumped : bumped, scale);
  }
  const padded = parsed.digits * 10n ** BigInt(scale - parsed.scale);
  return formatScaledDecimal(parsed.negative ? -padded : padded, scale);
}

/** Exact division by 10^places (scale grows — always representable). */
function divideByPowerOfTen(value: string, places: number): string {
  const parsed = parseScaledDecimal(value, 'value', BrokerErrorCode.BROKER_SERVER_ERROR);
  return formatScaledDecimal(signedDigits(parsed), parsed.scale + places);
}

/** a ÷ b rounded half-up (on magnitude) at `scale` fractional digits (padded). */
function divideDecimalStrings(a: string, b: string, scale: number): string {
  const sa = parseScaledDecimal(a, 'a', BrokerErrorCode.BROKER_SERVER_ERROR);
  const sb = parseScaledDecimal(b, 'b', BrokerErrorCode.BROKER_SERVER_ERROR);
  const aligned = alignScales(sa, sb);
  const num = signedDigits({ ...sa, digits: aligned.digitsA });
  const den = signedDigits({ ...sb, digits: aligned.digitsB });
  if (den === 0n) {
    throw new BrokerAdapterError(BrokerErrorCode.BROKER_SERVER_ERROR, 'Division by zero.');
  }
  const negative = num < 0n !== den < 0n;
  const absNum = num < 0n ? -num : num;
  const absDen = den < 0n ? -den : den;
  const factor = 10n ** BigInt(scale);
  const quotient = (absNum * factor * 2n + absDen) / (2n * absDen);
  return formatScaledDecimal(negative ? -quotient : quotient, scale);
}

/** Money rendering: 2 fractional digits, half-up. */
function toMoney(value: string): string {
  return roundHalfUpAtScale(value, PAPER_MONEY_SCALE);
}

/** The mid of a quote — the paper engine's MARKET/manual-close fill price. */
function quoteMid(quote: PaperQuote): string {
  const scale = Math.max(
    (quote.bid.split('.')[1] ?? '').length,
    (quote.ask.split('.')[1] ?? '').length,
  );
  return divideDecimalStrings(addDecimalStrings(quote.bid, quote.ask), '2', scale);
}

/**
 * Lot string → unsigned integer units (1 lot = 100,000 units). Accepts any
 * decimal spelling that is an exact multiple of the 0.01 lot step by VALUE
 * ('0.5000' is the same trade as '0.50'); the caller's spelling is preserved
 * on the position surface.
 */
function lotSizeToUnits(lotSize: string): bigint {
  const lot = parseScaledDecimal(lotSize, 'lotSize', BrokerErrorCode.INVALID_LOT_SIZE);
  const scaled = lot.digits * PAPER_UNITS_PER_LOT;
  const divisor = 10n ** BigInt(lot.scale);
  if (scaled % divisor !== 0n) {
    throw new BrokerAdapterError(
      BrokerErrorCode.INVALID_LOT_SIZE,
      `lotSize "${lotSize}" is not a multiple of the 0.01 lot step.`,
    );
  }
  const units = scaled / divisor;
  if (units % PAPER_UNITS_PER_LOT_STEP !== 0n) {
    throw new BrokerAdapterError(
      BrokerErrorCode.INVALID_LOT_SIZE,
      `lotSize "${lotSize}" is not a multiple of the 0.01 lot step.`,
    );
  }
  return units;
}

export const PAPER_M1_MINIMUM_FORECAST_HOLD_MINUTES = 15;
export const PAPER_M5_MINIMUM_FORECAST_HOLD_MINUTES = 20;

const M1_PAPER_EXECUTION_QUOTE_MAX_AGE_MS = 15_000;

export function paperMinimumForecastHoldMinutes(strategyTimeframe?: string): number {
  return strategyTimeframe?.trim().toUpperCase() === 'M1'
    ? PAPER_M1_MINIMUM_FORECAST_HOLD_MINUTES
    : PAPER_M5_MINIMUM_FORECAST_HOLD_MINUTES;
}

export interface PaperTimeToWorkDecision {
  shouldClose: boolean;
  checkpointMinutes: 5 | 15 | 30 | 60 | null;
  reason:
    | 'INSUFFICIENT_ELAPSED_TIME'
    | 'INVALID_RISK'
    | 'PROFIT_PROTECTION_OWNS_TRADE'
    | 'FORECAST_HORIZON_ACTIVE'
    | 'FAILED_TO_WORK_5M'
    | 'FAILED_TO_WORK_15M'
    | 'FAILED_TO_WORK_30M'
    | 'FAILED_TO_WORK_60M'
    | 'HOLD';
}

export function evaluatePaperTimeToWork(input: {
  elapsedMinutes: number;
  maxFavorablePnl: string;
  currentPnl: string;
  initialRiskPnl: string;
  minimumHoldMinutes?: number;
}): PaperTimeToWorkDecision {
  const hold = (
    reason: PaperTimeToWorkDecision['reason'],
    checkpointMinutes: PaperTimeToWorkDecision['checkpointMinutes'] = null,
  ): PaperTimeToWorkDecision => ({ shouldClose: false, checkpointMinutes, reason });
  try {
    if (!Number.isFinite(input.elapsedMinutes) || input.elapsedMinutes < 5)
      return hold('INSUFFICIENT_ELAPSED_TIME');
    if (compareDecimalStrings(input.initialRiskPnl, '0') <= 0) return hold('INVALID_RISK');
    if (
      Number.isFinite(input.minimumHoldMinutes) &&
      input.minimumHoldMinutes! > 0 &&
      input.elapsedMinutes < input.minimumHoldMinutes!
    ) {
      return hold('FORECAST_HORIZON_ACTIVE');
    }
    const risk = input.initialRiskPnl;
    const peak = input.maxFavorablePnl;
    const current = input.currentPnl;
    if (compareDecimalStrings(peak, multiplyDecimalStrings(risk, '0.50')) >= 0)
      return hold('PROFIT_PROTECTION_OWNS_TRADE');
    if (input.elapsedMinutes >= 60 && compareDecimalStrings(current, '0') <= 0)
      return { shouldClose: true, checkpointMinutes: 60, reason: 'FAILED_TO_WORK_60M' };
    if (
      input.elapsedMinutes >= 30 &&
      compareDecimalStrings(current, multiplyDecimalStrings(risk, '-0.25')) <= 0
    )
      return { shouldClose: true, checkpointMinutes: 30, reason: 'FAILED_TO_WORK_30M' };
    if (
      input.elapsedMinutes >= 15 &&
      compareDecimalStrings(peak, multiplyDecimalStrings(risk, '0.25')) < 0 &&
      compareDecimalStrings(current, multiplyDecimalStrings(risk, '-0.50')) <= 0
    )
      return { shouldClose: true, checkpointMinutes: 15, reason: 'FAILED_TO_WORK_15M' };
    if (
      input.elapsedMinutes >= 5 &&
      compareDecimalStrings(peak, multiplyDecimalStrings(risk, '0.25')) < 0 &&
      compareDecimalStrings(current, multiplyDecimalStrings(risk, '-0.50')) <= 0
    )
      return { shouldClose: true, checkpointMinutes: 5, reason: 'FAILED_TO_WORK_5M' };
    return hold('HOLD');
  } catch {
    return hold('INVALID_RISK');
  }
}

export interface PaperProfitLockDecision {
  armed: boolean;
  shouldClose: boolean;
  retentionFraction: string | null;
  protectedFloorPnl: string | null;
}

/**
 * PAPER-only dynamic profit lock expressed in initial-risk (R) terms.
 *
 * The standard lock arms only after a meaningful favorable excursion (0.50R).
 * Route-specific evidence can require more favorable excursion before arming:
 *   CONFIRMED_REVERSAL -> 1.00R
 *   EARLY_TRANSITION   -> 0.75R
 *   TREND_CONTINUATION / unknown -> standard thresholds below
 * M1 gets one deliberately loose rescue band below the standard threshold:
 *   M1 0.395R–<0.50R peak -> retain 40%
 *   0.50R–<0.75R peak    -> retain 70%
 *   0.75R–<1.00R peak    -> retain 75%
 *   1.00R–<1.50R peak    -> retain 80%
 *   1.50R–<2.00R peak    -> retain 85%
 *   >=2.00R peak          -> retain 90%
 *
 * The M1 rescue band is intentionally much looser than the standard lock: it
 * only prevents a trade that already proved ~0.40R from turning into a full
 * loss. The 0.395R floor is a narrow 0.005R sampling tolerance for the 5-second
 * DEMO/PAPER observation cadence; it does not restore the old 0.30R arm floor
 * that harvested too many tiny wins. Once +0.50R is proven, the existing
 * stronger tiers are unchanged.
 *
 * Invalid/unprovable risk fails closed: no automatic profit-lock exit.
 */
export function evaluatePaperProfitLock(input: {
  maxFavorablePnl: string;
  currentPnl: string;
  initialRiskPnl: string;
  isM1Strategy?: boolean;
  strategyRoute?: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION' | null;
}): PaperProfitLockDecision {
  const disabled: PaperProfitLockDecision = {
    armed: false,
    shouldClose: false,
    retentionFraction: null,
    protectedFloorPnl: null,
  };
  try {
    if (compareDecimalStrings(input.initialRiskPnl, '0') <= 0) return disabled;
    if (compareDecimalStrings(input.maxFavorablePnl, '0') <= 0) return disabled;

    // Let small favorable excursions breathe. Forward PAPER evidence showed
    // that arming at 0.30R repeatedly harvested tiny wins while full SL losses
    // remained ~1R. The default floor therefore stays at +0.50R. M1 alone gets
    // a narrow +0.395R rescue floor: 0.40R remains the economic threshold, with
    // 0.005R tolerance for five-second sampling around that boundary.
    const risk = input.initialRiskPnl;
    const peak = input.maxFavorablePnl;
    if (input.strategyRoute === 'CONFIRMED_REVERSAL' && compareDecimalStrings(peak, risk) < 0)
      return disabled;
    if (
      input.strategyRoute === 'EARLY_TRANSITION' &&
      compareDecimalStrings(peak, multiplyDecimalStrings(risk, '0.75')) < 0
    )
      return disabled;

    const standardArmFloor = multiplyDecimalStrings(risk, '0.50');
    const m1RescueArmFloor = multiplyDecimalStrings(risk, '0.395');
    const standardArmed = compareDecimalStrings(peak, standardArmFloor) >= 0;
    const m1RescueArmed =
      input.isM1Strategy === true &&
      !standardArmed &&
      compareDecimalStrings(peak, m1RescueArmFloor) >= 0;
    if (!standardArmed && !m1RescueArmed) return disabled;

    const retentionFraction = m1RescueArmed
      ? '0.40'
      : compareDecimalStrings(peak, multiplyDecimalStrings(risk, '0.75')) < 0
        ? '0.70'
        : compareDecimalStrings(peak, risk) < 0
          ? '0.75'
          : compareDecimalStrings(peak, multiplyDecimalStrings(risk, '1.50')) < 0
            ? '0.80'
            : compareDecimalStrings(peak, multiplyDecimalStrings(risk, '2.00')) < 0
              ? '0.85'
              : '0.90';
    const protectedFloorPnl = toMoney(multiplyDecimalStrings(peak, retentionFraction));
    return {
      armed: true,
      shouldClose: compareDecimalStrings(input.currentPnl, protectedFloorPnl) <= 0,
      retentionFraction,
      protectedFloorPnl,
    };
  } catch {
    return disabled;
  }
}

// ─── Internal simulation records ──────────────────────────────────────────────

type PaperOrderStatus = 'WORKING' | 'TRIGGERED' | 'FILLED' | 'REJECTED' | 'CANCELLED';

/** A pending order sitting in the working set. */
interface PaperWorkingOrder {
  orderId: string;
  dedupeKey: string;
  /** Synthesized broker comment: user comment + idempotency tag. */
  comment: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  orderKind: PaperOrderKind;
  timeInForce: string;
  limitPrice?: string;
  stopPrice?: string;
  stopLoss: string; // '0' = none
  takeProfit: string; // '0' = none
  minimumForecastHoldMinutes: number;
  status: PaperOrderStatus; // WORKING or TRIGGERED while in the working set
  placedAt: Date;
}

/** An open position (one order = one position, same id, no netting). */
interface PaperPosition {
  positionId: string;
  dedupeKey: string;
  comment: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  /** Remaining units (unsigned integer; reduced by partial closes). */
  units: bigint;
  /** Caller's lot spelling, reduced exactly by partial closes. */
  lotSize: string;
  entryPrice: string;
  stopLoss: string;
  takeProfit: string;
  minimumForecastHoldMinutes: number;
  openedAt: Date;
  /** Initial SL risk in account currency; fixed at fill for R-normalized profit locking. */
  profitLockInitialRiskPnl: string | null;
  pathMaxFavorablePnl: string;
  pathMaxAdversePnl: string;
  pathLatestUnrealisedPnl: string;
  /** Last observed executable exit-side mark; read-only fallback after restart. */
  pathLastMarkPrice: string | null;
  pathPeakObservedAt: Date;
  pathLastObservedAt: Date;
  pathLastMarkObservedAt: Date | null;
  pathLastCandleClosedAt: Date | null;
  pathObservationCount: number;
  pathSameBarProtectionAmbiguityCount: number;
  pathLastSameBarProtectionAmbiguityAt: Date | null;
}

interface PaperClosedTrade {
  externalOrderId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  openPrice: string;
  closePrice: string;
  stopLoss: string;
  takeProfit: string;
  realisedPnl: string;
  openedAt: Date;
  closedAt: Date;
  commission: string;
  swap: string;
  closeReason: 'TP' | 'SL' | 'MANUAL' | 'SYSTEM' | 'PROFIT_LOCK' | 'TIME_TO_WORK';
  pathMaxFavorablePnl: string;
  pathMaxAdversePnl: string;
  pathLatestUnrealisedPnl: string;
  pathProfitGiveback: string;
  pathPeakObservedAt: Date;
  pathLastObservedAt: Date;
  pathObservationCount: number;
  pathSameBarProtectionAmbiguityCount: number;
  pathLastSameBarProtectionAmbiguityAt: Date | null;
}

type SerializedPaperWorkingOrder = Omit<PaperWorkingOrder, 'placedAt'> & {
  placedAt: string;
};

type SerializedPaperPosition = Omit<
  PaperPosition,
  | 'units'
  | 'openedAt'
  | 'pathPeakObservedAt'
  | 'pathLastObservedAt'
  | 'pathLastMarkObservedAt'
  | 'pathLastCandleClosedAt'
  | 'pathLastSameBarProtectionAmbiguityAt'
> & {
  units: string;
  openedAt: string;
  pathPeakObservedAt: string;
  pathLastObservedAt: string;
  pathLastMarkObservedAt: string | null;
  pathLastCandleClosedAt: string | null;
  pathLastSameBarProtectionAmbiguityAt: string | null;
};

type SerializedPaperClosedTrade = Omit<
  PaperClosedTrade,
  | 'openedAt'
  | 'closedAt'
  | 'pathPeakObservedAt'
  | 'pathLastObservedAt'
  | 'pathLastSameBarProtectionAmbiguityAt'
> & {
  openedAt: string;
  closedAt: string;
  pathPeakObservedAt: string;
  pathLastObservedAt: string;
  pathLastSameBarProtectionAmbiguityAt: string | null;
};

type SerializedBrokerOrderState = Omit<BrokerOrderState, 'placedAt' | 'updatedAt' | 'raw'> & {
  placedAt?: string | null;
  updatedAt?: string | null;
};

type SerializedBrokerOrderResult = Omit<BrokerOrderResult, 'filledAt' | 'rawResponse'> & {
  filledAt?: string;
};

interface PaperBrokerDurableStateV1 {
  version: 1;
  orderCounter: number;
  marketTickCounter: number;
  balance: string;
  working: SerializedPaperWorkingOrder[];
  positions: SerializedPaperPosition[];
  closedTrades: SerializedPaperClosedTrade[];
  orderStates: Array<[string, SerializedBrokerOrderState]>;
  resultsByDedupeKey: Array<[string, SerializedBrokerOrderResult]>;
}

// ─── Adapter ─────────────────────────────────────────────────────────────────

@Injectable()
export class PaperBrokerAdapter implements IBrokerAdapter {
  private readonly logger = new Logger(PaperBrokerAdapter.name);

  readonly brokerId = 'paper-broker';
  readonly brokerName = 'Paper Trading Broker (Simulated — PAPER_ONLY)';
  readonly supportsDemo = true;

  private _connected = false;
  private _mode: BrokerMode = BrokerMode.DEMO;
  private _orderCounter = 0;
  private _marketTickCounter = 0;
  private _balance = PAPER_STARTING_BALANCE;

  private readonly _feed: PaperPriceFeed;
  private readonly _replayFeed: CsvReplayPaperPriceFeed | null;
  private readonly _clock: PaperClock;
  private readonly _working: PaperWorkingOrder[] = [];
  private readonly _positions = new Map<string, PaperPosition>();
  private readonly _closedTrades: PaperClosedTrade[] = [];
  /** Provider order states (working + terminal) — the getOrderById surface. */
  private readonly _orderStates = new Map<string, BrokerOrderState>();
  /** True-dedupe acknowledgement store, keyed by clientOrderId ?? idempotencyKey. */
  private readonly _resultsByDedupeKey = new Map<string, BrokerOrderResult>();
  private readonly _stateStore?: PaperBrokerStateService;
  private readonly _connectionId?: string;
  private _stateLoaded = false;
  private _durableStateFaulted = false;
  private _persistQueue: Promise<void> = Promise.resolve();

  /**
   * The feed and clock are constructor-injectable determinism seams for specs
   * (scripted falling walks, fake clocks). Under Nest DI both are optional and
   * default to the deterministic implementations above.
   */
  constructor(
    @Optional() priceFeed?: PaperPriceFeed,
    @Optional() clock?: PaperClock,
    @Optional() stateStore?: PaperBrokerStateService,
    @Optional() connectionId?: string,
    @Optional() private readonly liveMarketData?: LivePaperMarketDataService,
  ) {
    const liveMode = Boolean(liveMarketData?.isLiveConnection(connectionId));
    const replayPath =
      !priceFeed && !liveMode ? (process.env.PAPER_REPLAY_M1_CSV ?? '').trim() : '';
    const replayStart = (process.env.PAPER_REPLAY_START ?? '').trim();
    this._replayFeed =
      replayPath && replayStart ? new CsvReplayPaperPriceFeed(replayPath, replayStart) : null;
    this._feed = priceFeed ?? this._replayFeed ?? new DeterministicPaperPriceFeed();
    this._clock = clock ?? new DeterministicPaperClock();
    this._stateStore = stateStore;
    this._connectionId = connectionId;
  }

  private isLiveMarketMode(): boolean {
    return this.liveMarketData?.isLiveConnection(this._connectionId) ?? false;
  }

  private currentTime(): Date {
    // Live PAPER order/position lifecycle timestamps are real execution events,
    // not market-evidence timestamps. Closed-M5 quotes remain authoritative for
    // fill prices and model evidence, while quote/candle timestamps separately
    // govern whether a protection observation occurred before or after a fill.
    if (this.isLiveMarketMode()) return new Date();
    return this._replayFeed ? this._replayFeed.now() : this._clock.now();
  }

  private paperProfitLockEnabled(): boolean {
    // Forward live-PAPER trading always keeps profit protection active. The
    // legacy environment flag may still opt deterministic replay/simulation
    // runs in or out, but it must never silently disable protection on the
    // live PAPER market path.
    if (this.isLiveMarketMode()) return true;

    const configured = (process.env.PAPER_PROFIT_LOCK_ENABLED ?? '').trim().toLowerCase();
    if (configured === '0' || configured === 'false' || configured === 'off') return false;
    if (configured === '1' || configured === 'true' || configured === 'on') return true;
    return false;
  }

  private initialRiskPnlForPosition(position: PaperPosition): string | null {
    if (isZeroLevel(position.stopLoss)) return null;
    try {
      const stopPnl = toMoney(this.pnlAtExitPriceExact(position, position.stopLoss));
      if (compareDecimalStrings(stopPnl, '0') >= 0) return null;
      return toMoney(subtractDecimalStrings('0', stopPnl));
    } catch {
      return null;
    }
  }

  private priceDigitsForPosition(position: PaperPosition): number {
    if (this.isLiveMarketMode()) return this.liveMarketData!.spec(position.instrument).digits;
    return this._replayFeed ? this._replayFeed.digits() : PAPER_PRICE_SCALE;
  }

  /**
   * Convert a positive USD profit floor back to its executable exit price.
   * This is the PAPER equivalent of a resting broker-side protection level:
   * when a later sampled mark has already crossed an armed floor, the same
   * zero-gap protection assumption used by SL/TP fills the proven crossing at
   * the floor instead of at the worse sampled mark.
   */
  private profitLockExitPrice(position: PaperPosition, protectedFloorPnl: string): string | null {
    try {
      if (compareDecimalStrings(protectedFloorPnl, '0') <= 0) return null;
      const symbol = position.instrument.trim().toUpperCase();
      if (!/^[A-Z]{6}$/.test(symbol)) return null;
      const baseCurrency = symbol.slice(0, 3);
      const quoteCurrency = symbol.slice(3, 6);
      const units = position.units.toString();
      const digits = this.priceDigitsForPosition(position);
      const workingScale = Math.max(digits + 8, 12);
      let exactPrice: string;

      if (quoteCurrency === PAPER_CURRENCY) {
        const delta = divideDecimalStrings(protectedFloorPnl, units, workingScale);
        exactPrice =
          position.direction === 'BUY'
            ? addDecimalStrings(position.entryPrice, delta)
            : subtractDecimalStrings(position.entryPrice, delta);
      } else if (baseCurrency === PAPER_CURRENCY) {
        const numerator = multiplyDecimalStrings(units, position.entryPrice);
        const denominator =
          position.direction === 'BUY'
            ? subtractDecimalStrings(units, protectedFloorPnl)
            : addDecimalStrings(units, protectedFloorPnl);
        if (compareDecimalStrings(denominator, '0') <= 0) return null;
        exactPrice = divideDecimalStrings(numerator, denominator, workingScale);
      } else {
        return null;
      }

      let protectedPrice = roundHalfUpAtScale(exactPrice, digits);
      // Price-step rounding must never lower the protected USD floor. Move by
      // one favorable tick only when the nearest valid price undershoots it.
      if (
        compareDecimalStrings(
          this.pnlAtExitPriceExact(position, protectedPrice),
          protectedFloorPnl,
        ) < 0
      ) {
        const tick = formatScaledDecimal(1n, digits);
        protectedPrice =
          position.direction === 'BUY'
            ? addDecimalStrings(protectedPrice, tick)
            : subtractDecimalStrings(protectedPrice, tick);
        protectedPrice = roundHalfUpAtScale(protectedPrice, digits);
      }
      return protectedPrice;
    } catch {
      return null;
    }
  }

  private maybeCloseForProfitLock(
    position: PaperPosition,
    exitPrice: string,
    observedAt: Date,
  ): boolean {
    if (!this.paperProfitLockEnabled()) return false;
    const initialRiskPnl =
      position.profitLockInitialRiskPnl ?? this.initialRiskPnlForPosition(position);
    if (!initialRiskPnl) return false;
    position.profitLockInitialRiskPnl = initialRiskPnl;

    const currentPnl = toMoney(this.pnlAtExitPriceExact(position, exitPrice));
    const decision = evaluatePaperProfitLock({
      maxFavorablePnl: position.pathMaxFavorablePnl,
      currentPnl,
      initialRiskPnl,
      isM1Strategy: position.minimumForecastHoldMinutes === PAPER_M1_MINIMUM_FORECAST_HOLD_MINUTES,
    });
    if (!decision.shouldClose) return false;

    this.logger.log(
      `PaperBrokerAdapter: PROFIT_LOCK id=${position.positionId} instrument=${position.instrument} ` +
        `peak=${position.pathMaxFavorablePnl} current=${currentPnl} risk=${initialRiskPnl} ` +
        `floor=${decision.protectedFloorPnl} retain=${decision.retentionFraction} [PAPER_ONLY]`,
    );
    const protectedExitPrice = decision.protectedFloorPnl
      ? (this.profitLockExitPrice(position, decision.protectedFloorPnl) ?? exitPrice)
      : exitPrice;
    this.closePositionUnits(
      position,
      position.units,
      position.lotSize,
      protectedExitPrice,
      'PROFIT_LOCK',
      observedAt,
    );
    return true;
  }

  private maybeCloseForTimeToWork(
    position: PaperPosition,
    exitPrice: string,
    observedAt: Date,
  ): boolean {
    if (!this.isLiveMarketMode()) return false;
    const initialRiskPnl =
      position.profitLockInitialRiskPnl ?? this.initialRiskPnlForPosition(position);
    if (!initialRiskPnl) return false;
    position.profitLockInitialRiskPnl = initialRiskPnl;
    const elapsedMinutes = (observedAt.getTime() - position.openedAt.getTime()) / 60_000;
    const currentPnl = toMoney(this.pnlAtExitPriceExact(position, exitPrice));
    const decision = evaluatePaperTimeToWork({
      elapsedMinutes,
      maxFavorablePnl: position.pathMaxFavorablePnl,
      currentPnl,
      initialRiskPnl,
      minimumHoldMinutes: position.minimumForecastHoldMinutes,
    });
    if (!decision.shouldClose) return false;
    this.logger.warn(
      `PaperBrokerAdapter: TIME_TO_WORK id=${position.positionId} instrument=${position.instrument} elapsed=${elapsedMinutes.toFixed(2)}m peak=${position.pathMaxFavorablePnl} current=${currentPnl} risk=${initialRiskPnl} checkpoint=${decision.checkpointMinutes} reason=${decision.reason} [PAPER_ONLY]`,
    );
    this.closePositionUnits(
      position,
      position.units,
      position.lotSize,
      exitPrice,
      'TIME_TO_WORK',
      observedAt,
    );
    return true;
  }

  private executionQuoteForTimeframe(instrument: string, strategyTimeframe?: string): PaperQuote {
    const isM1 = strategyTimeframe?.trim().toUpperCase() === 'M1';
    if (!this.isLiveMarketMode() || !isM1) return this.quoteForInstrument(instrument);

    let quote: ReturnType<LivePaperMarketDataService['getMarkQuote']>;
    try {
      quote = this.liveMarketData!.getMarkQuote(
        instrument,
        M1_PAPER_EXECUTION_QUOTE_MAX_AGE_MS,
        0,
        this._connectionId,
      );
    } catch (error) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `No fresh M1 execution quote is available for ${instrument}.`,
        error,
        true,
      );
    }

    const ageMs = Date.now() - quote.timestamp.getTime();
    if (
      !Number.isFinite(ageMs) ||
      ageMs < -5_000 ||
      ageMs > M1_PAPER_EXECUTION_QUOTE_MAX_AGE_MS ||
      quote.source === 'REST_M5'
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `No fresh M1 execution quote is available for ${instrument}.`,
        undefined,
        true,
      );
    }
    return {
      bid: quote.bid,
      ask: quote.ask,
      timestamp: new Date(quote.timestamp),
      source: quote.source,
    };
  }

  private quoteForInstrument(instrument: string): PaperQuote {
    if (this.isLiveMarketMode()) {
      const quote = this.liveMarketData!.getQuote(instrument, 20 * 60_000, this._connectionId);
      return {
        bid: quote.bid,
        ask: quote.ask,
        timestamp: quote.timestamp,
        source: quote.source,
      };
    }
    // Never value a durable position using another instrument's fallback feed.
    // This is especially important across process restarts while a VPS-live
    // PAPER position is still open and the in-memory live cache is rebuilding.
    this.requireInstrument(instrument);
    return {
      ...this._feed.quote(),
      timestamp: this.currentTime(),
      source: 'SIMULATED',
    };
  }

  setMode(mode: BrokerMode): void {
    if (mode === BrokerMode.LIVE) {
      this.logger.warn('PaperBrokerAdapter cannot be set to LIVE mode. Ignoring setMode(LIVE).');
      return;
    }
    this._mode = mode;
  }

  // ─── Connection lifecycle ──────────────────────────────────────────────────

  async connect(_credentials: DecryptedBrokerCredentials): Promise<BrokerConnectionResult> {
    if (this._durableStateFaulted)
      throw new Error('Managed PAPER adapter requires fresh durable reconciliation');
    // Credentials intentionally ignored — paper broker needs none.
    // Preserve the historical synchronous-connect seam for isolated test/
    // ephemeral adapters. Persisted connection adapters restore before use.
    if (this._stateStore && this._connectionId) {
      try {
        await this.restoreDurableState();
      } catch (error) {
        this.poisonManagedDurableState();
        throw error;
      }
    }
    this._connected = true;
    if (this._stateStore && this._connectionId) {
      await this.persistDurableState();
    }
    this.logger.log(
      `PaperBrokerAdapter connected (simulated)${this._connectionId ? ' [durable]' : ''}`,
    );
    return {
      success: true,
      accountId: PAPER_ACCOUNT_ID,
      accountType: BrokerMode.DEMO,
      currency: PAPER_CURRENCY,
      serverTime: this.currentTime(),
    };
  }

  async disconnect(): Promise<void> {
    await this.persistDurableState();
    this._connected = false;
    this.logger.log('PaperBrokerAdapter disconnected');
  }

  async testConnection(
    _credentials: DecryptedBrokerCredentials,
  ): Promise<BrokerConnectionTestResult> {
    return {
      success: true,
      accountId: PAPER_ACCOUNT_ID,
      accountType: BrokerMode.DEMO,
      currency: PAPER_CURRENCY,
    };
  }

  isConnected(): boolean {
    return this._connected;
  }

  /** Directive §AN #1 — fail closed before connect(): never fabricate data. */
  private assertConnected(): void {
    if (!this._connected) {
      throw new BrokerAdapterError(
        BrokerErrorCode.NOT_CONNECTED,
        'PaperBrokerAdapter is not connected. Call connect() first.',
        undefined,
        false,
      );
    }
  }

  /**
   * Default simulator: EURUSD. Research replay: USDJPY. VPS live-paper mode:
   * fixed six-major universe, validated by LivePaperMarketDataService.
   */
  private requireInstrument(instrument: string): string {
    const symbol = instrument.trim().toUpperCase();
    if (this.isLiveMarketMode()) {
      this.liveMarketData!.spec(symbol);
      return symbol;
    }
    const supported = this._replayFeed ? this._replayFeed.instrument : PAPER_INSTRUMENT;
    if (symbol !== supported) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_INSTRUMENT,
        `Paper broker supports ${supported} only in the active feed (received "${instrument}").`,
      );
    }
    return symbol;
  }

  // ─── Account state ────────────────────────────────────────────────────────

  async getAccountInfo(): Promise<BrokerAccountInfo> {
    this.assertConnected();
    const snapshot = this.accountSnapshot();
    return {
      accountId: PAPER_ACCOUNT_ID,
      currency: PAPER_CURRENCY,
      leverage: PAPER_LEVERAGE,
      balance: snapshot.balance,
      equity: snapshot.equity,
      margin: snapshot.margin,
      freeMargin: snapshot.freeMargin,
      marginLevel: snapshot.marginLevel,
    };
  }

  async getAccountBalance(): Promise<BrokerBalance> {
    this.assertConnected();
    const snapshot = this.accountSnapshot();
    return {
      balance: snapshot.balance,
      equity: snapshot.equity,
      currency: PAPER_CURRENCY,
      timestamp: this.currentTime(),
    };
  }

  /**
   * Apply genuinely fresh streaming/provider marks to PAPER protection orders.
   * Entry fills, sizing, risk and model evidence remain on the closed-M5 quote
   * path; only already-open position SL/TP becomes quote-responsive.
   *
   * Returns true when the durable position/path state changed.
   */
  private applyFreshLiveProtectionMarks(instrumentFilter?: string): boolean {
    if (!this.isLiveMarketMode() || this._positions.size === 0) return false;

    const positionsBefore = this._positions.size;
    const observationsBefore = Array.from(this._positions.values()).reduce(
      (sum, position) => sum + position.pathObservationCount,
      0,
    );
    const instruments = [
      ...new Set(
        Array.from(this._positions.values())
          .map((position) => position.instrument)
          .filter((instrument) => !instrumentFilter || instrument === instrumentFilter),
      ),
    ];

    for (const instrument of instruments) {
      try {
        const mark = this.liveMarketData!.getPositionMarkQuote(
          instrument,
          60_000,
          20 * 60_000,
          this._connectionId,
        );
        // Closed-M5 protection is already handled by evaluateLiveCandleProtection.
        // Only a fresh independent STREAM/PROVIDER mark belongs on this fast path.
        if (mark.isStale || mark.source === 'REST_M5') continue;
        this.evaluatePositions(
          { bid: mark.bid, ask: mark.ask, timestamp: mark.timestamp, source: mark.source },
          instrument,
        );
      } catch {
        // Missing/stale fast marks never disable the closed-candle safety path.
      }
    }

    const observationsAfter = Array.from(this._positions.values()).reduce(
      (sum, position) => sum + position.pathObservationCount,
      0,
    );
    return this._positions.size !== positionsBefore || observationsAfter !== observationsBefore;
  }

  async getOpenPositions(): Promise<BrokerPosition[]> {
    this.assertConnected();
    if (this.applyFreshLiveProtectionMarks()) await this.persistDurableState();
    return Array.from(this._positions.values()).map((position) => this.mapPosition(position));
  }

  async getPositionById(externalOrderId: string): Promise<BrokerPosition | null> {
    this.assertConnected();
    if (this.applyFreshLiveProtectionMarks()) await this.persistDurableState();
    const position = this._positions.get(externalOrderId);
    return position ? this.mapPosition(position) : null;
  }

  /**
   * Sprint 32 Gate 2: calculate required margin for a proposed order.
   *
   * Paper broker formula (unchanged semantics, exact decimal math):
   *   requiredMargin = (lotSize × contractSize × currentPrice) / leverage
   *
   * The current price is the mid of the prevailing quote (pure read — a margin
   * calculation never moves the market). Returns null when the margin cannot
   * be safely calculated (unknown instrument, invalid lot) — fail-closed.
   */
  async getRequiredMargin(params: RequiredMarginParams): Promise<string | null> {
    this.assertConnected();
    try {
      try {
        this.requireInstrument(params.instrument);
      } catch {
        return null;
      }
      const lot = parseScaledDecimal(params.lotSize, 'lotSize', BrokerErrorCode.INVALID_LOT_SIZE);
      if (lot.negative || lot.digits === 0n) return null;
      // Any exact lot-step spelling is calculable; non-step values are not.
      try {
        lotSizeToUnits(params.lotSize);
      } catch {
        return null;
      }

      const quote = this.quoteForInstrument(params.instrument);
      const mid = quoteMid(quote);
      const product = multiplyDecimalStrings(
        multiplyDecimalStrings(params.lotSize.trim(), PAPER_CONTRACT_SIZE),
        mid,
      );
      const quoteMargin = divideByPowerOfTen(product, 2);
      const accountMargin = this.quoteAmountToAccountCurrencyExact(
        params.instrument,
        quoteMargin,
        mid,
      );
      return roundHalfUpAtScale(accountMargin, PAPER_MONEY_SCALE);
    } catch {
      return null;
    }
  }

  /**
   * Account snapshot (pure — never ticks the market). equity sums the ROUNDED
   * per-position unrealized P&L so the books always reconcile with the values
   * surfaces report; margin sums per-position margin locked at entry price.
   */
  private accountSnapshot(): {
    balance: string;
    equity: string;
    margin: string;
    freeMargin: string;
    marginLevel: string;
  } {
    let equity = this._balance;
    let margin = '0.00';
    for (const position of this._positions.values()) {
      const quote = this.quoteForInstrument(position.instrument);
      equity = addDecimalStrings(equity, toMoney(this.unrealisedPnlExact(position, quote)));
      margin = addDecimalStrings(margin, toMoney(this.positionMarginExact(position)));
    }
    const freeMargin = subtractDecimalStrings(equity, margin);
    const marginLevel =
      compareDecimalStrings(margin, '0') === 0
        ? '0.00'
        : divideDecimalStrings(multiplyDecimalStrings(equity, '100'), margin, PAPER_MONEY_SCALE);
    return { balance: this._balance, equity, margin, freeMargin, marginLevel };
  }

  /** Free margin available to cover a new fill (pure read). */
  private freeMargin(): string {
    return this.accountSnapshot().freeMargin;
  }

  /**
   * Convert an amount expressed in an FX instrument's quote currency into the
   * PAPER account currency. The simulator is USD-denominated and supports
   * either USD as quote (EURUSD) or USD as base (USDJPY Research UAT).
   * Third-currency conversions are never invented.
   */
  private quoteAmountToAccountCurrencyExact(
    instrument: string,
    quoteAmount: string,
    conversionPrice: string,
  ): string {
    const symbol = instrument.trim().toUpperCase();
    if (!/^[A-Z]{6}$/.test(symbol)) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_INSTRUMENT,
        `Cannot prove FX base/quote currencies for ${instrument}.`,
      );
    }
    const baseCurrency = symbol.slice(0, 3);
    const quoteCurrency = symbol.slice(3, 6);
    if (quoteCurrency === PAPER_CURRENCY) return quoteAmount;
    if (baseCurrency === PAPER_CURRENCY) {
      return divideDecimalStrings(quoteAmount, conversionPrice, 12);
    }
    throw new BrokerAdapterError(
      BrokerErrorCode.INVALID_INSTRUMENT,
      `Paper account currency ${PAPER_CURRENCY} matches neither leg of ${symbol}.`,
    );
  }

  /** Required margin converted into the PAPER account currency. */
  private marginInAccountCurrencyExact(
    instrument: string,
    units: bigint,
    entryPrice: string,
  ): string {
    const quoteMargin = divideByPowerOfTen(multiplyDecimalStrings(units.toString(), entryPrice), 2);
    return this.quoteAmountToAccountCurrencyExact(instrument, quoteMargin, entryPrice);
  }

  /** (currentPrice − entry) × units, converted into account currency. */
  private unrealisedPnlExact(position: PaperPosition, quote: PaperQuote): string {
    const exitPrice = position.direction === 'BUY' ? quote.bid : quote.ask;
    return this.pnlAtExitPriceExact(position, exitPrice);
  }

  private pnlAtExitPriceExact(position: PaperPosition, exitPrice: string): string {
    const diff =
      position.direction === 'BUY'
        ? subtractDecimalStrings(exitPrice, position.entryPrice)
        : subtractDecimalStrings(position.entryPrice, exitPrice);
    const quotePnl = multiplyDecimalStrings(diff, position.units.toString());
    return this.quoteAmountToAccountCurrencyExact(position.instrument, quotePnl, exitPrice);
  }

  private recordPathObservation(
    position: PaperPosition,
    latestExitPrice: string,
    observedAt: Date,
    favorableExitPrice = latestExitPrice,
    adverseExitPrice = latestExitPrice,
  ): void {
    const favorablePnl = toMoney(this.pnlAtExitPriceExact(position, favorableExitPrice));
    const adversePnl = toMoney(this.pnlAtExitPriceExact(position, adverseExitPrice));
    const latestPnl = toMoney(this.pnlAtExitPriceExact(position, latestExitPrice));

    if (compareDecimalStrings(favorablePnl, position.pathMaxFavorablePnl) > 0) {
      position.pathMaxFavorablePnl = favorablePnl;
      position.pathPeakObservedAt = new Date(observedAt);
    }
    if (compareDecimalStrings(adversePnl, position.pathMaxAdversePnl) < 0) {
      position.pathMaxAdversePnl = adversePnl;
    }
    position.pathLatestUnrealisedPnl = latestPnl;
    position.pathLastMarkPrice = latestExitPrice;
    position.pathLastObservedAt = new Date(observedAt);
    position.pathObservationCount += 1;
  }

  private pathProfitGiveback(maxFavorablePnl: string, currentOrRealisedPnl: string): string {
    // "Give-back" means previously available PROFIT that was surrendered.
    // A trade that never moved above zero has no profit to give back.
    if (compareDecimalStrings(maxFavorablePnl, '0') <= 0) return '0.00';
    const difference = subtractDecimalStrings(maxFavorablePnl, currentOrRealisedPnl);
    return compareDecimalStrings(difference, '0') > 0 ? toMoney(difference) : '0.00';
  }

  private pathDiagnostics(position: PaperPosition): BrokerTradePathDiagnostics {
    return {
      maxFavorablePnl: position.pathMaxFavorablePnl,
      maxAdversePnl: position.pathMaxAdversePnl,
      latestUnrealisedPnl: position.pathLatestUnrealisedPnl,
      profitGiveback: this.pathProfitGiveback(
        position.pathMaxFavorablePnl,
        position.pathLatestUnrealisedPnl,
      ),
      observationCount: position.pathObservationCount,
      sameBarProtectionAmbiguityCount: position.pathSameBarProtectionAmbiguityCount,
      lastSameBarProtectionAmbiguityAt: position.pathLastSameBarProtectionAmbiguityAt
        ? new Date(position.pathLastSameBarProtectionAmbiguityAt)
        : null,
      peakObservedAt: new Date(position.pathPeakObservedAt),
      lastObservedAt: new Date(position.pathLastObservedAt),
    };
  }

  private scaledPathMoney(value: string, units: bigint, totalUnits: bigint): string {
    if (totalUnits <= 0n || units >= totalUnits) return toMoney(value);
    return toMoney(
      divideDecimalStrings(
        multiplyDecimalStrings(value, units.toString()),
        totalUnits.toString(),
        8,
      ),
    );
  }

  /** Margin locked at fill and denominated in the account currency. */
  private positionMarginExact(position: PaperPosition): string {
    return this.marginInAccountCurrencyExact(
      position.instrument,
      position.units,
      position.entryPrice,
    );
  }

  private mapPosition(position: PaperPosition): BrokerPosition {
    let liveQuote: ReturnType<LivePaperMarketDataService['getPositionMarkQuote']> | null = null;
    if (this.isLiveMarketMode()) {
      try {
        liveQuote = this.liveMarketData!.getPositionMarkQuote(
          position.instrument,
          60_000,
          20 * 60_000,
          this._connectionId,
        );
      } catch (error) {
        // Read-only restart/weekend fallback. Never route this durable mark
        // through getQuote(), getCurrentPrice(), risk, fills, or protection.
        if (position.pathLastMarkPrice && position.pathLastMarkObservedAt) {
          return {
            externalOrderId: position.positionId,
            instrument: position.instrument,
            direction: position.direction,
            lotSize: position.lotSize,
            openPrice: position.entryPrice,
            currentPrice: position.pathLastMarkPrice,
            markObservedAt: new Date(position.pathLastMarkObservedAt),
            markSource: null,
            markIsStale: true,
            stopLoss: position.stopLoss,
            takeProfit: position.takeProfit,
            unrealisedPnl: position.pathLatestUnrealisedPnl,
            openedAt: position.openedAt,
            commission: '0',
            swap: '0',
            pathDiagnostics: this.pathDiagnostics(position),
          };
        }
        throw error;
      }
    }
    const quote: PaperQuote = liveQuote
      ? {
          bid: liveQuote.bid,
          ask: liveQuote.ask,
          timestamp: liveQuote.timestamp ?? this.currentTime(),
          source: liveQuote.source,
        }
      : this.quoteForInstrument(position.instrument);
    const exitPrice = position.direction === 'BUY' ? quote.bid : quote.ask;
    const observedAt =
      liveQuote?.timestamp ??
      (quote.timestamp instanceof Date ? quote.timestamp : this.currentTime());
    if (
      position.pathLastMarkObservedAt === null ||
      observedAt.getTime() > position.pathLastMarkObservedAt.getTime()
    ) {
      this.recordPathObservation(position, exitPrice, observedAt);
      position.pathLastMarkObservedAt = new Date(observedAt);
    }
    return {
      externalOrderId: position.positionId,
      instrument: position.instrument,
      direction: position.direction,
      lotSize: position.lotSize,
      openPrice: position.entryPrice,
      // Exit-side quote: the price at which the position would close — the
      // same side the SL/TP triggers and the unrealized valuation use.
      currentPrice: exitPrice,
      markObservedAt: liveQuote?.timestamp ?? null,
      markSource: liveQuote?.source ?? null,
      markIsStale: liveQuote?.isStale ?? false,
      stopLoss: position.stopLoss,
      takeProfit: position.takeProfit,
      unrealisedPnl: toMoney(this.unrealisedPnlExact(position, quote)),
      openedAt: position.openedAt,
      commission: '0',
      swap: '0',
      pathDiagnostics: this.pathDiagnostics(position),
    };
  }

  // ─── Provider order state (reconciliation read surface) ────────────────────

  /**
   * WORKING/pending orders (LIMIT/STOP/STOP_LIMIT, incl. triggered-but-
   * unfilled stop-limits — still working). Terminal (history) orders are NOT
   * listed here; getOrderById covers them.
   */
  async listOrders(): Promise<BrokerOrderState[]> {
    this.assertConnected();
    return this._working.map((order) => this.workingOrderState(order));
  }

  /**
   * Look up a single provider order by its stable identifier — including
   * COMPLETED (history) orders. Returns null when the paper provider knows
   * no such order.
   */
  async getOrderById(providerOrderId: string): Promise<BrokerOrderState | null> {
    this.assertConnected();
    const state = this._orderStates.get(providerOrderId);
    return state ? { ...state } : null;
  }

  /** BrokerOrderState projection of one working order (a copy — never live). */
  private workingOrderState(order: PaperWorkingOrder): BrokerOrderState {
    return {
      providerOrderId: order.orderId,
      // Idempotency passthrough (Directive §AN #6): the caller's stable
      // clientOrderId is preferred; the idempotencyKey is the fallback —
      // same convention as the MetaTrader adapter's clientId.
      clientOrderId: order.dedupeKey,
      status: 'WORKING',
      instrument: order.instrument,
      direction: order.direction,
      requestedQuantity: order.lotSize,
      filledQuantity: '0.0000',
      avgFillPrice: null,
      orderKind: order.orderKind,
      limitPrice: order.limitPrice ?? null,
      stopPrice: order.stopPrice ?? null,
      timeInForce: order.timeInForce,
      placedAt: order.placedAt,
      updatedAt: order.placedAt,
    };
  }

  // ─── Market data ──────────────────────────────────────────────────────────

  async getInstrumentList(): Promise<BrokerInstrument[]> {
    this.assertConnected();
    if (this.isLiveMarketMode()) {
      return this.liveMarketData!.instruments.map((symbol) => {
        const spec = this.liveMarketData!.spec(symbol);
        return {
          symbol,
          description: `${spec.description} (VPS Live PAPER)`,
          digits: spec.digits,
          minLot: PAPER_MIN_LOT,
          maxLot: PAPER_MAX_LOT,
          lotStep: '0.01',
          contractSize: PAPER_CONTRACT_SIZE,
        };
      });
    }
    const symbol = this._replayFeed ? this._replayFeed.instrument : PAPER_INSTRUMENT;
    return [
      {
        symbol,
        description: this._replayFeed
          ? 'US Dollar vs Japanese Yen (Real-data Paper Replay)'
          : 'Euro vs US Dollar (Paper)',
        digits: this._replayFeed ? this._replayFeed.digits() : PAPER_PRICE_SCALE,
        minLot: PAPER_MIN_LOT,
        maxLot: PAPER_MAX_LOT,
        lotStep: '0.01',
        contractSize: PAPER_CONTRACT_SIZE,
      },
    ];
  }

  /**
   * The market heartbeat: each price poll advances the deterministic walk by
   * ONE tick (+1s simulated time) and then runs the evaluation engine
   * (position SL/TP first, then working orders). This is the only public
   * surface that moves the market.
   */
  async getCurrentPrice(
    instrument: string,
    options?: { advanceSimulation?: boolean; strategyTimeframe?: string },
  ): Promise<BrokerPrice> {
    this.assertConnected();
    const symbol = this.requireInstrument(instrument);
    if (this.isLiveMarketMode()) {
      const liveQuote = this.executionQuoteForTimeframe(symbol, options?.strategyTimeframe);
      const quote: PaperQuote = { bid: liveQuote.bid, ask: liveQuote.ask };
      // First replay every fully closed M5 candle since each position opened.
      // This is the conservative recovery path for missed ticks/restarts. If
      // both levels were touched in one unseen candle, stop-first is retained.
      this.evaluateLiveCandleProtection(symbol);
      // Fresh STREAM/PROVIDER bid/ask marks are protection-authoritative for
      // already-open positions, so TP/SL does not wait for M5 candle close.
      // M5 entry/model evidence remains closed-M5 based. M1 execution uses a
      // separate strict fast-mark path keyed by strategyTimeframe.
      this.applyFreshLiveProtectionMarks(symbol);
      this._marketTickCounter += 1;
      this.evaluateWorkingOrders(quote, symbol);
      await this.persistDurableState();
      return {
        instrument: symbol,
        bid: quote.bid,
        ask: quote.ask,
        spread: subtractDecimalStrings(quote.ask, quote.bid),
        timestamp: liveQuote.timestamp ?? this.currentTime(),
      };
    }
    const shouldAdvance = !this._replayFeed || options?.advanceSimulation === true;
    const quote = shouldAdvance ? this.advanceMarket() : this._feed.quote();
    if (shouldAdvance) {
      await this.persistDurableState();
    }
    return {
      instrument: symbol,
      bid: quote.bid,
      ask: quote.ask,
      spread: subtractDecimalStrings(quote.ask, quote.bid),
      timestamp: this.currentTime(),
    };
  }

  async getOHLCV(instrument: string, timeframe: string, count: number): Promise<OHLCV[]> {
    this.assertConnected();
    this.requireInstrument(instrument);

    const normalizedTimeframe = timeframe.trim().toUpperCase();
    const spacingMs = PAPER_TIMEFRAME_MS[normalizedTimeframe];
    if (!spacingMs) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `Unsupported paper-market timeframe: ${timeframe}`,
      );
    }

    if (this.isLiveMarketMode()) {
      return this.liveMarketData!.getOHLCV(
        instrument,
        normalizedTimeframe,
        count,
        this._connectionId,
      );
    }

    if (this._replayFeed) {
      return this._replayFeed.ohlcv(normalizedTimeframe, count);
    }

    // Deterministic but EVOLVING candles. The market tick counter is advanced
    // by the explicit paper heartbeat (getCurrentPrice) once per AI scan; OHLCV
    // reads are pure snapshots so an MTF evaluation does not tick five times.
    const candles: OHLCV[] = [];
    const base = 1.1;
    const now = this.currentTime();
    const phaseNow = this._marketTickCounter;

    for (let i = count - 1; i >= 0; i--) {
      const phase = phaseNow - i;
      const ts = new Date(now.getTime() - i * spacingMs);
      const open = String((base + Math.sin(phase * 0.1) * 0.005).toFixed(5));
      const close = String((base + Math.sin((phase + 1) * 0.1) * 0.005).toFixed(5));
      const high = String((Math.max(parseFloat(open), parseFloat(close)) + 0.0002).toFixed(5));
      const low = String((Math.min(parseFloat(open), parseFloat(close)) - 0.0002).toFixed(5));
      candles.push({
        timestamp: ts,
        open,
        high,
        low,
        close,
        volume: '1000',
        tickVolume: '1000',
        spreadPoints: PAPER_SPREAD_UNITS.toString(),
        priceDigits: PAPER_PRICE_SCALE,
        brokerTime: ts.toISOString(),
      });
    }

    this.logger.debug(
      `PaperBrokerAdapter: returning ${count} evolving mock candles for ${instrument} ${normalizedTimeframe} tick=${phaseNow}`,
    );
    return candles;
  }

  // ─── Order management ─────────────────────────────────────────────────────

  // ─── Order capability contract (Round 6 §7) ──────────────────────────────

  /**
   * Paper broker capability matrix (the DECLARED truth): all four normalized
   * kinds (validated by validateOrderKind); LIMIT/STOP_LIMIT need
   * limitPrice, STOP/STOP_LIMIT need stopPrice; MARKET orders attach SL/TP
   * at placement.
   */
  getOrderCapabilities(): OrderCapabilityDeclaration {
    return {
      brokerId: this.brokerId,
      supportedOrderKinds: ['MARKET', 'LIMIT', 'STOP', 'STOP_LIMIT'],
      requirements: {
        MARKET: { limitPriceRequired: false, stopPriceRequired: false },
        LIMIT: { limitPriceRequired: true, stopPriceRequired: false },
        STOP: { limitPriceRequired: false, stopPriceRequired: true },
        STOP_LIMIT: { limitPriceRequired: true, stopPriceRequired: true },
      },
      marketSlTpAttachedAtPlacement: true,
    };
  }

  async placeOrder(order: BrokerOrderRequest): Promise<BrokerOrderResult> {
    // PAPER-ONLY write certainty (correction round 4, finding 6): the paper
    // broker is fully LOCAL and deterministic — every failure provably never
    // left iRexPro (there is no provider), so every error it throws is
    // classified DEFINITELY_NOT_SENT.
    try {
      this.assertConnected();
      // Order-kind + parameter validation runs BEFORE any order creation
      // (fail-closed, never silently downgrading a non-market order kind).
      const orderKind = this.validateOrderKind(order);
      const instrument = this.requireInstrument(order.instrument);
      this.validateLotSize(order.lotSize);
      const stopLoss = this.normalizeProtectionLevel(order.stopLoss, 'stopLoss');
      const takeProfit = this.normalizeProtectionLevel(order.takeProfit, 'takeProfit');
      // Price-parameter validation (fail-fast, MT/OANDA-adapter convention):
      // LIMIT/STOP_LIMIT require a positive limitPrice; STOP/STOP_LIMIT require
      // a positive stopPrice.
      if (orderKind === 'LIMIT' || orderKind === 'STOP_LIMIT') {
        this.requirePositiveOrderPrice(orderKind, 'limitPrice', order.limitPrice);
      }
      if (orderKind === 'STOP' || orderKind === 'STOP_LIMIT') {
        this.requirePositiveOrderPrice(orderKind, 'stopPrice', order.stopPrice);
      }

      // Idempotency — TRUE dedupe: a repeat request carrying the same stable
      // identifier (clientOrderId, else idempotencyKey) returns the ORIGINAL
      // placement result verbatim (no new order, no new fill).
      const dedupeKey = order.clientOrderId ?? order.idempotencyKey;
      const original = this._resultsByDedupeKey.get(dedupeKey);
      if (original) {
        this.logger.log(
          `PaperBrokerAdapter: idempotent replay for key=${dedupeKey} ` +
            `returns original result [PAPER_ONLY]`,
        );
        return { ...original };
      }

      this._orderCounter += 1;
      const orderId = `paper-order-${this._orderCounter.toString().padStart(6, '0')}`;
      const comment = [order.comment?.trim(), `idem:${order.idempotencyKey}`]
        .filter((part) => part && part.length > 0)
        .join(' | ');

      let result: BrokerOrderResult;
      if (orderKind === 'MARKET') {
        result = this.executeMarketOrder(orderId, order, instrument, stopLoss, takeProfit, comment);
      } else {
        const placedAt = this.currentTime();
        const working: PaperWorkingOrder = {
          orderId,
          dedupeKey,
          comment,
          instrument,
          direction: order.direction,
          lotSize: order.lotSize.trim(),
          orderKind,
          timeInForce: order.timeInForce ?? 'GTC',
          limitPrice: order.limitPrice?.trim(),
          stopPrice: order.stopPrice?.trim(),
          stopLoss,
          takeProfit,
          minimumForecastHoldMinutes: paperMinimumForecastHoldMinutes(order.strategyTimeframe),
          status: 'WORKING',
          placedAt,
        };
        this._working.push(working);
        this._orderStates.set(orderId, this.workingOrderState(working));
        result = {
          success: true,
          externalOrderId: orderId,
          status: 'PENDING',
          brokerMessage: `PAPER_ONLY simulated working ${orderKind} order`,
        };
      }

      this._resultsByDedupeKey.set(dedupeKey, result);
      await this.persistDurableState('placeOrder');
      this.logger.log(
        `PaperBrokerAdapter: simulated order placed id=${orderId} ` +
          `instrument=${instrument} dir=${order.direction} lot=${order.lotSize} ` +
          `kind=${orderKind} [PAPER_ONLY — no real order placed]`,
      );
      return result;
    } catch (err) {
      throw this.toLocalWriteError(err);
    }
  }

  /**
   * Order-kind validation: the normalized Sprint 50 PR-3 model only, and
   * never a silent downgrade — unknown kinds fail closed loudly.
   */
  private validateOrderKind(order: BrokerOrderRequest): PaperOrderKind {
    const kind = order.orderKind ?? 'MARKET';
    if (!PAPER_ORDER_KINDS.includes(kind)) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_ORDER_TYPE,
        `Unsupported order kind: ${String(kind)}`,
      );
    }
    return kind;
  }

  /**
   * Price-parameter validation for non-market order kinds (fail-closed,
   * never a silent downgrade): the named field must be a positive decimal.
   */
  private requirePositiveOrderPrice(
    orderKind: PaperOrderKind,
    field: 'limitPrice' | 'stopPrice',
    value: string | undefined,
  ): void {
    if (value === undefined || value.trim() === '') {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_PRICE,
        `${orderKind} order requires a positive decimal ${field}`,
      );
    }
    const parsed = parseScaledDecimal(value, field, BrokerErrorCode.INVALID_PRICE);
    if (parsed.negative || parsed.digits === 0n) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_PRICE,
        `${orderKind} order requires a positive decimal ${field} (got: ${value})`,
      );
    }
  }

  /** Immediate MARKET fill on the executable side: BUY at ask, SELL at bid. */
  private executeMarketOrder(
    orderId: string,
    order: BrokerOrderRequest,
    instrument: string,
    stopLoss: string,
    takeProfit: string,
    comment: string,
  ): BrokerOrderResult {
    const quote = this.executionQuoteForTimeframe(instrument, order.strategyTimeframe);
    const fillPrice = order.direction === 'BUY' ? quote.ask : quote.bid;
    const units = lotSizeToUnits(order.lotSize);
    const requiredMargin = toMoney(this.marginInAccountCurrencyExact(instrument, units, fillPrice));
    if (compareDecimalStrings(requiredMargin, this.freeMargin()) > 0) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INSUFFICIENT_MARGIN,
        `Required margin ${requiredMargin} USD exceeds free margin ${this.freeMargin()} USD.`,
      );
    }
    this.openPosition(
      orderId,
      order.direction,
      instrument,
      units,
      order.lotSize.trim(),
      fillPrice,
      stopLoss,
      takeProfit,
      order.clientOrderId ?? order.idempotencyKey,
      comment,
      paperMinimumForecastHoldMinutes(order.strategyTimeframe),
    );
    this._orderStates.set(orderId, {
      providerOrderId: orderId,
      clientOrderId: order.clientOrderId ?? order.idempotencyKey,
      status: 'FILLED',
      instrument,
      direction: order.direction,
      requestedQuantity: order.lotSize.trim(),
      filledQuantity: order.lotSize.trim(),
      avgFillPrice: fillPrice,
      orderKind: 'MARKET',
      limitPrice: null,
      stopPrice: null,
      timeInForce: order.timeInForce ?? 'GTC',
      placedAt: this.currentTime(),
      updatedAt: this.currentTime(),
    });
    return {
      success: true,
      externalOrderId: orderId,
      filledPrice: fillPrice,
      filledQuantity: order.lotSize.trim(),
      filledAt: this.currentTime(),
      status: 'FILLED',
      brokerMessage: 'PAPER_ONLY simulated fill',
    };
  }

  private openPosition(
    orderId: string,
    direction: 'BUY' | 'SELL',
    instrument: string,
    units: bigint,
    lotSize: string,
    entryPrice: string,
    stopLoss: string,
    takeProfit: string,
    dedupeKey = '',
    comment = '',
    minimumForecastHoldMinutes = PAPER_M5_MINIMUM_FORECAST_HOLD_MINUTES,
  ): PaperPosition {
    const position: PaperPosition = {
      positionId: orderId,
      dedupeKey,
      comment,
      instrument,
      direction,
      units,
      lotSize,
      entryPrice,
      stopLoss,
      takeProfit,
      minimumForecastHoldMinutes,
      openedAt: this.currentTime(),
      profitLockInitialRiskPnl: null,
      pathMaxFavorablePnl: '0.00',
      pathMaxAdversePnl: '0.00',
      pathLatestUnrealisedPnl: '0.00',
      pathLastMarkPrice: null,
      pathPeakObservedAt: this.currentTime(),
      pathLastObservedAt: this.currentTime(),
      pathLastMarkObservedAt: null,
      pathLastCandleClosedAt: null,
      pathObservationCount: 0,
      pathSameBarProtectionAmbiguityCount: 0,
      pathLastSameBarProtectionAmbiguityAt: null,
    };
    position.profitLockInitialRiskPnl = this.initialRiskPnlForPosition(position);
    this._positions.set(orderId, position);
    return position;
  }

  async modifyOrder(
    externalOrderId: string,
    modifications: BrokerOrderModification,
  ): Promise<BrokerOrderResult> {
    try {
      this.assertConnected();
      const { newStopLoss, newTakeProfit, newTrailingStop } = modifications ?? {};
      if (
        newStopLoss === undefined &&
        newTakeProfit === undefined &&
        newTrailingStop === undefined
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          'At least one modification (newStopLoss/newTakeProfit) is required.',
        );
      }
      if (newTrailingStop !== undefined) {
        // Honest: the paper engine does not simulate trailing stops (same
        // fail-closed convention as the OANDA sibling).
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          'The paper broker does not simulate trailing stops (fail-closed — use stopLoss/takeProfit only).',
        );
      }
      const stopLoss = this.normalizeProtectionLevel(newStopLoss, 'newStopLoss');
      const takeProfit = this.normalizeProtectionLevel(newTakeProfit, 'newTakeProfit');

      const position = this._positions.get(externalOrderId);
      if (position) {
        if (stopLoss !== undefined) position.stopLoss = stopLoss;
        if (takeProfit !== undefined) position.takeProfit = takeProfit;
      } else {
        const working = this._working.find((o) => o.orderId === externalOrderId);
        if (!working) {
          throw new BrokerAdapterError(
            BrokerErrorCode.POSITION_NOT_FOUND,
            `"${externalOrderId}" is neither an open paper position nor a working paper order.`,
          );
        }
        // Protection attached to a working order is carried into the eventual fill.
        if (stopLoss !== undefined) working.stopLoss = stopLoss;
        if (takeProfit !== undefined) working.takeProfit = takeProfit;
      }
      await this.persistDurableState();
      return {
        success: true,
        externalOrderId,
        status: 'FILLED',
        brokerMessage: 'PAPER_ONLY simulated modification',
      };
    } catch (err) {
      throw this.toLocalWriteError(err);
    }
  }

  async closeOrder(externalOrderId: string, lotSize?: string): Promise<BrokerOrderResult> {
    try {
      this.assertConnected();
      const position = this._positions.get(externalOrderId);
      if (!position) {
        // Fail honestly (never a silent success): unknown ids are rejected;
        // working-order ids carry a pointer to cancelOrder — their honest path.
        const isWorking = this._working.some((o) => o.orderId === externalOrderId);
        return {
          success: false,
          externalOrderId,
          status: 'REJECTED',
          brokerMessage: isWorking
            ? 'PAPER_ONLY: working order — cancelOrder is the path for pending orders'
            : 'PAPER_ONLY: unknown position — nothing to close',
        };
      }

      let closeUnits: bigint;
      let closedLot = position.lotSize;
      if (lotSize === undefined) {
        closeUnits = position.units; // full close
      } else {
        this.validateLotSize(lotSize);
        if (compareDecimalStrings(lotSize.trim(), position.lotSize) > 0) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_LOT_SIZE,
            `Close lot size ${lotSize} exceeds the open size ${position.lotSize}.`,
          );
        }
        closeUnits = lotSizeToUnits(lotSize);
        closedLot = lotSize.trim();
      }

      // Close on the executable side so PAPER pays the same bid/ask spread
      // model used by protective exits: BUY exits at bid, SELL exits at ask.
      const quote = this.quoteForInstrument(position.instrument);
      const closePrice = position.direction === 'BUY' ? quote.bid : quote.ask;

      const closedTrade = this.closePositionUnits(
        position,
        closeUnits,
        closedLot,
        closePrice,
        'MANUAL',
      );
      await this.persistDurableState('closeOrder');
      return {
        success: true,
        externalOrderId,
        filledPrice: closePrice,
        filledQuantity: closedLot,
        filledAt: closedTrade.closedAt,
        realisedPnl: closedTrade.realisedPnl,
        commission: closedTrade.commission,
        swap: closedTrade.swap,
        status: 'FILLED',
        brokerMessage: 'PAPER_ONLY simulated close',
      };
    } catch (err) {
      throw this.toLocalWriteError(err);
    }
  }

  /**
   * CONCRETE cancel surface (not part of IBrokerAdapter — the interface has
   * no cancel method). Cancels a WORKING order; unknown/non-working ids map
   * to POSITION_NOT_FOUND (the BrokerErrorCode set has no ORDER_NOT_FOUND —
   * documented honest choice, same mapping as the OANDA sibling).
   */
  async cancelOrder(externalOrderId: string): Promise<BrokerOrderResult> {
    try {
      this.assertConnected();
      const index = this._working.findIndex((o) => o.orderId === externalOrderId);
      if (index === -1) {
        throw new BrokerAdapterError(
          BrokerErrorCode.POSITION_NOT_FOUND,
          `"${externalOrderId}" is not a working paper order.`,
        );
      }
      const [cancelled] = this._working.splice(index, 1);
      const now = this.currentTime();
      this._orderStates.set(externalOrderId, {
        providerOrderId: externalOrderId,
        clientOrderId: cancelled.dedupeKey,
        status: 'CANCELLED',
        instrument: cancelled.instrument,
        direction: cancelled.direction,
        requestedQuantity: cancelled.lotSize,
        filledQuantity: '0.0000',
        avgFillPrice: null,
        orderKind: cancelled.orderKind,
        limitPrice: cancelled.limitPrice ?? null,
        stopPrice: cancelled.stopPrice ?? null,
        timeInForce: cancelled.timeInForce,
        placedAt: cancelled.placedAt,
        updatedAt: now,
      });
      await this.persistDurableState();
      this.logger.log(
        `PaperBrokerAdapter: cancelled working order id=${externalOrderId} ` +
          `kind=${cancelled.orderKind} [PAPER_ONLY]`,
      );
      return {
        success: true,
        externalOrderId,
        status: 'FILLED',
        brokerMessage: 'PAPER_ONLY working order cancelled',
      };
    } catch (err) {
      throw this.toLocalWriteError(err);
    }
  }

  /**
   * Kill-switch semantics (documented decision): closes open POSITIONS only,
   * booked as closeReason SYSTEM, honest counts. Working orders carry no
   * exposure and stay working — cancelOrder is the path for those.
   */
  async closeAllOrders(): Promise<BrokerCloseAllResult> {
    try {
      this.assertConnected();
      let closedCount = 0;
      let failedCount = 0;
      const errors: string[] = [];

      for (const position of Array.from(this._positions.values())) {
        try {
          const quote = this.quoteForInstrument(position.instrument);
          const closePrice = position.direction === 'BUY' ? quote.bid : quote.ask;
          this.closePositionUnits(position, position.units, position.lotSize, closePrice, 'SYSTEM');
          closedCount++;
        } catch (err) {
          failedCount++;
          errors.push(String((err as Error).message));
        }
      }

      await this.persistDurableState();
      this.logger.log(
        `PaperBrokerAdapter: closeAllOrders closed=${closedCount} failed=${failedCount} ` +
          `(working orders left untouched: ${this._working.length}) [PAPER_ONLY]`,
      );
      return { closedCount, failedCount, errors };
    } catch (err) {
      throw this.toLocalWriteError(err);
    }
  }

  /**
   * PAPER-ONLY write certainty (Sprint 56 correction round 4, finding 6):
   * the paper broker is fully LOCAL and deterministic — every failure it
   * throws provably never left iRexPro (no provider exists), so every error
   * is classified DEFINITELY_NOT_SENT (retrying later is always safe).
   */
  private toLocalWriteError(err: unknown): BrokerAdapterError {
    if (this._durableStateFaulted) {
      // In managed PAPER a connection loss at durable commit may have
      // persisted the simulated write. Treat that outcome as ambiguous;
      // only exact committed state readback can settle it, never retry.
      return new BrokerAdapterError(
        BrokerErrorCode.UNKNOWN,
        'Managed PAPER durable write outcome unresolved',
        undefined,
        false,
        ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
      );
    }
    if (err instanceof BrokerAdapterError) {
      if (err.dispatchCertainty) return err;
      return new BrokerAdapterError(
        err.code,
        err.message,
        err.brokerMessage,
        err.isRetryable,
        ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    return new BrokerAdapterError(
      BrokerErrorCode.UNKNOWN,
      message,
      message,
      false,
      ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
    );
  }

  // ─── Trade history ────────────────────────────────────────────────────────

  async getClosedTrades(from: Date, to: Date): Promise<BrokerClosedTrade[]> {
    this.assertConnected();
    const fromMs = from.getTime();
    const toMs = to.getTime();
    return this._closedTrades
      .filter((trade) => trade.closedAt.getTime() >= fromMs && trade.closedAt.getTime() <= toMs)
      .map((trade) => ({
        externalOrderId: trade.externalOrderId,
        instrument: trade.instrument,
        direction: trade.direction,
        lotSize: trade.lotSize,
        openPrice: trade.openPrice,
        closePrice: trade.closePrice,
        stopLoss: trade.stopLoss,
        takeProfit: trade.takeProfit,
        realisedPnl: trade.realisedPnl,
        openedAt: new Date(trade.openedAt),
        closedAt: new Date(trade.closedAt),
        commission: trade.commission,
        swap: trade.swap,
        closeReason: trade.closeReason,
        pathDiagnostics: {
          maxFavorablePnl: trade.pathMaxFavorablePnl,
          maxAdversePnl: trade.pathMaxAdversePnl,
          latestUnrealisedPnl: trade.pathLatestUnrealisedPnl,
          profitGiveback: trade.pathProfitGiveback,
          observationCount: trade.pathObservationCount,
          sameBarProtectionAmbiguityCount: trade.pathSameBarProtectionAmbiguityCount,
          lastSameBarProtectionAmbiguityAt: trade.pathLastSameBarProtectionAmbiguityAt
            ? new Date(trade.pathLastSameBarProtectionAmbiguityAt)
            : null,
          peakObservedAt: new Date(trade.pathPeakObservedAt),
          lastObservedAt: new Date(trade.pathLastObservedAt),
        },
      }));
  }

  // ─── Evaluation engine (runs on every market tick) ───────────────────────

  /** Advance one deterministic tick, then evaluate positions and orders. */
  private advanceMarket(): PaperQuote {
    const quote = this._feed.tick();
    this._marketTickCounter += 1;
    if (!this._replayFeed) this._clock.advance(PAPER_TICK_DURATION_MS);
    this.evaluatePositions(quote);
    this.evaluateWorkingOrders(quote);
    return quote;
  }

  /**
   * Live PAPER M5 protection path. Twelve Data supplies closed-candle MID OHLC,
   * while this simulator executes against a documented fixed bid/ask spread.
   * Convert candle extremes to the relevant executable side and conservatively
   * evaluate SL before TP when both were touched in one candle.
   */
  private evaluateLiveCandleProtection(instrument: string): void {
    if (!this.isLiveMarketMode()) return;
    const symbol = this.requireInstrument(instrument);
    const spec = this.liveMarketData!.spec(symbol);
    const candles = this.liveMarketData!.getOHLCV(symbol, 'M5', 500, this._connectionId);
    const halfSpread = this.liveMarketData!.getPaperFallbackSpread(symbol, this._connectionId) / 2;

    for (const position of Array.from(this._positions.values())) {
      if (position.instrument !== symbol) continue;
      for (const candle of candles) {
        // Candle timestamps are bar-open times. A candle that began before
        // the fill contains an unknowable mix of pre/post-entry movement, so
        // its OHLC cannot causally trigger protection. Only fully post-entry
        // bars may drive the closed-candle SL/TP recovery path.
        const candleClosedAt = new Date(candle.timestamp.getTime() + 5 * 60_000);
        if (candle.timestamp.getTime() < position.openedAt.getTime()) continue;
        if (candleClosedAt.getTime() <= position.openedAt.getTime()) continue;
        if (
          position.pathLastCandleClosedAt !== null &&
          candleClosedAt.getTime() <= position.pathLastCandleClosedAt.getTime()
        ) {
          continue;
        }

        const high = Number(candle.high);
        const low = Number(candle.low);
        const close = Number(candle.close);
        if (!Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
          continue;
        }

        if (position.direction === 'BUY') {
          const bidLow = (low - halfSpread).toFixed(spec.digits);
          const bidHigh = (high - halfSpread).toFixed(spec.digits);
          const bidClose = (close - halfSpread).toFixed(spec.digits);
          this.recordPathObservation(position, bidClose, candleClosedAt, bidHigh, bidLow);
          position.pathLastCandleClosedAt = new Date(candleClosedAt);
          const stopTouched =
            !isZeroLevel(position.stopLoss) &&
            compareDecimalStrings(bidLow, position.stopLoss) <= 0;
          const takeProfitTouched =
            !isZeroLevel(position.takeProfit) &&
            compareDecimalStrings(bidHigh, position.takeProfit) >= 0;
          if (stopTouched && takeProfitTouched) {
            position.pathSameBarProtectionAmbiguityCount += 1;
            position.pathLastSameBarProtectionAmbiguityAt = new Date(candleClosedAt);
          }
          if (stopTouched) {
            this.closePositionUnits(
              position,
              position.units,
              position.lotSize,
              position.stopLoss,
              'SL',
              candleClosedAt,
            );
            break;
          }
          if (takeProfitTouched) {
            this.closePositionUnits(
              position,
              position.units,
              position.lotSize,
              position.takeProfit,
              'TP',
              candleClosedAt,
            );
            break;
          }
          if (this.maybeCloseForProfitLock(position, bidClose, candleClosedAt)) break;
        } else {
          const askHigh = (high + halfSpread).toFixed(spec.digits);
          const askLow = (low + halfSpread).toFixed(spec.digits);
          const askClose = (close + halfSpread).toFixed(spec.digits);
          this.recordPathObservation(position, askClose, candleClosedAt, askLow, askHigh);
          position.pathLastCandleClosedAt = new Date(candleClosedAt);
          const stopTouched =
            !isZeroLevel(position.stopLoss) &&
            compareDecimalStrings(askHigh, position.stopLoss) >= 0;
          const takeProfitTouched =
            !isZeroLevel(position.takeProfit) &&
            compareDecimalStrings(askLow, position.takeProfit) <= 0;
          if (stopTouched && takeProfitTouched) {
            position.pathSameBarProtectionAmbiguityCount += 1;
            position.pathLastSameBarProtectionAmbiguityAt = new Date(candleClosedAt);
          }
          if (stopTouched) {
            this.closePositionUnits(
              position,
              position.units,
              position.lotSize,
              position.stopLoss,
              'SL',
              candleClosedAt,
            );
            break;
          }
          if (takeProfitTouched) {
            this.closePositionUnits(
              position,
              position.units,
              position.lotSize,
              position.takeProfit,
              'TP',
              candleClosedAt,
            );
            break;
          }
          if (this.maybeCloseForProfitLock(position, askClose, candleClosedAt)) break;
        }
      }
    }
  }

  /**
   * Position SL/TP (SL checked before TP — conservative). SL/TP close exactly
   * at their level (resting protection orders; no gap slippage modeled).
   */
  private evaluatePositions(quote: PaperQuote, instrumentFilter?: string): void {
    for (const position of Array.from(this._positions.values())) {
      if (instrumentFilter && position.instrument !== instrumentFilter) continue;
      const observedAt = quote.timestamp instanceof Date ? quote.timestamp : this.currentTime();
      // Never let a quote observed before the position existed close that position.
      if (observedAt.getTime() < position.openedAt.getTime()) continue;
      if (
        position.pathLastMarkObservedAt === null ||
        observedAt.getTime() > position.pathLastMarkObservedAt.getTime()
      ) {
        const exitPrice = position.direction === 'BUY' ? quote.bid : quote.ask;
        this.recordPathObservation(position, exitPrice, observedAt);
        position.pathLastMarkObservedAt = new Date(observedAt);
      }
      if (position.direction === 'BUY') {
        if (
          !isZeroLevel(position.stopLoss) &&
          compareDecimalStrings(quote.bid, position.stopLoss) <= 0
        ) {
          this.closePositionUnits(
            position,
            position.units,
            position.lotSize,
            position.stopLoss,
            'SL',
            observedAt,
          );
          continue;
        }
        if (
          !isZeroLevel(position.takeProfit) &&
          compareDecimalStrings(quote.bid, position.takeProfit) >= 0
        ) {
          this.closePositionUnits(
            position,
            position.units,
            position.lotSize,
            position.takeProfit,
            'TP',
            observedAt,
          );
          continue;
        }
        if (this.maybeCloseForProfitLock(position, quote.bid, observedAt)) continue;
        this.maybeCloseForTimeToWork(position, quote.bid, observedAt);
      } else {
        if (
          !isZeroLevel(position.stopLoss) &&
          compareDecimalStrings(quote.ask, position.stopLoss) >= 0
        ) {
          this.closePositionUnits(
            position,
            position.units,
            position.lotSize,
            position.stopLoss,
            'SL',
            observedAt,
          );
          continue;
        }
        if (
          !isZeroLevel(position.takeProfit) &&
          compareDecimalStrings(quote.ask, position.takeProfit) <= 0
        ) {
          this.closePositionUnits(
            position,
            position.units,
            position.lotSize,
            position.takeProfit,
            'TP',
            observedAt,
          );
          continue;
        }
        if (this.maybeCloseForProfitLock(position, quote.ask, observedAt)) continue;
        this.maybeCloseForTimeToWork(position, quote.ask, observedAt);
      }
    }
  }

  /** Working orders in placement order; fills may create positions (evaluated next tick). */
  private evaluateWorkingOrders(quote: PaperQuote, instrumentFilter?: string): void {
    for (const order of Array.from(this._working)) {
      if (instrumentFilter && order.instrument !== instrumentFilter) continue;
      const fillPrice = this.workingFillPrice(order, quote);
      if (fillPrice !== undefined) {
        this.fillWorkingOrder(order, fillPrice);
      }
    }
  }

  /**
   * Fill rule per order kind against the tick quote; undefined = stays
   * working. LIMIT fills at the prevailing quote side (never worse than the
   * limit); STOP fills at the prevailing quote side once triggered;
   * STOP_LIMIT triggers like STOP then fills like LIMIT — a just-triggered
   * stop-limit fills the same tick when the quote already satisfies the
   * limit.
   */
  private workingFillPrice(order: PaperWorkingOrder, quote: PaperQuote): string | undefined {
    const buy = order.direction === 'BUY';
    switch (order.orderKind) {
      case 'LIMIT':
        if (buy) {
          return compareDecimalStrings(quote.ask, order.limitPrice!) <= 0 ? quote.ask : undefined;
        }
        return compareDecimalStrings(quote.bid, order.limitPrice!) >= 0 ? quote.bid : undefined;
      case 'STOP':
        if (buy) {
          return compareDecimalStrings(quote.ask, order.stopPrice!) >= 0 ? quote.ask : undefined;
        }
        return compareDecimalStrings(quote.bid, order.stopPrice!) <= 0 ? quote.bid : undefined;
      case 'STOP_LIMIT': {
        const triggered = buy
          ? compareDecimalStrings(quote.ask, order.stopPrice!) >= 0
          : compareDecimalStrings(quote.bid, order.stopPrice!) <= 0;
        if (order.status === 'WORKING' && triggered) {
          order.status = 'TRIGGERED'; // stop condition met; the limit part remains
        }
        if (order.status !== 'TRIGGERED') {
          return undefined;
        }
        // Fill like LIMIT from here on — if the price moved away beyond the
        // limit, the order stays working (honest stop-limit miss).
        if (buy) {
          return compareDecimalStrings(quote.ask, order.limitPrice!) <= 0 ? quote.ask : undefined;
        }
        return compareDecimalStrings(quote.bid, order.limitPrice!) >= 0 ? quote.bid : undefined;
      }
      default:
        return undefined;
    }
  }

  /** Fill a working order — margin-checked like a real broker fill. */
  private fillWorkingOrder(order: PaperWorkingOrder, fillPrice: string): void {
    const units = lotSizeToUnits(order.lotSize);
    const requiredMargin = toMoney(
      this.marginInAccountCurrencyExact(order.instrument, units, fillPrice),
    );
    if (compareDecimalStrings(requiredMargin, this.freeMargin()) > 0) {
      // No caller to notify on a deferred fill — the order transitions to a
      // terminal REJECTED state and leaves the working set (documented).
      this.removeWorkingOrder(order.orderId);
      this._orderStates.set(order.orderId, {
        ...this.workingOrderState(order),
        status: 'REJECTED',
        updatedAt: this.currentTime(),
      });
      this.logger.warn(
        `PaperBrokerAdapter: working order id=${order.orderId} REJECTED at fill time — ` +
          `required margin ${requiredMargin} USD exceeds free margin ${this.freeMargin()} USD [PAPER_ONLY]`,
      );
      return;
    }
    this.removeWorkingOrder(order.orderId);
    this.openPosition(
      order.orderId,
      order.direction,
      order.instrument,
      units,
      order.lotSize,
      fillPrice,
      order.stopLoss,
      order.takeProfit,
      order.dedupeKey,
      order.comment,
      order.minimumForecastHoldMinutes,
    );
    // Correct the originating order's terminal state: it was a working
    // order that filled at the prevailing quote, not a market order.
    this._orderStates.set(order.orderId, {
      providerOrderId: order.orderId,
      clientOrderId: order.dedupeKey,
      status: 'FILLED',
      instrument: order.instrument,
      direction: order.direction,
      requestedQuantity: order.lotSize,
      filledQuantity: order.lotSize,
      avgFillPrice: fillPrice,
      orderKind: order.orderKind,
      limitPrice: order.limitPrice ?? null,
      stopPrice: order.stopPrice ?? null,
      timeInForce: order.timeInForce,
      placedAt: order.placedAt,
      updatedAt: this.currentTime(),
    });
    this.logger.log(
      `PaperBrokerAdapter: working order id=${order.orderId} filled at ${fillPrice} ` +
        `[PAPER_ONLY]`,
    );
  }

  private removeWorkingOrder(orderId: string): void {
    const index = this._working.findIndex((o) => o.orderId === orderId);
    if (index !== -1) {
      this._working.splice(index, 1);
    }
  }

  /**
   * Core close path (SL/TP/MANUAL/SYSTEM): books a closed trade for the
   * closed units, adjusts the balance, and reduces/removes the position.
   */
  private closePositionUnits(
    position: PaperPosition,
    closeUnits: bigint,
    closedLot: string,
    closePrice: string,
    closeReason: PaperClosedTrade['closeReason'],
    closedAtOverride?: Date,
  ): PaperClosedTrade {
    const totalUnitsBeforeClose = position.units;
    const closedAt = closedAtOverride ? new Date(closedAtOverride) : this.currentTime();

    // Always capture the actual close as the final path observation so the
    // give-back figure compares the best observed open profit with what was
    // ultimately banked on the closed units.
    this.recordPathObservation(position, closePrice, closedAt);

    const diff =
      position.direction === 'BUY'
        ? subtractDecimalStrings(closePrice, position.entryPrice)
        : subtractDecimalStrings(position.entryPrice, closePrice);
    const quotePnl = multiplyDecimalStrings(diff, closeUnits.toString());
    const realisedPnl = toMoney(
      this.quoteAmountToAccountCurrencyExact(position.instrument, quotePnl, closePrice),
    );
    this._balance = toMoney(addDecimalStrings(this._balance, realisedPnl));

    const closedMaxFavorablePnl = this.scaledPathMoney(
      position.pathMaxFavorablePnl,
      closeUnits,
      totalUnitsBeforeClose,
    );
    const closedMaxAdversePnl = this.scaledPathMoney(
      position.pathMaxAdversePnl,
      closeUnits,
      totalUnitsBeforeClose,
    );

    const trade: PaperClosedTrade = {
      externalOrderId: position.positionId,
      instrument: position.instrument,
      direction: position.direction,
      lotSize: closedLot,
      openPrice: position.entryPrice,
      closePrice,
      stopLoss: position.stopLoss,
      takeProfit: position.takeProfit,
      realisedPnl,
      openedAt: position.openedAt,
      closedAt,
      commission: '0',
      swap: '0',
      closeReason,
      pathMaxFavorablePnl: closedMaxFavorablePnl,
      pathMaxAdversePnl: closedMaxAdversePnl,
      pathLatestUnrealisedPnl: realisedPnl,
      pathProfitGiveback: this.pathProfitGiveback(closedMaxFavorablePnl, realisedPnl),
      pathPeakObservedAt: new Date(position.pathPeakObservedAt),
      pathLastObservedAt: new Date(closedAt),
      pathObservationCount: position.pathObservationCount,
      pathSameBarProtectionAmbiguityCount: position.pathSameBarProtectionAmbiguityCount,
      pathLastSameBarProtectionAmbiguityAt: position.pathLastSameBarProtectionAmbiguityAt
        ? new Date(position.pathLastSameBarProtectionAmbiguityAt)
        : null,
    };
    this._closedTrades.push(trade);

    if (closeUnits >= totalUnitsBeforeClose) {
      this._positions.delete(position.positionId);
    } else {
      const remainingUnits = totalUnitsBeforeClose - closeUnits;
      position.units = remainingUnits;
      // Preserve the caller's lot spelling scale exactly ('1.0000' − '0.4'
      // → '0.6000' — never a reformatted 2dp shadow).
      position.lotSize = subtractDecimalStrings(position.lotSize, closedLot);
      // Keep the surviving position's monetary path diagnostics on the same
      // remaining-unit basis after a partial close.
      position.pathMaxFavorablePnl = this.scaledPathMoney(
        position.pathMaxFavorablePnl,
        remainingUnits,
        totalUnitsBeforeClose,
      );
      if (position.profitLockInitialRiskPnl) {
        position.profitLockInitialRiskPnl = this.scaledPathMoney(
          position.profitLockInitialRiskPnl,
          remainingUnits,
          totalUnitsBeforeClose,
        );
      }
      position.pathMaxAdversePnl = this.scaledPathMoney(
        position.pathMaxAdversePnl,
        remainingUnits,
        totalUnitsBeforeClose,
      );
      position.pathLatestUnrealisedPnl = this.scaledPathMoney(
        position.pathLatestUnrealisedPnl,
        remainingUnits,
        totalUnitsBeforeClose,
      );
    }
    this.logger.log(
      `PaperBrokerAdapter: position id=${position.positionId} closed ` +
        `(${trade.lotSize} lots @ ${closePrice}, reason=${closeReason}, ` +
        `pnl=${realisedPnl} USD) [PAPER_ONLY]`,
    );
    return trade;
  }

  private durableSnapshot(): PaperBrokerDurableStateV1 {
    const orderStates: Array<[string, SerializedBrokerOrderState]> = Array.from(
      this._orderStates.entries(),
      ([key, value]) => {
        const { raw: ignoredRaw, placedAt, updatedAt, ...rest } = value;
        void ignoredRaw;
        return [
          key,
          {
            ...rest,
            placedAt: placedAt?.toISOString() ?? null,
            updatedAt: updatedAt?.toISOString() ?? null,
          },
        ];
      },
    );
    const resultsByDedupeKey: Array<[string, SerializedBrokerOrderResult]> = Array.from(
      this._resultsByDedupeKey.entries(),
      ([key, value]) => {
        const { rawResponse: ignoredRawResponse, filledAt, ...rest } = value;
        void ignoredRawResponse;
        return [
          key,
          {
            ...rest,
            filledAt: filledAt?.toISOString(),
          },
        ];
      },
    );

    return {
      version: 1,
      orderCounter: this._orderCounter,
      marketTickCounter: this._marketTickCounter,
      balance: this._balance,
      working: this._working.map((order) => ({
        ...order,
        placedAt: order.placedAt.toISOString(),
      })),
      positions: Array.from(this._positions.values()).map((position) => ({
        ...position,
        units: position.units.toString(),
        openedAt: position.openedAt.toISOString(),
        pathPeakObservedAt: position.pathPeakObservedAt.toISOString(),
        pathLastObservedAt: position.pathLastObservedAt.toISOString(),
        pathLastMarkObservedAt: position.pathLastMarkObservedAt?.toISOString() ?? null,
        pathLastCandleClosedAt: position.pathLastCandleClosedAt?.toISOString() ?? null,
        pathLastSameBarProtectionAmbiguityAt:
          position.pathLastSameBarProtectionAmbiguityAt?.toISOString() ?? null,
      })),
      closedTrades: this._closedTrades.map((trade) => ({
        ...trade,
        openedAt: trade.openedAt.toISOString(),
        closedAt: trade.closedAt.toISOString(),
        pathPeakObservedAt: trade.pathPeakObservedAt.toISOString(),
        pathLastObservedAt: trade.pathLastObservedAt.toISOString(),
        pathLastSameBarProtectionAmbiguityAt:
          trade.pathLastSameBarProtectionAmbiguityAt?.toISOString() ?? null,
      })),
      orderStates,
      resultsByDedupeKey,
    };
  }

  private async restoreDurableState(): Promise<void> {
    if (this._stateLoaded || !this._stateStore || !this._connectionId) return;

    const raw = await this._stateStore.load(this._connectionId);
    this._stateLoaded = true;
    if (!raw) return;

    const state = raw as unknown as PaperBrokerDurableStateV1;
    if (
      state.version !== 1 ||
      !Number.isSafeInteger(state.orderCounter) ||
      !Number.isSafeInteger(state.marketTickCounter) ||
      state.orderCounter < 0 ||
      state.marketTickCounter < 0 ||
      typeof state.balance !== 'string' ||
      !Array.isArray(state.working) ||
      !Array.isArray(state.positions) ||
      !Array.isArray(state.closedTrades) ||
      !Array.isArray(state.orderStates) ||
      !Array.isArray(state.resultsByDedupeKey)
    ) {
      throw new Error('Invalid durable paper broker state for connection ' + this._connectionId);
    }

    this._orderCounter = state.orderCounter;
    this._marketTickCounter = state.marketTickCounter;
    this._balance = state.balance;

    this._working.splice(
      0,
      this._working.length,
      ...state.working.map((order) => ({
        ...order,
        minimumForecastHoldMinutes: Number.isFinite(order.minimumForecastHoldMinutes)
          ? order.minimumForecastHoldMinutes
          : PAPER_M5_MINIMUM_FORECAST_HOLD_MINUTES,
        placedAt: new Date(order.placedAt),
      })),
    );

    this._positions.clear();
    for (const position of state.positions) {
      const openedAt = new Date(position.openedAt);
      this._positions.set(position.positionId, {
        ...position,
        units: BigInt(position.units),
        minimumForecastHoldMinutes: Number.isFinite(position.minimumForecastHoldMinutes)
          ? position.minimumForecastHoldMinutes
          : PAPER_M5_MINIMUM_FORECAST_HOLD_MINUTES,
        openedAt,
        profitLockInitialRiskPnl:
          typeof position.profitLockInitialRiskPnl === 'string'
            ? position.profitLockInitialRiskPnl
            : null,
        pathMaxFavorablePnl:
          typeof position.pathMaxFavorablePnl === 'string' ? position.pathMaxFavorablePnl : '0.00',
        pathMaxAdversePnl:
          typeof position.pathMaxAdversePnl === 'string' ? position.pathMaxAdversePnl : '0.00',
        pathLatestUnrealisedPnl:
          typeof position.pathLatestUnrealisedPnl === 'string'
            ? position.pathLatestUnrealisedPnl
            : '0.00',
        pathLastMarkPrice:
          typeof position.pathLastMarkPrice === 'string' ? position.pathLastMarkPrice : null,
        pathPeakObservedAt: position.pathPeakObservedAt
          ? new Date(position.pathPeakObservedAt)
          : openedAt,
        pathLastObservedAt: position.pathLastObservedAt
          ? new Date(position.pathLastObservedAt)
          : openedAt,
        pathLastMarkObservedAt: position.pathLastMarkObservedAt
          ? new Date(position.pathLastMarkObservedAt)
          : null,
        pathLastCandleClosedAt: position.pathLastCandleClosedAt
          ? new Date(position.pathLastCandleClosedAt)
          : null,
        pathObservationCount: Number.isSafeInteger(position.pathObservationCount)
          ? position.pathObservationCount
          : 0,
        pathSameBarProtectionAmbiguityCount: Number.isSafeInteger(
          position.pathSameBarProtectionAmbiguityCount,
        )
          ? position.pathSameBarProtectionAmbiguityCount
          : 0,
        pathLastSameBarProtectionAmbiguityAt: position.pathLastSameBarProtectionAmbiguityAt
          ? new Date(position.pathLastSameBarProtectionAmbiguityAt)
          : null,
      });
    }

    this._closedTrades.splice(
      0,
      this._closedTrades.length,
      ...state.closedTrades.map((trade) => {
        const openedAt = new Date(trade.openedAt);
        const closedAt = new Date(trade.closedAt);
        const realisedPnl = typeof trade.realisedPnl === 'string' ? trade.realisedPnl : '0.00';
        const fallbackMaxFavorable =
          compareDecimalStrings(realisedPnl, '0') > 0 ? realisedPnl : '0.00';
        const fallbackMaxAdverse =
          compareDecimalStrings(realisedPnl, '0') < 0 ? realisedPnl : '0.00';
        return {
          ...trade,
          openedAt,
          closedAt,
          pathMaxFavorablePnl:
            typeof trade.pathMaxFavorablePnl === 'string'
              ? trade.pathMaxFavorablePnl
              : fallbackMaxFavorable,
          pathMaxAdversePnl:
            typeof trade.pathMaxAdversePnl === 'string'
              ? trade.pathMaxAdversePnl
              : fallbackMaxAdverse,
          pathLatestUnrealisedPnl:
            typeof trade.pathLatestUnrealisedPnl === 'string'
              ? trade.pathLatestUnrealisedPnl
              : realisedPnl,
          pathProfitGiveback:
            typeof trade.pathProfitGiveback === 'string' ? trade.pathProfitGiveback : '0.00',
          pathPeakObservedAt: trade.pathPeakObservedAt
            ? new Date(trade.pathPeakObservedAt)
            : closedAt,
          pathLastObservedAt: trade.pathLastObservedAt
            ? new Date(trade.pathLastObservedAt)
            : closedAt,
          pathObservationCount: Number.isSafeInteger(trade.pathObservationCount)
            ? trade.pathObservationCount
            : 0,
          pathSameBarProtectionAmbiguityCount: Number.isSafeInteger(
            trade.pathSameBarProtectionAmbiguityCount,
          )
            ? trade.pathSameBarProtectionAmbiguityCount
            : 0,
          pathLastSameBarProtectionAmbiguityAt: trade.pathLastSameBarProtectionAmbiguityAt
            ? new Date(trade.pathLastSameBarProtectionAmbiguityAt)
            : null,
        };
      }),
    );

    this._orderStates.clear();
    for (const [key, value] of state.orderStates) {
      this._orderStates.set(key, {
        ...value,
        placedAt: value.placedAt ? new Date(value.placedAt) : null,
        updatedAt: value.updatedAt ? new Date(value.updatedAt) : null,
      });
    }

    this._resultsByDedupeKey.clear();
    for (const [key, value] of state.resultsByDedupeKey) {
      this._resultsByDedupeKey.set(key, {
        ...value,
        filledAt: value.filledAt ? new Date(value.filledAt) : undefined,
      });
    }

    if (this._feed instanceof DeterministicPaperPriceFeed) {
      this._feed.restoreTickCounter(this._marketTickCounter);
    }
    if (this._replayFeed) {
      this._replayFeed.restoreTickCounter(this._marketTickCounter);
    }
    if (this._clock instanceof DeterministicPaperClock) {
      this._clock.restoreTickCounter(this._marketTickCounter);
    }

    this.logger.log(
      'PaperBrokerAdapter restored durable state connection=' +
        this._connectionId +
        ' positions=' +
        this._positions.size +
        ' working=' +
        this._working.length +
        ' closed=' +
        this._closedTrades.length +
        ' tick=' +
        this._marketTickCounter,
    );
  }

  private poisonManagedDurableState(): void {
    if (this._stateStore?.isManagedRuntime?.()) {
      // A failed save may leave an uncertain in-process simulator snapshot.
      // Never retry stale state under a later claim or reconnect this cache.
      this._durableStateFaulted = true;
      this._connected = false;
    }
  }

  private async persistDurableState(orderMutation?: 'placeOrder' | 'closeOrder'): Promise<void> {
    if (!this._stateStore || !this._connectionId) return;
    const snapshot = this.durableSnapshot() as unknown as Record<string, unknown>;
    const write = this._persistQueue.then(async () => {
      if (this._durableStateFaulted)
        throw new Error('Managed PAPER adapter requires fresh durable reconciliation');
      try {
        if (orderMutation && this._stateStore!.isManagedRuntime?.())
          await this._stateStore!.saveOrderOutcome(this._connectionId!, snapshot, orderMutation);
        else await this._stateStore!.save(this._connectionId!, snapshot);
      } catch (error) {
        this.poisonManagedDurableState();
        throw error;
      }
    });
    this._persistQueue = write.catch(() => undefined);
    await write;
  }

  // ─── Request validation ───────────────────────────────────────────────────

  /** Lot-size validation against the instrument's min/max/step rules. */
  private validateLotSize(lotSize: string): string {
    const lot = parseScaledDecimal(lotSize, 'lotSize', BrokerErrorCode.INVALID_LOT_SIZE);
    if (lot.negative || lot.digits === 0n) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_LOT_SIZE,
        `lotSize "${lotSize}" must be positive.`,
      );
    }
    if (compareDecimalStrings(lotSize.trim(), PAPER_MIN_LOT) < 0) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_LOT_SIZE,
        `lotSize "${lotSize}" is below the minimum ${PAPER_MIN_LOT}.`,
      );
    }
    if (compareDecimalStrings(lotSize.trim(), PAPER_MAX_LOT) > 0) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_LOT_SIZE,
        `lotSize "${lotSize}" is above the maximum ${PAPER_MAX_LOT}.`,
      );
    }
    // Step rule by VALUE (any exact decimal spelling of a 0.01 multiple).
    lotSizeToUnits(lotSize);
    return lotSize.trim();
  }

  /**
   * SL/TP normalization: undefined → '0' (none), ''/'0' → '0' (clear),
   * otherwise a validated positive decimal string.
   */
  private normalizeProtectionLevel(value: string | undefined, field: string): string {
    if (value === undefined) return '0';
    const trimmed = value.trim();
    if (trimmed === '' || trimmed === '0') return '0';
    const parsed = parseScaledDecimal(trimmed, field, BrokerErrorCode.INVALID_PRICE);
    if (parsed.negative) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_PRICE,
        `Field "${field}" must be a positive price decimal string.`,
      );
    }
    return trimmed;
  }
}
