/**
 * IREX-SPH-001 — Smart Profit Harvester (SHADOW research policy).
 *
 * Standalone, pure policy functions. No DI, no broker dependency, no execution
 * delegate, and never imported by the frozen replay engine. The discipline
 * mirrors f6b-shadow-policy.ts: every decision is a pure function of the
 * frozen admission facts plus the causal closed-M1 path, so a restart
 * recomputes the same decisions from the same path and can never backdate or
 * manufacture a mark.
 *
 * SPH answers one question the Dec-29 incidents exposed: a position whose
 * peak net profit was positive closed for a loss because no protective
 * policy was armed early enough at the micro scale. SPH tracks the NET
 * (cost-adjusted) profit high-water mark continuously, activates only when
 * the peak is meaningfully above round-trip costs, and recommends a single
 * harvest at the FIRST bar whose net profit falls under an adaptive
 * retention floor that respects volatility, momentum and trend-continuation
 * evidence (the F6B earliest-trigger discipline: the returned decision is
 * the first trigger on the causal path, so restarts recompute it exactly).
 *
 * Everything is SHADOW: recommendations are evidence rows, never orders.
 */
export const SPH_MINUTE_MS = 60_000;
export const SPH_HORIZON = 240;
export const SPH_VERSION = 'sph-broker-shadow-v1';

export interface SphAdmission {
  openedAtMs: number;
  direction: 'BUY' | 'SELL';
  entry: number;
  originalStop: number;
  originalTarget: number;
  riskPnl: number;
  lotSize: number;
  instrument: string;
  currency: string;
  /** Observed round-trip commission estimate in account currency (>= 0). */
  commission?: number;
}

export interface SphBar {
  startMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface SphMark {
  observedAtMs: number | null;
  stale: boolean;
  price: number | null;
  netPnl: number | null;
}

export interface SphBrokerConstraints {
  /** Minimum distance between price and an amendable stop, in price units. */
  minStopDistancePrice: number;
  /** Minimum broker volume for a partial close, in lots. */
  minLot: number;
  /** Volume step for a partial close, in lots. */
  lotStep: number;
}

export const SPH_DEFAULT_CONSTRAINTS: SphBrokerConstraints = {
  minStopDistancePrice: 0.0001,
  minLot: 0.01,
  lotStep: 0.01,
};

/**
 * Pre-registered SPH v1 configuration space. Thresholds are normalized to
 * initial risk (R), volatility (ATR/stop-distance) and round-trip cost —
 * NEVER hard-coded USD amounts — so the same policy transfers across
 * account sizes, lot sizes and instruments. The USD mode exists ONLY to
 * reproduce the architect's two-trade observation replay verbatim.
 */
export interface SphConfig {
  /** Activation: net peak profit must reach this many R. */
  actR: number;
  /** Base retention floor as a fraction of the net high-water mark. */
  ret0: number;
  /** Volatility retracement allowance: this many R per (ATR / stopDistance). */
  volMult: number;
  /** Upper bound of the volatility allowance in R. */
  volCapR: number;
  /** Momentum/reversal awareness toggle (grid axis, not tunable per trade). */
  momentumAware: boolean;
  /** Floor tightening on reversal evidence (fraction of HWM). */
  reversalAdj: number;
  /** Floor loosening on continuation evidence (fraction of HWM). */
  continuationAdj: number;
  /** Activation also requires net HWM >= costMultiple x estimated close cost. */
  costMultiple: number;
  /** Record break-even move feasibility when armed. */
  beEnabled: boolean;
}

export const SPH_V1_DEFAULTS: SphConfig = {
  actR: 0.4,
  ret0: 0.65,
  volMult: 0.25,
  volCapR: 0.15,
  momentumAware: true,
  reversalAdj: 0.15,
  continuationAdj: 0.15,
  costMultiple: 1.6,
  beEnabled: true,
};

export function clampSphConfig(raw: Partial<SphConfig> | undefined): SphConfig {
  const d = SPH_V1_DEFAULTS;
  const c = (v: unknown, def: number, lo: number, hi: number): number => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(hi, Math.max(lo, n));
  };
  const b = (v: unknown, def: boolean): boolean => (typeof v === 'boolean' ? v : def);
  if (!raw) return { ...d };
  return {
    actR: c(raw.actR, d.actR, 0.1, 1.5),
    ret0: c(raw.ret0, d.ret0, 0.4, 0.9),
    volMult: c(raw.volMult, d.volMult, 0, 1),
    volCapR: c(raw.volCapR, d.volCapR, 0.05, 0.5),
    momentumAware: b(raw.momentumAware, d.momentumAware),
    reversalAdj: c(raw.reversalAdj, d.reversalAdj, 0, 0.3),
    continuationAdj: c(raw.continuationAdj, d.continuationAdj, 0, 0.3),
    costMultiple: c(raw.costMultiple, d.costMultiple, 1, 4),
    beEnabled: b(raw.beEnabled, d.beEnabled),
  };
}

