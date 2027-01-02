/**
 * Engine SHADOW counterfactual service (architect re-review,
 * research/acceptance) — the ORDER-FREE cohort for SHADOW-only deployments.
 *
 * Every SHADOW-qualified RSE/ESE entry is recorded as a durable
 * counterfactual with the SAME executable entry, protective stop, target and
 * lot-sizing preference the real engine would have requested. The driver's
 * monitor pass then marks the virtual lifecycle from REAL quotes with the
 * SAME verified net-profit valuation the real engines use (lots × contract
 * size, proven conversion, spread-fraction slippage):
 *
 *   OPEN ──net ≥ target──▶ HARVESTED            (terminal)
 *   OPEN ──stop breached─▶ STOPPED              (terminal)
 *   OPEN ──target price──▶ TAKE_PROFIT          (terminal)
 *   OPEN ──window elapsed──▶ RECOVERY_MONITORING (bounded, no real orders)
 *   RECOVERY_MONITORING ──net ≥ target──▶ RECOVERY_HARVESTED
 *   RECOVERY_MONITORING ──stop breached──▶ STOPPED
 *   RECOVERY_MONITORING ──max recovery bound──▶ RECOVERY_TIMEOUT
 *
 * No execution surface exists in this service: no ExecutionService, no
 * adapter, no order path. Terminal outcomes are research evidence only.
 */
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ExactDecimal } from '../../../../common/utils/exact-decimal';
import { EngineValuationService } from '../engine-valuation.service';
import { chargeMagnitude, commissionMagnitude } from '../engine-valuation.service';
import type { EngineProfitTargetConfig } from '../engine-contracts';
import { resolveRseNetTarget } from '../rse/rse-harvest-policy';
import {
  EngineShadowCounterfactualEntity,
  type ShadowCounterfactualState,
} from './engine-shadow-counterfactual.entity';

export interface ShadowCounterfactualEntryInput {
  decisionId: string;
  userId: string;
  brokerConnectionId: string;
  engineCode: 'RAPID_SCALPING' | 'EXTENDED_SCALPING';
  instrument: string;
  direction: 'BUY' | 'SELL';
  lots: string;
  bid: string;
  ask: string;
  stopLoss: string;
  takeProfit: string;
  targetNet: string | null;
  /** The owning engine's profit-target configuration (net target resolved with the verified valuation). */
  profitTarget: EngineProfitTargetConfig;
  harvestWindowSeconds: number;
  maxRecoverySeconds: number;
  accountCurrency: string | null;
  sizingBasis: string;
  nowMs: number;
}

export interface ShadowCounterfactualMarkResult {
  state: ShadowCounterfactualState;
  transitioned: boolean;
  netPnl: string | null;
}

/** Research commission assumption per lot (account currency). Default 0 = UNASSUMED, recorded honestly. */
export const SHADOW_COMMISSION_PER_LOT_ENV = 'IREXPRO_SHADOW_COMMISSION_PER_LOT';

export function shadowCommissionPerLot(): string {
  const raw = (process.env[SHADOW_COMMISSION_PER_LOT_ENV] ?? '').trim();
  const parsed = raw ? ExactDecimal.tryParse(raw) : null;
  return parsed && !parsed.isNegative() ? parsed.toString() : '0';
}

@Injectable()
export class EngineShadowCounterfactualService {
  private readonly logger = new Logger(EngineShadowCounterfactualService.name);
  private readonly stats = {
    recorded: 0,
    marked: 0,
    harvests: 0,
    stopped: 0,
    takeProfits: 0,
    recoveryHarvests: 0,
    recoveryTimeouts: 0,
    unvalued: 0,
    contained: 0,
  };

  constructor(
    @InjectRepository(EngineShadowCounterfactualEntity)
    private readonly rows: Repository<EngineShadowCounterfactualEntity>,
    private readonly valuation: EngineValuationService,
  ) {}

