import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { BrokerService } from '../../broker/broker.service';
import { TradingService } from '../../trading/trading.service';
import {
  toTradingSessionResponse,
  type TradingSessionResponseDto,
} from '../../trading/dto/trading-session-response.dto';
import {
  ExecutionConfirmationService,
  ReconfirmationRequiredException,
  type ExecutionConfirmationResult,
} from '../execution-confirmation.service';
import { TradingNotReadyException } from '../../../common/exceptions/trading-not-ready.exception';
import { ExecutionMode } from '../interfaces/execution-authority';
import type { ConnectBrokerDto } from '../../broker/dto/connect-broker.dto';
import { CredentialEncryptionService } from '../../broker/services/credential-encryption.service';
import { sealRuntimeCredentialEnvelope } from './runtime-credential-envelope';
import {
  AccountRuntimeWorkerDirectory,
  type RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
  RuntimeOrderAdmissionError,
} from './order-runtime-operation.service';
import {
  ManagedOwnerCommandTransport,
  RuntimeOwnerCommandUnknown,
  RuntimeOwnerCommandRejected,
  validOwnerCommand,
  type TrustedOwnerCommand,
  type OwnerCommandResult,
  type BrokerConnectedReceipt,
  type BrokerLifecycleReceipt,
  type BrokerRotatedReceipt,
  type CredentialRotationDispatch,
} from './managed-owner-command-transport';

