import { AsyncLocalStorage } from 'node:async_hooks';
import { BrokerAdapterError, BrokerErrorCode } from '../../broker/interfaces/broker-adapter.errors';
import { ProviderDispatchCertainty } from '../../broker/interfaces/provider-dispatch-certainty';

export const RUNTIME_MUTATION_GUARD = Symbol('RUNTIME_MUTATION_GUARD');
export interface RuntimeMutationAuthorizer {
  authorize(connectionId: string | null): Promise<void>;
}
export interface RuntimeOperationPermit {
  connectionId: string;
  generation: number;
  operationId: string;
}
interface RuntimeQuery {
  query(sql: string, parameters: unknown[]): Promise<unknown>;
}
interface RuntimePermitScope {
  readonly permit: Readonly<RuntimeOperationPermit>;
  active: boolean;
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

  async authorize(connectionId: string | null): Promise<void> {
    const scope = this.scopes.getStore();
    if (!scope?.active || !connectionId || connectionId !== scope.permit.connectionId)
      throw denied();
    try {
      const result = await this.database.query(
        'SELECT trading.claim_account_runtime_operation_dispatch($1,$2,$3,$4) AS result',
        [connectionId, this.workerInstance, scope.permit.generation, scope.permit.operationId],
      );
      if (
        !scope.active ||
        !Array.isArray(result) ||
        result.length !== 1 ||
        result[0]?.result !== true
      )
        throw denied();
    } catch {
      // No provider mutation was called by this guard. Never expose SQL or
      // credentials; a lost database ACK still retains the durable hold.
      throw denied();
    }
  }
}