  /** Idempotent on decision_id: a repeat record is a no-op. */
  async recordEntry(input: ShadowCounterfactualEntryInput): Promise<boolean> {
    const existing = await this.rows.findOne({ where: { decisionId: input.decisionId } });
    if (existing) return false;
    const executableEntry = input.direction === 'BUY' ? input.ask : input.bid;
    let units: string | null = null;
    let contractSize: string | null = null;
    let conversionRate: string | null = null;
    let targetNet: string | null = input.targetNet;
    const lots = ExactDecimal.tryParse(input.lots);
    if (lots && lots.isPositive()) {
      const geometry = await this.valuation.resolveContractSize(
        input.userId,
        input.brokerConnectionId,
        input.instrument,
      );
      if (geometry) {
        contractSize = geometry.contractSize.toString();
        units = lots.mul(geometry.contractSize).toString();
      }
      const valuation = await this.valuation.valuePosition({
        userId: input.userId,
        brokerConnectionId: input.brokerConnectionId,
        instrument: input.instrument,
        direction: input.direction,
        entryPrice: executableEntry,
        lots: input.lots,
        bid: input.bid,
        ask: input.ask,
        commission: null,
        swap: null,
        accountCurrency: input.accountCurrency,
        nowMs: input.nowMs,
      });
      if (valuation.verifiable) {
        conversionRate = valuation.conversionRate;
        if (targetNet === null) {
          // The engine's own net target, resolved with the verified units and
          // conversion (never with lots-as-units or an assumed rate).
          targetNet = resolveRseNetTarget(
            input.profitTarget,
            {
              tradeId: input.decisionId,
              direction: input.direction,
              entryPrice: executableEntry,
              units: valuation.units,
              stopLoss: input.stopLoss,
              openedAtMs: input.nowMs,
            },
            valuation.costs,
          );
        }
      }
    }
    try {
      await this.rows.save(
        this.rows.create({
          decisionId: input.decisionId,
          userId: input.userId,
          accountType: 'DEMO',
          brokerConnectionId: input.brokerConnectionId,
          engineCode: input.engineCode,
          instrument: input.instrument,
          direction: input.direction,
          lots: input.lots,
          units,
          contractSize,
          accountCurrency: input.accountCurrency,
          conversionRate,
          entryPrice: executableEntry,
          stopLoss: input.stopLoss,
          takeProfit: input.takeProfit,
          targetNet,
          harvestWindowSeconds: input.harvestWindowSeconds,
          maxRecoverySeconds: input.maxRecoverySeconds,
          state: 'OPEN',
          openedAt: new Date(input.nowMs),
          windowElapsedAt: null,
          closedAt: null,
          peakNetPnl: null,
          lastNetPnl: null,
          closeNetPnl: null,
          closeReason: null,
          observations: 0,
          payload: {
            researchOnly: true,
            executionAuthority: false,
            sizingBasis: input.sizingBasis,
            monetaryValuation:
              units !== null && conversionRate !== null ? 'VERIFIED' : 'PRICE_ONLY',
            commissionPerLotAssumed: shadowCommissionPerLot(),
            entryBasis: input.direction === 'BUY' ? 'EXECUTABLE_ASK' : 'EXECUTABLE_BID',
          },
          createdAt: new Date(input.nowMs),
          updatedAt: new Date(input.nowMs),
        }),
      );
      this.stats.recorded += 1;
      return true;
    } catch (error) {
      // Unique violation = concurrent idempotent record.
      this.stats.contained += 1;
      this.logger.debug(`shadow counterfactual record contained: ${String(error)}`);
      return false;
    }
  }

  /** Open (non-terminal) rows for a connection — marked by the monitor pass. */
  openRowsForConnection(brokerConnectionId: string): Promise<EngineShadowCounterfactualEntity[]> {
    return this.rows
      .createQueryBuilder('c')
      .where('c.brokerConnectionId = :connectionId AND c.state IN (:...states)', {
        connectionId: brokerConnectionId,
        states: ['OPEN', 'RECOVERY_MONITORING'],
      })
      .orderBy('c.openedAt', 'ASC')
      .take(200)
      .getMany();
  }

