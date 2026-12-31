/**
 * IBrokerAdapter — Core broker integration interface for iRexPro.
 *
 * Every broker integration (MetaTrader 5, OANDA, cTrader, etc.) must implement
 * this interface in full. The Risk Engine and Execution Engine interact exclusively
 * through this interface — never through broker-specific code.
 *
 * CRITICAL RULES:
 * - Decrypted credentials are passed in-memory only; never logged, never persisted
 * - All monetary values use decimal strings — never JavaScript floats
 * - Every adapter must support DEMO mode
 * - DEMO mode must be validated before LIVE mode is enabled
 *
 * See: docs/architecture/09-broker-integration-architecture.md
 */
import type { OrderCapabilityDeclaration } from './order-capability';
import type {
  NativeExposureIdentity,
  NativeFullCloseIdentity,
  NativeProtectionPosition,
} from '../../execution/runtime-handover/native-exposure-proof';

export interface IBrokerAdapter {
  readonly brokerId: string;
  readonly brokerName: string;
  readonly supportsDemo: boolean;

  /** Set operating mode. Must be called after instantiation. */
  setMode(mode: BrokerMode): void;

  // ─── Connection lifecycle ──────────────────────────────────────────────────

  /**
   * Establish a connection using decrypted credentials.
   * Credentials are in-memory only and must never be logged.
   */
  connect(credentials: DecryptedBrokerCredentials): Promise<BrokerConnectionResult>;

  /** Gracefully disconnect. */
  disconnect(): Promise<void>;

  /**
   * Test credentials without persisting a connection.
   * Used during the connect-wizard validation step.
   */
  testConnection(credentials: DecryptedBrokerCredentials): Promise<BrokerConnectionTestResult>;

  /** Returns true if currently connected and healthy. */
  isConnected(): boolean;

  // ─── Account state ────────────────────────────────────────────────────────

  getAccountInfo(): Promise<BrokerAccountInfo>;
  getAccountBalance(): Promise<BrokerBalance>;
  getOpenPositions(): Promise<BrokerPosition[]>;
  /** Informational dashboard valuations only; never use for execution or reconciliation. */
  getOpenPositionDisplay?(): Promise<BrokerPositionDisplay[]>;
  getPositionById(externalOrderId: string): Promise<BrokerPosition | null>;

  /**
   * Calculate the required margin for a proposed order.
   *
   * Sprint 32 Gate 2: returns the margin that would be consumed if the order
   * were placed, based on the broker's instrument-specific margin rules,
   * contract size, current price, and leverage. Returns null if the adapter
   * cannot safely calculate the required margin (e.g., instrument not found,
   * price unavailable, or the broker does not support margin calculation).
   *
   * The Risk Engine uses this to compare requiredMargin vs available freeMargin
   * for LIVE execution. If this returns null, the Risk Engine fails closed.
   */
  getRequiredMargin(params: RequiredMarginParams): Promise<string | null>;

  // ─── Order capability contract (Round 6 §7) ───────────────────────────────

  /**
   * The adapter's DECLARED order capability matrix: supported normalized
   * order kinds, per-kind required fields, and whether MARKET orders attach
   * SL/TP at placement. Enforced pre-commitment by the orchestrator
   * (assertOrderWithinCapabilities — typed, zero provider calls) and
   * verified by the shared adapter contract suite. The declaration is the
   * TRUTH the adapter must honor: a declared kind is accepted, an undeclared
   * kind is rejected loudly — never silently downgraded.
   */
  getOrderCapabilities(): OrderCapabilityDeclaration;

  // ─── Market data ──────────────────────────────────────────────────────────

  getInstrumentList(): Promise<BrokerInstrument[]>;
  getCurrentPrice(
    instrument: string,
    options?: { advanceSimulation?: boolean; strategyTimeframe?: string },
  ): Promise<BrokerPrice>;
  getOHLCV(instrument: string, timeframe: string, count: number, before?: Date): Promise<OHLCV[]>;

  // ─── Order management ─────────────────────────────────────────────────────

  /**
   * Place a new order. idempotencyKey MUST be included in the broker comment
   * field to allow deduplication on the broker side.
   */
  placeOrder(
    order: BrokerOrderRequest,
    nativeIdentity?: NativeExposureIdentity,
  ): Promise<BrokerOrderResult>;

