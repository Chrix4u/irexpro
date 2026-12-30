import { reportDate, reportQuery } from '../reports-screen.logic';

test('requires a selected broker and limits the history query to that account', () => {
  expect(reportQuery('', 2, { from: '', to: '', instrument: '', direction: '', outcome: 'ALL' })).toBeNull();
  expect(reportQuery('demo', 2, { from: '2026-12-01', to: '2026-12-02', instrument: ' eurusd ', direction: 'BUY', outcome: 'WIN' })).toMatchObject({
    brokerConnectionId: 'demo', page: 2, pageSize: 25, from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T23:59:59.999Z', direction: 'BUY', instrument: 'EURUSD', outcome: 'WIN',
  });
});
test('rejects impossible dates and reversed ranges', () => {
  expect(reportDate('2026-02-30')).toBeNull();
  expect(reportQuery('demo', 1, { from: '2026-12-02', to: '2026-12-01', instrument: '', direction: '', outcome: 'ALL' })).toBeNull();
});
