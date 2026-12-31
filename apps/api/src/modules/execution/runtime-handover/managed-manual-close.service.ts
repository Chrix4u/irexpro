import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ExecutionService } from '../execution.service';
import { TradeCloseReason } from '../entities/trade.entity';
import {
  toTradeExecutionResponse,
  type TradeExecutionResponseDto,
} from '../dto/trade-execution-response.dto';
import { AccountRuntimeWorkerDirectory } from './account-runtime-worker-directory';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
  RuntimeOrderAdmissionError,
} from './order-runtime-operation.service';
import { ManagedManualCloseRouter } from './managed-manual-close-router';
import {
  ManagedManualCloseTransport,
  RuntimeManualCloseOutcomeUnknown,
} from './managed-manual-close-transport';

/** The existing globally JWT-authenticated controller passes the verified
 * user principal. Never expose a public receiver endpoint. Legacy mode has
 * no managed bindings and never starts this relay or changes close behavior.
 */
@Injectable()
export class ManagedManualCloseService {
  private readonly router?: ManagedManualCloseRouter<TradeExecutionResponseDto>;
  private readonly transport?: ManagedManualCloseTransport<TradeExecutionResponseDto>;
  constructor(
    db: DataSource,
    private readonly execution: ExecutionService,
    @Optional() directory?: AccountRuntimeWorkerDirectory,
    @Optional() @Inject(ORDER_RUNTIME_OPERATIONS) operations?: OrderRuntimeOperationService,
  ) {
    if (!directory && !operations) return;
    if (!directory || !operations) throw Error('Managed manual close composition incomplete');
    const transport = new ManagedManualCloseTransport<TradeExecutionResponseDto>(
      db,
      directory.identity,
    );
    this.transport = transport;
    this.router = new ManagedManualCloseRouter(
      db,
      directory,
      operations,
      async (tradeId, userId) =>
        toTradeExecutionResponse(
          await execution.closeTrade(tradeId, userId, TradeCloseReason.MANUAL_CLOSE),
        ),
      (route, command) => transport.forward(route, command),
    );
  }
  get enabled(): boolean {
    return Boolean(this.router);
  }
  async closeOwnedTrade(
    userId: string,
    tradeId: string,
    aiOnly = false,
  ): Promise<TradeExecutionResponseDto> {
    if (!this.router) throw new RuntimeOrderAdmissionError();
    try {
      return await this.router.closeOwnedTrade(userId, tradeId, aiOnly);
    } catch (error) {
      if (error instanceof RuntimeManualCloseOutcomeUnknown)
        throw new ServiceUnavailableException({
          code: 'RUNTIME_MANUAL_CLOSE_OUTCOME_UNKNOWN',
          message:
            'Close result not yet confirmed. Refresh positions before submitting another request.',
        });
      if (error instanceof RuntimeOrderAdmissionError)
        throw new ServiceUnavailableException({
          code: 'RUNTIME_MANUAL_CLOSE_ROUTE_UNAVAILABLE',
          message: 'Position owner is temporarily unavailable. Refresh positions before retrying.',
        });
      throw error;
    }
  }
  closeAllAiOpenPositions(userId: string) {
    if (!this.router) throw new RuntimeOrderAdmissionError();
    return this.execution.closeAllAiOpenPositions(
      userId,
      TradeCloseReason.MANUAL_CLOSE,
      undefined,
      (tradeId, owner) => this.closeOwnedTrade(owner, tradeId, true),
    );
  }
  getManagedCycle() {
    const router = this.router,
      transport = this.transport;
    if (!router || !transport) throw new RuntimeOrderAdmissionError();
    return {
      intervalMs: 200,
      run: () => transport.runOwnedCycle((command) => router.acceptTrusted(command)),
    };
  }
}