export function sphShadowMode(value: string | undefined): 'SHADOW' | 'DISABLED' {
  return value === undefined || value === 'SHADOW' ? 'SHADOW' : 'DISABLED';
}

export function validSphAdmission(a: SphAdmission): boolean {
  return (
    (a.direction === 'BUY' || a.direction === 'SELL') &&
    Number.isFinite(a.openedAtMs) &&
    a.openedAtMs > 0 &&
    [a.entry, a.originalStop, a.originalTarget, a.riskPnl, a.lotSize].every(
      (v) => Number.isFinite(v) && v > 0,
    ) &&
    (a.direction === 'BUY'
      ? a.originalStop < a.entry && a.originalTarget > a.entry
      : a.originalStop > a.entry && a.originalTarget < a.entry) &&
    typeof a.instrument === 'string' &&
    a.instrument.length > 0 &&
    typeof a.currency === 'string' &&
    a.currency.length > 0
  );
}

/** First FULL post-entry minute; pre-entry extremes cannot enter the state. */
export function firstSphBucket(openedAtMs: number): number {
  return Math.ceil(openedAtMs / SPH_MINUTE_MS) * SPH_MINUTE_MS;
}

// ─── Cost model (research defaults; identical semantics to the pinned
// engine's exitCostR — duplicated deliberately so this module stays
// standalone, exactly like f6b-shadow-policy.ts) ────────────────────────────

const INSTRUMENT_SPREAD_PIPS: Record<string, number> = {
  EURUSD: 0.6,
  GBPUSD: 0.9,
  USDJPY: 0.7,
  AUDUSD: 0.8,
  USDCAD: 1.0,
  USDCHF: 1.1,
};
const EXIT_SLIPPAGE_PIPS = 0.2;
const COMMISSION_R = 0.02;
const DECISION_COST_FALLBACK_R = 0.08;

function pipSize(instrument: string): number {
  return instrument.toUpperCase().includes('JPY') ? 0.01 : 0.0001;
}

/** Realistic exit-leg cost in R (half spread + slippage + commission). */
export function sphExitCostR(instrument: string, stopDistancePrice: number): number {
  const spreadPips = INSTRUMENT_SPREAD_PIPS[instrument.toUpperCase()] ?? 1.0;
  const exitLegPrice = (spreadPips / 2 + EXIT_SLIPPAGE_PIPS) * pipSize(instrument);
  if (stopDistancePrice <= 0) return DECISION_COST_FALLBACK_R;
  return Math.max(0.03, exitLegPrice / stopDistancePrice + COMMISSION_R);
}

// ─── Decision state and evaluation ─────────────────────────────────────────

export interface SphStateSnapshot {
  /** Gross (mark) high-water mark, account currency. */
  grossHwmUsd: number;
  /** Net (cost-adjusted) high-water mark, account currency. */
  netHwmUsd: number;
  /** Net high-water mark in R. */
  netHwmR: number;
  /** Mean of the last <= 15 closed bar ranges, price units. */
  atrPrice: number;
  /** Consecutive closes against the position. */
  adverseCloses: number;
  /** Consecutive closes with the position. */
  favorableCloses: number;
  /** Signed 3-bar momentum in price units (positive = with the position). */
  momentum: number;
  activated: boolean;
  /** Break-even feasibility already recorded (one-shot). */
  beRecommended: boolean;
}

export type SphRecommendationReason =
  | 'HARVEST_RETENTION_FLOOR'
  | 'HARVEST_CRITICAL_REVERSAL'
  | 'BREAK_EVEN_FEASIBLE'
  | 'PARTIAL_HARVEST_FEASIBLE'
  | 'ACTIVATED'
  | 'HOLD';

