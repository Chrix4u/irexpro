import type { ConnectBrokerDto } from '../../broker/dto/connect-broker.dto';

/** Leaf tokens avoid importing the execution service back into BrokerModule.
 * The global managed-only binding resolves the real owner router lazily. */
export const MANAGED_CREDENTIAL_ROTATION_PORT = Symbol('MANAGED_CREDENTIAL_ROTATION_PORT');
export const MANAGED_OWNER_COMMAND_PORT = Symbol('MANAGED_OWNER_COMMAND_PORT');
export interface ManagedCredentialRotationPort {
  rotate(
    userId: string,
    account: string,
    credentialGeneration: number,
    dto: ConnectBrokerDto,
    ipAddress?: string,
  ): Promise<unknown>;
}
