import { AsyncLocalStorage } from 'node:async_hooks';
import { BrokerAdapterError, BrokerErrorCode } from '../../broker/interfaces/broker-adapter.errors';
import { ProviderDispatchCertainty } from '../../broker/interfaces/provider-dispatch-certainty';

export const RUNTIME_MUTATION_GUARD = Symbol('RUNTIME_MUTATION_GUARD');
export interface RuntimeMutationAuthorizer {
  authorize(
    connectionId: string | null,
    method: string,
    args: readonly unknown[],
    paperWork?: RuntimePaperWork,
  ): Promise<void>;
}
export interface RuntimePaperWork {
  readonly generation: number;
  readonly workId: string;
}
export interface RuntimePaperDispatch extends RuntimePaperWork {
  readonly operationId: string;
  readonly method: 'placeOrder' | 'closeOrder';
}
export interface RuntimeOperationPermit {
  connectionId: string;
  generation: number;
  operationId: string;
  providerKind?: 'PAPER';
  positiveStop?: true;
}
interface RuntimeQuery {
  query(sql: string, parameters: unknown[]): Promise<unknown>;
}
interface RuntimePermitScope {
  readonly permit: Readonly<RuntimeOperationPermit>;
  active: boolean;
  paperDispatch?: Readonly<RuntimePaperDispatch>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function denied(): BrokerAdapterError {
  return new BrokerAdapterError(
    BrokerErrorCode.INVALID_REQUEST,
    'Runtime mutation authority unavailable',
    undefined,
    false,
    ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
  );
}

/**
 * Strict adapter-side boundary for the future managed-worker deployment mode.
 * The higher-level durable orchestrator must reserve a unique operation, run
 * the existing risk/authorization checks, and settle only after ledger/native
 * reconciliation. This guard never creates a reservation or settles one on
 * response. A committed dispatch claim survives lost responses and prevents
 * another process or async task from repeating the provider call.
 */
export class RuntimeMutationGuard implements RuntimeMutationAuthorizer {
  private readonly scopes = new AsyncLocalStorage<RuntimePermitScope>();
  constructor(
    private readonly workerInstance: string,
    private readonly database: RuntimeQuery,
  ) {
    if (!UUID.test(workerInstance)) throw denied();
  }

  async withPermit<T>(permit: RuntimeOperationPermit, fn: () => Promise<T>): Promise<T> {
    if (
      this.scopes.getStore() ||
      !UUID.test(permit.connectionId) ||
      !UUID.test(permit.operationId) ||
      !Number.isSafeInteger(permit.generation) ||
      permit.generation < 1
    )
      throw denied();
    const scope: RuntimePermitScope = { permit: Object.freeze({ ...permit }), active: true };
    return this.scopes.run(scope, async () => {
      try {
        return await fn();
      } finally {
        scope.active = false;
      }
    });
  }

