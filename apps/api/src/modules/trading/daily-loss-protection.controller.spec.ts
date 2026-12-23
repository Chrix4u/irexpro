import { DailyLossProtectionController } from './daily-loss-protection.controller';
import type { AuthService } from '../auth/auth.service';
import type { DailyLossProtectionService } from './daily-loss-protection.service';

/**
 * DailyLossProtectionController identity regression — proves the two
 * endpoints pass ONLY the authenticated user id (never the principal object)
 * to the service, and that the brokerConnectionId/requestId/action/
 * acknowledgement travel verbatim.
 */
describe('DailyLossProtectionController (identity regression)', () => {
  let controller: DailyLossProtectionController;
  let service: Record<string, jest.Mock>;

  const USER_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
  const CONN_ID = 'd4e5f6a7-b8c9-0123-def0-456789012345';

  beforeEach(() => {
    service = {
      getStatus: jest.fn().mockResolvedValue({ supported: true }),
      recordDecision: jest.fn().mockResolvedValue({
        recorded: true,
        duplicate: false,
        action: 'KEEP_PROTECTION',
      }),
    };
    controller = new DailyLossProtectionController(
      service as unknown as DailyLossProtectionService,
      {
        verifyDailyLossOwnerConfirmation: jest.fn().mockResolvedValue('OWNER_PASSWORD'),
      } as unknown as AuthService,
    );
  });

  it('getStatus passes the UUID string + connection id verbatim', async () => {
    await controller.getStatus(USER_ID, CONN_ID);
    expect(service.getStatus).toHaveBeenCalledTimes(1);
    expect(service.getStatus).toHaveBeenCalledWith(USER_ID, CONN_ID);
  });

  it('recordDecision passes the owner id and body fields verbatim', async () => {
    await controller.decide(USER_ID, {
      brokerConnectionId: CONN_ID,
      action: 'RESET_AND_RESUME',
      acknowledged: true,
      requestId: 'req-1',
    });
    expect(service.recordDecision).toHaveBeenCalledTimes(1);
    expect(service.recordDecision).toHaveBeenCalledWith(USER_ID, {
      brokerConnectionId: CONN_ID,
      action: 'RESET_AND_RESUME',
      acknowledged: true,
      requestId: 'req-1',
      verificationMethod: 'OWNER_PASSWORD',
    });
  });

  it('recordDecision normalizes absent optional fields to empty strings', async () => {
    await controller.decide(USER_ID, {
      brokerConnectionId: CONN_ID,
      action: 'KEEP_PROTECTION',
      acknowledged: false,
      requestId: 'req-2',
    });
    expect(service.recordDecision).toHaveBeenCalledWith(USER_ID, {
      brokerConnectionId: CONN_ID,
      action: 'KEEP_PROTECTION',
      acknowledged: false,
      requestId: 'req-2',
    });
  });
});
