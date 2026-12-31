import { ManagedControlPlaneHost } from './managed-control-plane-host';

const old = { instanceId: 'old', sourceSha: 'a'.repeat(40) };
const next = { instanceId: 'next', sourceSha: 'b'.repeat(40) };
function fixture() {
  const order: string[] = [];
  const stop = jest.fn(async () => {
    order.push('drain');
  });
  const query = jest.fn(async () => {
    order.push('cas');
    return [{ result: '2' }];
  });
  const resume = jest.fn(async () => {
    order.push('resume');
  });
  const host = Object.assign(Object.create(ManagedControlPlaneHost.prototype), {
    directory: { identity: old },
    db: { query },
    composition: { stop },
    generation: 1,
    startOwnedInternal: resume,
  }) as ManagedControlPlaneHost;
  return { host, order, stop, query, resume };
}
describe('managed global handover host', () => {
  it('drains old jobs before CAS, without starting candidate jobs locally', async () => {
    const f = fixture();
    expect(await f.host.transferTo(next)).toBe(2);
    expect(f.order).toEqual(['drain', 'cas']);
    expect(f.resume).not.toHaveBeenCalled();
  });
  it('resumes only exact predecessor generation for definitive transactional refusal', async () => {
    const f = fixture();
    f.query.mockRejectedValueOnce(Object.assign(Error('fixture'), { code: 'PHO01' }));
    expect(await f.host.transferTo(next)).toBeNull();
    expect(f.order).toEqual(['drain', 'resume']);
    expect(f.resume).toHaveBeenCalledWith(1);
  });
  it('holds unknown transfer outcome without retrying or restarting jobs', async () => {
    const f = fixture();
    f.query.mockRejectedValueOnce(Error('lost response'));
    await expect(f.host.transferTo(next)).rejects.toThrow('lost response');
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.query).toHaveBeenCalledTimes(1);
  });
});
