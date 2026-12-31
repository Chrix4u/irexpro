import { randomUUID } from 'node:crypto';
import { ManagedRealtimeEnvelope } from './managed-realtime-envelope';
import { RealtimeEvent } from './events/realtime-event.enum';

describe('managed realtime envelope', () => {
  const sender = randomUUID(),
    receiver = randomUUID(),
    user = randomUUID(),
    session = randomUUID();
  const secret = 'fixture-key-at-least-thirty-two-characters';
  const channel = 'irexpro:fixture:managed-realtime-v1';
  const now = 100000;
  const a = new ManagedRealtimeEnvelope(secret, channel, sender);
  const codec = () => new ManagedRealtimeEnvelope(secret, channel, receiver);
  const event = RealtimeEvent.TRADE_OPENED;
  it('authenticates mapped scalar data, with exact user and session route', () => {
    const b = codec();
    const wire = a.encode(user, session, event, { tradeId: 't1', entryPrice: 1.25 }, now)!;
    expect(b.decode(wire, now)).toEqual({
      userId: user,
      sessionId: session,
      event,
      payload: { tradeId: 't1', entryPrice: 1.25 },
    });
    expect(b.decode(wire, now)).toBeNull();
    expect(a.decode(wire, now)).toBeNull();
  });
  it('drops unsigned, tampered, stale, future and cross-namespace envelopes', () => {
    const wire = a.encode(user, null, event, { tradeId: 't1' }, now)!;
    const b = codec();
    expect(b.decode(wire.replace('t1', 't2'), now)).toBeNull();
    expect(b.decode(wire.slice(1), now)).toBeNull();
    expect(b.decode(wire, now + 30001)).toBeNull();
    expect(b.decode(wire, now - 30001)).toBeNull();
    expect(
      new ManagedRealtimeEnvelope(secret, channel + 'other', receiver).decode(wire, now),
    ).toBeNull();
    expect(
      new ManagedRealtimeEnvelope(secret + 'other', channel, receiver).decode(wire, now),
    ).toBeNull();
    expect(b.decode(wire, now)).not.toBeNull();
  });
  it('refuses arbitrary event, nested data, unexpected fields, invalid routes and oversize payloads', () => {
    expect(a.encode(user, null, RealtimeEvent.CONNECTION_ESTABLISHED, {}, now)).toBeNull();
    expect(a.encode(user, null, event, { tradeId: { token: 'secret' } }, now)).toBeNull();
    expect(a.encode(user, null, event, { accessToken: 'secret' }, now)).toBeNull();
    expect(a.encode('bad', null, event, { tradeId: 't1' }, now)).toBeNull();
    expect(a.encode(user, 'bad', event, { tradeId: 't1' }, now)).toBeNull();
    expect(a.encode(user, null, event, { tradeId: 'x'.repeat(9000) }, now)).toBeNull();
  });
});
