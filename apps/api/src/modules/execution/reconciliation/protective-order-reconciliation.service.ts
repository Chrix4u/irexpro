import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from '../runtime-handover/order-runtime-operation.service';
import type { NativeExposureIdentity } from '../runtime-handover/native-exposure-proof';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ExactDecimal } from '../../../common/utils/exact-decimal';
import { Trade, TradeStatus } from '../entities/trade.entity';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { IBrokerAdapter, BrokerPosition } from '../../broker/interfaces/broker-adapter.interface';
import { BrokerAdapterRegistry } from '../../broker/adapters/broker-adapter.registry';
import { CredentialEncryptionService } from '../../broker/services/credential-encryption.service';
import { BrokerCredentialLifecycle } from '../../broker/authorization/broker-credential-status';
import { AuditService } from '../../audit/audit.service';
import { AuditAction } from '../../../common/enums/audit-action.enum';
import { AuditSeverity } from '../../audit/entities/audit-log.entity';
import { evaluateBrokerTighterProfitStopPreservation } from './broker-tighter-profit-stop-preservation';

/**
 * Round 6 live-execution completion (§8) — per-trade protective-order
 * outcomes. Stable machine codes (§26 naming).
 */
export type ProtectiveOutcome =
  /** Provider SL/TP match the internal authority — nothing to do. */
  | 'PROTECTED'
  /** Provider SL/TP were missing/deviated and were REPAIRED back to the
   *  internal authoritative levels through modifyOrder. */
  | 'REPAIRED'
  /** modifyOrder refused/failed — the trade is unprotected at the provider;
   *  CRITICAL audit escalates for operator action. */
  | 'REPAIR_FAILED'
  /** No provider position for the trade — the STATE reconciliation sweep
   *  owns that discrepancy; this loop never double-acts on it. */
  | 'POSITION_MISSING'
  /** The INTERNAL protective levels are unprovable — repair would invent a
   *  value, so the loop fails closed and escalates. */
  | 'INTERNAL_UNPROVABLE'
  /** Verified more-protective broker stop preserved; authoritative state must
   * be independently synchronized before the new stop can permit any hold. */
  | 'PROFIT_STOP_PRESERVED_REQUIRES_SYNC';

/**
 * Provider-side protective-level tolerance: a provider SL/TP within 0.05%
 * of the internal authority is a rounding artifact (providers round to
 * instrument digits), NOT drift. Anything wider is a real deviation.
 */
export const PROTECTIVE_LEVEL_TOLERANCE_RATIO = '0.0005';

export interface ProtectiveReconciliationResult {
  tradeId: string;
  externalOrderId: string;
  outcome: ProtectiveOutcome;
  /** Machine detail for REPAIRED/REPAIR_FAILED/INTERNAL_UNPROVABLE. */
  detail?: string;
}

export interface ProtectiveReconciliationOutcome {
  checked: number;
  protectedCount: number;
  repairedCount: number;
  repairFailedCount: number;
  skippedCount: number;
  /** Broker reports a strictly tighter profitable SL than internal authority. */
  preservedTighterProfitStopCount?: number;
  /** True when the connection itself could not be reconciled (typed reason
   *  in `reason`) — never a silent skip. */
  status: 'OK' | 'SKIPPED' | 'FAILED';
  reason?: string;
}

/**
 * ProtectiveOrderReconciliationService (Round 6 live-execution completion
 * §8) — the protective-order reconciliation loop.
 *
 * MANDATE: every OPEN position must carry the protective levels the risk
 * engine authorized (trade.stopLoss / trade.takeProfit are the INTERNAL
 * AUTHORITY — they passed the mandatory SL/TP risk gate). Providers can
 * silently drop or shift SL/TP (manual terminal edits, provider incidents,
 * partial-attach races on cTrader MARKET orders). This loop VERIFY-REPAIRS:
 *
 *   1. Reads the provider's CURRENT positions through the same
 *      connection-scoped adapter context as the state sweep.
 *   2. For every OPEN trade with an external order id, compares the
 *      provider-reported SL/TP against the internal authority using
 *      ExactDecimal (tolerance 0.05% = provider digit rounding).
 *   3. MISSING or DEVIATED → ONE repair attempt per cycle through
 *      modifyOrder (restore the internal levels). Repair is risk-REDUCING
 *      (protective): it is deliberately NOT blocked by execution controls.
 *   4. A refused repair is a CRITICAL audit — the position is unprotected
 *      at the provider and a human must act. Never silent, never invented.
 *
 * FAIL-CLOSED properties:
 *   - No provider position → POSITION_MISSING (the state sweep's domain —
 *     never double-acted upon here).
 *   - Unprovable INTERNAL levels → INTERNAL_UNPROVABLE (repairing from an
 *     invented value is forbidden).
 *   - Credential lifecycle unusable → typed SKIPPED (rotate to restore).
 *   - Adapter/provider failure → FAILED with the typed reason; the job
 *     aggregates and the next cycle retries.
 *
 * This service NEVER places/closes orders — modifyOrder of SL/TP only.
 */
