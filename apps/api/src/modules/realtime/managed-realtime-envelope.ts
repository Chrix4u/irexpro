import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { RealtimeEvent } from './events/realtime-event.enum';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_BYTES = 8192;
const TTL_MS = 30_000;
const MAX_SEEN = 8192;
// Explicit frontend projections, not raw domain events. Only fields already
// exposed by RealtimeService may cross the internal transport.
const FIELDS: Partial<Record<RealtimeEvent, string>> = {
  [RealtimeEvent.TRADING_SESSION_STARTED]: 'brokerConnectionId sessionId startedAt status',
  [RealtimeEvent.TRADING_SESSION_STOPPED]: 'endedAt sessionId status',
  [RealtimeEvent.TRADE_PENDING]: 'direction instrument status tradeId volume',
  [RealtimeEvent.TRADE_OPENED]: 'direction entryPrice instrument status tradeId volume',
  [RealtimeEvent.TRADE_REJECTED]: 'direction instrument reason status tradeId',
  [RealtimeEvent.TRADE_CLOSED]: 'direction exitPrice instrument realisedPnl reason status tradeId',
  [RealtimeEvent.RISK_SIGNAL_APPROVED]: 'decision direction instrument',
  [RealtimeEvent.RISK_SIGNAL_REJECTED]:
    'decision direction instrument rejectionCode rejectionReason',
  [RealtimeEvent.ORDER_SUBMITTED]:
    'clientOrderId direction instrument orderId orderKind requestedQuantity status',
  [RealtimeEvent.ORDER_ACKNOWLEDGED]: 'clientOrderId instrument orderId providerOrderId status',
  [RealtimeEvent.ORDER_FILLED]:
    'avgFillPrice clientOrderId filledQuantity instrument orderId status',
  [RealtimeEvent.ORDER_REJECTED]: 'clientOrderId instrument orderId reason status',
  [RealtimeEvent.ORDER_RECONCILIATION_PENDING]: 'clientOrderId instrument orderId reason status',
  [RealtimeEvent.TRADE_RECONCILIATION_PENDING]: 'direction instrument reason status tradeId volume',
  [RealtimeEvent.RECONCILIATION_RUN_COMPLETED]:
    'brokerConnectionId brokerId completedAt discrepanciesDetected discrepanciesNew discrepanciesOpen runId status',
  [RealtimeEvent.RECONCILIATION_DISCREPANCY_DETECTED]:
    'brokerConnectionId clientOrderId detectedAt discrepancyId internalRefId internalRefType providerRef severity type',
  [RealtimeEvent.RECONCILIATION_DISCREPANCY_RESOLVED]:
    'brokerConnectionId clientOrderId discrepancyId internalRefId internalRefType providerRef resolvedAt severity type',
  [RealtimeEvent.BROKER_CONNECTION_STATUS_CHANGED]: 'connectionId previousStatus reason status',
  [RealtimeEvent.BROKER_AUTHORIZATION_CHANGED]: 'brokerId connectionId previousStatus status',
  [RealtimeEvent.EXECUTION_CONTROL_CHANGED]: 'action reason scope scopeKey',
  [RealtimeEvent.AI_SIGNAL_RECEIVED]: 'confidenceScore direction instrument signalId strategyCode',
  [RealtimeEvent.AI_SIGNAL_IGNORED]: 'direction ignoredReason instrument signalId',
  [RealtimeEvent.SYSTEM_NOTIFICATION]: 'code message severity title',
};
export interface ManagedRealtimeDelivery {
  userId: string;
  sessionId: string | null;
  event: RealtimeEvent;
  payload: Record<string, unknown>;
}

function mappedPayload(event: RealtimeEvent, payload: unknown): payload is Record<string, unknown> {
  const fields = FIELDS[event]?.split(' ');
  if (!fields || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return Object.entries(payload).every(
    ([key, value]) =>
      fields.includes(key) &&
      (value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))),
  );
}

export class ManagedRealtimeEnvelope {
  private readonly key: Buffer;
  private readonly seen = new Map<string, number>();
  constructor(
    secret: string,
    channel: string,
    private readonly instanceId: string,
  ) {
    if (secret.length < 32 || !UUID.test(instanceId))
      throw Error('Invalid managed realtime identity');
    this.key = createHmac('sha256', secret)
      .update('irexpro/realtime/v1:' + channel)
      .digest();
  }

  encode(
    userId: string,
    sessionId: string | null,
    event: RealtimeEvent,
    payload: Record<string, unknown>,
    now = Date.now(),
  ): string | null {
    if (!UUID.test(userId) || (sessionId !== null && !UUID.test(sessionId))) return null;
    try {
      const mapped = JSON.parse(JSON.stringify(payload));
      if (
        !mappedPayload(event, mapped) ||
        (sessionId !== null && event !== RealtimeEvent.TRADE_OPENED)
      )
        return null;
      const body = JSON.stringify({
        v: 1,
        id: randomUUID(),
        sender: this.instanceId,
        at: now,
        userId,
        sessionId,
        event,
        payload: mapped,
      });
      const wire = this.sign(body) + '.' + body;
      return Buffer.byteLength(wire) <= MAX_BYTES ? wire : null;
    } catch {
      return null;
    }
  }

  decode(wire: string, now = Date.now()): ManagedRealtimeDelivery | null {
    if (Buffer.byteLength(wire) > MAX_BYTES || !/^[a-f0-9]{64}\./.test(wire)) return null;
    const body = wire.slice(65);
    if (
      !timingSafeEqual(Buffer.from(wire.slice(0, 64), 'hex'), Buffer.from(this.sign(body), 'hex'))
    )
      return null;
    try {
      const p = JSON.parse(body);
      if (
        !p ||
        Object.keys(p).sort().join(',') !== 'at,event,id,payload,sender,sessionId,userId,v' ||
        p.v !== 1 ||
        typeof p.id !== 'string' ||
        !UUID.test(p.id) ||
        typeof p.sender !== 'string' ||
        !UUID.test(p.sender) ||
        p.sender === this.instanceId ||
        typeof p.userId !== 'string' ||
        !UUID.test(p.userId) ||
        (p.sessionId !== null &&
          (typeof p.sessionId !== 'string' ||
            !UUID.test(p.sessionId) ||
            p.event !== RealtimeEvent.TRADE_OPENED)) ||
        !Number.isSafeInteger(p.at) ||
        Math.abs(now - p.at) > TTL_MS ||
        typeof p.event !== 'string' ||
        !Object.prototype.hasOwnProperty.call(FIELDS, p.event) ||
        !mappedPayload(p.event, p.payload)
      )
        return null;
      for (const [id, expiry] of this.seen) if (expiry < now) this.seen.delete(id);
      if (this.seen.has(p.id) || this.seen.size >= MAX_SEEN) return null;
      this.seen.set(p.id, p.at + TTL_MS);
      return { userId: p.userId, sessionId: p.sessionId, event: p.event, payload: p.payload };
    } catch {
      return null;
    }
  }
  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('hex');
  }
}
