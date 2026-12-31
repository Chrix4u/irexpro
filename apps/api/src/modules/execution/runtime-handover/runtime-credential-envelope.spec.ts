import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { CredentialEncryptionService } from '../../broker/services/credential-encryption.service';
import { BrokerMode } from '../../broker/interfaces/broker-adapter.interface';
import {
  sealRuntimeCredentialEnvelope,
  openRuntimeCredentialEnvelope,
} from './runtime-credential-envelope';

describe('runtime credential envelope', () => {
  const encryption = new CredentialEncryptionService(
    new ConfigService({
      BROKER_ENCRYPTION_KEY: 'fixture-only-secret-key-material-for-test-123456',
    }),
  );
  const binding = {
    requestId: randomUUID(),
    senderInstance: randomUUID(),
    senderSha: 'a'.repeat(40),
    recipientInstance: randomUUID(),
    recipientSha: 'b'.repeat(40),
    generation: 4,
    userId: randomUUID(),
    connectionId: randomUUID(),
    credentialGeneration: 2,
  };
  const dto = {
    brokerId: 'pepperstone-ctrader',
    accountId: '123456',
    accountType: BrokerMode.LIVE,
    apiKey: 'fixture-token-secret',
    additionalParams: { refreshToken: 'fixture-refresh-secret' },
  };
  it('encrypts credentials and context with exact scope and no cleartext', () => {
    const sealed = sealRuntimeCredentialEnvelope(encryption, binding, dto, '127.0.0.1');
    expect(JSON.stringify(sealed)).not.toContain('fixture-token-secret');
    expect(JSON.stringify(sealed)).not.toContain('fixture-refresh-secret');
    expect(openRuntimeCredentialEnvelope(encryption, binding, sealed)).toEqual({
      dto,
      ipAddress: '127.0.0.1',
    });
    for (const key of [
      'requestId',
      'senderInstance',
      'recipientInstance',
      'userId',
      'connectionId',
    ] as const)
      expect(() =>
        openRuntimeCredentialEnvelope(encryption, { ...binding, [key]: randomUUID() }, sealed),
      ).toThrow('RUNTIME_CREDENTIAL_ENVELOPE_REFUSED');
    expect(() =>
      openRuntimeCredentialEnvelope(encryption, { ...binding, generation: 5 }, sealed),
    ).toThrow('RUNTIME_CREDENTIAL_ENVELOPE_REFUSED');
    expect(() =>
      openRuntimeCredentialEnvelope(encryption, { ...binding, credentialGeneration: 3 }, sealed),
    ).toThrow('RUNTIME_CREDENTIAL_ENVELOPE_REFUSED');
  });
  it('refuses malformed values and tampered ciphertext without echoing secrets', () => {
    const sealed = sealRuntimeCredentialEnvelope(encryption, binding, dto);
    expect(() =>
      openRuntimeCredentialEnvelope(encryption, binding, { ...sealed, tag: '0'.repeat(32) }),
    ).toThrow('RUNTIME_CREDENTIAL_ENVELOPE_REFUSED');
    expect(() =>
      sealRuntimeCredentialEnvelope(encryption, binding, {
        ...dto,
        additionalParams: { refreshToken: 9 },
      } as never),
    ).toThrow('RUNTIME_CREDENTIAL_ENVELOPE_REFUSED');
    expect(() =>
      sealRuntimeCredentialEnvelope(encryption, binding, { ...dto, apiKey: 'x'.repeat(70000) }),
    ).toThrow('RUNTIME_CREDENTIAL_ENVELOPE_REFUSED');
  });
});