  /** Optional independently authenticated, raw provider protection observation.
   * Missing capability is not permission to amend in managed mode. */
  readNativeProtectionPosition?(
    identity: NativeExposureIdentity,
    positionId: string,
  ): Promise<NativeProtectionPosition | null>;

  /** Modify SL/TP/trailing stop of an existing open order. */
  modifyOrder(
    externalOrderId: string,
    modifications: BrokerOrderModification,
    nativeBefore?: NativeProtectionPosition,
  ): Promise<BrokerOrderResult>;

  /** Close an open position (fully or partially by lot size). */
  closeOrder(
    externalOrderId: string,
    lotSize?: string,
    nativeIdentity?: NativeFullCloseIdentity,
  ): Promise<BrokerOrderResult>;

  /** Emergency close of ALL open positions. Used by kill switch. */
  closeAllOrders(): Promise<BrokerCloseAllResult>;

  // ─── Trade history ────────────────────────────────────────────────────────

  getClosedTrades(from: Date, to: Date): Promise<BrokerClosedTrade[]>;

  /**
   * Optional strict reconciliation history read. Reject incomplete, truncated
   * or malformed provider pages rather than returning a partial history.
   * Absence of this capability is not evidence that a history is complete.
   */
  getCompleteClosedTrades?(from: Date, to: Date): Promise<BrokerClosedTrade[]>;

  /** Read-only exact native opening + full terminal closing deal proof.
   * Missing or incomplete evidence is never a reason to book a close. */
  getVerifiedLiveTerminalClose?(
    input: LiveTerminalCloseFingerprint,
  ): Promise<VerifiedLiveTerminalClose | null>;

  /**
   * DEMO-only native opening-deal proof for a legacy reference that may be
   * either an order ID or a position ID. Never infer the position solely
   * from correlated price or timestamps.
   */
  getDemoOpeningPositionRef?(input: {
    reference: string;
    instrument: string;
    direction: 'BUY' | 'SELL';
    lotSize: string;
    fillPrice: string;
    openedAt: Date;
  }): Promise<string | null>;

  // ─── Provider order state (Sprint 50 PR-4 — reconciliation read surface) ──

  /**
   * List OPEN (working) orders known to the provider for the connected
   * account — pending LIMIT/STOP/STOP_LIMIT orders plus market orders in
   * transient states. Does NOT include history (completed) orders.
   *
   * Reconciliation compares this list against internal non-terminal orders
   * to detect missing/unknown/stale order state. Adapters that cannot list
   * orders must throw (fail-closed) — never return a fabricated empty list.
   */
  listOrders(): Promise<BrokerOrderState[]>;

  /**
   * Look up a single provider order by its stable identifier — including
   * COMPLETED (history) orders. Returns null when the provider knows no
   * such order. Used to resolve uncertain execution results by stable
   * identifier (Directive §26) without re-submitting anything.
   */
  getOrderById(providerOrderId: string): Promise<BrokerOrderState | null>;
}

// ─── Adapter operational metadata (Sprint 51 PR-7 — Directive §AL/§AM) ───────

/**
 * OPTIONAL metadata surface for adapters that want to expose provider API +
 * adapter version information to registries and observability tooling.
 *
 * Metadata is informational ONLY — it is never used for capability gating
 * (capabilities live in the broker catalog, Directive §M) and never carries
 * credential material.
 */
export interface AdapterMetadata {
  /** Provider API generation the adapter implements (e.g. 'v20'). */
  readonly providerApiVersion: string;
  /** Semantic version of the adapter implementation itself. */
  readonly adapterVersion: string;
  /**
   * Conservative OPERATIONAL defaults for capacity planning/metadata —
   * NOT provider-published limits and NOT enforced by the adapter.
   */
  readonly rateLimitProfile: {
    readonly requestsPerSecond: number;
    readonly burst: number;
  };
}

// ─── Enums ────────────────────────────────────────────────────────────────────

export enum BrokerMode {
  DEMO = 'DEMO',
  LIVE = 'LIVE',
}

export enum BrokerConnectionStatus {
  CONNECTING = 'CONNECTING',
  CONNECTED = 'CONNECTED',
  DISCONNECTED = 'DISCONNECTED',
  ERROR = 'ERROR',
  SUSPENDED = 'SUSPENDED',
}

// ─── Credential types (in-memory only) ───────────────────────────────────────

