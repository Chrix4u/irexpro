import { UnauthorizedException } from '@nestjs/common';
import type { AuthService } from '../auth/auth.service';
import { DailyLossProtectionController } from './daily-loss-protection.controller';
import type { DailyLossProtectionService } from './daily-loss-protection.service';

describe('Daily-loss sensitive writes require server-side owner verification', () => {
  const owner = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
  const brokerConnectionId = 'd4e5f6a7-b8c9-0123-def0-456789012345';
  const writes = {
    recordDecision: jest.fn(),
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

  it('does not record reset if owner step-up fails', async () => {
    await expect(
      controller.reset(owner, {
        brokerConnectionId,
        acknowledged: true,
        requestId: 'test-1',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(writes.recordDecision).not.toHaveBeenCalled();
  });

  it('rejects a reset action sent to the acknowledgement-only endpoint', async () => {
    await expect(
      controller.decide(owner, {
        brokerConnectionId,
        action: 'RESET_AND_RESUME',
        acknowledged: true,
        requestId: 'wrong-route',
      } as unknown as Parameters<typeof controller.decide>[1]),
    ).rejects.toThrow(/owner-confirmation/);
    expect(writes.recordDecision).not.toHaveBeenCalled();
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

  it('passes only server authentication to the single owner reset action', async () => {
    verifyDailyLossOwnerConfirmation.mockResolvedValue('OWNER_PASSWORD_AND_MFA');
    const intent = {
      brokerConnectionId,
      action: 'RESET_AND_RESUME' as const,
      acknowledged: true,
      requestId: 'reset-1',
      confirmationPassword: 'fixture-confirmation',
      confirmationMfaCode: '123456',
      verificationMethod: 'claimed',
      reconciliationVerifiedAt: '2099-12-23T01:00:00Z',
    };
    await controller.reset(owner, intent as Parameters<typeof controller.reset>[1]);
    expect(writes.recordDecision).toHaveBeenCalledWith(owner, {
      brokerConnectionId,
      action: 'RESET_AND_RESUME',
      acknowledged: true,
      requestId: 'reset-1',
      verificationMethod: 'OWNER_PASSWORD_AND_MFA',
    });
  });
});
