import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BrokerService } from './broker.service';
import { BrokerConnection } from './entities/broker-connection.entity';
import { BrokerAccount } from './entities/broker-account.entity';
import { BrokerAdapterRegistry } from './adapters/broker-adapter.registry';
import { CredentialEncryptionService } from './services/credential-encryption.service';
import { BrokerOAuthTokenLifecycleService } from './services/broker-oauth-token-lifecycle.service';
import { BrokerLinkOutboxService } from './services/broker-link-outbox.service';
import { BrokerProviderRegistryService } from './registry/broker-provider-registry.service';
import { BrokerAccountSnapshotService } from './services/broker-account-snapshot.service';
import { BrokerAuthorizationStatus } from './authorization/broker-authorization-status';
import { BrokerMode } from './interfaces/broker-adapter.interface';
import { AuditService } from '../audit/audit.service';
import { DomainEventBus } from '../events/event-bus.service';
import { TradingAuthorityService } from '../execution-authority/trading-authority.service';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from '../execution/runtime-handover/order-runtime-operation.service';
import { AccountRuntimeWorkerDirectory } from '../execution/runtime-handover/account-runtime-worker-directory';
import {
  MANAGED_CREDENTIAL_ROTATION_PORT,
  type ManagedCredentialRotationPort,
} from '../execution/runtime-handover/managed-credential-rotation-port';
import { ManagedBrokerReadRelay } from './services/managed-broker-read-relay';
import { GrantInvalidationService } from '../execution-authority/grant-invalidation.service';

/**
 * BrokerService specialization for the built-in paper simulator.
 *
 * Real broker connections retain the base ACTIVE-only execution gate. The
 * built-in paper-broker is intentionally different: a successful DEMO
 * handshake settles at AUTHORIZED and that connection is the simulator itself.
 * PAPER_ONLY execution may therefore use AUTHORIZED/READY/ACTIVE only for the
 * paper-broker DEMO identity. No LIVE or real-broker authorization is widened.
 */
@Injectable()
export class ExecutionAwareBrokerService extends BrokerService {
  constructor(
    @InjectRepository(BrokerConnection)
    connectionRepo: Repository<BrokerConnection>,
    @InjectRepository(BrokerAccount)
    accountRepo: Repository<BrokerAccount>,
    adapterRegistry: BrokerAdapterRegistry,
    providerRegistry: BrokerProviderRegistryService,
    encryptionService: CredentialEncryptionService,
    auditService: AuditService,
    eventBus: DomainEventBus,
    tokenLifecycle: BrokerOAuthTokenLifecycleService,
    linkOutbox: BrokerLinkOutboxService,
    tradingAuthorityService: TradingAuthorityService,
    grantInvalidation: GrantInvalidationService,
    snapshotService: BrokerAccountSnapshotService,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    runtimeOrderOperations?: OrderRuntimeOperationService,
    @Optional() runtimeDirectory?: AccountRuntimeWorkerDirectory,
    @Optional()
    @Inject(MANAGED_CREDENTIAL_ROTATION_PORT)
    managedCredentialRotation?: ManagedCredentialRotationPort,
    @Optional() managedReadRelay?: ManagedBrokerReadRelay,
  ) {
    super(
      connectionRepo,
      accountRepo,
      adapterRegistry,
      providerRegistry,
      encryptionService,
      auditService,
      eventBus,
      tokenLifecycle,
      linkOutbox,
      tradingAuthorityService,
      grantInvalidation,
      snapshotService,
      runtimeOrderOperations,
      runtimeDirectory,
      managedCredentialRotation,
      managedReadRelay,
    );
  }

  override isConnectionExecutable(connection: BrokerConnection): boolean {
    if (connection.brokerId === 'paper-broker' && connection.accountType === BrokerMode.DEMO) {
      return (
        connection.authorizationStatus === BrokerAuthorizationStatus.AUTHORIZED ||
        connection.authorizationStatus === BrokerAuthorizationStatus.READY ||
        connection.authorizationStatus === BrokerAuthorizationStatus.ACTIVE
      );
    }

    return super.isConnectionExecutable(connection);
  }
}