export interface SphDecision {
  kind: 'RECOMMEND_HARVEST' | 'OBSERVATION' | 'WAIT' | 'DATA_GAP' | 'HORIZON_END';
  reason: SphRecommendationReason;
  /** Decision time = the closed bar's end (causal; never intrabar). */
  decisionAtMs: number;
  state: SphStateSnapshot;
  /** The retention floor in R that armed this decision (when applicable). */
  floorR: number | null;
  /** Net P&L in account currency at decision time (mark-based, cost-adjusted). */
  netPnlUsd: number | null;
  /** Break-even protective-stop feasibility (research; never executed). */
  breakEven: {
    feasible: boolean;
    stopPrice: number | null;
    minStopDistancePrice: number;
    reason: string;
  } | null;
  /** Partial-harvest feasibility under broker volume constraints. */
  partial: {
    feasible: boolean;
    fraction: number | null;
    minLot: number;
    lotStep: number;
    reason: string;
  } | null;
}

function emptyState(): SphStateSnapshot {
  return {
    grossHwmUsd: 0,
    netHwmUsd: 0,
    netHwmR: 0,
    atrPrice: 0,
    adverseCloses: 0,
    favorableCloses: 0,
    momentum: 0,
    activated: false,
    beRecommended: false,
  };
}

function validBar(b: SphBar): boolean {
  return (
    [b.open, b.high, b.low, b.close].every((p) => Number.isFinite(p) && p > 0) &&
    b.low <= Math.min(b.open, b.close) &&
    b.high >= Math.max(b.open, b.close)
  );
}

export interface SphEvaluationInput {
  admission: SphAdmission;
  /** Contiguous closed post-entry bars, ascending. */
  bars: readonly SphBar[];
  /** Evaluation wall-clock (ms). Bars beyond it are ignored (causality). */
  nowMs: number;
  config: SphConfig;
  constraints?: SphBrokerConstraints;
  /** Optional freshest broker mark (runtime path); replay passes null. */
  mark?: SphMark | null;
}

/** The retention floor at one bar, derived from state only (pure helper). */
function floorAt(
  cfg: SphConfig,
  state: SphStateSnapshot,
  closeR: number,
  stopDistance: number,
): number {
  let ret = cfg.ret0;
  const reversalEvidence =
    cfg.momentumAware && state.adverseCloses >= 3 && state.momentum < 0 && state.netHwmR > 0;
  const continuationEvidence =
    cfg.momentumAware &&
    (state.favorableCloses >= 3 || (state.momentum > 0 && closeR >= state.netHwmR * 0.9));
  if (reversalEvidence) ret += cfg.reversalAdj;
  if (continuationEvidence) ret -= cfg.continuationAdj;
  ret = Math.min(0.9, Math.max(0.4, ret));
  const volAllowanceR = Math.min(cfg.volCapR, (cfg.volMult * state.atrPrice) / stopDistance);
  return Math.max(0, ret * state.netHwmR - volAllowanceR);
}

/**
 * Deterministic SPH evaluation over the causal closed-bar path. All state is
 * derived from (admission, bars) — never from mutable broker orders — so the
 * same path always yields the same decision, before or after a restart.
 */