  /**
   * Mark one counterfactual from a REAL quote. Terminal transitions are
   * persisted once (the row leaves the open set).
   */
  async mark(
    row: EngineShadowCounterfactualEntity,
    quote: { bid: string; ask: string },
    nowMs: number,
  ): Promise<ShadowCounterfactualMarkResult> {
    const bid = ExactDecimal.tryParse(quote.bid);
    const ask = ExactDecimal.tryParse(quote.ask);
    if (!bid || !ask || !bid.isPositive() || ask.lt(bid)) {
      return { state: row.state, transitioned: false, netPnl: null };
    }

    // Verified valuation with the SAME model the real engines use. The
    // counterfactual has no provider-reported costs; the research commission
    // assumption is applied per lot and recorded in the payload.
    let netPnl: string | null = null;
    let basis: Record<string, unknown> | null = null;
    const valuation = await this.valuation.valuePosition({
      userId: row.userId,
      brokerConnectionId: row.brokerConnectionId,
      instrument: row.instrument,
      direction: row.direction,
      entryPrice: row.entryPrice,
      lots: row.lots,
      bid: quote.bid,
      ask: quote.ask,
      commission: shadowCommissionPerLot(),
      swap: null,
      accountCurrency: row.accountCurrency,
      nowMs,
    });
    if (valuation.verifiable) {
      netPnl = valuation.basis.netPnl;
      basis = {
        netBasis: valuation.basis,
        costs: valuation.costs,
        units: valuation.units,
        conversionRate: valuation.conversionRate,
        conversionPath: valuation.conversionPath,
      };
    } else {
      this.stats.unvalued += 1;
    }
    this.stats.marked += 1;

    // Price-based protective levels (always evaluable).
    const exitPrice = row.direction === 'BUY' ? bid : ask;
    const stop = ExactDecimal.tryParse(row.stopLoss);
    const target = ExactDecimal.tryParse(row.takeProfit);
    const sign = row.direction === 'BUY' ? 1 : -1;
    const stopBreached = stop ? (sign === 1 ? exitPrice.lte(stop) : exitPrice.gte(stop)) : false;
    const targetReached = target
      ? sign === 1
        ? exitPrice.gte(target)
        : exitPrice.lte(target)
      : false;

    const ageSec = (nowMs - new Date(row.openedAt).getTime()) / 1000;
    const peak =
      netPnl !== null &&
      (!row.peakNetPnl || ExactDecimal.parse(netPnl).gt(ExactDecimal.parse(row.peakNetPnl)))
        ? netPnl
        : row.peakNetPnl;
    row.peakNetPnl = peak;
    row.lastNetPnl = netPnl;
    row.observations += 1;
    row.updatedAt = new Date(nowMs);

    let nextState: ShadowCounterfactualState = row.state;
    let closeReason: string | null = null;

    if (stopBreached) {
      nextState = 'STOPPED';
      closeReason = 'SHADOW_VIRTUAL_STOP_BREACH';
    } else if (targetReached) {
      nextState = 'TAKE_PROFIT';
      closeReason = 'SHADOW_VIRTUAL_TAKE_PROFIT';
    } else if (netPnl !== null && row.targetNet) {
      const net = ExactDecimal.parse(netPnl);
      if (net.gte(ExactDecimal.parse(row.targetNet))) {
        nextState = row.state === 'RECOVERY_MONITORING' ? 'RECOVERY_HARVESTED' : 'HARVESTED';
        closeReason = 'SHADOW_NET_TARGET_REACHED';
      }
    }

    if (nextState === row.state && row.state === 'OPEN' && ageSec >= row.harvestWindowSeconds) {
      nextState = 'RECOVERY_MONITORING';
      row.windowElapsedAt = new Date(nowMs);
    }
    if (
      nextState === row.state &&
      row.state === 'RECOVERY_MONITORING' &&
      row.windowElapsedAt &&
      (nowMs - new Date(row.windowElapsedAt).getTime()) / 1000 >= row.maxRecoverySeconds
    ) {
      nextState = 'RECOVERY_TIMEOUT';
      closeReason = 'SHADOW_RECOVERY_TIMEOUT_BOUND';
    }

    const transitioned = nextState !== row.state;
    row.state = nextState;
    if (transitioned) {
      row.closeReason = closeReason;
      if (nextState !== 'RECOVERY_MONITORING') {
        row.closedAt = new Date(nowMs);
        row.closeNetPnl = netPnl;
      }
      if (nextState === 'HARVESTED') this.stats.harvests += 1;
      else if (nextState === 'STOPPED') this.stats.stopped += 1;
      else if (nextState === 'TAKE_PROFIT') this.stats.takeProfits += 1;
      else if (nextState === 'RECOVERY_HARVESTED') this.stats.recoveryHarvests += 1;
      else if (nextState === 'RECOVERY_TIMEOUT') this.stats.recoveryTimeouts += 1;
    }
    row.payload = {
      ...row.payload,
      ...(basis ? { lastValuation: basis } : { lastValuation: null }),
      lastObservationAt: new Date(nowMs).toISOString(),
    };
    try {
      await this.rows.save(row);
    } catch (error) {
      this.stats.contained += 1;
      this.logger.debug(`shadow counterfactual mark contained: ${String(error)}`);
    }
    return { state: row.state, transitioned, netPnl };
  }

  status() {
    return {
      engine: 'ENGINE_SHADOW_COUNTERFACTUAL',
      stats: { ...this.stats },
      researchOnly: true as const,
      executionAuthority: false as const,
    };
  }
}

/** Re-export for callers that need the signed-cost helpers alongside the service. */
export { chargeMagnitude, commissionMagnitude };