/**
 * Decrypted broker credentials.
 * NEVER persisted, NEVER logged, NEVER returned in any API response.
 * Held in memory only for the duration of the adapter call.
 */
export interface DecryptedBrokerCredentials {
  apiKey?: string;
  apiSecret?: string;
  accountId: string;
  serverUrl?: string;
  /**
   * Provider-specific credential parameters. Documented conventions (kept
   * INSIDE the AES-256-GCM ciphertext — never plaintext at rest):
   * - cTrader family (Sprint 56): `refreshToken` (the OAuth refresh token)
   *   and `accessTokenExpiresAt` (ISO-8601 expiry of the access token in
   *   `apiKey`). The token-lifecycle service refreshes the pair BEFORE
   *   provider use when expired/near-expiry and atomically persists the new
   *   pair (cTrader invalidates the previous pair on refresh).
   */
  additionalParams?: Record<string, string>;
}

// ─── Connection types ────────────────────────────────────────────────────────

export interface BrokerConnectionResult {
  success: boolean;
  accountId: string;
  accountType: BrokerMode;
  /** #7 (round 6): null when the provider reports NO currency — never a
   *  synthetic fallback that would mis-label account money. */
  currency: string | null;
  serverTime: Date;
  error?: string;
}

export interface BrokerConnectionTestResult {
  success: boolean;
  accountId?: string;
  accountType?: BrokerMode;
  currency?: string;
  errorCode?: string;
  errorMessage?: string;
}

// ─── Account types ────────────────────────────────────────────────────────────

export interface BrokerAccountInfo {
  accountId: string;
  /** #7 (round 6): null when the provider reports NO currency — never a
   *  synthetic fallback that would mis-label account money. */
  currency: string | null;
  leverage: number;
  balance: string;
  equity: string;
  margin: string;
  freeMargin: string;
  marginLevel: string;
}

export interface BrokerBalance {
  balance: string;
  equity: string;
  currency: string;
  timestamp: Date;
}

// ─── Order types ──────────────────────────────────────────────────────────────

/** Parameters for calculating required margin for a proposed order. */
export interface RequiredMarginParams {
  instrument: string;
  lotSize: string;
  /** Direction may affect margin in some broker models. */
  direction: 'BUY' | 'SELL';
  /** Opaque provider account reference; memory-only and never audited. */
  connectionReference?: string;
}

export interface BrokerOrderRequest {
  idempotencyKey: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  stopLoss: string;
  takeProfit: string;
  /**
   * Optional MARKET-only, cTrader-native atomic entry protection. Positive
   * integer distance in 1/100000 of a price unit from the provider fill.
   * NOT a guaranteed fill and NOT a substitute for stop/fee risk limits.
   * Mutually exclusive with absolute stopLoss and with absolute takeProfit.
   * The adapter must reject unsupported usage BEFORE broker dispatch.
   */
  relativeStopLoss?: string;
  comment?: string;
  /** Opaque provider account reference; memory-only and never audited. */
  connectionReference?: string;

  // ─── Sprint 50 PR-3 — normalized order model passthrough ──────────────────
  // All OPTIONAL for backward compatibility with market-only call sites.
  // Adapters that only support market orders must REJECT other kinds loudly
  // (fail-closed) rather than silently downgrading them to market orders.
  /** Default 'MARKET' when omitted. */
  orderKind?: 'MARKET' | 'LIMIT' | 'STOP' | 'STOP_LIMIT';
  /** Default 'GTC' when omitted. */
  timeInForce?: 'GTC' | 'DAY' | 'IOC' | 'FOK';
  /** Required for LIMIT / STOP_LIMIT (decimal string). */
  limitPrice?: string;
  /** Required for STOP / STOP_LIMIT (decimal string). */
  stopPrice?: string;
  /** Caller-supplied stable identifier — the provider-side dedup surface. */
  clientOrderId?: string;
  /**
   * Strategy timeframe provenance for PAPER lifecycle timing. Real providers
   * ignore this hint; the PAPER adapter maps only known values to bounded
   * forecast-hold windows and falls back conservatively for unknown values.
   */
  strategyTimeframe?: string;
}

export interface BrokerOrderModification {
  newStopLoss?: string;
  newTakeProfit?: string;
  newTrailingStop?: string;
}