export function evaluateSph(input: SphEvaluationInput): SphDecision {
  const { admission: a, config: cfg, nowMs } = input;
  const constraints = input.constraints ?? SPH_DEFAULT_CONSTRAINTS;
  if (!validSphAdmission(a) || !Number.isFinite(nowMs)) return gapDecision();
  const first = firstSphBucket(a.openedAtMs);
  const buy = a.direction === 'BUY';
  const stopDistance = Math.abs(a.entry - a.originalStop);
  if (stopDistance <= 0) return gapDecision();

  const bars: SphBar[] = [];
  for (const b of input.bars) {
    if (b.startMs < first || b.startMs >= first + SPH_HORIZON * SPH_MINUTE_MS) continue;
    if (!Number.isInteger((b.startMs - first) / SPH_MINUTE_MS)) return gapDecision();
    if (bars.length && b.startMs <= bars[bars.length - 1].startMs) return gapDecision();
    if (b.startMs + SPH_MINUTE_MS > nowMs) continue; // only closed, causal bars
    if (!validBar(b)) return gapDecision();
    bars.push(b);
  }
  const state = emptyState();
  const ranges: number[] = [];
  const closes: number[] = [];
  const sign = buy ? 1 : -1;
  const exitCostR = sphExitCostR(a.instrument, stopDistance);
  const exitCostUsd = exitCostR * a.riskPnl;

  if (!bars.length) {
    return {
      kind: 'WAIT',
      reason: 'HOLD',
      decisionAtMs: first,
      state,
      floorR: null,
      netPnlUsd: null,
      breakEven: null,
      partial: null,
    };
  }

  // ── Earliest-trigger scan (F6B discipline): the returned decision is the
  // FIRST harvest trigger on the causal path, so a restart recomputes the
  // same earliest decision from the same path. ─────────────────────────────
  for (const b of bars) {
    const prevClose = closes.length ? closes[closes.length - 1] : null;
    const extreme = buy ? b.high : b.low;
    const gross = (sign * (extreme - a.entry) * a.riskPnl) / stopDistance;
    state.grossHwmUsd = Math.max(state.grossHwmUsd, gross);
    ranges.push(b.high - b.low);
    if (ranges.length > 15) ranges.shift();
    state.atrPrice = ranges.reduce((s, r) => s + r, 0) / ranges.length;
    if (prevClose !== null) {
      const move = sign * (b.close - prevClose);
      if (move < 0) {
        state.adverseCloses += 1;
        state.favorableCloses = 0;
      } else if (move > 0) {
        state.favorableCloses += 1;
        state.adverseCloses = 0;
      }
    }
    closes.push(b.close);
    if (closes.length >= 4) state.momentum = sign * (b.close - closes[closes.length - 4]);

    // Net HWM: the gross high-water mark minus the estimated cost of
    // harvesting it — what the position could actually have banked.
    state.netHwmUsd = Math.max(0, state.grossHwmUsd - exitCostUsd);
    state.netHwmR = state.netHwmUsd / a.riskPnl;

    const closeR = (sign * (b.close - a.entry)) / stopDistance;
    const netNowUsd = closeR * a.riskPnl - exitCostUsd;
    const netNowR = netNowUsd / a.riskPnl;

    // Activation (cost-adjusted, risk-normalized).
    if (
      !state.activated &&
      state.netHwmR >= cfg.actR &&
      state.netHwmUsd >= cfg.costMultiple * exitCostUsd
    ) {
      state.activated = true;
    }
    if (!state.activated) continue;

    const floorR = floorAt(cfg, state, closeR, stopDistance);
    const decisionAt = b.startMs + SPH_MINUTE_MS;
    if (netNowR <= floorR) {
      return decorate(
        {
          kind: 'RECOMMEND_HARVEST',
          reason: 'HARVEST_RETENTION_FLOOR',
          decisionAtMs: decisionAt,
          state,
          floorR,
          netPnlUsd: netNowUsd,
        },
        a,
        cfg,
        constraints,
        b,
        exitCostR,
        stopDistance,
      );
    }
    if (cfg.momentumAware && state.adverseCloses >= 4 && netNowR <= 0.5 * state.netHwmR) {
      return decorate(
        {
          kind: 'RECOMMEND_HARVEST',
          reason: 'HARVEST_CRITICAL_REVERSAL',
          decisionAtMs: decisionAt,
          state,
          floorR,
          netPnlUsd: netNowUsd,
        },
        a,
        cfg,
        constraints,
        b,
        exitCostR,
        stopDistance,
      );
    }
  }

  const lastBar = bars[bars.length - 1];
  const closeR = (sign * (lastBar.close - a.entry)) / stopDistance;
  const netNowUsd = closeR * a.riskPnl - exitCostUsd;
  const floorR = state.activated ? floorAt(cfg, state, closeR, stopDistance) : null;
  const decisionAt = lastBar.startMs + SPH_MINUTE_MS;
  if (bars.length >= SPH_HORIZON) {
    return {
      kind: 'HORIZON_END',
      reason: state.activated ? 'ACTIVATED' : 'HOLD',
      decisionAtMs: decisionAt,
      state,
      floorR,
      netPnlUsd: netNowUsd,
      breakEven: null,
      partial: null,
    };
  }
  return decorate(
    {
      kind: 'OBSERVATION',
      reason: state.activated ? 'ACTIVATED' : 'HOLD',
      decisionAtMs: decisionAt,
      state,
      floorR,
      netPnlUsd: netNowUsd,
    },
    a,
    cfg,
    constraints,
    lastBar,
    exitCostR,
    stopDistance,
  );
}

function gapDecision(): SphDecision {
  return {
    kind: 'DATA_GAP',
    reason: 'HOLD',
    decisionAtMs: 0,
    state: emptyState(),
    floorR: null,
    netPnlUsd: null,
    breakEven: null,
    partial: null,
  };
}

