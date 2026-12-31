import type {
  CredentialEncryptionService,
  EncryptedCredentialBundle,
  EncryptedJsonValue,
} from '../../broker/services/credential-encryption.service';
import type { ConnectBrokerDto } from '../../broker/dto/connect-broker.dto';
import { BrokerMode } from '../../broker/interfaces/broker-adapter.interface';

export interface RuntimeCredentialBinding {
  readonly requestId: string;
  readonly senderInstance: string;
  readonly senderSha: string;
  readonly recipientInstance: string;
  readonly recipientSha: string;
  readonly generation: number;
  readonly userId: string;
  readonly connectionId: string;
  readonly credentialGeneration: number;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const KIND = 'MANAGED_CTRADER_ROTATION_V1';
const brokers = ['ctrader', 'pepperstone-ctrader', 'icmarkets-ctrader'];
function refused(): never {
  throw Error('RUNTIME_CREDENTIAL_ENVELOPE_REFUSED');
}
function exactBinding(value: RuntimeCredentialBinding): RuntimeCredentialBinding {
  if (
    !value ||
    ![
      value.requestId,
      value.senderInstance,
      value.recipientInstance,
      value.userId,
      value.connectionId,
    ].every((x) => typeof x === 'string' && UUID.test(x)) ||
    !SHA.test(value.senderSha) ||
    !SHA.test(value.recipientSha) ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    !Number.isSafeInteger(value.credentialGeneration) ||
    value.credentialGeneration < 0 ||
    value.credentialGeneration >= 2147483647
  )
    refused();
  return {
    requestId: value.requestId,
    senderInstance: value.senderInstance,
    senderSha: value.senderSha,
    recipientInstance: value.recipientInstance,
    recipientSha: value.recipientSha,
    generation: value.generation,
    userId: value.userId,
    connectionId: value.connectionId,
    credentialGeneration: value.credentialGeneration,
  };
}
function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function optionalText(value: unknown, max: number): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= max);
}
function rotationPayload(
  value: unknown,
  ipAddress: unknown,
): { dto: ConnectBrokerDto; ipAddress?: string } {
  if (
    !record(value) ||
    typeof value.brokerId !== 'string' ||
    !brokers.includes(value.brokerId) ||
    typeof value.accountId !== 'string' ||
    !/^[1-9][0-9]{0,99}$/.test(value.accountId) ||
    (value.accountType !== BrokerMode.DEMO && value.accountType !== BrokerMode.LIVE) ||
    !optionalText(value.apiKey, 16384) ||
    !optionalText(value.apiSecret, 16384) ||
    !optionalText(value.serverUrl, 255) ||
    !optionalText(ipAddress, 128)
  )
    refused();
  const params = value.additionalParams;
  if (
    params !== undefined &&
    (!record(params) ||
      Object.keys(params).length > 64 ||
      Object.entries(params).some(
        ([k, v]) =>
          k.length > 128 ||
          ['__proto__', 'constructor', 'prototype'].includes(k) ||
          typeof v !== 'string' ||
          v.length > 16384,
      ))
  )
    refused();
  const dto: ConnectBrokerDto = {
    brokerId: value.brokerId,
    accountId: value.accountId,
    accountType: value.accountType,
  };
  if (value.apiKey !== undefined) dto.apiKey = value.apiKey;
  if (value.apiSecret !== undefined) dto.apiSecret = value.apiSecret;
  if (value.serverUrl !== undefined) dto.serverUrl = value.serverUrl;
  if (params !== undefined)
    dto.additionalParams = Object.fromEntries(Object.entries(params as Record<string, string>));
  return { dto, ...(ipAddress === undefined ? {} : { ipAddress }) };
}

/** The sealed payload carries its own authenticated request identity. A valid
 * ciphertext copied into another command row cannot authorize that command.
 * Only a short-lived ciphertext envelope crosses the DB relay. */
export function sealRuntimeCredentialEnvelope(
  encryption: CredentialEncryptionService,
  binding: RuntimeCredentialBinding,
  dto: ConnectBrokerDto,
  ipAddress?: string,
): EncryptedCredentialBundle {
  const scope = exactBinding(binding);
  const body = { kind: KIND, scope, ...rotationPayload(dto, ipAddress) };
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 65536) refused();
  try {
    return encryption.encryptJson(body as unknown as EncryptedJsonValue);
  } catch {
    refused();
  }
}
export function openRuntimeCredentialEnvelope(
  encryption: CredentialEncryptionService,
  binding: RuntimeCredentialBinding,
  sealed: EncryptedCredentialBundle,
): { dto: ConnectBrokerDto; ipAddress?: string } {
  const expected = exactBinding(binding);
  if (
    !sealed ||
    typeof sealed.ciphertext !== 'string' ||
    sealed.ciphertext.length < 2 ||
    sealed.ciphertext.length > 131072 ||
    sealed.ciphertext.length % 2 !== 0 ||
    !/^[a-f0-9]+$/.test(sealed.ciphertext) ||
    !/^[a-f0-9]{24}$/.test(sealed.iv) ||
    !/^[a-f0-9]{32}$/.test(sealed.tag) ||
    sealed.keyId !== 'env-key-v1'
  )
    refused();
  try {
    const decoded = encryption.decryptJson(sealed);
    if (
      !record(decoded) ||
      decoded.kind !== KIND ||
      !record(decoded.scope) ||
      Object.keys(decoded.scope).length !== Object.keys(expected).length ||
      Object.entries(expected).some(
        ([key, value]) =>
          decoded.scope && (decoded.scope as Record<string, unknown>)[key] !== value,
      )
    )
      refused();
    return rotationPayload(decoded.dto, decoded.ipAddress);
  } catch {
    refused();
  }
}
