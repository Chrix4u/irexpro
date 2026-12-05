import fs from 'node:fs';
import path from 'node:path';

describe('live account snapshot failure boundary', () => {
  const source = fs.readFileSync(path.join(__dirname, 'page.tsx'), 'utf8');

  it('clears every related account view when any part of the refresh fails', () => {
    const failurePath = source.split('} catch (requestError) {')[1]?.split('} finally {')[0];
    expect(failurePath).toBeDefined();
    expect(failurePath).toContain('if (requestId !== lastRequest.current) return;');
    expect(failurePath).toContain('setOverview(null);');
    expect(failurePath).toContain('setPositions(null);');
    expect(failurePath).toContain('setOrders(null);');
    expect(failurePath).toContain('setActivity(null);');
    expect(failurePath).toContain('setError(message);');
  });

  it('keeps account-scoped financial values sourced only from the selected server connection', () => {
    expect(source).toContain('const financial = primaryConnection?.financial ?? null;');
    expect(source).toContain('loadLiveAccountPositions(connectionId)');
    expect(source).toContain("loadLiveAccountOrders('ALL', 16, 0, connectionId)");
    expect(source).toContain('Never show a LIVE balance with DEMO trades.');
  });
});
