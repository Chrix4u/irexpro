import { randomUUID } from 'node:crypto';
import type { EncryptedCredentialBundle } from '../../broker/services/credential-encryption.service';
import type { RuntimeCredentialBinding } from './runtime-credential-envelope';
import type {
  RuntimeAccountRoute,
  RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import { ExecutionMode } from '../interfaces/execution-authority';
import { RuntimeOrderAdmissionError } from './order-runtime-operation.service';
import type { TradingSessionResponseDto } from '../../trading/dto/trading-session-response.dto';
import type { ExecutionConfirmationResult } from '../execution-confirmation.service';

type OwnerSubject =
  | { readonly action: 'START_SESSION'; readonly subjectId: string; readonly mode: ExecutionMode }
  | { readonly action: 'CONFIRM_EXECUTION'; readonly subjectId: string; readonly mode: null }
  | { readonly action: 'CONNECT_BROKER'; readonly subjectId: string; readonly mode: null }
  | { readonly action: 'ROTATE_CREDENTIALS'; readonly subjectId: string; readonly mode: null }
  | {
      readonly action: 'DISCONNECT_BROKER' | 'DELETE_BROKER';
      readonly subjectId: string;
      readonly mode: null;
    };
export type TrustedOwnerCommand = OwnerSubject & {
  readonly userId: string;
  readonly connectionId: string;
  readonly destination: RuntimeAccountRoute;
};
export interface BrokerConnectedReceipt {
  readonly brokerConnectionId: string;
  readonly status: 'CONNECTED';
}
export interface BrokerLifecycleReceipt {
  readonly brokerConnectionId: string;
  readonly status: 'DISCONNECTED' | 'DELETED';
}
export interface BrokerRotatedReceipt {
  readonly brokerConnectionId: string;
  readonly status: 'ROTATED';
  readonly credentialGeneration: number;
}
export interface CredentialRotationDispatch {
  credentialGeneration: number;
  seal(binding: RuntimeCredentialBinding): EncryptedCredentialBundle;
}
export type OwnerCommandResult =
  | TradingSessionResponseDto
  | ExecutionConfirmationResult
  | BrokerConnectedReceipt
  | BrokerLifecycleReceipt
  | BrokerRotatedReceipt;
interface RuntimeDatabase {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
function confirmed(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0]?.result === true;
}
function ref(): never {
  throw new RuntimeOrderAdmissionError();
}
export class RuntimeOwnerCommandUnknown extends Error {
  constructor() {
    super('RUNTIME_OWNER_COMMAND_OUTCOME_UNKNOWN');
    this.name = 'RuntimeOwnerCommandUnknown';
  }
}
export type OwnerRejection =
  | { code: 'TRADING_NOT_READY'; missingSteps: ('PROFILE' | 'ELIGIBILITY' | 'BROKER_CONNECTION')[] }
  | { code: 'BROKER_LIFECYCLE_BLOCKED' | 'BROKER_ROTATION_REFUSED' }
  | { code: 'RECONFIRMATION_REQUIRED' | 'CONFIRMATION_UNAVAILABLE' | 'CURRENT_RISK_REJECTED' };
export class RuntimeOwnerCommandRejected extends Error {
  constructor(readonly rejection: OwnerRejection) {
    super(rejection.code);
    this.name = 'RuntimeOwnerCommandRejected';
  }
}
function validRejection(c: TrustedOwnerCommand, result: unknown): result is OwnerRejection {
  if (!result || typeof result !== 'object') return false;
  const r = result as Record<string, unknown>;
  if (c.action === 'START_SESSION')
    return (
      r.code === 'TRADING_NOT_READY' &&
      Object.keys(r).length === 2 &&
      Array.isArray(r.missingSteps) &&
      r.missingSteps.length <= 3 &&
      r.missingSteps.every((x) => ['PROFILE', 'ELIGIBILITY', 'BROKER_CONNECTION'].includes(x))
    );
  if (c.action === 'CONNECT_BROKER') return false;
  if (c.action === 'ROTATE_CREDENTIALS')
    return Object.keys(r).length === 1 && r.code === 'BROKER_ROTATION_REFUSED';
  if (c.action === 'DISCONNECT_BROKER' || c.action === 'DELETE_BROKER')
    return Object.keys(r).length === 1 && r.code === 'BROKER_LIFECYCLE_BLOCKED';
  return (
    Object.keys(r).length === 1 &&
    ['RECONFIRMATION_REQUIRED', 'CONFIRMATION_UNAVAILABLE', 'CURRENT_RISK_REJECTED'].includes(
      String(r.code),
    )
  );
}
export function validOwnerCommand(c: TrustedOwnerCommand): boolean {
  return (
    !!c &&
    UUID.test(c.userId) &&
    UUID.test(c.connectionId) &&
    UUID.test(c.subjectId) &&
    !!c.destination &&
    UUID.test(c.destination.instanceId) &&
    SHA.test(c.destination.sourceSha) &&
    Number.isSafeInteger(c.destination.generation) &&
    c.destination.generation > 0 &&
    ((c.action === 'START_SESSION' &&
      c.subjectId === c.connectionId &&
      Object.values(ExecutionMode).includes(c.mode)) ||
      (c.action === 'CONFIRM_EXECUTION' && c.mode === null) ||
      ((c.action === 'CONNECT_BROKER' ||
        c.action === 'DISCONNECT_BROKER' ||
        c.action === 'DELETE_BROKER' ||
        c.action === 'ROTATE_CREDENTIALS') &&
        c.subjectId === c.connectionId &&
        c.mode === null))
  );
}
function matchesResult(c: TrustedOwnerCommand, result: unknown): result is OwnerCommandResult {
  if (!result || typeof result !== 'object') return false;
  const r = result as Record<string, unknown>;
  if (c.action === 'CONNECT_BROKER')
    return (
      Object.keys(r).length === 2 &&
      r.brokerConnectionId === c.connectionId &&
      r.status === 'CONNECTED'
    );
  if (c.action === 'DISCONNECT_BROKER' || c.action === 'DELETE_BROKER')
    return (
      Object.keys(r).length === 2 &&
      r.brokerConnectionId === c.connectionId &&
      r.status === (c.action === 'DELETE_BROKER' ? 'DELETED' : 'DISCONNECTED')
    );
  if (c.action === 'ROTATE_CREDENTIALS')
    return (
      Object.keys(r).length === 3 &&
      r.brokerConnectionId === c.connectionId &&
      r.status === 'ROTATED' &&
      Number.isSafeInteger(r.credentialGeneration) &&
      Number(r.credentialGeneration) > 0
    );
  return c.action === 'START_SESSION'
    ? typeof r.id === 'string' &&
        UUID.test(r.id) &&
        r.brokerConnectionId === c.connectionId &&
        r.executionMode === c.mode
    : r.confirmationId === c.subjectId &&
        r.status === 'CONSUMED' &&
        typeof r.tradeId === 'string' &&
        UUID.test(r.tradeId);
}
/** Private DB transport for only typed user-requested start, confirmation and connect
 * actions. No user-supplied execution parameters beyond mode and exact
 * existing IDs. The DB claim pins work; receiver still applies all risk gates.
 */
export class ManagedOwnerCommandTransport {
  private readonly local: Readonly<RuntimeWorkerIdentity>;
  private running = false;
  private nextPurgeAt = 0;
  constructor(
    private readonly db: RuntimeDatabase,
    identity: RuntimeWorkerIdentity,
    private readonly pollMs = 200,
    private readonly timeoutMs = 45_000,
  ) {
    if (
      !UUID.test(identity.instanceId) ||
      !SHA.test(identity.sourceSha) ||
      !Number.isSafeInteger(pollMs) ||
      pollMs < 10 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < pollMs ||
      timeoutMs > 60000
    )
      ref();
    this.local = Object.freeze({ ...identity });
  }
  async forward(
    command: TrustedOwnerCommand,
    rotation?: CredentialRotationDispatch,
  ): Promise<OwnerCommandResult> {
    if (
      !validOwnerCommand(command) ||
      (rotation !== undefined) !== (command.action === 'ROTATE_CREDENTIALS') ||
      (command.destination.instanceId === this.local.instanceId && !rotation)
    )
      ref();
    const c = Object.freeze({ ...command, destination: Object.freeze({ ...command.destination }) });
    const params = [
      randomUUID(),
      this.local.instanceId,
      this.local.sourceSha,
      c.destination.instanceId,
      c.destination.sourceSha,
      c.destination.generation,
      c.userId,
      c.connectionId,
      c.action,
      c.subjectId,
      c.mode,
    ];
    try {
      if (rotation) {
        const sealed = rotation.seal({
          requestId: String(params[0]),
          senderInstance: this.local.instanceId,
          senderSha: this.local.sourceSha,
          recipientInstance: c.destination.instanceId,
          recipientSha: c.destination.sourceSha,
          generation: c.destination.generation,
          userId: c.userId,
          connectionId: c.connectionId,
          credentialGeneration: rotation.credentialGeneration,
        });
        if (
          !confirmed(
            await this.db.query(
              'SELECT trading.enqueue_runtime_credential_rotation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS result',
              [
                ...params.slice(0, 8),
                rotation.credentialGeneration,
                sealed.ciphertext,
                sealed.iv,
                sealed.tag,
                sealed.keyId,
              ],
            ),
          )
        )
          ref();
      } else if (
        !confirmed(
          await this.db.query(
            'SELECT trading.enqueue_runtime_owner_command($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
            params,
          ),
        )
      )
        ref();
    } catch {
      throw new RuntimeOwnerCommandUnknown();
    }
    const end = Date.now() + this.timeoutMs;
    while (Date.now() < end) {
      let rows: unknown;
      try {
        rows = await this.db.query(
          `SELECT status,result FROM trading.account_runtime_owner_commands
        WHERE request_id=$1 AND sender_instance=$2 AND sender_source_sha=$3 AND recipient_instance=$4 AND recipient_source_sha=$5
          AND generation=$6 AND user_id=$7 AND broker_connection_id=$8 AND action=$9 AND subject_id=$10 AND execution_mode IS NOT DISTINCT FROM $11`,
          params,
        );
      } catch {
        throw new RuntimeOwnerCommandUnknown();
      }
      if (!Array.isArray(rows) || rows.length !== 1) throw new RuntimeOwnerCommandUnknown();
      const row = rows[0];
      if (row.status === 'COMPLETED') {
        if (
          !matchesResult(c, row.result) ||
          (rotation && row.result.credentialGeneration !== rotation.credentialGeneration + 1)
        )
          throw new RuntimeOwnerCommandUnknown();
        return row.result;
      }
      if (row.status === 'REJECTED' && validRejection(c, row.result))
        throw new RuntimeOwnerCommandRejected(row.result);
      if (row.status !== 'PENDING' && row.status !== 'CLAIMED')
        throw new RuntimeOwnerCommandUnknown();
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(this.pollMs, Math.max(0, end - Date.now()))),
      );
    }
    throw new RuntimeOwnerCommandUnknown();
  }
  async runOwnedCycle(
    accept: (
      command: TrustedOwnerCommand,
      outerWorkId: string,
      sender: RuntimeWorkerIdentity,
    ) => Promise<OwnerCommandResult>,
  ): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      if (Date.now() >= this.nextPurgeAt) {
        this.nextPurgeAt = Date.now() + 30000;
        try {
          await this.db.query('SELECT trading.purge_expired_runtime_credential_rotations($1,$2)', [
            this.local.instanceId,
            this.local.sourceSha,
          ]);
        } catch {
          /* cleanup retry later; do not block owned work */
        }
      }
      const found = await this.db.query(
        `SELECT DISTINCT ON (broker_connection_id)
        request_id,user_id,broker_connection_id,generation::text,action,subject_id,execution_mode,sender_instance,sender_source_sha
        FROM trading.account_runtime_owner_commands WHERE recipient_instance=$1 AND recipient_source_sha=$2 AND status='PENDING'
          AND expires_at>=clock_timestamp() ORDER BY broker_connection_id,created_at LIMIT 8`,
        [this.local.instanceId, this.local.sourceSha],
      );
      if (!Array.isArray(found)) ref();
      const counts = await Promise.all(
        found.map(async (row) => {
          const command = {
            userId: row.user_id,
            connectionId: row.broker_connection_id,
            action: row.action,
            subjectId: row.subject_id,
            mode: row.execution_mode,
            destination: { ...this.local, generation: Number(row.generation) },
          } as TrustedOwnerCommand;
          if (
            !UUID.test(row.request_id) ||
            !validOwnerCommand(command) ||
            !UUID.test(row.sender_instance) ||
            !SHA.test(row.sender_source_sha)
          )
            return 0;
          const params = [
            row.request_id,
            this.local.instanceId,
            this.local.sourceSha,
            command.destination.generation,
          ];
          try {
            if (
              !confirmed(
                await this.db.query(
                  'SELECT trading.claim_runtime_owner_command($1,$2,$3,$4) AS result',
                  params,
                ),
              )
            )
              return 0;
          } catch {
            return 0;
          }
          let outcome: 'COMPLETED' | 'UNKNOWN' | 'REJECTED' = 'UNKNOWN',
            response: string | null = null;
          try {
            const value = await accept(command, row.request_id, {
              instanceId: row.sender_instance,
              sourceSha: row.sender_source_sha,
            });
            if (matchesResult(command, value)) {
              const json = JSON.stringify(value);
              if (Buffer.byteLength(json) <= 31744) {
                outcome = 'COMPLETED';
                response = json;
              }
            }
          } catch (error) {
            if (
              error instanceof RuntimeOwnerCommandRejected &&
              validRejection(command, error.rejection)
            ) {
              outcome = 'REJECTED';
              response = JSON.stringify(error.rejection);
            } /* All other failures remain unknown. */
          }
          try {
            if (
              !confirmed(
                await this.db.query(
                  'SELECT trading.finish_runtime_owner_command($1,$2,$3,$4,$5,$6::jsonb) AS result',
                  [...params, outcome, response],
                ),
              )
            )
              return 0;
          } catch {
            return 0;
          }
          return 1;
        }),
      );
      return counts.reduce<number>((total, n) => total + n, 0);
    } finally {
      this.running = false;
    }
  }
}