  async authorize(
    connectionId: string | null,
    method: string,
    args: readonly unknown[],
    paperWork?: RuntimePaperWork,
  ): Promise<void> {
    const scope = this.scopes.getStore();
    if (!scope?.active || !connectionId || connectionId !== scope.permit.connectionId)
      throw denied();
    if (
      scope.permit.positiveStop &&
      (method !== 'modifyOrder' || paperWork || scope.permit.providerKind)
    )
      throw denied();
    if (
      paperWork &&
      (!UUID.test(paperWork.workId) ||
        paperWork.generation !== scope.permit.generation ||
        !['placeOrder', 'closeOrder'].includes(method))
    )
      throw denied();
    // Send only persisted-order terms and the already-recorded native account
    // identity needed for exact DB comparison; never decrypted credentials.
    // Unsupported mutation types have no certified receipt and remain denied.
    const common = [
      connectionId,
      this.workerInstance,
      scope.permit.generation,
      scope.permit.operationId,
    ];
    let query =
      'SELECT trading.claim_bound_order_runtime_dispatch($1,$2,$3,$4,$5,$6::jsonb) AS result';
    let parameters: unknown[];
    const nativeAccount = (identity: unknown): Record<string, unknown> => {
      if (!identity || typeof identity !== 'object') throw denied();
      const native = identity as Record<string, unknown>;
      if (
        native.connectionId !== connectionId ||
        typeof native.providerAccountId !== 'string' ||
        !native.providerAccountId ||
        (native.accountMode !== 'LIVE' && native.accountMode !== 'DEMO')
      )
        throw denied();
      return {
        connectionId: native.connectionId,
        providerAccountId: native.providerAccountId,
        accountMode: native.accountMode,
      };
    };
    let terms: Record<string, unknown> | undefined;
    if (method === 'placeOrder' && args.length === 2 && args[0] && typeof args[0] === 'object') {
      const request = args[0] as Record<string, unknown>;
      const native = nativeAccount(args[1]);
      if (
        request.relativeStopLoss !== undefined ||
        request.connectionReference !== native.providerAccountId
      )
        throw denied();
      const fields = [
        'idempotencyKey',
        'clientOrderId',
        'instrument',
        'direction',
        'lotSize',
        'stopLoss',
        'takeProfit',
        'orderKind',
        'timeInForce',
      ] as const;
      if (fields.some((key) => typeof request[key] !== 'string' || !request[key])) throw denied();
      if (
        ['limitPrice', 'stopPrice'].some(
          (key) => request[key] !== undefined && typeof request[key] !== 'string',
        )
      )
        throw denied();
      terms = { ...native, ...Object.fromEntries(fields.map((key) => [key, request[key]])) };
      terms.limitPrice = request.limitPrice ?? null;
      terms.stopPrice = request.stopPrice ?? null;
    } else if (
      method === 'closeOrder' &&
      args.length === 3 &&
      typeof args[0] === 'string' &&
      typeof args[1] === 'string'
    ) {
      const native = nativeAccount(args[2]);
      const close = args[2] as Record<string, unknown>;
      if (
        close.positionId !== args[0] ||
        close.lotSize !== args[1] ||
        typeof close.instrument !== 'string' ||
        !close.instrument ||
        (close.direction !== 'BUY' && close.direction !== 'SELL')
      )
        throw denied();
      terms = {
        ...native,
        positionId: args[0],
        lotSize: args[1],
        instrument: close.instrument,
        direction: close.direction,
      };
    } else if (
      method === 'modifyOrder' &&
      args.length === 3 &&
      typeof args[0] === 'string' &&
      args[1] &&
      typeof args[1] === 'object'
    ) {
      const changes = args[1] as Record<string, unknown>;
      if (
        Object.keys(changes).length !== 2 ||
        typeof changes.newStopLoss !== 'string' ||
        typeof changes.newTakeProfit !== 'string'
      )
        throw denied();
      const before = args[2];
      if (!before || typeof before !== 'object') throw denied();
      const native = before as Record<string, unknown>;
      const fields = [
        'connectionId',
        'providerAccountId',
        'accountMode',
        'positionId',
        'nativeSymbolId',
        'nativeVolume',
        'instrument',
        'direction',
        'lotSize',
        'openPrice',
        'stopLoss',
        'takeProfit',
      ] as const;
      if (
        fields.some((key) => typeof native[key] !== 'string' || !native[key]) ||
        native.connectionId !== connectionId ||
        native.positionId !== args[0] ||
        native.trailingStop !== false ||
        native.guaranteedStop !== false ||
        !(native.observedAt instanceof Date) ||
        !Number.isFinite(native.observedAt.getTime())
      )
        throw denied();
      const observed = Object.fromEntries(fields.map((key) => [key, native[key]]));
      const evidence = {
        ...observed,
        trailingStop: false,
        guaranteedStop: false,
        observedAt: native.observedAt.toISOString(),
      };
      query = scope.permit.positiveStop
        ? 'SELECT trading.claim_demo_positive_stop_runtime($1,$2,$3,$4,$5,$6,$7,$8::jsonb) AS result'
        : 'SELECT trading.claim_protection_runtime_repair($1,$2,$3,$4,$5,$6,$7,$8::jsonb) AS result';
      parameters = [
        ...common,
        args[0],
        changes.newStopLoss,
        changes.newTakeProfit,
        JSON.stringify(evidence),
      ];
    } else {
      throw denied();
    }
    if (terms) {
      if (paperWork) {
        query =
          'SELECT trading.claim_paper_order_runtime_dispatch($1,$2,$3,$4,$5,$6,$7::jsonb) AS result';
        parameters = [...common, paperWork.workId, method, JSON.stringify(terms)];
      } else parameters = [...common, method, JSON.stringify(terms)];
    }
    try {
      const result = await this.database.query(query, parameters!);
      if (
        !scope.active ||
        !Array.isArray(result) ||
        result.length !== 1 ||
        result[0]?.result !== true
      )
        throw denied();
      if (paperWork)
        scope.paperDispatch = Object.freeze({
          workId: paperWork.workId,
          generation: paperWork.generation,
          operationId: scope.permit.operationId,
          method: method as 'placeOrder' | 'closeOrder',
        });
    } catch {
      // No provider mutation was called by this guard. Never expose SQL or
      // credentials; a lost database ACK still retains the durable hold.
      throw denied();
    }
  }
  /** The durable simulator write is valid only inside the actual successful
   * one-shot claim and the same active high-level work. */
  requireCurrentPaperDispatch(
    connectionId: string,
    work: RuntimePaperWork,
    method: 'placeOrder' | 'closeOrder',
  ): Readonly<RuntimePaperDispatch> {
    const scope = this.scopes.getStore();
    const dispatch = scope?.paperDispatch;
    if (
      !scope?.active ||
      scope.permit.connectionId !== connectionId ||
      !dispatch ||
      dispatch.workId !== work.workId ||
      dispatch.generation !== work.generation ||
      dispatch.method !== method
    )
      throw denied();
    return dispatch;
  }
}
