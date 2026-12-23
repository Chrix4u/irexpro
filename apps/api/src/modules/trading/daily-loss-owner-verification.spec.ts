import { UnauthorizedException } from '@nestjs/common';
import type { AuthService } from '../auth/auth.service';
import { DailyLossProtectionController } from './daily-loss-protection.controller';
import type { DailyLossProtectionService } from './daily-loss-protection.service';

describe('Daily-loss sensitive writes require server-side owner verification', () => {
  const owner = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
  const brokerConnectionId = 'd4e5f6a7-b8c9-0123-def0-456789012345';
  const writes = {
    createLiveRecoveryApproval: jest.fn(),
    updateProtectionSettings: jest.fn(),
  };
  const verifyDailyLossOwnerConfirmation = jest.fn();
  const ctor = DailyLossProtectionController as unknown as new (
    service: DailyLossProtectionService,
    auth: AuthService,
  ) => DailyLossProtectionController;
  const controller = new ctor(
    writes as unknown as DailyLossProtectionService,
    { verifyDailyLossOwnerConfirmation } as unknown as AuthService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    verifyDailyLossOwnerConfirmation.mockRejectedValue(new UnauthorizedException());
  });

  it('does not write settings when the owner confirmation is rejected', async () => {
    const input = {
      brokerConnectionId,
      mode: 'OWNER_DECISION' as const,
      acknowledged: true,
      verificationMethod: 'claimed',
    };
    await expect(controller.updateProtectionSettings(owner, input)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(writes.updateProtectionSettings).not.toHaveBeenCalled();
  });

  it('does not write a recovery allowance when owner confirmation is rejected', async () => {
    const input = {
      brokerConnectionId,
      expectedRecordedLossUsd: '5.30',
      fullDayLossLimitUsd: '6.30',
      acknowledged: true,
      idempotencyKey: 'fixture-1',
    };
    await expect(controller.authorizeLiveRecovery(owner, input)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(writes.createLiveRecoveryApproval).not.toHaveBeenCalled();
  });
  it('passes only server-derived verification metadata to the settings writer', async () => {
    verifyDailyLossOwnerConfirmation.mockResolvedValue('OWNER_PASSWORD_AND_MFA');
    await controller.updateProtectionSettings(owner, {
      brokerConnectionId,
      mode: 'OWNER_DECISION',
      acknowledged: true,
      verificationMethod: 'ignored',
      confirmationPassword: 'fixture-confirmation',
      confirmationMfaCode: '123456',
    });
    expect(verifyDailyLossOwnerConfirmation).toHaveBeenCalledWith(
      owner,
      'fixture-confirmation',
      '123456',
    );
    expect(writes.updateProtectionSettings).toHaveBeenCalledWith(owner, {
      brokerConnectionId,
      mode: 'OWNER_DECISION',
      acknowledged: true,
      configuredDailyLossPercent: undefined,
      configuredDailyLossUsd: undefined,
      verificationMethod: 'OWNER_PASSWORD_AND_MFA',
    });
  });

  it('passes only owner choices and server authentication to LIVE approval', async () => {
    verifyDailyLossOwnerConfirmation.mockResolvedValue('OWNER_PASSWORD_AND_MFA');
    const intent = {
      brokerConnectionId,
      expectedRecordedLossUsd: '5.30',
      fullDayLossLimitUsd: '6.30',
      acknowledged: true,
      idempotencyKey: 'recovery-1',
      confirmationPassword: 'fixture-confirmation',
      confirmationMfaCode: '123456',
      verificationMethod: 'claimed',
      reconciliationVerifiedAt: '2099-12-23T01:00:00Z',
    };
    await controller.authorizeLiveRecovery(
      owner,
      intent as unknown as Parameters<typeof controller.authorizeLiveRecovery>[1],
    );
    expect(writes.createLiveRecoveryApproval).toHaveBeenCalledWith(owner, {
      brokerConnectionId,
      expectedRecordedLossUsd: '5.30',
      fullDayLossLimitUsd: '6.30',
      acknowledged: true,
      idempotencyKey: 'recovery-1',
      verificationMethod: 'OWNER_PASSWORD_AND_MFA',
    });
  });
});
