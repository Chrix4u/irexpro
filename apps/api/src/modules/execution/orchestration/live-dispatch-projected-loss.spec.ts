import { ExactDecimal } from '../../../common/utils/exact-decimal';
import {
  allowsLiveDailyLossCandidate,
  readLiveDispatchProjectedLoss,
} from './live-dispatch-projected-loss';

const input = {
  orderId: 'o',
  grantId: 'g',
  sessionId: 's',
  userId: 'u',
  brokerConnectionId: 'b',
  logicalAccountKey: 'k',
  currency: 'USD',
  instrument: 'EURUSD',
  direction: 'BUY',
  grantQuantity: '0.05',
  policyRevision: 7,
};
const row = {
  requested_quantity: '0.0500',
  allocated_lots: '0.05',
  artifact: 'pepperstone-usd-live-micro-pilot-v1',
  policy_revision: '7',
  projected: '1.25',
};
const d = ExactDecimal.parse;

describe('LIVE final commitment daily-loss candidate', () => {
  it('rechecks bound projected costs against newly increased settled loss from within the same scope', async () => {
    const query = jest.fn().mockResolvedValue([row]);
    const cost = await readLiveDispatchProjectedLoss(query, input);
    expect(cost?.toString()).toBe('1.25');
    expect(query.mock.calls[0][1]).toEqual(['o', 'g', 's', 'u', 'b', 'k', 'USD', 'EURUSD', 'BUY']);
    expect(query.mock.calls[0][0]).toContain('t.risk_grant_id=$2');
    expect(query.mock.calls[0][0]).toContain("AND a.status='ACTIVE'");
    expect(allowsLiveDailyLossCandidate(d('8.75'), cost!, d('10'))).toBe(true);
    expect(allowsLiveDailyLossCandidate(d('8.76'), cost!, d('10'))).toBe(false);
    expect(allowsLiveDailyLossCandidate(d('10'), d('0'), d('10'))).toBe(false);
    expect(allowsLiveDailyLossCandidate(d('0'), cost!, d('1.24'))).toBe(false);
  });

  it.each(
    [
      [],
      [row, row],
      [{ ...row, policy_revision: '6' }],
      [{ ...row, projected: '0' }],
      [{ ...row, requested_quantity: '0.06' }],
      [{ ...row, allocated_lots: '0.04' }],
    ].map((rows) => [rows]),
  )('fails closed when sizing evidence is missing, ambiguous or mismatched', async (rows) => {
    await expect(readLiveDispatchProjectedLoss(async () => rows, input)).resolves.toBeNull();
  });
});