@Injectable()
export class ProtectiveOrderReconciliationService {
  private readonly logger = new Logger(ProtectiveOrderReconciliationService.name);

  constructor(
    @InjectRepository(Trade)
    private readonly tradeRepo: Repository<Trade>,
    private readonly adapterRegistry: BrokerAdapterRegistry,
    private readonly encryptionService: CredentialEncryptionService,
    private readonly auditService: AuditService,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    private readonly runtimeOperations?: OrderRuntimeOperationService,
  ) {}

  /** Verify + repair the protective orders of every OPEN trade on ONE connection. */
  async reconcileProtectiveOrders(
    connection: BrokerConnection,
  ): Promise<ProtectiveReconciliationOutcome> {
    if (!this.runtimeOperations) return this.reconcileUnderWork(connection);
    const identity = this.managedIdentity(connection);
    if (identity) {
      try {
        return await this.runtimeOperations.withAccountWork(connection.id, () =>
          this.reconcileUnderWork(connection, identity),
        );
      } catch {
        // Never fall through to a legacy provider write after managed admission.
      }
    }
    const reason = 'Managed protection repair account ownership unavailable';
    await this.auditSkip(connection, reason, 0);
    return {
      checked: 0,
      protectedCount: 0,
      repairedCount: 0,
      repairFailedCount: 0,
      skippedCount: 0,
      status: 'FAILED',
      reason,
    };
  }

  private managedIdentity(connection: BrokerConnection): NativeExposureIdentity | null {
    if (
      !['ctrader', 'pepperstone-ctrader', 'icmarkets-ctrader'].includes(connection.brokerId) ||
      !connection.accountId ||
      (connection.accountType !== 'LIVE' && connection.accountType !== 'DEMO')
    )
      return null;
    return {
      connectionId: connection.id,
      providerAccountId: connection.accountId,
      accountMode: connection.accountType,
    };
  }

