/**
 * Micro-horizon APG shadow observer (§6.2) — SHADOW-ONLY research service.
 *
 * Observes open RSE positions through the tick feature engine and records
 * micro-horizon policy recommendations as append-only evidence. It has NO
 * execution surface: no closeTrade dependency, no adapter, no order path.
 * Mode gate mirrors F6B: IREXPRO_APG_MICRO_MODE with only 'SHADOW' (or
 * unset = disabled) enabling observation.
 */
import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { computeRseFeatures } from '../../engines/rse/rse-features';
import type { Tick } from '../../engines/rse/rse-tick-window';
import { projectNetProfit } from '../../engines/net-profit-cost-model';
import {
  evaluateMicroApg,
  MICRO_APG_POLICY_DEFAULTS,
  type MicroMarketFeatures,
  type MicroPositionFacts,
} from './micro-horizon-policy';
import { ApgMicroShadowEvidenceEntity } from './apg-micro-evidence.entity';

export const MICRO_APG_POLICY_VERSION = 'apg-micro-v0.1-preregistered';

export interface MicroObservedPosition {
  tradeId: string;
  userId: string;
  instrument: string;
  engineCode: string | null;
  direction: 'BUY' | 'SELL';
  entryPrice: string;
  units: string;
  stopLoss: string;
  commission: string;
  swap: string;
  /** Peak observed net so far (account currency). */
  peakNetPnl: string;
  openedAt: Date;
  /** Research cohort: a real open position or an order-free counterfactual (SHADOW-only deployments). */
  cohort?: 'LIVE_POSITION' | 'COUNTERFACTUAL';
}

export interface MicroObserveContext {
  accountType: 'DEMO' | 'LIVE';
  quote: { bid: string; ask: string } | null;
  ticks: Tick[];
  nowMs: number;
}

@Injectable()
export class MicroApgShadowObserverService {
  private readonly logger = new Logger(MicroApgShadowObserverService.name);
  private readonly stats = { observations: 0, holds: 0, locks: 0, harvests: 0, contained: 0 };

  constructor(
    @InjectRepository(ApgMicroShadowEvidenceEntity)
    private readonly evidence: Repository<ApgMicroShadowEvidenceEntity>,
  ) {}

  /** Fail-closed mode gate: ONLY 'SHADOW' enables observation. */
  enabled(): boolean {
    return (process.env.IREXPRO_APG_MICRO_MODE ?? '').trim().toUpperCase() === 'SHADOW';
  }

  async observe(position: MicroObservedPosition, context: MicroObserveContext): Promise<void> {
    if (!this.enabled()) return;
    // Only RSE-class positions are in the pre-registered study cohort (doc 40 §2).
    if (position.engineCode !== 'RAPID_SCALPING') return;
    if (!context.quote) return;

    const features = computeRseFeatures(context.ticks, 20_000);
    if (!features) return;

    const netBasis = projectNetProfit({
      direction: position.direction,
      entryPrice: position.entryPrice,
      units: position.units,
      currentBid: context.quote.bid,
      currentAsk: context.quote.ask,
      commissionOpen: position.commission,
      commissionCloseEstimate: position.commission,
      slippageEstimate: '0',
      financingEstimate: position.swap,
    });
    const market: MicroMarketFeatures = {
      momentum: features.momentum,
      acceleration: features.acceleration,
      spreadRatio: features.spreadRatio,
      adverseRejection:
        position.direction === 'BUY' ? features.upsideRejected : features.downsideRejected,
    };
    const facts: MicroPositionFacts = {
      tradeId: position.tradeId,
      direction: position.direction,
      entryPrice: position.entryPrice,
      units: position.units,
      peakNetPnl: position.peakNetPnl,
      currentNetPnl: netBasis.netPnl,
      roundTripCostEstimate: netBasis.totalCosts,
      openedAtMs: position.openedAt.getTime(),
    };

    const recommendation = evaluateMicroApg(facts, market, MICRO_APG_POLICY_DEFAULTS);
    this.stats.observations += 1;
    if (recommendation.action === 'MICRO_HOLD') this.stats.holds += 1;
    else if (recommendation.action === 'MICRO_LOCK') this.stats.locks += 1;
    else this.stats.harvests += 1;

    const decisionId = createHash('sha256')
      .update(`apg-micro:${position.tradeId}:${Math.floor(context.nowMs / 1000)}`)
      .digest('hex');
    try {
      await this.evidence.save(
        this.evidence.create({
          decisionId,
          tradeId: position.tradeId,
          userId: position.userId,
          instrument: position.instrument,
          operatingMode: 'SHADOW',
          action: recommendation.action,
          policyVersion: MICRO_APG_POLICY_VERSION,
          payload: {
            recommendation,
            facts,
            market,
            netBasis,
            cohort: position.cohort ?? 'LIVE_POSITION',
            researchOnly: true,
            executionAuthority: false,
          },
          observedAt: new Date(context.nowMs),
          recordedAt: new Date(),
        }),
      );
    } catch (error) {
      this.stats.contained += 1;
      this.logger.debug(`apg-micro evidence insert contained: ${String(error)}`);
    }
  }

  status() {
    return {
      engine: 'APG_MICRO_SHADOW',
      enabled: this.enabled(),
      policyVersion: MICRO_APG_POLICY_VERSION,
      stats: { ...this.stats },
      researchOnly: true as const,
      executionAuthority: false as const,
    };
  }
}
