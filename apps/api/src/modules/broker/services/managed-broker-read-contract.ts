export type BrokerReadRequest =
  | { kind: 'POSITIONS' | 'DISPLAY' | 'INSTRUMENTS' | 'LIVE_POLICY_SNAPSHOT' }
  | { kind: 'SCANNER_MARKET_VIEW'; instrument: string; timeframe: string; limit: number }
  | { kind: 'SPEC'; instrument: string }
  | {
      kind: 'PRICE';
      instrument: string;
      options?: {
        advanceSimulation?: boolean;
        propagateProviderError?: boolean;
        strategyTimeframe?: string;
      };
    }
  | { kind: 'OHLCV'; instrument: string; timeframe: string; limit: number; before?: string }
  | { kind: 'CLOSED'; from: string; to: string }
  | { kind: 'MARGIN'; instrument: string; lotSize: string; direction: 'BUY' | 'SELL' };
type ReadKind = BrokerReadRequest['kind'];
function obj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function keys(v: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  return (
    required.every((k) => Object.prototype.hasOwnProperty.call(v, k)) &&
    Object.keys(v).every((k) => required.includes(k) || optional.includes(k))
  );
}
const instrument = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_.:/ -]{1,64}$/.test(v);
const timeframe = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9]{1,12}$/.test(v);
const iso = (v: unknown): v is string =>
  typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const decimal = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^-?\d+(\.\d+)?(?:e[+-]?\d+)?$/i.test(v) &&
  v.length <= 64 &&
  Number.isFinite(Number(v));
