/**
 * IREX-ATI-001 §3 — Strategy families: MPH / ATH / PST.
 *
 * Three complementary management policies over ONE open position:
 *  - MPH  Micro-Profit Harvesting (1–5 min): immediate/cost-adjusted/dynamic
 *         harvesting, early unsuccessful-entry cuts, small-profit trailing.
 *  - ATH  Adaptive Trend Harvesting (5–30 min): C15 base trail + F6B
 *         3-bar confirmation + momentum-widened adaptive trail + peak
 *         retention + economically-justified partial harvest; holds through
 *         NORMAL_PULLBACKs; may hold beyond the indicative duration when
 *         continuation stays favourable (§3B).
 *  - PST  Predictive Swing Trading (30–120+ min): multi-timeframe structure,
 *         reversal-forecast exits; NEVER forces a close because a holding
 *         period elapsed (§3C).
 *
 * R conventions (engine parity, apg-replay-v2): `currentR` / `peakR` are GROSS
 * R (before the exit-leg cost); every realized exit subtracts exitCostR
 * exactly once (the harness does this; policies only ever compare gross
 * levels and propose stop PRICES). Barrier (SL/TP) exits belong to the
 * broker/harness — families never re-implement them.
 *
 * STATELESS RESTART: every policy recomputes its trail/peak/breach state from
 * the full closed-candle view on each call — nothing is cached, so restart
 * recovery is trivial and replay is byte-exact.
 *
 * All thresholds are bounded by the pre-qualified config clamps
 * (ati-settings.ts sanitizeAtiFamilyConfigs — fail-closed to defaults).
 */
import {
  ATI_REASON_CODES,
  AtiManagementAction,
  AtiManagementInput,
  AtiStrategyFamily,
} from './ati-contracts';

const EPS = 1e-12;

/** Mean candle range over the last `bars` closed buckets (C15 parity). */
function atrOf(candles: AtiManagementInput['candles'], bars: number): number {
  const n = candles.length;
  const win = candles.slice(Math.max(0, n - bars));
  return win.reduce((a, c) => a + (c.high - c.low), 0) / Math.max(1, win.length);
}

function rOfPrice(input: AtiManagementInput, price: number): number {
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  return ((price - input.facts.entryPrice) * sign) / Math.max(EPS, input.stopDistance);
}

/** Post-entry intrabar peak PRICE in the favourable direction over the
 * first `upto` candles (exclusive bound; omitted = all). */
function peakPriceOf(input: AtiManagementInput, upto?: number): number {
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  let peak = input.facts.entryPrice;
  const end = upto === undefined ? input.candles.length : Math.min(upto, input.candles.length);
  for (let i = 0; i < end; i++) {
    const c = input.candles[i];
    const fav = sign === 1 ? c.high : c.low;
    if (sign === 1 ? fav > peak : fav < peak) peak = fav;
  }
  return peak;
}

/** Adverse excursion in gross R (intrabar, from entry). */
function adverseExcursionR(input: AtiManagementInput): number {
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  let worst = 0;
  for (const c of input.candles) {
    const adv = sign === 1 ? c.low : c.high;
    const r = ((input.facts.entryPrice - adv) * sign) / Math.max(EPS, input.stopDistance);
    if (r > worst) worst = r;
  }
  return worst;
}

/** Momentum agreement in [-1, 1] from the forecast's short horizons. */
function momentumAgreement(input: AtiManagementInput): number {
  const f = input.forecast;
  if (!f) return 0;
  const h1 = f.horizons[1];
  const h5 = f.horizons[5];
  if (!h1 || !h5) return 0;
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  const bull = (h1.bullishProbability + h5.bullishProbability) / 2;
  const bear = (h1.bearishProbability + h5.bearishProbability) / 2;
  return sign * (bull - bear);
}

// ─── §3A MPH — Micro-Profit Harvesting ─────────────────────────────────────

