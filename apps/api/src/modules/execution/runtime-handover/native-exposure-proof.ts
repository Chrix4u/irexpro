import { createHash } from 'crypto';
import { ExactDecimal } from '../../../common/utils/exact-decimal';
import type {
  BrokerOrderState,
  BrokerPosition,
} from '../../broker/interfaces/broker-adapter.interface';

export interface NativeExposureIdentity {
  connectionId: string;
  providerAccountId: string;
  accountMode: 'LIVE' | 'DEMO';
}
/** An owner-authorized full close must target the same native account,
 * position, side, instrument and entire quantity. Partial close is separate. */
export interface NativeFullCloseIdentity extends NativeExposureIdentity {
  positionId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
}
/** Fresh exact native position readback for protection repair (not a
 * handover proof: an observed missing stop is deliberately representable). */
export interface NativeProtectionPosition extends NativeExposureIdentity {
  positionId: string;
  nativeSymbolId: string;
  nativeVolume: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  openPrice: string;
  stopLoss: string;
  takeProfit: string;
  trailingStop: boolean;
  guaranteedStop: boolean;
  observedAt: Date;
}
export type NativeExposurePosition = Pick<
  BrokerPosition,
  | 'externalOrderId'
  | 'instrument'
  | 'direction'
  | 'openPrice'
  | 'stopLoss'
  | 'takeProfit'
  | 'openedAt'
> & {
  lotSize?: string;
  nativeVolume?: string;
  nativeTrailingStop?: boolean;
  nativeGuaranteedStop?: boolean;
};
export interface NativeExposureSnapshot extends NativeExposureIdentity {
  observedAt: Date;
  positions: NativeExposurePosition[];
  orders: BrokerOrderState[];
  /** A trusted collector must verify completeness from independent native reads. */
  complete: boolean;
}
export interface NativeExposureProof {
  digest: string;
  positionCount: number;
  observedAt: Date;
}

/** BrokerService attaches the persisted credential generation only after an
 * independent provider read and identity recheck. Raw provider evidence alone
 * must never advance runtime ownership. */
export interface BrokerBoundExposureProof extends NativeExposureProof {
  credentialGeneration: number;
}

const INVALID = 'EXPOSURE_PROOF_INVALID';
const MAX_AGE_MS = 15_000;
function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error(INVALID);
}
function token(value: unknown): string {
  requireEvidence(
    typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim(),
  );
  return value;
}
function decimal(value: unknown, requirePositive: boolean): string {
  requireEvidence(typeof value === 'string' && value.length <= 100);
  try {
    const d = ExactDecimal.parse(value);
    requireEvidence(
      requirePositive ? d.gt(ExactDecimal.parse('0')) : d.gte(ExactDecimal.parse('0')),
    );
    return d.toString();
  } catch {
    throw new Error(INVALID);
  }
}
function date(value: unknown): number {
  requireEvidence(value instanceof Date && Number.isFinite(value.getTime()));
  return value.getTime();
}

/**
 * Compare actual stable native exposure across independently read runtimes.
 * Fresh mark price, unrealized P&L and fee accrual change continuously and are
 * not position identity. Never hash raw provider payloads or log native IDs.
 * This contract intentionally refuses working orders (native attached
 * protection proof is not available uniformly) and positions lacking a
 * provider-side stop. It never changes a broker position. Consumers must
 * supply complete, authenticated provider reads, not local trade rows or
 * a cached dashboard. The returned digest alone does not confer authority.
 */
export function createNativeExposureProof(
  expected: NativeExposureIdentity,
  snapshot: NativeExposureSnapshot,
  now: Date,
): NativeExposureProof {
  requireEvidence(
    snapshot &&
      snapshot.complete === true &&
      Array.isArray(snapshot.positions) &&
      Array.isArray(snapshot.orders),
  );
  const connectionId = token(expected.connectionId);
  const providerAccountId = token(expected.providerAccountId);
  requireEvidence(expected.accountMode === 'LIVE' || expected.accountMode === 'DEMO');
  requireEvidence(
    snapshot.connectionId === connectionId &&
      snapshot.providerAccountId === providerAccountId &&
      snapshot.accountMode === expected.accountMode,
  );
  const current = date(now);
  const observed = date(snapshot.observedAt);
  requireEvidence(observed <= current && current - observed <= MAX_AGE_MS);
  if (snapshot.orders.length !== 0) throw new Error('PENDING_ORDER_HANDOVER_UNCERTIFIED');
  const identities = new Set<string>();
  const positions = snapshot.positions
    .map((p) => {
      requireEvidence(p && (p.direction === 'BUY' || p.direction === 'SELL'));
      const nativeId = token(p.externalOrderId);
      requireEvidence(!identities.has(nativeId));
      identities.add(nativeId);
      requireEvidence(p.nativeVolume === undefined || p.lotSize === undefined);
      requireEvidence(
        p.nativeTrailingStop === undefined || typeof p.nativeTrailingStop === 'boolean',
      );
      requireEvidence(
        p.nativeGuaranteedStop === undefined || typeof p.nativeGuaranteedStop === 'boolean',
      );
      const openedAt = date(p.openedAt);
      requireEvidence(openedAt <= observed);
      return {
        nativeId,
        instrument: token(p.instrument),
        direction: p.direction,
        quantity: decimal(p.nativeVolume ?? p.lotSize, true),
        quantityUnit: p.nativeVolume === undefined ? 'LOTS' : 'PROVIDER_NATIVE_VOLUME',
        trailingStop: p.nativeTrailingStop ?? false,
        guaranteedStop: p.nativeGuaranteedStop ?? false,
        openPrice: decimal(p.openPrice, true),
        stopLoss: decimal(p.stopLoss, true),
        takeProfit: decimal(p.takeProfit, false),
        openedAt,
      };
    })
    .sort((a, b) => (a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0));
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        connectionId,
        providerAccountId,
        accountMode: expected.accountMode,
        positions,
        orders: [],
      }),
    )
    .digest('hex');
  return { digest, positionCount: positions.length, observedAt: new Date(observed) };
}