/** Internal observation only. Native IDs are private; do not expose the
 * receipt in API responses, general audit metadata or provider requests. */
export interface LiveRelativeProtectionReceipt {
  accountId: string;
  symbolId: string;
  symbolDigits: number;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  quote: string;
  quoteObservedAt: string;
  requestObservedAt: string;
  modelStopLoss: string;
  modelTakeProfit: string;
  relativeStopPoints: string;
  relativeTargetPoints: string;
  nativeOrderId: string;
  nativePositionId: string;
  nativeDealId: string;
  fillPrice: string;
  filledAt: string;
  nativeStopLoss: string;
  nativeTakeProfit: string;
}

export interface BrokerOrderResult {
  success: boolean;
  externalOrderId?: string;
  /** Native cTrader ORDER id for OrderDetailsReq; externalOrderId is the
   * POSITION id for filled MARKET orders. Never substitute either for the
   * other, particularly in real-money certification/reconciliation.
   */
  brokerNativeOrderId?: string;
  /** Provider-issued deal id for a proven single execution; never a position id. */
  brokerNativeDealId?: string;
  filledPrice?: string;
  /** Sprint 50 PR-3: filled quantity when the provider reports partial fills
   * (decimal string). When omitted on a FILLED result, orchestrators may
   * conservatively assume the full requested quantity was filled. */
  filledQuantity?: string;
  filledAt?: Date;
  /**
   * Close economics when the provider can prove them synchronously.
   * Optional for entry orders and providers that require later reconciliation.
   */
  realisedPnl?: string;
  commission?: string;
  swap?: string;
  status: 'FILLED' | 'PENDING' | 'REJECTED' | 'FAILED';
  brokerMessage?: string;
  rawResponse?: unknown;
  liveRelativeProtectionReceipt?: LiveRelativeProtectionReceipt;
}

export interface BrokerCloseAllResult {
  closedCount: number;
  failedCount: number;
  errors: string[];
}

// ─── Position / trade types ───────────────────────────────────────────────────

// ─── Provider order state (Sprint 50 PR-4 — reconciliation) ────────────────

/**
 * Provider-side view of ONE order (working or completed), normalized for
 * reconciliation. All quantities/prices are decimal strings — never floats.
 * `raw` is the provider payload retained in-memory only — never persisted.
 */
export interface BrokerOrderState {
  /** Provider-assigned order identifier (ticket number). */
  providerOrderId: string;
  /** Provider position identifier created by this order, when the provider exposes it. */
  providerPositionId?: string | null;
  /** Caller-supplied stable identifier, when the provider echoes it. */
  clientOrderId?: string | null;
  /** Normalized provider order state. UNKNOWN = unrecognized provider value
   * (fail-closed: reconciliation must NOT guess an interpretation). */
  status:
    | 'WORKING'
    | 'PARTIALLY_FILLED'
    | 'FILLED'
    | 'CANCELLED'
    | 'REJECTED'
    | 'EXPIRED'
    | 'UNKNOWN';
  instrument: string;
  direction: 'BUY' | 'SELL';
  /** Requested quantity (lots, decimal string). */
  requestedQuantity: string;
  /** Filled quantity so far (lots, decimal string). */
  filledQuantity: string;
  /** Volume-weighted average fill price, when any fill occurred. */
  avgFillPrice?: string | null;
  orderKind?: 'MARKET' | 'LIMIT' | 'STOP' | 'STOP_LIMIT' | null;
  limitPrice?: string | null;
  stopPrice?: string | null;
  timeInForce?: string | null;
  placedAt?: Date | null;
  /** When the order reached a terminal provider state, if known. */
  updatedAt?: Date | null;
  /** In-memory only — never logged or persisted. */
  raw?: unknown;
}

export interface BrokerTradePathDiagnostics {
  /** Best observed unrealized P&L in account currency since the position opened. */
  maxFavorablePnl: string;
  /** Worst observed unrealized P&L in account currency since the position opened. */
  maxAdversePnl: string;
  /** Most recently observed unrealized P&L in account currency. */
  latestUnrealisedPnl: string;
  /** maxFavorablePnl minus the latest/realised P&L; never negative. */
  profitGiveback: string;
  observationCount: number;
  /** Closed M5 candles where both SL and TP were reachable, so OHLC cannot prove hit order. */
  sameBarProtectionAmbiguityCount: number;
  /** Most recent ambiguous protection candle close time, when one was observed. */
  lastSameBarProtectionAmbiguityAt: Date | null;
  peakObservedAt: Date | null;
  lastObservedAt: Date | null;
}