export function manageMph(input: AtiManagementInput): AtiManagementAction {
  const cfg = input.config.mph;
  const n = input.candles.length;
  const atr15 = input.candles.length ? atrOf(input.candles, 15) : 0;
  const sign = input.facts.direction === 'BUY' ? 1 : -1;

  // 1) Early unsuccessful-entry detection (within the early window, deep
  //    adverse excursion ⇒ cut: the entry is not working).
  if (n <= cfg.earlyWindowMin && adverseExcursionR(input) >= cfg.earlyCutAdverseR) {
    return {
      kind: 'CLOSE_FULL',
      reason: ATI_REASON_CODES.MPH_EARLY_CUT,
      explanation:
        `Adverse excursion ${adverseExcursionR(input).toFixed(2)}R within the first ${n} minutes ` +
        `exceeds the ${cfg.earlyCutAdverseR}R early-cut threshold — unsuccessful entry cut.`,
    };
  }

  // 2) Dynamic profit target: cost-adjusted (target must clear round-trip
  //    costs by minNetHarvestR) and volatility-aware (ATR-relative floor),
  //    capped by maxTargetR.
  const costTarget = input.exitCostR * cfg.targetCostMultiple + cfg.minNetHarvestR;
  const volFloor = 0.12 * (atr15 / Math.max(EPS, input.stopDistance)); // ATR-relative floor
  const target = Math.min(
    cfg.maxTargetR,
    Math.max(costTarget, volFloor, cfg.minNetHarvestR + input.exitCostR),
  );

  if (input.currentR >= target) {
    return {
      kind: 'HARVEST_FULL',
      reason: ATI_REASON_CODES.MPH_TARGET_REACHED,
      explanation:
        `Net-profit target reached: gross ${input.currentR.toFixed(2)}R >= ${target.toFixed(2)}R ` +
        `target (cost ${input.exitCostR.toFixed(2)}R × ${cfg.targetCostMultiple} + ${cfg.minNetHarvestR}R ` +
        `minimum, ATR floor ${volFloor.toFixed(2)}R) — harvesting immediately.`,
    };
  }

  // 3) Momentum-sensitive exit: strong short-horizon evidence against the
  //    position while it is barely positive ⇒ harvest the small profit
  //    before it evaporates (momentum-sensitivity, §3A).
  const mom = momentumAgreement(input);
  if (mom <= -0.25 && input.currentR >= input.exitCostR + 0.01) {
    return {
      kind: 'HARVEST_FULL',
      reason: ATI_REASON_CODES.MPH_TARGET_REACHED,
      explanation:
        `Short-horizon momentum turned against the position (agreement ${mom.toFixed(2)}) ` +
        `while net profit is positive — harvesting the small profit.`,
    };
  }

  // 4) Small-profit trailing: once net-profitable, protect with a tight
  //    ATR-fraction trail from the post-entry peak.
  if (input.currentR >= cfg.trailActivationR + input.exitCostR && atr15 > 0) {
    const peak = peakPriceOf(input);
    const trail =
      sign === 1 ? peak - cfg.trailAtrFraction * atr15 : peak + cfg.trailAtrFraction * atr15;
    const trailR = rOfPrice(input, trail);
    // Only propose when the trail is at least at breakeven-cost (protecting
    // profit, not manufacturing a loss exit).
    if (trailR >= input.exitCostR) {
      return {
        kind: 'TIGHTEN_STOP',
        proposedStopPrice: trail,
        reason: ATI_REASON_CODES.MPH_TRAIL,
        explanation:
          `Small-profit trail active: peak − ${cfg.trailAtrFraction}×ATR15 = ${trailR.toFixed(2)}R ` +
          `(net floor ${input.exitCostR.toFixed(2)}R protected).`,
      };
    }
  }

  return {
    kind: 'HOLD',
    reason: ATI_REASON_CODES.HOLD_NO_ACTION,
    explanation:
      `MPH holding: gross ${input.currentR.toFixed(2)}R below target ${target.toFixed(2)}R; ` +
      `no early-cut or momentum trigger.`,
  };
}

// ─── §3B ATH — Adaptive Trend Harvesting ────────────────────────────────────

