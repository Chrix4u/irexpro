import { Injectable, Optional } from '@nestjs/common';
import { ManagedRuntimeComposition } from './managed-runtime-composition';
import { TradeReconciliationCycle } from '../jobs/trade-reconciliation.job';
import { M1TacticalSchedulerService } from '../../ai/m1-tactical-scheduler.service';
import { VpsForexSignalCollectorService } from '../../ai/vps-forex-signal-collector.service';
import { MetaApiQuoteCollectorService } from '../../market-data/services/metaapi-quote-collector.service';
import { CTraderQuoteCollectorService } from '../../market-data/services/ctrader-quote-collector.service';
import { PaperPositionMarkBridgeService } from '../../market-data/services/paper-position-mark-bridge.service';
import { BrokerParityV7Service } from '../../ai/broker-parity-v7.service';
import { PostEntryDemoDrawdownGuardService } from '../../ai/post-entry-demo-drawdown-guard.service';
import { LiveDemoProfitProtectionService } from '../reconciliation/live-demo-profit-protection.service';
import { TradingService } from '../../trading/trading.service';
import {
  BrokerHealthCheckCycle,
  BROKER_HEALTH_CHECK_INTERVAL_MS,
} from '../../broker/jobs/broker-health-check.job';
import { ExecutionService } from '../execution.service';
import { ManagedManualCloseService } from './managed-manual-close.service';
import { ManagedOwnerCommandService } from './managed-owner-command.service';
import { TwelveDataFastMarkStreamService } from '../../broker/services/twelve-data-fast-mark-stream.service';
import { DerivPublicFxStreamService } from '../../broker/services/deriv-public-fx-stream.service';
import { BrokerService } from '../../broker/broker.service';
import { ManagedBrokerReadRelay } from '../../broker/services/managed-broker-read-relay';
import { TradeCloseReason } from '../entities/trade.entity';

/** Explicit lifecycle for the actual injected service instances. No auto
 * startup/onModuleInit and no shutdown hook capable of killing an owner.
 * The managed supervisor may call this only after full graph isolation,
 * native read readiness, and transport authorization are certified. */
@Injectable()
export class ManagedRuntimeHost {
  private paperBinding?: { connectionId: string; generation: number };
  constructor(
    private readonly runtime: ManagedRuntimeComposition,
    private readonly reconciliation: TradeReconciliationCycle,
    private readonly scanner: M1TacticalSchedulerService,
    private readonly profit: LiveDemoProfitProtectionService,
    private readonly trading: TradingService,
    private readonly health: BrokerHealthCheckCycle,
    private readonly execution: ExecutionService,
    private readonly vpsScanner: VpsForexSignalCollectorService,
    private readonly paper: PaperPositionMarkBridgeService,
    private readonly brokerParity: BrokerParityV7Service,
    private readonly drawdown: PostEntryDemoDrawdownGuardService,
    private readonly manualClose: ManagedManualCloseService,
    private readonly ownerCommands: ManagedOwnerCommandService,
    private readonly ctraderQuotes: CTraderQuoteCollectorService,
    private readonly metaApiQuotes: MetaApiQuoteCollectorService,
    private readonly twelveDataStream: TwelveDataFastMarkStreamService,
    private readonly derivStream: DerivPublicFxStreamService,
    private readonly broker: BrokerService,
    @Optional() private readonly brokerReadRelay?: ManagedBrokerReadRelay,
  ) {}

  readExposureProof(connectionId: string, userId: string) {
    return this.broker.readRuntimeHandoverProof(connectionId, userId);
  }

  /** Candidate post-transfer proof runs in its exact durable account scope.
   * An ordinary read proof by a retired/nonowner worker is not this evidence. */
  async readOwnedExposure(connectionId: string, userId: string, generation: number) {
    const self = this.runtime.directory.identity;
    const check = async () => {
      const route = await this.runtime.directory.route(userId, connectionId);
      if (
        route?.instanceId !== self.instanceId ||
        route.sourceSha !== self.sourceSha ||
        route.generation !== generation
      )
        throw Error('Managed account observation ownership unavailable');
    };
    await check();
    const claim = await this.runtime.operations.beginAccountWork(connectionId, generation);
    let proof;
    try {
      proof = await this.runtime.operations.runClaimedAccountWork(claim, () =>
        this.broker.readRuntimeHandoverProof(connectionId, userId),
      );
    } finally {
      await this.runtime.operations.finishAccountWork(claim);
    }
    await this.runtime.operations.requireCompletedAccountWork(claim);
    await check();
    return proof;
  }

  async startReadReady(): Promise<void> {
    const paper = this.paper.getManagedCycles();
    const quotes = this.ctraderQuotes.getManagedCycles();
    await this.runtime.startReadReady({
      manualClose: this.manualClose.getManagedCycle(),
      ownerCommands: this.ownerCommands.getManagedCycle(),
      brokerReads: this.brokerReadRelay?.getManagedCycle(),
      ctraderQuoteHistory: quotes.history,
      ctraderLiveQuotes: quotes.quotes,
      ctraderMinute: quotes.minute,
      metaApiQuotes: this.metaApiQuotes.getManagedCycle(),
      reconcile: () => this.reconciliation.runManagedCycle(),
      scan: this.scanner.getManagedCycle(),
      vpsScanner: this.vpsScanner.getManagedCycle(),
      paperMark: paper.mark,
      paperProtection: paper.protection,
      brokerParity: this.brokerParity.getManagedCycle(),
      demoDrawdown: this.drawdown.getManagedCycle(),
      profit: this.profit.getManagedCycle(),
      schedulerRecovery: this.trading.getManagedSchedulerRecoveryCycle(),
      health: {
        intervalMs: BROKER_HEALTH_CHECK_INTERVAL_MS,
        run: () => this.health.runManagedCycle(),
      },
      close: (tradeId, userId) =>
        this.execution.closeTrade(tradeId, userId, TradeCloseReason.KILL_SWITCH_FORCE_CLOSE),
    });
  }

  /** The supervisor calls only for the configured PAPER account, after
   * ownership is assigned and before starting any handover drain. */
  async startPaperStreams(connectionId: string, generation: number): Promise<void> {
    if (this.paperBinding) throw Error('Managed PAPER stream already bound');
    this.paperBinding = { connectionId, generation };
    await this.twelveDataStream.startManaged(connectionId, generation);
    await this.derivStream.startManaged(connectionId, generation);
  }

  async stopPaperStreams(connectionId: string, generation: number): Promise<void> {
    if (
      this.paperBinding?.connectionId !== connectionId ||
      this.paperBinding.generation !== generation
    )
      throw Error('Managed PAPER stream binding mismatch');
    await Promise.all([this.twelveDataStream.stopManaged(), this.derivStream.stopManaged()]);
    this.paperBinding = undefined;
  }

  async retireAndStop(): Promise<void> {
    await this.runtime.retireAndStop();
  }
}