export interface BrokerPosition {
  externalOrderId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  openPrice: string;
  currentPrice: string;
  markObservedAt?: Date | null;
  markSource?: 'STREAM' | 'REST_M5' | 'PROVIDER' | null;
  /** True only for informational last-known marks; stale marks must never authorize execution. */
  markIsStale?: boolean;
  stopLoss: string;
  takeProfit: string;
  unrealisedPnl: string;
  openedAt: Date;
  commission: string;
  swap: string;
  pathDiagnostics?: BrokerTradePathDiagnostics;
}

/** Read-only display projection; missing price/P&L is not zero or execution evidence. */
export type BrokerPositionDisplay = Pick<
  BrokerPosition,
  | 'externalOrderId'
  | 'markObservedAt'
  | 'markSource'
  | 'markIsStale'
  | 'commission'
  | 'swap'
  | 'pathDiagnostics'
> & {
  currentPrice: string | null;
  unrealisedPnl: string | null;
};

export interface LiveTerminalCloseFingerprint {
  accountId: string;
  currency: string;
  positionId: string;
  openingReference: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  fillPrice: string;
  openedAt: Date;
}

export interface BrokerClosedTrade {
  externalOrderId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string;
  openPrice: string;
  closePrice: string;
  stopLoss: string;
  takeProfit: string;
  realisedPnl: string;
  openedAt: Date;
  closedAt: Date;
  commission: string;
  swap: string;
  closeReason: 'TP' | 'SL' | 'MANUAL' | 'SYSTEM' | 'PROFIT_LOCK' | 'TIME_TO_WORK' | 'UNKNOWN';
  pathDiagnostics?: BrokerTradePathDiagnostics;
  /**
   * Native closing-DEAL id when the broker surfaces one (cTrader dealId).
   * Optional: adapters without native deal identifiers leave it unset, and
   * callers must NEVER synthesize it from the position or order id.
   */
  providerDealId?: string;
  /** Provider account id (e.g. cTrader ctidTraderAccountId) for cross-account isolation. */
  providerAccountId?: string;
  /** Optional conversion fee surfaced on cTrader closePositionDetail. */
  pnlConversionFee?: string;
  /**
   * Native ORDER id that produced the deal when the broker surfaces it
   * (cTrader deal.orderId). Optional and distinct from externalOrderId
   * (the POSITION id) — never substitute either for the other.
   */
  providerNativeOrderId?: string;
}

/** Ephemeral proof from fresh complete native history and raw reconciliation.
 * Do not synthesize from normalized best-effort history. */
export interface VerifiedLiveTerminalClose extends BrokerClosedTrade {
  nativeProof: {
    accountId: string;
    currency: string;
    openingOrderId: string;
    openingDealId: string;
    verifiedAt: Date;
  };
}

// ─── Market data types ────────────────────────────────────────────────────────

export interface BrokerInstrument {
  symbol: string;
  description: string;
  digits: number;
  minLot: string;
  maxLot: string;
  lotStep: string;
  contractSize: string;
  /** Broker-native minimum stop loss distance; do not infer when absent. */
  minStopLossDistance?: string;
  /** Points vs percentage as explicitly declared by the broker symbol. */
  minStopLossDistanceUnit?: 'POINTS' | 'PERCENTAGE';
}

export interface BrokerPrice {
  instrument: string;
  bid: string;
  ask: string;
  spread: string;
  timestamp: Date;
}

export interface OHLCV {
  timestamp: Date;
  open: string;
  high: string;
  low: string;
  close: string;
  /**
   * Backward-compatible activity volume used by existing feature code.
   * MetaTrader adapters populate this from tickVolume when available.
   */
  volume: string;
  /** Broker-local candle open time when the provider exposes it. */
  brokerTime?: string;
  /** Number of quote ticks observed inside the candle. */
  tickVolume?: string;
  /** Provider-reported traded volume, distinct from tick volume. */
  tradeVolume?: string;
  /** Historical bid/ask spread in broker points. Never assume missing means zero. */
  spreadPoints?: string;
  /** Decimal digits for this instrument, used to convert spread points to price. */
  priceDigits?: number;
}