export function manageAth(input: AtiManagementInput): AtiManagementAction {
  const cfg = input.config.ath;
  const n = input.candles.length;
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  const atr15 = atrOf(input.candles, 15);
  const peak = peakPriceOf(input);
  const last = input.candles[n - 1];

  // Momentum continuation detection: high continuation probability widens
  // the trail so healthy trends can extend (F2A-style adaptive k).
  const cont =
    input.forecast?.horizons?.[10]?.continuationProbability ??
    input.forecast?.horizons?.[15]?.continuationProbability ??
    null;
  const widened = cont !== null && cont >= cfg.continuationWidenThreshold;
  const k = widened ? cfg.momentumTrailK : cfg.baseTrailK;

  const trail = sign === 1 ? peak - k * atr15 : peak + k * atr15;

  // Peak-retention floor (F3 semantics): once peak >= 1R gross, the stop must
  // retain at least peakRetentionFloor of the peak.
  const retentionStopR = input.peakR >= 1 ? input.peakR * cfg.peakRetentionFloor : -Infinity;
  const retentionPrice = input.facts.entryPrice + sign * retentionStopR * input.stopDistance;
  const effectiveStopPrice =
    sign === 1 ? Math.max(trail, retentionPrice) : Math.min(trail, retentionPrice);
  const effectiveStopR = rOfPrice(input, effectiveStopPrice);

  // F6B confirmation state: consecutive closes beyond the base-k trail,
  // recomputed causally per bar (C15 activation-bar parity: bar index >= 14).
  let breachBars = 0;
  for (let i = 0; i < n; i++) {
    if (i < 14) {
      breachBars = 0;
      continue;
    }
    const view = input.candles.slice(0, i + 1);
    const peakI = peakPriceOf(input, i + 1);
    const atrI = atrOf(view, 15);
    const baseTrail = sign === 1 ? peakI - cfg.baseTrailK * atrI : peakI + cfg.baseTrailK * atrI;
    const breach =
      sign === 1 ? input.candles[i].close <= baseTrail : input.candles[i].close >= baseTrail;
    breachBars = breach ? breachBars + 1 : 0;
  }
  const confirmed = breachBars >= cfg.confirmationBars;

  // Normal pullback recognition: pullback from the peak within the ATR
  // budget and continuation still plausible ⇒ hold through (state feeds the
  // lifecycle NORMAL_PULLBACK).
  const pullbackDepth = sign === 1 ? peak - last.close : last.close - peak;
  const isNormalPullback =
    pullbackDepth <= cfg.pullbackAtrFraction * atr15 && (cont === null || cont >= 0.4);

  // Partial harvest where economically justified: peak >= 1R and reversal
  // risk elevated ⇒ realize half, let the remainder run under the trail.
  const rev15 = input.forecast?.horizons?.[15]?.reversalProbability ?? null;
  if (input.peakR >= 1 && rev15 !== null && rev15 >= cfg.partialHarvestReversalThreshold) {
    return {
      kind: 'HARVEST_HALF',
      reason: ATI_REASON_CODES.ATH_PARTIAL_HARVEST,
      explanation:
        `Partial harvest: peak ${input.peakR.toFixed(2)}R with 15-min reversal probability ` +
        `${rev15.toFixed(2)} >= ${cfg.partialHarvestReversalThreshold} — realizing ` +
        `${cfg.partialHarvestFraction}% and trailing the remainder.`,
    };
  }

  // Trail exit: base trail crossed AND (F6B) confirmed by consecutive bars.
  const trailCrossed =
    n > 14 && (sign === 1 ? last.close <= effectiveStopPrice : last.close >= effectiveStopPrice);
  if (trailCrossed && (cfg.confirmationBars <= 1 || confirmed)) {
    return {
      kind: 'CLOSE_FULL',
      reason:
        cfg.confirmationBars > 1
          ? ATI_REASON_CODES.ATH_TRAIL_CONFIRMED
          : ATI_REASON_CODES.ATH_TRAIL_C15,
      explanation:
        `ATH trail exit: ${widened ? 'momentum-widened ' : ''}${k}×ATR15 trail at ` +
        `${effectiveStopR.toFixed(2)}R${cfg.confirmationBars > 1 ? ` confirmed by ${breachBars} consecutive closes` : ''}` +
        `${retentionStopR > -Infinity ? ` (peak-retention floor ${retentionStopR.toFixed(2)}R engaged)` : ''}.`,
    };
  }

  // No exit: propose the tightened stop (never-widen enforced by caller).
  if (effectiveStopR > -1 + EPS) {
    return {
      kind: 'TIGHTEN_STOP',
      proposedStopPrice: effectiveStopPrice,
      reason: widened ? ATI_REASON_CODES.ATH_MOMENTUM_WIDENED : ATI_REASON_CODES.ATH_PULLBACK_HOLD,
      explanation: isNormalPullback
        ? `Normal pullback (${(pullbackDepth / Math.max(EPS, atr15)).toFixed(2)}×ATR15 <= ${cfg.pullbackAtrFraction}) ` +
          `with continuation ${cont?.toFixed(2) ?? 'n/a'} — holding through; trail at ${effectiveStopR.toFixed(2)}R.`
        : `ATH managing: ${widened ? 'momentum-widened ' : ''}trail ${k}×ATR15 at ${effectiveStopR.toFixed(2)}R` +
          `${retentionStopR > -Infinity ? `, retention floor ${retentionStopR.toFixed(2)}R` : ''}.`,
    };
  }

  return {
    kind: 'HOLD',
    reason: ATI_REASON_CODES.HOLD_NO_ACTION,
    explanation: `ATH holding (warmup: ${n} closed bars); trail forms after bar 15.`,
  };
}

// ─── §3C PST — Predictive Swing Trading ─────────────────────────────────────