function decorate(
  d: Omit<SphDecision, 'breakEven' | 'partial'>,
  a: SphAdmission,
  cfg: SphConfig,
  constraints: SphBrokerConstraints,
  lastBar: SphBar,
  exitCostR: number,
  stopDistance: number,
): SphDecision {
  // ── Break-even protective-stop feasibility (never executed) ────────────
  let breakEven: SphDecision['breakEven'] = null;
  if (cfg.beEnabled && d.state.activated && !d.state.beRecommended) {
    const sign = a.direction === 'BUY' ? 1 : -1;
    const costPrice = exitCostR * stopDistance;
    const bePrice = a.entry + sign * costPrice;
    const distance = Math.abs(lastBar.close - bePrice);
    const feasible = distance >= constraints.minStopDistancePrice;
    breakEven = {
      feasible,
      stopPrice: feasible ? bePrice : null,
      minStopDistancePrice: constraints.minStopDistancePrice,
      reason: feasible
        ? 'BE_STOP_WITHIN_BROKER_CONSTRAINTS'
        : 'PRICE_TOO_CLOSE_TO_BE_LEVEL',
    };
    if (feasible) d.state.beRecommended = true;
  }
  // ── Partial-harvest feasibility under volume constraints ───────────────
  let partial: SphDecision['partial'] = null;
  if (d.state.activated && d.state.netHwmR >= 2 * cfg.actR) {
    const half = a.lotSize / 2;
    const rounded = Math.floor(half / constraints.lotStep) * constraints.lotStep;
    const feasible = rounded >= constraints.minLot && a.lotSize - rounded >= constraints.minLot;
    partial = {
      feasible,
      fraction: feasible ? rounded / a.lotSize : null,
      minLot: constraints.minLot,
      lotStep: constraints.lotStep,
      reason: feasible
        ? 'PARTIAL_CLOSE_SPLITS_WITHIN_VOLUME_CONSTRAINTS'
        : 'LOT_BELOW_PARTIAL_MINIMUM',
    };
  }
  return { ...d, breakEven, partial };
}

// ─── Architect two-trade observation replay (USD mode) ─────────────────────

export interface SphUsdModeMark {
  observedAtMs: number;
  /** Gross observed P&L in account currency (telemetry path observation). */
  grossPnlUsd: number;
  label?: string;
  provenance?: string;
}

export interface SphUsdModeResult {
  activated: boolean;
  activationObservedAtMs: number | null;
  /** First observed mark at/below the retention floor after activation. */
  breach: SphUsdModeMark | null;
  floorUsd: number | null;
  peakGrossUsd: number;
  /**
   * OBSERVATION, not an executable fill: no slippage, spread or commission is
   * modelled here. The architect's instruction is explicit that breach marks
   * are observations, not fills and not evidence of general profitability.
   */
  basis: 'OBSERVED_MARK_ONLY';
}

/**
 * The architect's preliminary replay semantics, verbatim: activation on a
 * GROSS observed peak >= activationUsd; floor = retention x gross peak
 * (rising with any new peak); breach = the first observed mark at/below that
 * floor. Pure function over the observation series — used ONLY for the two
 * verified incidents and regression tests, never as a production config.
 */
export function evaluateSphUsdMode(
  marks: readonly SphUsdModeMark[],
  opts: { activationUsd: number; retention: number },
): SphUsdModeResult {
  const result: SphUsdModeResult = {
    activated: false,
    activationObservedAtMs: null,
    breach: null,
    floorUsd: null,
    peakGrossUsd: 0,
    basis: 'OBSERVED_MARK_ONLY',
  };
  let peak = 0;
  let floor = 0;
  for (const m of marks) {
    if (!Number.isFinite(m.observedAtMs) || !Number.isFinite(m.grossPnlUsd)) continue;
    if (m.grossPnlUsd > peak) peak = m.grossPnlUsd;
    if (!result.activated) {
      if (peak >= opts.activationUsd) {
        result.activated = true;
        result.activationObservedAtMs = m.observedAtMs;
        floor = opts.retention * peak;
      }
      continue;
    }
    // Post-activation the floor can only rise with a new peak.
    floor = opts.retention * peak;
    if (m.grossPnlUsd <= floor) {
      result.breach = m;
      result.floorUsd = floor;
      break;
    }
  }
  result.peakGrossUsd = peak;
  if (result.breach === null) result.floorUsd = result.activated ? floor : null;
  return result;
}