  private async reconcileUnderWork(
    connection: BrokerConnection,
    identity?: NativeExposureIdentity,
  ): Promise<ProtectiveReconciliationOutcome> {
    const openTrades = await this.tradeRepo.find({
      where: { brokerConnectionId: connection.id, status: TradeStatus.OPEN },
    });
    const candidates = openTrades.filter((t) => !!(t.externalPositionId ?? t.externalOrderId));
    if (candidates.length === 0) {
      return {
        checked: 0,
        protectedCount: 0,
        repairedCount: 0,
        repairFailedCount: 0,
        skippedCount: 0,
        status: 'OK',
      };
    }

    if (!BrokerCredentialLifecycle.isUsable(connection.credentialStatus)) {
      // Typed skip — fail-closed: never reconcile with unusable credentials.
      const reason = `credential lifecycle state is ${connection.credentialStatus ?? 'MISSING'}`;
      await this.auditSkip(connection, reason, candidates.length);
      return {
        checked: 0,
        protectedCount: 0,
        repairedCount: 0,
        repairFailedCount: 0,
        skippedCount: candidates.length,
        status: 'SKIPPED',
        reason,
      };
    }

    // Connection-scoped adapter context (same model as the state sweep).
    const adapter = this.adapterRegistry.getAdapterForConnection(
      connection.id,
      connection.brokerId,
    );
    adapter.setMode(connection.accountType);
    const credentials = this.decryptCredentials(connection);
    let positions: BrokerPosition[];
    try {
      await adapter.connect(credentials);
      if (this.runtimeOperations && identity)
        await this.runtimeOperations.settleDeferredProtectionForAccount(identity, adapter);
      positions = await adapter.getOpenPositions();
    } catch (err) {
      const reason = `provider unreachable: ${(err as Error).message}`;
      await this.auditSkip(connection, reason, candidates.length);
      return {
        checked: 0,
        protectedCount: 0,
        repairedCount: 0,
        repairFailedCount: 0,
        skippedCount: candidates.length,
        status: 'FAILED',
        reason,
      };
    } finally {
      this.zeroCredentials(credentials);
    }

    const providerByExternalId = new Map(positions.map((p) => [p.externalOrderId, p] as const));

    let protectedCount = 0;
    let repairedCount = 0;
    let repairFailedCount = 0;
    let skippedCount = 0;
    let preservedTighterProfitStopCount = 0;
    const failures: ProtectiveReconciliationResult[] = [];
    const pendingAuthority: ProtectiveReconciliationResult[] = [];

    for (const trade of candidates) {
      const result = await this.verifyAndRepairOne(
        trade,
        adapter,
        providerByExternalId.get((trade.externalPositionId ?? trade.externalOrderId) as string) ??
          null,
        connection,
      );
      switch (result.outcome) {
        case 'PROTECTED':
          protectedCount++;
          break;
        case 'REPAIRED':
          repairedCount++;
          break;
        case 'REPAIR_FAILED':
          repairFailedCount++;
          failures.push(result);
          break;
        case 'PROFIT_STOP_PRESERVED_REQUIRES_SYNC':
          preservedTighterProfitStopCount++;
          pendingAuthority.push(result);
          skippedCount++;
          break;
        default:
          skippedCount++;
          break;
      }
    }

    await this.auditService.log({
      actorUserId: connection.userId,
      action: AuditAction.PROTECTIVE_ORDER_RECONCILED,
      resourceType: 'BrokerConnection',
      resourceId: connection.id,
      severity:
        repairFailedCount > 0
          ? AuditSeverity.CRITICAL
          : preservedTighterProfitStopCount > 0
            ? AuditSeverity.WARNING
            : AuditSeverity.INFO,
      metadata: {
        checked: candidates.length,
        preservedTighterProfitStopCount,
        pendingAuthority: pendingAuthority.map((r) => ({
          tradeId: r.tradeId,
          outcome: r.outcome,
          detail: r.detail ?? null,
        })),
        protectedCount,
        repairedCount,
        repairFailedCount,
        skippedCount,
        failures: failures.map((f) => ({
          tradeId: f.tradeId,
          outcome: f.outcome,
          detail: f.detail ?? null,
        })),
      },
    });

    return {
      checked: candidates.length,
      protectedCount,
      repairedCount,
      repairFailedCount,
      skippedCount,
      preservedTighterProfitStopCount,
      status: repairFailedCount > 0 ? 'FAILED' : 'OK',
    };
  }

  // ─── Per-trade verify + repair ────────────────────────────────────────────