export function managePst(input: AtiManagementInput): AtiManagementAction {
  const cfg = input.config.pst;
  const n = input.candles.length;
  const sign = input.facts.direction === 'BUY' ? 1 : -1;
  const atr15 = atrOf(input.candles, 15);
  if (n < 2) {
    return {
      kind: 'HOLD',
      reason: ATI_REASON_CODES.HOLD_NO_ACTION,
      explanation: 'PST warmup (first closed bar); structure forms with more history.',
    };
  }
  // Multi-timeframe trend structure (composed from the same M1 stream):
  // net move over htfWindowBars×15 minutes vs ATR.
  const htfMinutes = Math.min(cfg.htfWindowBars * 15, n - 1);
  const htfBase = input.candles[n - 1 - htfMinutes];
  const htfTrendAtr = ((input.candles[n - 1].close - htfBase.close) * sign) / Math.max(EPS, atr15);
  const aligned = htfTrendAtr >= cfg.htfTrendThreshold;

  // Reversal forecast exits (60/120-min heads) — only once the position has
  // something to protect (protectionActivationR).
  const rev60 = input.forecast?.horizons?.[60]?.reversalProbability ?? null;
  const rev120 = input.forecast?.horizons?.[120]?.reversalProbability ?? null;
  const revMax = rev60 !== null || rev120 !== null ? Math.max(rev60 ?? 0, rev120 ?? 0) : null;
  if (
    revMax !== null &&
    revMax >= cfg.reversalExitThreshold &&
    input.peakR >= cfg.protectionActivationR
  ) {
    return {
      kind: 'CLOSE_FULL',
      reason: ATI_REASON_CODES.PST_REVERSAL_EXIT,
      explanation:
        `PST reversal exit: max(60m,120m) reversal probability ${revMax.toFixed(2)} >= ` +
        `${cfg.reversalExitThreshold} with peak ${input.peakR.toFixed(2)}R protected — closing the swing.`,
    };
  }

  // Structure break: position direction contradicted by BOTH the M15 trend
  // and the 30-bar range position (price pinned at the wrong extreme).
  const win30 = input.candles.slice(Math.max(0, n - 30));
  const min30 = Math.min(...win30.map((c) => c.low));
  const max30 = Math.max(...win30.map((c) => c.high));
  const rangePos = (input.candles[n - 1].close - min30) / Math.max(EPS, max30 - min30);
  const m15Net =
    ((input.candles[n - 1].close - input.candles[Math.max(0, n - 16)].close) * sign) /
    Math.max(EPS, atr15);
  const structureBroken =
    (sign === 1 && rangePos <= 0.08 && m15Net < -0.3) ||
    (sign === -1 && rangePos >= 0.92 && m15Net < -0.3);
  if (structureBroken && input.peakR >= cfg.protectionActivationR) {
    return {
      kind: 'CLOSE_FULL',
      reason: ATI_REASON_CODES.PST_STRUCTURE_BREAK,
      explanation:
        `PST structure break: M15 trend against the position (${m15Net.toFixed(2)}×ATR) with price at the ` +
        `${sign === 1 ? 'low' : 'high'} extreme of the 30-bar range — swing thesis invalidated.`,
    };
  }

  // Wide trend-following trail while HTF-aligned; NEVER a time-based close.
  const peak = peakPriceOf(input);
  const trail = sign === 1 ? peak - cfg.alignedTrailK * atr15 : peak + cfg.alignedTrailK * atr15;
  const trailR = rOfPrice(input, trail);
  if (
    n > 14 &&
    (sign === 1 ? input.candles[n - 1].close <= trail : input.candles[n - 1].close >= trail)
  ) {
    return {
      kind: 'CLOSE_FULL',
      reason: ATI_REASON_CODES.ATH_TRAIL_C15,
      explanation:
        `PST wide trail (${cfg.alignedTrailK}×ATR15) crossed at ${trailR.toFixed(2)}R — ` +
        `trend structure no longer supports the swing.`,
    };
  }
  if (trailR > -1 + EPS) {
    return {
      kind: 'TIGHTEN_STOP',
      proposedStopPrice: trail,
      reason: ATI_REASON_CODES.PST_HTF_ALIGNED_HOLD,
      explanation:
        `PST holding: HTF trend ${aligned ? 'ALIGNED' : 'forming'} (${htfTrendAtr.toFixed(2)}×ATR over ` +
        `${htfMinutes}m), wide trail at ${trailR.toFixed(2)}R; no forced time exit.`,
    };
  }

  return {
    kind: 'HOLD',
    reason: ATI_REASON_CODES.HOLD_NO_ACTION,
    explanation: `PST holding (warmup: ${n} closed bars); structure forms with the first closed bars.`,
  };
}

export const ATI_FAMILY_MANAGERS: Record<
  AtiStrategyFamily,
  (input: AtiManagementInput) => AtiManagementAction
> = {
  MPH: manageMph,
  ATH: manageAth,
  PST: managePst,
};