export function normalizeReadRequest(v: unknown): BrokerReadRequest | null {
  if (!obj(v)) return null;
  switch (v.kind) {
    case 'POSITIONS':
    case 'DISPLAY':
    case 'INSTRUMENTS':
    case 'LIVE_POLICY_SNAPSHOT':
      return keys(v, ['kind']) ? { kind: v.kind } : null;
    case 'SPEC':
      return keys(v, ['kind', 'instrument']) && instrument(v.instrument)
        ? { kind: v.kind, instrument: v.instrument }
        : null;
    case 'PRICE': {
      if (!keys(v, ['kind', 'instrument'], ['options']) || !instrument(v.instrument)) return null;
      if (v.options === undefined) return { kind: v.kind, instrument: v.instrument };
      if (
        !obj(v.options) ||
        !keys(v.options, [], ['advanceSimulation', 'propagateProviderError', 'strategyTimeframe'])
      )
        return null;
      const o = v.options;
      if (
        (o.advanceSimulation !== undefined && typeof o.advanceSimulation !== 'boolean') ||
        (o.propagateProviderError !== undefined && typeof o.propagateProviderError !== 'boolean') ||
        (o.strategyTimeframe !== undefined && !timeframe(o.strategyTimeframe))
      )
        return null;
      return { kind: v.kind, instrument: v.instrument, options: { ...o } };
    }
    case 'SCANNER_MARKET_VIEW':
      return keys(v, ['kind', 'instrument', 'timeframe', 'limit']) &&
        instrument(v.instrument) &&
        timeframe(v.timeframe) &&
        Number.isSafeInteger(v.limit) &&
        Number(v.limit) > 0 &&
        Number(v.limit) <= 5000
        ? { kind: v.kind, instrument: v.instrument, timeframe: v.timeframe, limit: Number(v.limit) }
        : null;
    case 'OHLCV':
      return keys(v, ['kind', 'instrument', 'timeframe', 'limit'], ['before']) &&
        instrument(v.instrument) &&
        timeframe(v.timeframe) &&
        Number.isSafeInteger(v.limit) &&
        Number(v.limit) > 0 &&
        Number(v.limit) <= 5000 &&
        (v.before === undefined || iso(v.before))
        ? {
            kind: v.kind,
            instrument: v.instrument,
            timeframe: v.timeframe,
            limit: Number(v.limit),
            ...(v.before === undefined ? {} : { before: v.before }),
          }
        : null;
    case 'CLOSED':
      return keys(v, ['kind', 'from', 'to']) && iso(v.from) && iso(v.to) && v.from <= v.to
        ? { kind: v.kind, from: v.from, to: v.to }
        : null;
    case 'MARGIN':
      return keys(v, ['kind', 'instrument', 'lotSize', 'direction']) &&
        instrument(v.instrument) &&
        decimal(v.lotSize) &&
        Number(v.lotSize) > 0 &&
        (v.direction === 'BUY' || v.direction === 'SELL')
        ? { kind: v.kind, instrument: v.instrument, lotSize: v.lotSize, direction: v.direction }
        : null;
    default:
      return null;
  }
}
type Shape = {
  required: string;
  optional?: string;
  dates?: string;
  nullable?: string;
  numbers?: string;
  booleans?: string;
  diagnostics?: boolean;
};
const diag: Shape = {
  required:
    'maxFavorablePnl maxAdversePnl latestUnrealisedPnl profitGiveback observationCount sameBarProtectionAmbiguityCount lastSameBarProtectionAmbiguityAt peakObservedAt lastObservedAt',
  dates: 'lastSameBarProtectionAmbiguityAt peakObservedAt lastObservedAt',
  nullable: 'lastSameBarProtectionAmbiguityAt peakObservedAt lastObservedAt',
  numbers: 'observationCount sameBarProtectionAmbiguityCount',
};
const shapes: Record<string, Shape> = {
  POSITIONS: {
    required:
      'externalOrderId instrument direction lotSize openPrice currentPrice stopLoss takeProfit unrealisedPnl openedAt commission swap',
    optional: 'markObservedAt markSource markIsStale',
    dates: 'openedAt markObservedAt',
    nullable: 'markObservedAt markSource',
    booleans: 'markIsStale',
    diagnostics: true,
  },
  DISPLAY: {
    required: 'externalOrderId currentPrice unrealisedPnl commission swap',
    optional: 'markObservedAt markSource markIsStale',
    dates: 'markObservedAt',
    nullable: 'currentPrice unrealisedPnl markObservedAt markSource',
    booleans: 'markIsStale',
    diagnostics: true,
  },
  CLOSED: {
    required:
      'externalOrderId instrument direction lotSize openPrice closePrice stopLoss takeProfit realisedPnl openedAt closedAt commission swap closeReason',
    optional: 'providerDealId providerAccountId pnlConversionFee providerNativeOrderId',
    dates: 'openedAt closedAt',
    diagnostics: true,
  },
  SPEC: {
    required: 'symbol description digits minLot maxLot lotStep contractSize',
    optional: 'minStopLossDistance minStopLossDistanceUnit',
    numbers: 'digits',
  },
  PRICE: { required: 'instrument bid ask spread timestamp', dates: 'timestamp' },
  OHLCV: {
    required: 'timestamp open high low close volume',
    optional: 'brokerTime tickVolume tradeVolume spreadPoints priceDigits',
    dates: 'timestamp',
    numbers: 'priceDigits',
  },
  LIVE_POLICY_SNAPSHOT: {
    required: 'positionCount pendingOrderCount',
    numbers: 'positionCount pendingOrderCount',
  },
};
function projected(v: unknown, s: Shape): Record<string, unknown> {
  if (!obj(v)) throw Error('Invalid broker read result');
  const required = s.required.split(' '),
    optional = s.optional?.split(' ') ?? [],
    out: Record<string, unknown> = {};
  for (const k of [...required, ...optional]) {
    const x = v[k];
    if (x === undefined && optional.includes(k)) continue;
    if (x === null && s.nullable?.split(' ').includes(k)) {
      out[k] = null;
      continue;
    }
    if (s.dates?.split(' ').includes(k)) {
      if (x instanceof Date && Number.isFinite(x.getTime())) out[k] = x;
      else if (iso(x)) out[k] = new Date(x);
      else throw Error('Invalid broker read date');
    } else if (s.numbers?.split(' ').includes(k)) {
      if (!Number.isSafeInteger(x) || Number(x) < 0) throw Error('Invalid broker read number');
      out[k] = x;
    } else if (s.booleans?.split(' ').includes(k)) {
      if (typeof x !== 'boolean') throw Error('Invalid broker read flag');
      out[k] = x;
    } else {
      if (typeof x !== 'string' || x.length > 4096) throw Error('Invalid broker read field');
      out[k] = x;
    }
  }
  if (s.diagnostics && v.pathDiagnostics !== undefined)
    out.pathDiagnostics = projected(v.pathDiagnostics, diag);
  return out;
}
export function normalizeReadResult(kind: ReadKind, value: unknown): unknown {
  if (kind === 'SCANNER_MARKET_VIEW') {
    if (!obj(value)) throw Error('Invalid scanner market view');
    return {
      quote: normalizeReadResult('PRICE', value.quote),
      candles: normalizeReadResult('OHLCV', value.candles),
    };
  }
  if (kind === 'MARGIN') {
    if (value !== null && !decimal(value)) throw Error('Invalid broker margin result');
    return value;
  }
  if ((kind === 'PRICE' || kind === 'SPEC') && value === null) return null;
  if (['POSITIONS', 'DISPLAY', 'CLOSED', 'INSTRUMENTS', 'OHLCV'].includes(kind)) {
    if (!Array.isArray(value) || value.length > 5000) throw Error('Invalid broker read list');
    return value.map((row) => projected(row, shapes[kind === 'INSTRUMENTS' ? 'SPEC' : kind]));
  }
  return projected(value, shapes[kind]);
}