  private async verifyAndRepairOne(
    trade: Trade,
    adapter: IBrokerAdapter,
    position: BrokerPosition | null,
    connection: BrokerConnection,
  ): Promise<ProtectiveReconciliationResult> {
    const externalOrderId = (trade.externalPositionId ?? trade.externalOrderId) as string;

    if (!position) {
      // The STATE sweep owns position-presence discrepancies — never act.
      return { tradeId: trade.id, externalOrderId, outcome: 'POSITION_MISSING' };
    }

    // The internal authority must itself be provable — repair never invents.
    const internalSl = ExactDecimal.tryParse(trade.stopLoss ?? '');
    const internalTp = ExactDecimal.tryParse(trade.takeProfit ?? '');
    if (!internalSl?.isPositive() || !internalTp?.isPositive()) {
      const detail = 'internal SL/TP are not provable positive decimals';
      await this.auditTradeFailure(trade, 'INTERNAL_UNPROVABLE', detail);
      return { tradeId: trade.id, externalOrderId, outcome: 'INTERNAL_UNPROVABLE', detail };
    }

    const providerSl = ExactDecimal.tryParse(position.stopLoss ?? '');
    const providerTp = ExactDecimal.tryParse(position.takeProfit ?? '');

    const slOk = providerSl?.isPositive() === true && this.withinTolerance(providerSl, internalSl);
    const tpOk = providerTp?.isPositive() === true && this.withinTolerance(providerTp, internalTp);

    if (slOk && tpOk) {
      return { tradeId: trade.id, externalOrderId, outcome: 'PROTECTED' };
    }

    // A provider-installed positive stop that is STRICTLY stronger than the
    // original stop must not be overwritten with the weaker DB authority.
    // This is NOT an authorization to adopt it for HOLD decisions: the
    // authoritative DB still needs durable verified reconciliation. Run
    // before the existing modifyOrder repair path and only for exact owner
    // Pepperstone USD DEMO with matching TP and validated BUY/SELL geometry.
    if (!slOk && tpOk) {
      const stronger = evaluateBrokerTighterProfitStopPreservation({
        guardEnabled:
          process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP === 'enabled',
        ownerUserId: process.env.VPS_FOREX_SCANNER_USER_ID ?? null,
        userId: trade.userId,
        brokerId: connection.brokerId,
        accountType: connection.accountType,
        accountCurrency: connection.accountCurrency,
        tradeCurrency: trade.accountCurrency,
        direction: trade.direction,
        brokerDirection: position.direction,
        instrument: trade.instrument,
        brokerInstrument: position.instrument,
        tradeLots: trade.lotSize,
        brokerLots: position.lotSize,
        entry: position.openPrice,
        mark: position.currentPrice,
        databaseStop: trade.stopLoss,
        databaseTakeProfit: trade.takeProfit,
        brokerStop: position.stopLoss,
        brokerTakeProfit: position.takeProfit,
      });
      if (stronger.preserveMoreProtectiveBrokerStop) {
        return {
          tradeId: trade.id,
          externalOrderId,
          outcome: 'PROFIT_STOP_PRESERVED_REQUIRES_SYNC',
          detail:
            'broker profit stop stronger than DB SL; no relaxing amendment; ' +
            'manual/durable authority reconciliation required before extra hold',
        };
      }
    }

    // LIVE reconciliation must never relax an existing stronger broker SL.
    // This is a non-action safety guard, not a DEMO runner or amendment
    // permission. A TP discrepancy remains a critical unresolved repair.
    if (
      connection.accountType === 'LIVE' &&
      connection.brokerId === 'pepperstone-ctrader' &&
      providerSl?.isPositive()
    ) {
      const exactPosition =
        connection.userId === trade.userId &&
        connection.id === trade.brokerConnectionId &&
        connection.providerBrokerIdentity === 'pepperstone' &&
        connection.accountCurrency === trade.accountCurrency &&
        !!trade.externalPositionId &&
        position.externalOrderId === trade.externalPositionId &&
        position.direction === trade.direction &&
        position.instrument === trade.instrument &&
        ExactDecimal.tryParse(position.lotSize)?.isPositive() === true &&
        ExactDecimal.tryParse(trade.lotSize)?.eq(ExactDecimal.parse(position.lotSize)) === true;
      const stronger =
        trade.direction === 'BUY'
          ? providerSl.gt(internalSl)
          : trade.direction === 'SELL' && providerSl.lt(internalSl);
      if (!exactPosition || (stronger && !tpOk)) {
        const detail = !exactPosition
          ? 'LIVE protective repair requires exact position identity; no amendment sent'
          : 'stronger LIVE broker SL preserved; TP drift requires independent reconciliation';
        await this.auditTradeFailure(trade, 'REPAIR_FAILED', detail);
        return { tradeId: trade.id, externalOrderId, outcome: 'REPAIR_FAILED', detail };
      }
      if (stronger) {
        return {
          tradeId: trade.id,
          externalOrderId,
          outcome: 'PROFIT_STOP_PRESERVED_REQUIRES_SYNC',
          detail:
            'stronger LIVE broker SL preserved; no relaxing amendment; authority sync required',
        };
      }
    }

    // MISSING or DEVIATED at the provider → ONE repair attempt this cycle:
    // restore the INTERNAL authoritative protective levels (risk-reducing).
    const detail = !providerSl?.isPositive()
      ? 'provider SL missing'
      : !slOk
        ? `provider SL deviated (${position.stopLoss} vs authority ${trade.stopLoss})`
        : !providerTp?.isPositive()
          ? 'provider TP missing'
          : `provider TP deviated (${position.takeProfit} vs authority ${trade.takeProfit})`;

    try {
      const identity = this.runtimeOperations ? this.managedIdentity(connection) : null;
      let result;
      if (this.runtimeOperations) {
        // A legacy order reference is not a native position identity.
        if (!identity || !trade.externalPositionId || trade.externalPositionId !== externalOrderId)
          throw new Error('Managed protection repair native position identity unavailable');
        result = await this.runtimeOperations.restoreProtection(
          {
            identity,
            tradeId: trade.id,
            positionId: trade.externalPositionId,
            desiredStop: trade.stopLoss as string,
            desiredTarget: trade.takeProfit as string,
          },
          adapter,
        );
      } else {
        result = await adapter.modifyOrder(externalOrderId, {
          newStopLoss: trade.stopLoss as string,
          newTakeProfit: trade.takeProfit as string,
        });
      }
      if (result.success) {
        this.logger.warn(
          `Protective orders REPAIRED for trade ${trade.id} (${trade.instrument}): ${detail}`,
        );
        await this.auditService.log({
          actorUserId: trade.userId,
          action: AuditAction.PROTECTIVE_ORDER_RECONCILED,
          resourceType: 'Trade',
          resourceId: trade.id,
          severity: AuditSeverity.WARNING,
          metadata: {
            outcome: 'REPAIRED',
            instrument: trade.instrument,
            externalOrderId,
            detail,
            restoredStopLoss: trade.stopLoss,
            restoredTakeProfit: trade.takeProfit,
          },
        });
        return { tradeId: trade.id, externalOrderId, outcome: 'REPAIRED', detail };
      }
      const failDetail = `modifyOrder returned success=false: ${detail}`;
      await this.auditTradeFailure(trade, 'REPAIR_FAILED', failDetail);
      return { tradeId: trade.id, externalOrderId, outcome: 'REPAIR_FAILED', detail: failDetail };
    } catch (err) {
      const failDetail = `modifyOrder threw: ${(err as Error).message} (${detail})`;
      await this.auditTradeFailure(trade, 'REPAIR_FAILED', failDetail);
      return { tradeId: trade.id, externalOrderId, outcome: 'REPAIR_FAILED', detail: failDetail };
    }
  }

