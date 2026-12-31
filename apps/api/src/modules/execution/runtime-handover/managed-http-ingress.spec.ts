import { EventEmitter } from 'node:events';
import { ManagedHttpIngress } from './managed-http-ingress';

describe('managed private HTTP ingress', () => {
  function fixture() {
    const server = {
      address: jest.fn().mockReturnValue({ address: '127.0.0.1', port: 43123, family: 'IPv4' }),
      close: jest.fn((callback) => callback()),
      closeIdleConnections: jest.fn(),
    };
    const app = {
      listen: jest.fn().mockResolvedValue(undefined),
      getHttpServer: jest.fn().mockReturnValue(server),
    };
    const hasAuthority = jest.fn().mockResolvedValue(true),
      drainRealtime = jest.fn().mockResolvedValue(undefined);
    const ingress = new ManagedHttpIngress(app, hasAuthority, drainRealtime);
    const response = () =>
      Object.assign(new EventEmitter(), {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
        setHeader: jest.fn(),
        writableFinished: false,
      });
    return { ingress, app, server, hasAuthority, drainRealtime, response };
  }
  it('binds only explicit authorized loopback ingress, not a candidate by default', async () => {
    const f = fixture(),
      next = jest.fn(),
      r = f.response();
    expect(f.ingress.accepting).toBe(false);
    f.ingress.middleware({} as never, r as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(503);
    f.hasAuthority.mockResolvedValueOnce(false);
    await expect(f.ingress.open(0)).rejects.toThrow();
    expect(f.app.listen).not.toHaveBeenCalled();
    f.ingress.assertRetirable();
    expect(await f.ingress.open(0)).toEqual({ port: 43123, host: '127.0.0.1' });
    expect(f.app.listen).toHaveBeenCalledWith(0, '127.0.0.1');
    expect(f.ingress.accepting).toBe(true);
    expect(() => f.ingress.assertRetirable()).toThrow();
  });
  it('stops accepting, drains realtime and waits for complete HTTP responses before retirement', async () => {
    const f = fixture();
    await f.ingress.open(0);
    const next = jest.fn(),
      r = f.response();
    f.ingress.middleware({} as never, r as never, next);
    expect(next).toHaveBeenCalledTimes(1);
    const drain = f.ingress.drain();
    expect(f.ingress.accepting).toBe(false);
    expect(() => f.ingress.assertRetirable()).toThrow();
    const rejected = f.response();
    f.ingress.middleware({} as never, rejected as never, next);
    expect(rejected.status).toHaveBeenCalledWith(503);
    expect(next).toHaveBeenCalledTimes(1);
    r.writableFinished = true;
    r.emit('finish');
    r.emit('close');
    await drain;
    expect(f.drainRealtime).toHaveBeenCalledTimes(1);
    expect(f.server.close).toHaveBeenCalledTimes(1);
    expect(f.server.closeIdleConnections).toHaveBeenCalledTimes(1);
    f.ingress.assertRetirable();
    await expect(f.ingress.open(0)).rejects.toThrow();
  });
  it('does not treat an aborted response as proof of completed work', async () => {
    const f = fixture();
    await f.ingress.open(0);
    const r = f.response();
    f.ingress.middleware({} as never, r as never, jest.fn());
    r.emit('close');
    await expect(f.ingress.drain()).rejects.toThrow();
    expect(() => f.ingress.assertRetirable()).toThrow();
    expect(f.ingress.accepting).toBe(false);
  });
});