@Injectable()
export class ManagedOwnerCommandService {
  private readonly transport?: ManagedOwnerCommandTransport;
  constructor(
    private readonly db: DataSource,
    private readonly module: ModuleRef,
    @Optional() private readonly directory?: AccountRuntimeWorkerDirectory,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    private readonly operations?: OrderRuntimeOperationService,
  ) {
    if (!directory && !operations) return;
    if (!directory || !operations) throw Error('Managed owner command composition incomplete');
    this.transport = new ManagedOwnerCommandTransport(db, directory.identity);
  }
  get enabled(): boolean {
    return Boolean(this.transport);
  }
  private async confirmationAccount(userId: string, id: string): Promise<string> {
    const rows = await this.db.query(
      `SELECT broker_connection_id FROM trading.execution_confirmations
      WHERE id=$1 AND user_id=$2 AND status='PENDING' AND expires_at>clock_timestamp()`,
      [id, userId],
    );
    if (
      !Array.isArray(rows) ||
      rows.length !== 1 ||
      typeof rows[0].broker_connection_id !== 'string'
    )
      throw new ConflictException('No current pending confirmation for this user.');
    return rows[0].broker_connection_id;
  }
  async start(
    userId: string,
    account: string,
    mode: ExecutionMode,
  ): Promise<TradingSessionResponseDto> {
    const route = await this.directory?.route(userId, account);
    if (!route)
      throw new ServiceUnavailableException('Broker account owner temporarily unavailable.');
    return this.route({
      action: 'START_SESSION',
      subjectId: account,
      connectionId: account,
      userId,
      mode,
      destination: route,
    }) as Promise<TradingSessionResponseDto>;
  }
  async connect(userId: string, account: string): Promise<BrokerConnectedReceipt> {
    const initialRoute = await this.directory?.route(userId, account);
    if (initialRoute)
      return this.route({
        action: 'CONNECT_BROKER',
        subjectId: account,
        connectionId: account,
        userId,
        mode: null,
        destination: initialRoute,
      }) as Promise<BrokerConnectedReceipt>;
    if (!this.directory || !this.transport)
      throw new ServiceUnavailableException('Broker runtime routing unavailable.');
    const { instanceId, sourceSha } = this.directory.identity;
    try {
      const rows = await this.db.query(
        'SELECT trading.request_managed_new_account_connect($1,$2,$3,$4,$5) AS result',
        [account, userId, instanceId, sourceSha, randomUUID()],
      );
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.result !== true)
        throw Error('request unavailable');
    } catch {
      throw new ServiceUnavailableException(
        'Broker account runtime assignment is not ready. Refresh before retrying.',
      );
    }
    // For a new native account the global worker performs the one explicitly
    // requested handshake and proves native exposure flat. For PAPER it
    // assigns an uninitialized account first, then routes the actual connect.
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const route = await this.directory.route(userId, account);
      if (route) {
        const current = await this.db.query(
          'SELECT status FROM broker.broker_connections WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL',
          [account, userId],
        );
        if (Array.isArray(current) && current.length === 1 && current[0]?.status === 'CONNECTED')
          return { brokerConnectionId: account, status: 'CONNECTED' };
        return this.route({
          action: 'CONNECT_BROKER',
          subjectId: account,
          connectionId: account,
          userId,
          mode: null,
          destination: route,
        }) as Promise<BrokerConnectedReceipt>;
      }
      const progress = await this.db.query(
        'SELECT n.connect_request_state,b.status FROM trading.account_runtime_new_accounts n JOIN broker.broker_connections b ON b.id=n.broker_connection_id AND b.user_id=n.user_id AND b.deleted_at IS NULL WHERE n.broker_connection_id=$1 AND n.user_id=$2',
        [account, userId],
      );
      if (
        Array.isArray(progress) &&
        progress.length === 1 &&
        progress[0]?.connect_request_state === 'UNKNOWN' &&
        progress[0]?.status !== 'CONNECTED'
      )
        break;
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    }
    throw new ServiceUnavailableException(
      'Broker connection or flat-exposure verification is pending. Refresh account status before retrying.',
    );
  }

  async disconnect(userId: string, account: string): Promise<BrokerLifecycleReceipt> {
    return this.lifecycle(userId, account, 'DISCONNECT_BROKER');
  }
  async remove(userId: string, account: string): Promise<BrokerLifecycleReceipt> {
    return this.lifecycle(userId, account, 'DELETE_BROKER');
  }
  private async lifecycle(
    userId: string,
    account: string,
    action: 'DISCONNECT_BROKER' | 'DELETE_BROKER',
  ): Promise<BrokerLifecycleReceipt> {
    const route = await this.directory?.route(userId, account);
    if (!route)
      throw new ServiceUnavailableException('Broker account owner temporarily unavailable.');
    return this.route({
      action,
      subjectId: account,
      connectionId: account,
      userId,
      mode: null,
      destination: route,
    }) as Promise<BrokerLifecycleReceipt>;
  }
  async rotate(
    userId: string,
    account: string,
    credentialGeneration: number,
    dto: ConnectBrokerDto,
    ipAddress?: string,
  ): Promise<BrokerRotatedReceipt> {
    const route = await this.directory?.route(userId, account);
    if (!route)
      throw new ServiceUnavailableException('Broker account owner temporarily unavailable.');
    const encryption = this.module.get(CredentialEncryptionService, { strict: false });
    return this.route(
      {
        action: 'ROTATE_CREDENTIALS',
        subjectId: account,
        connectionId: account,
        userId,
        mode: null,
        destination: route,
      },
      {
        credentialGeneration,
        seal: (binding) => sealRuntimeCredentialEnvelope(encryption, binding, dto, ipAddress),
      },
    ) as Promise<BrokerRotatedReceipt>;
  }
  async confirm(userId: string, id: string): Promise<ExecutionConfirmationResult> {
    const account = await this.confirmationAccount(userId, id);
    const route = await this.directory?.route(userId, account);
    if (!route)
      throw new ServiceUnavailableException('Broker account owner temporarily unavailable.');
    return this.route({
      action: 'CONFIRM_EXECUTION',
      subjectId: id,
      connectionId: account,
      userId,
      mode: null,
      destination: route,
    }) as Promise<ExecutionConfirmationResult>;
  }
  private async route(
    command: TrustedOwnerCommand,
    rotation?: CredentialRotationDispatch,
  ): Promise<OwnerCommandResult> {
    if (!this.transport || !this.directory || !validOwnerCommand(command))
      throw new RuntimeOrderAdmissionError();
    try {
      if (!rotation && command.destination.instanceId === this.directory.identity.instanceId)
        return await this.accept(command);
      return await this.transport.forward(command, rotation);
    } catch (error) {
      if (error instanceof RuntimeOwnerCommandRejected) {
        const reason = error.rejection;
        if (reason.code === 'TRADING_NOT_READY')
          throw new TradingNotReadyException(reason.missingSteps);
        throw new ConflictException({
          code: reason.code,
          message:
            reason.code === 'BROKER_ROTATION_REFUSED'
              ? 'Credential validation or current account state refused the rotation. Refresh and retry.'
              : reason.code === 'BROKER_LIFECYCLE_BLOCKED'
                ? 'End the account session and settle exposure before disconnecting or deleting.'
                : reason.code === 'RECONFIRMATION_REQUIRED'
                  ? 'Order facts changed. Refresh and confirm the new proposal.'
                  : reason.code === 'CURRENT_RISK_REJECTED'
                    ? 'Current risk evaluation rejected this order.'
                    : 'No current pending confirmation for this user.',
        });
      }
      if (error instanceof RuntimeOwnerCommandUnknown)
        throw new ServiceUnavailableException({
          code: 'RUNTIME_OWNER_COMMAND_OUTCOME_UNKNOWN',
          message: 'Request result not confirmed. Refresh the account status before retrying.',
        });
      throw error;
    }
  }
  private async accept(
    c: TrustedOwnerCommand,
    outerWorkId?: string,
    sender?: RuntimeWorkerIdentity,
  ): Promise<OwnerCommandResult> {
    if (
      !this.directory ||
      !this.operations ||
      !validOwnerCommand(c) ||
      c.destination.instanceId !== this.directory.identity.instanceId ||
      c.destination.sourceSha !== this.directory.identity.sourceSha
    )
      throw new RuntimeOrderAdmissionError();
    const route = await this.directory.route(c.userId, c.connectionId);
    if (
      !route ||
      route.instanceId !== c.destination.instanceId ||
      route.sourceSha !== c.destination.sourceSha ||
      route.generation !== c.destination.generation
    )
      throw new RuntimeOrderAdmissionError();
    return this.operations.withRoutedAccountWork(
      c.connectionId,
      c.destination.generation,
      async () => {
        try {
          if (c.action === 'ROTATE_CREDENTIALS') {
            if (!outerWorkId || !sender) throw new RuntimeOrderAdmissionError();
            const credentialGeneration = await this.module
              .get(BrokerService, { strict: false })
              .rotateManagedCredentials(c.connectionId, c.userId, outerWorkId, sender);
            return { brokerConnectionId: c.connectionId, status: 'ROTATED', credentialGeneration };
          }
          if (c.action === 'CONNECT_BROKER') {
            const result = await this.module
              .get(BrokerService, { strict: false })
              .connectBroker(c.connectionId, c.userId);
            if (
              result.id !== c.connectionId ||
              result.userId !== c.userId ||
              result.status !== 'CONNECTED'
            )
              throw new RuntimeOwnerCommandUnknown();
            return { brokerConnectionId: c.connectionId, status: 'CONNECTED' };
          }
          if (c.action === 'DISCONNECT_BROKER' || c.action === 'DELETE_BROKER') {
            const broker = this.module.get(BrokerService, { strict: false });
            if (c.action === 'DISCONNECT_BROKER')
              await broker.disconnectBroker(c.connectionId, c.userId, undefined, outerWorkId);
            else await broker.deleteConnection(c.connectionId, c.userId, undefined, outerWorkId);
            return {
              brokerConnectionId: c.connectionId,
              status: c.action === 'DELETE_BROKER' ? 'DELETED' : 'DISCONNECTED',
            };
          }
          if (c.action === 'START_SESSION')
            return toTradingSessionResponse(
              await this.module
                .get(TradingService, { strict: false })
                .startTradingSession(c.userId, c.connectionId, c.mode),
            );
          if ((await this.confirmationAccount(c.userId, c.subjectId)) !== c.connectionId)
            throw new RuntimeOrderAdmissionError();
          return await this.module
            .get(ExecutionConfirmationService, { strict: false })
            .confirm(c.userId, c.subjectId);
        } catch (error) {
          if (c.action === 'START_SESSION' && error instanceof TradingNotReadyException) {
            const payload = error.getResponse() as { missingSteps?: unknown[] };
            if (
              Array.isArray(payload.missingSteps) &&
              payload.missingSteps.length <= 3 &&
              payload.missingSteps.every((x) =>
                ['PROFILE', 'ELIGIBILITY', 'BROKER_CONNECTION'].includes(String(x)),
              )
            )
              throw new RuntimeOwnerCommandRejected({
                code: 'TRADING_NOT_READY',
                missingSteps: payload.missingSteps as (
                  | 'PROFILE'
                  | 'ELIGIBILITY'
                  | 'BROKER_CONNECTION'
                )[],
              });
          }
          if (c.action === 'CONFIRM_EXECUTION') {
            if (error instanceof ReconfirmationRequiredException)
              throw new RuntimeOwnerCommandRejected({ code: 'RECONFIRMATION_REQUIRED' });
            if (error instanceof ConflictException) {
              if (error.message.startsWith('Current risk evaluation rejected this order'))
                throw new RuntimeOwnerCommandRejected({ code: 'CURRENT_RISK_REJECTED' });
              if (
                [
                  'No current pending confirmation for this user.',
                  'No PENDING confirmation found',
                  'This confirmation window has expired',
                ].some((prefix) => error.message.startsWith(prefix))
              )
                throw new RuntimeOwnerCommandRejected({ code: 'CONFIRMATION_UNAVAILABLE' });
            }
          }
          throw error;
        }
      },
    );
  }
  getManagedCycle() {
    const transport = this.transport;
    if (!transport) throw new RuntimeOrderAdmissionError();
    return {
      intervalMs: 200,
      run: () =>
        transport.runOwnedCycle((command, outerWorkId, sender) =>
          this.accept(command, outerWorkId, sender),
        ),
    };
  }
}