  /** |provider − internal| / internal ≤ tolerance (provider digit rounding). */
  private withinTolerance(provider: ExactDecimal, internal: ExactDecimal): boolean {
    const deviation = provider.sub(internal).abs().div(internal, { scale: 10 });
    return deviation.lte(ExactDecimal.parse(PROTECTIVE_LEVEL_TOLERANCE_RATIO));
  }

  // ─── Credential handling (state-sweep pattern) ────────────────────────────

  private decryptCredentials(connection: BrokerConnection): {
    accountId: string;
    apiKey?: string;
    apiSecret?: string;
    serverUrl?: string;
  } {
    if (connection.encryptedCredentials && connection.credentialIv && connection.credentialTag) {
      return this.encryptionService.decrypt({
        ciphertext: connection.encryptedCredentials,
        iv: connection.credentialIv,
        tag: connection.credentialTag,
        keyId: connection.encryptionKeyId ?? 'env-key-v1',
      }) as { accountId: string; apiKey?: string; apiSecret?: string; serverUrl?: string };
    }
    // No stored credential blob (e.g. paper connections) — the safe account
    // reference is all adapters need to address the account (state-sweep
    // pattern).
    return { accountId: connection.accountId ?? '' };
  }

  private zeroCredentials(credentials: Record<string, unknown>): void {
    for (const key of Object.keys(credentials)) {
      credentials[key] = null;
    }
  }

  // ─── Audit helpers ────────────────────────────────────────────────────────

  private async auditTradeFailure(
    trade: Trade,
    outcome: ProtectiveOutcome,
    detail: string,
  ): Promise<void> {
    this.logger.error(
      `Protective-order reconciliation ${outcome} for trade ${trade.id} ` +
        `(${trade.instrument}): ${detail}`,
    );
    await this.auditService.log({
      actorUserId: trade.userId,
      action: AuditAction.PROTECTIVE_ORDER_RECONCILED,
      resourceType: 'Trade',
      resourceId: trade.id,
      severity: AuditSeverity.CRITICAL,
      metadata: {
        outcome,
        instrument: trade.instrument,
        externalOrderId: trade.externalOrderId,
        detail,
      },
    });
  }

  private async auditSkip(
    connection: BrokerConnection,
    reason: string,
    tradeCount: number,
  ): Promise<void> {
    this.logger.warn(
      `Protective-order reconciliation skipped for connection ${connection.id}: ${reason}`,
    );
    await this.auditService.log({
      actorUserId: connection.userId,
      action: AuditAction.PROTECTIVE_ORDER_RECONCILED,
      resourceType: 'BrokerConnection',
      resourceId: connection.id,
      severity: AuditSeverity.WARNING,
      metadata: {
        outcome: 'SKIPPED',
        reason,
        openTrades: tradeCount,
      },
    });
  }
}
