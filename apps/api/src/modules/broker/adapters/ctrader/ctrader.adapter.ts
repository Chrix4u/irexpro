/**
 * CTraderAdapter — cTrader Open API integration (Sprint 56 / Task 47-C2;
 * re-integrated onto the Sprint 50/51 IBrokerAdapter contract as Task 48-B).
 *
 * Implements IBrokerAdapter over the CTraderClientService JSON-WebSocket
 * connection manager. This adapter stays a MAPPING layer: every protocol
 * interaction (auth, heartbeat, rate limits, reconnect) lives in the client
 * service; every value conversion (volume cents, 1/100000 spot prices,
 * moneyDigits money) lives in ctrader-message-types.ts as pure helpers.
 *
 * NEW-MAIN CONTRACT NOTES (Task 48-B):
 * - NO `capabilities` field: capabilities live in the broker catalog
 *   (registry/broker-catalog.ts — Directive §M). The adapter only implements.
 * - Order kinds use `orderKind` ('MARKET'|'LIMIT'|'STOP'|'STOP_LIMIT') +
 *   `timeInForce` ('GTC'|'DAY'|'IOC'|'FOK') unions (Sprint 50 PR-3), NOT a
 *   BrokerOrderType enum. Non-market kinds are validated fail-closed — never
 *   silently downgraded.
 * - `clientOrderId` (caller-supplied stable identifier) rides the cTrader
 *   clientOrderId field (proto ≤50 chars, FIX ClOrderID semantics) together
 *   with the idempotencyKey in label (≤100) + comment (≤512).
 * - `listOrders()`/`getOrderById()` implement the Sprint 50 PR-4 provider
 *   order-state read surface (BrokerOrderState): working orders via
 *   ProtoOAReconcileReq (2124 — the provider's pending-order snapshot),
 *   single orders (INCLUDING completed ones) via ProtoOAOrderDetailsReq
 *   (2181).
 * - `filledQuantity` is reported on BrokerOrderResult whenever the provider
 *   reports a filled volume (ProtoOAExecutionEvent 2126 carries it).
 * - AdapterMetadata (Directive §AL/§AM) is implemented — informational only.
 * - `cancelOrder(...)` is KEPT as an ADDITIVE CONCRETE method (not part of
 *   IBrokerAdapter — see its comment).
 *
 * CREDENTIAL MAPPING (documented, one place):
 * - DecryptedBrokerCredentials.apiKey        → the user's cTrader OAuth
 *   ACCESS TOKEN (obtained via the id.ctrader.com consent flow — see
 *   ctrader-oauth.ts; refresh tokens are optional in additionalParams).
 * - DecryptedBrokerCredentials.accountId    → the ctidTraderAccountId
 *   (string form of the int64 global cTrader account id).
 * - DecryptedBrokerCredentials.additionalParams.refreshToken → optional
 *   non-expiring OAuth refresh token (never logged, never persisted).
 * - BrokerOrderRequest.connectionReference / RequiredMarginParams
 *   .connectionReference → the ctidTraderAccountId of the account to route
 *   to (memory-only, same semantics as the MetaTrader adapter).
 *
 * DEMO/LIVE HOST ISOLATION (hard invariant): the adapter mode selects the
 * environment; the client service then connects to exactly
 * wss://demo.ctraderapi.com:5036 or wss://live.ctraderapi.com:5036 — never
 * the other. connect() additionally verifies via account discovery (2149)
 * that the account's isLive flag MATCHES the selected environment.
 *
 * SECURITY INVARIANTS:
 * - Access tokens are memory-only (client session map); NEVER logged.
 * - All money/prices/volumes in adapter OUTPUTS are decimal STRINGS
 *   (BigInt/string math in ctrader-message-types.ts — never floats).
 * - idempotencyKey propagates into clientOrderId + label + comment
 *   (proto limits 50/100/512 chars, truncated safely).
 * - Fail-closed everywhere: unknown message shapes → typed
 *   BROKER_SERVER_ERROR; not-connected → NOT_CONNECTED.
 *
 * PROTOCOL NOTES (honest limitations, verified against the .proto set):
 * - MARKET orders cannot carry absolute SL/TP on ProtoOANewOrderReq (proto:
 *   "Not supported for MARKET orders") — SL/TP for MARKET orders are
 *   attached to the FILLED POSITION via ProtoOAAmendPositionSLTPReq (2110).
 *   If that amend fails, the adapter THROWS: the fill is real but the
 *   position is unprotected — the ExecutionService marks the trade
 *   RECONCILIATION_PENDING and the reconciliation job re-syncs from the
 *   position state (never a dishonest success).
 * - Deal-list pagination chunk semantics are not officially documented
 *   (worklog 47-B1 flag) — pagination advances fromTimestamp past the last
 *   returned deal (ascending assumption) and is hard-capped at 100 pages.
 * - cTrader deals carry no close reason and no position-open timestamp —
 *   closeReason is reported honestly as UNKNOWN.
 * - ProtoOAReconcileRes's `order` field is the provider's PENDING-order
 *   snapshot (proto comment) — exactly the working-order surface
 *   listOrders() must expose; completed orders are only reachable through
 *   getOrderById (ProtoOAOrderDetailsReq).
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ExactDecimal } from '../../../../common/utils/exact-decimal';
import {
  createNativeExposureProof,
  type NativeExposureIdentity,
  type NativeFullCloseIdentity,
  type NativeExposurePosition,
  type NativeExposureProof,
  type NativeProtectionPosition,
} from '../../../execution/runtime-handover/native-exposure-proof';
import { randomUUID } from 'node:crypto';
import {
  AdapterMetadata,
  BrokerAccountInfo,
  BrokerBalance,
  BrokerCloseAllResult,
  BrokerClosedTrade,
  BrokerConnectionResult,
  BrokerConnectionTestResult,
  BrokerInstrument,
  BrokerMode,
  BrokerOrderModification,
  BrokerOrderRequest,
  BrokerOrderResult,
  BrokerOrderState,
  BrokerPosition,
  BrokerPositionDisplay,
  BrokerPrice,
  DecryptedBrokerCredentials,
  IBrokerAdapter,
  LiveTerminalCloseFingerprint,
  VerifiedLiveTerminalClose,
  OHLCV,
  RequiredMarginParams,
} from '../../interfaces/broker-adapter.interface';
import type { OrderCapabilityDeclaration } from '../../interfaces/order-capability';
import { BrokerAdapterError, BrokerErrorCode } from '../../interfaces/broker-adapter.errors';
import {
  ProviderDispatchCertainty,
  withDefaultCertainty,
} from '../../interfaces/provider-dispatch-certainty';
import { redactString } from '../../../../common/utils/redact-sensitive.util';
import { proveSingleLiveTerminalDeal } from './ctrader-live-terminal-proof';
import {
  captureRelativeProtectionReceipt,
  RelativeRequestEvidence,
} from './ctrader-live-protection-receipt';
import { CTraderClientService } from './ctrader-client.service';
import {
  decodeCtraderHistoricalTickSide,
  validateCtraderResearchTickWindow,
  type CtraderResearchTick,
} from './ctrader-tick-first-hit-research';
import { assertDiscoveredBrokerIdentity } from './ctrader-broker-identity';
import { readDemoPositionHistory } from './ctrader-position-history';
import {
  CtraderDemoPartialBrokerRead,
  mapCtraderDemoPartialBrokerRead,
} from './ctrader-demo-partial-evidence';
import {
  addDecimalStrings,
  buildIdempotencyFields,
  contractTimeInForceToProto,
  CTRADER_PAYLOAD_TYPE,
  CTRADER_TRENDBAR_PERIODS,
  CtraderDeal,
  CtraderDealStatus,
  CtraderDiscoveredAccount,
  CtraderEnvironment,
  CtraderExecutionEventPayload,
  CtraderMessageEnvelope,
  CtraderOrder,
  CtraderPosition,
  CtraderPositionUnrealizedPnl,
  CtraderSpotEventPayload,
  CtraderSymbol,
  CtraderTimeInForce,
  CtraderTradeSide,
  CtraderExecutionType,
  CtraderOrderType,
  CtraderPositionStatus,
  CtraderOrderStatus,
  CtraderTrader,
  CtraderLightSymbol,
  CtraderAsset,
  decimalStringToWirePrice,
  expectCtraderPayload,
  mapCtraderError,
  moneyToDecimalString,
  parseCtraderId,
  percentageRatioString,
  protoTimeInForceToString,
  spotMidPrice,
  spotToPrice,
  subtractDecimalStrings,
  unitsToVolumeCents,
  volumeCentsToLotString,
  wirePriceToDecimalString,
} from './ctrader-message-types';

/** Cap on deal-list pagination (infinite-loop guard, documented). */
const MAX_DEAL_LIST_PAGES = 100;
/** Page size for deal-list requests (within the 5 req/s historical budget). */
const DEAL_LIST_MAX_ROWS = 200;
/** Trendbar lookback multiplier (headroom so `count` bars are returned). */
const TRENDBAR_LOOKBACK_FACTOR = 2;
/** Short bounded read-after-acceptance window for cTrader MARKET fills. */
const MARKET_ACCEPTED_RECONCILE_DELAYS_MS = [0, 150, 350] as const;
/** Reject provider spot snapshots too old to be execution-grade current-price evidence. */
const SPOT_EVENT_MAX_AGE_MS = 5 * 60_000;
/** Allow only a small provider/local clock skew before treating a quote timestamp as invalid. */
const SPOT_EVENT_MAX_CLOCK_AHEAD_MS = 5_000;

interface SymbolCache {
  /** normalized instrument name (e.g. "EURUSD") → symbolId */
  readonly nameToId: Map<string, number>;
  readonly idToName: Map<number, string>;
  readonly details: Map<number, CtraderSymbol>;
  symbolsLoaded: boolean;
}

interface AdapterSession {
  readonly env: CtraderEnvironment;
  readonly accountId: string;
  /** Memory-only OAuth access token — never logged, never persisted. */
  readonly accessToken: string;
  readonly symbols: SymbolCache;
  readonly assets: Map<number, string>;
}

function emptySymbolCache(): SymbolCache {
  return {
    nameToId: new Map<string, number>(),
    idToName: new Map<number, string>(),
    details: new Map<number, CtraderSymbol>(),
    symbolsLoaded: false,
  };
}

function normalizeInstrumentName(instrument: string): string {
  return instrument.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** Milliseconds per trendbar period (for the lookback window). */
const TRENDBAR_PERIOD_MS: Readonly<Record<number, number>> = {
  1: 60_000,
  2: 120_000,
  3: 180_000,
  4: 240_000,
  5: 300_000,
  6: 600_000,
  7: 900_000,
  8: 1_800_000,
  9: 3_600_000,
  10: 14_400_000,
  11: 43_200_000,
  12: 86_400_000,
  13: 604_800_000,
  14: 2_629_800_000,
};

/**
 * cTrader catalog identity for the DI-managed metadata/root adapter. No
 * provider is ever registered for this token: NestJS injects `undefined`
 * and the constructor default ('ctrader' — the broker-agnostic identity)
 * applies. Isolated instances from the registry factory pass the REQUESTED
 * broker id (alias-aware) explicitly.
 */
const CTRADER_ROOT_BROKER_IDENTITY = Symbol('CTRADER_ROOT_BROKER_IDENTITY');
const CTRADER_CONNECTION_BINDING = Symbol('CTRADER_CONNECTION_BINDING');

@Injectable()
export class CTraderAdapter implements IBrokerAdapter, AdapterMetadata {
  private readonly logger = new Logger(CTraderAdapter.name);

  readonly brokerId = 'ctrader';
  readonly brokerName = 'cTrader (Open API)';
  readonly supportsDemo = true;

  // ─── Directive §AL/§AM — operational metadata (informational only) ────────
  /**
   * cTrader Open API — JSON encoding of the official ProtoOA protobuf message
   * catalog over WebSocket (port 5036). Spotware publishes no per-API version
   * string, so the protocol generation is identified by its family.
   */
  readonly providerApiVersion = 'open-api';
  /** Semantic version of this adapter implementation. */
  readonly adapterVersion = '1.0.0';
  /**
   * Conservative OPERATIONAL defaults for metadata/observability, taken from
   * the client service's token-bucket limiter: cTrader publishes 50 req/s per
   * connection (general) with a 50-token burst capacity. The historical class
   * (DealList/OrderList/Trendbars/TickData) is separately limited to 5 req/s
   * — both are ENFORCED client-side, never approximated here.
   */
  readonly rateLimitProfile = { requestsPerSecond: 50, burst: 50 };

  private mode: BrokerMode = BrokerMode.DEMO;
  /**
   * Sessions per ctidTraderAccountId established by THIS adapter context.
   * Correction round 3 (architect findings 1 + 2): each persisted
   * BrokerConnection.id receives its own adapter context from the
   * registry's connection-isolation factory — this map is per-context state,
   * never process-global. Lower-level provider infrastructure (the shared
   * CTraderClientService environment connections) is leased per context via
   * `sessionOwnerKey` (finding 4).
   */
  private readonly sessions = new Map<string, AdapterSession>();
  /**
   * One in-flight request/response spot subscription per account+symbol.
   * Quote collection, reconciliation and protective checks can all request the
   * same price concurrently. cTrader rejects duplicate 2127 subscriptions, so
   * concurrent callers share one provider subscription until its 2129
   * unsubscribe has been acknowledged.
   */
  private readonly spotQuoteFlights = new Map<string, Promise<CtraderSpotEventPayload>>();
  // Display only; no trading/quote consumer reads this cache.
  private readonly displayQuotes = new Map<string, CtraderSpotEventPayload>();
  private readonly displayQuoteAttempts = new Map<string, number>();
  private currentAccountId: string | null = null;
  /**
   * Unique lease-owner key for the client's account-session refcounting
   * (finding 4). One per adapter context: releasing it releases exactly the
   * provider sessions this context required — never sessions leased by other
   * contexts (other BrokerConnections sharing the account).
   */
  private readonly sessionOwnerKey: string;

  constructor(
    private readonly client: CTraderClientService,
    /**
     * The broker identity this adapter context was created for (alias-aware:
     * 'ctrader', 'pepperstone-ctrader', 'icmarkets-ctrader' — architect
     * finding 2). The canonical provider id stays 'ctrader' (brokerId); the
     * requested identity drives broker-specific identity verification against
     * the discovered brokerTitleShort (finding 6). Public readonly — a broker
     * identity string, never a secret; observable for wiring/contract tests.
     *
     * The DI-managed root adapter resolves this through an @Optional token
     * nobody provides → undefined → the 'ctrader' default applies (the root
     * is the broker-agnostic metadata instance). Factory-created isolated
     * instances pass the REQUESTED id positionally.
     */
    @Optional()
    @Inject(CTRADER_ROOT_BROKER_IDENTITY)
    readonly requestedBrokerId: string = 'ctrader',
    @Optional() @Inject(CTRADER_CONNECTION_BINDING) private readonly handoverConnectionId?: string,
  ) {
    this.sessionOwnerKey = `ctrader-adapter-${randomUUID()}`;
  }

  setMode(mode: BrokerMode): void {
    this.mode = mode;
  }

  // ─── Connection lifecycle ──────────────────────────────────────────────────

  async connect(credentials: DecryptedBrokerCredentials): Promise<BrokerConnectionResult> {
    try {
      const accessToken = this.requireAccessToken(credentials);
      const accountId = String(credentials.accountId);
      parseCtraderId(accountId, 'accountId'); // fail-closed on garbage ids
      const env: CtraderEnvironment = this.mode === BrokerMode.LIVE ? 'LIVE' : 'DEMO';

      // App auth (2100 FIRST) + account auth (2102) — fails closed with a
      // clear message when platform cTrader app credentials are unconfigured.
      // The session is LEASED to this adapter context (finding 4): other
      // contexts sharing the same account keep their sessions alive.
      await this.client.ensureAccountSession(env, accountId, accessToken, this.sessionOwnerKey);

      // Account discovery (2149): verify the account's isLive flag MATCHES
      // the selected environment — the account-level host-isolation guard.
      // Broker-identity verification (finding 6): the discovered brand must
      // match the REQUESTED alias when one was selected.
      const discovered = await this.client.discoverAccounts(env, accessToken);
      const account = this.verifyAccountEnvironment(discovered, accountId, env);
      assertDiscoveredBrokerIdentity(this.requestedBrokerId, account);

      const session: AdapterSession = {
        env,
        accountId,
        accessToken,
        symbols: emptySymbolCache(),
        assets: new Map<number, string>(),
      };
      const previousSession = this.sessions.get(accountId);
      if (
        this.currentAccountId !== accountId ||
        previousSession?.env !== env ||
        previousSession.accessToken !== accessToken
      ) {
        this.displayQuotes.clear();
        this.displayQuoteAttempts.clear();
      }
      this.sessions.set(accountId, session);
      this.currentAccountId = accountId;

      const trader = await this.fetchTrader(session);
      const currency = await this.resolveCurrency(session, trader);

      return {
        success: true,
        accountId,
        accountType: env === 'LIVE' ? BrokerMode.LIVE : BrokerMode.DEMO,
        currency,
        serverTime: new Date(),
      };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async disconnect(): Promise<void> {
    // Lease semantics (findings 1 + 4): release every provider-session lease
    // THIS adapter context holds. Provider sessions still required by other
    // BrokerConnection contexts sharing the same cTrader account/environment
    // survive; the last release tears down the provider session and, when the
    // environment goes idle, the shared transport itself.
    await this.releaseAllContextSessions();
  }

  /**
   * Releases all account-session leases owned by this adapter context and
   * clears its local session state. Idempotent; used by disconnect() and the
   * credential-test finally path (finding 5).
   */
  private async releaseAllContextSessions(): Promise<void> {
    this.sessions.clear();
    this.displayQuotes.clear();
    this.displayQuoteAttempts.clear();
    this.currentAccountId = null;
    await this.client.releaseOwnerSessions(this.sessionOwnerKey);
  }

  async testConnection(
    credentials: DecryptedBrokerCredentials,
  ): Promise<BrokerConnectionTestResult> {
    // Credential tests run on EPHEMERAL adapter contexts (BrokerService uses
    // registry.createEphemeralAdapter — finding 7). Every provider session
    // such a context establishes is TEMPORARY: disposal runs in a finally
    // path so partial failures (2102 succeeded then discovery/trader fetch
    // failed) can never leak a session, and lease refcounting guarantees
    // sessions owned by PERSISTED connections sharing the same account are
    // never invalidated (finding 5).
    let result: BrokerConnectionTestResult;
    try {
      const connected = await this.connect(credentials);
      result = {
        success: true,
        accountId: connected.accountId,
        accountType: connected.accountType,
        // Round 6 (#7): unknown currency stays unknown — null (unreported by
        // the provider) maps to undefined at this non-authoritative test
        // seam; it NEVER becomes a fabricated 'USD'.
        currency: connected.currency ?? undefined,
      };
    } catch (err) {
      const mapped = this.mapError(err);
      result = { success: false, errorCode: mapped.code, errorMessage: mapped.message };
    } finally {
      try {
        await this.releaseAllContextSessions();
      } catch (disposeErr) {
        // Disposal failures must never mask the test outcome (sanitized warn
        // only — the finally path stays exception-safe).
        this.logger.warn(
          `Credential-test session disposal failed: ${(disposeErr as Error).message}`,
        );
      }
    }
    return result;
  }

  isConnected(): boolean {
    const accountId = this.currentAccountId;
    if (!accountId) return false;
    const session = this.sessions.get(accountId);
    if (!session) return false;
    return this.client.hasAccountSession(session.env, session.accountId);
  }

  // ─── Account state ────────────────────────────────────────────────────────

  async getAccountInfo(): Promise<BrokerAccountInfo> {
    const session = this.requireCurrentSession();
    try {
      const trader = await this.fetchTrader(session);
      const currency = await this.resolveCurrency(session, trader);
      const balance = moneyToDecimalString(trader.balance, trader.moneyDigits ?? 2);
      const leverage = Math.floor((trader.leverageInCents ?? 0) / 100);

      const positions = await this.fetchReconcilePositions(session);
      const pnl = await this.fetchUnrealizedPnl(session);
      const totalPnl = this.sumNetPnl(pnl);

      // Margin from the positions' usedMargin (moneyDigits per position).
      let margin = '0';
      for (const position of positions) {
        margin = addDecimalStrings(
          margin,
          moneyToDecimalString(position.usedMargin ?? 0, position.moneyDigits ?? 2),
        );
      }
      const equity = addDecimalStrings(balance, totalPnl);
      const freeMargin = subtractDecimalStrings(equity, margin);
      const marginLevel =
        margin === '0' || margin === '0.00' ? '0' : percentageRatioString(equity, margin);

      return {
        accountId: session.accountId,
        currency,
        leverage,
        balance,
        equity,
        margin,
        freeMargin,
        marginLevel,
      };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async getAccountBalance(): Promise<BrokerBalance> {
    const session = this.requireCurrentSession();
    try {
      const trader = await this.fetchTrader(session);
      const currency = await this.resolveCurrency(session, trader);
      const balance = moneyToDecimalString(trader.balance, trader.moneyDigits ?? 2);
      const pnl = await this.fetchUnrealizedPnl(session);
      const equity = addDecimalStrings(balance, this.sumNetPnl(pnl));
      return { balance, equity, currency, timestamp: new Date() };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /** Strict raw reconciliation evidence: never discard unrecognized working orders. */
  async readNativeExposureCounts(): Promise<{ positionCount: number; pendingOrderCount: number }> {
    const session = this.requireCurrentSession();
    try {
      const { positions, orders } = await this.fetchReconcile(session);
      // Conservative: even a created position shell or an unknown order prevents approval.
      return { positionCount: positions.length, pendingOrderCount: orders.length };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /** One complete, account-bound raw reconcile read, with no quote, ledger or
   * broker mutation. Unlike getOpenPositions/listOrders, never filter away a
   * created shell, unrecognized pending order or missing native field. */
  async readNativeHandoverProof(expected: NativeExposureIdentity): Promise<NativeExposureProof> {
    const session = this.requireCurrentSession();
    const invalid = () =>
      new BrokerAdapterError(BrokerErrorCode.BROKER_SERVER_ERROR, 'EXPOSURE_PROOF_INVALID');
    if (
      !this.handoverConnectionId ||
      expected.connectionId !== this.handoverConnectionId ||
      expected.providerAccountId !== session.accountId ||
      expected.accountMode !== session.env
    )
      throw invalid();
    const startedAt = Date.now();
    const { positions, orders } = await this.fetchReconcile(session);
    const observedAt = new Date();
    if (observedAt.getTime() - startedAt > 15_000 || this.requireCurrentSession() !== session)
      throw invalid();
    if (orders.length)
      throw new BrokerAdapterError(
        BrokerErrorCode.BROKER_SERVER_ERROR,
        'PENDING_ORDER_HANDOVER_UNCERTIFIED',
      );
    const mapped: NativeExposurePosition[] = positions.map((p) => {
      const t = p.tradeData;
      if (
        !t ||
        p.positionStatus !== CtraderPositionStatus.POSITION_STATUS_OPEN ||
        !Number.isSafeInteger(t.symbolId) ||
        t.symbolId <= 0 ||
        !Number.isSafeInteger(t.volume) ||
        t.volume <= 0 ||
        !Number.isSafeInteger(t.openTimestamp) ||
        t.openTimestamp! <= 0 ||
        (t.tradeSide !== CtraderTradeSide.BUY && t.tradeSide !== CtraderTradeSide.SELL) ||
        typeof p.price !== 'number' ||
        typeof p.stopLoss !== 'number' ||
        (p.takeProfit !== undefined && typeof p.takeProfit !== 'number') ||
        (p.trailingStopLoss !== undefined && typeof p.trailingStopLoss !== 'boolean') ||
        (p.guaranteedStopLoss !== undefined && typeof p.guaranteedStopLoss !== 'boolean')
      )
        throw invalid();
      return {
        externalOrderId: String(p.positionId),
        instrument: 'ctrader-symbol:' + t.symbolId,
        direction: t.tradeSide === CtraderTradeSide.BUY ? 'BUY' : 'SELL',
        nativeVolume: String(t.volume),
        openPrice: wirePriceToDecimalString(p.price),
        stopLoss: wirePriceToDecimalString(p.stopLoss),
        takeProfit: wirePriceToDecimalString(p.takeProfit),
        openedAt: new Date(t.openTimestamp!),
        nativeTrailingStop: p.trailingStopLoss ?? false,
        nativeGuaranteedStop: p.guaranteedStopLoss ?? false,
      };
    });
    return createNativeExposureProof(
      expected,
      {
        connectionId: this.handoverConnectionId,
        providerAccountId: session.accountId,
        accountMode: session.env,
        observedAt,
        positions: mapped,
        orders: [],
        complete: true,
      },
      new Date(),
    );
  }

  /** Raw current native observation for a single exact position. No quote,
   * normalized dashboard fallback, cached position or provider write. */
  async readNativeProtectionPosition(
    expected: NativeExposureIdentity,
    positionId: string,
  ): Promise<NativeProtectionPosition | null> {
    const session = this.requireCurrentSession();
    const invalid = () =>
      new BrokerAdapterError(
        BrokerErrorCode.BROKER_SERVER_ERROR,
        'NATIVE_PROTECTION_PROOF_INVALID',
      );
    if (
      !this.handoverConnectionId ||
      expected.connectionId !== this.handoverConnectionId ||
      expected.providerAccountId !== session.accountId ||
      expected.accountMode !== session.env ||
      !/^[1-9][0-9]*$/.test(positionId)
    )
      throw invalid();
    const startedAt = Date.now();
    const { positions } = await this.fetchReconcile(session);
    const observedAt = new Date();
    if (observedAt.getTime() - startedAt > 15_000 || this.requireCurrentSession() !== session)
      throw invalid();
    const p = positions.find((row) => String(row.positionId) === positionId);
    if (!p) return null;
    const t = p.tradeData;
    if (
      !t ||
      p.positionStatus !== CtraderPositionStatus.POSITION_STATUS_OPEN ||
      !Number.isSafeInteger(t.symbolId) ||
      t.symbolId <= 0 ||
      !Number.isSafeInteger(t.volume) ||
      t.volume <= 0 ||
      (t.tradeSide !== CtraderTradeSide.BUY && t.tradeSide !== CtraderTradeSide.SELL) ||
      typeof p.price !== 'number' ||
      !Number.isFinite(p.price) ||
      p.price <= 0 ||
      (p.stopLoss !== undefined &&
        (typeof p.stopLoss !== 'number' || !Number.isFinite(p.stopLoss) || p.stopLoss < 0)) ||
      (p.takeProfit !== undefined &&
        (typeof p.takeProfit !== 'number' || !Number.isFinite(p.takeProfit) || p.takeProfit < 0)) ||
      (p.trailingStopLoss !== undefined && typeof p.trailingStopLoss !== 'boolean') ||
      (p.guaranteedStopLoss !== undefined && typeof p.guaranteedStopLoss !== 'boolean')
    )
      throw invalid();
    await this.fetchSymbolsList(session);
    const symbol = await this.resolveSymbolDetails(session, t.symbolId);
    const instrument = session.symbols.idToName.get(t.symbolId);
    if (
      !instrument ||
      !symbol ||
      symbol.symbolId !== t.symbolId ||
      typeof symbol.lotSize !== 'number' ||
      !Number.isSafeInteger(symbol.lotSize) ||
      symbol.lotSize <= 0 ||
      Date.now() - startedAt > 15_000 ||
      this.requireCurrentSession() !== session
    )
      throw invalid();
    return {
      ...expected,
      positionId,
      nativeSymbolId: String(t.symbolId),
      nativeVolume: String(t.volume),
      instrument,
      direction: t.tradeSide === CtraderTradeSide.BUY ? 'BUY' : 'SELL',
      lotSize: volumeCentsToLotString(t.volume, symbol.lotSize),
      openPrice: wirePriceToDecimalString(p.price),
      stopLoss: p.stopLoss === undefined ? '0' : wirePriceToDecimalString(p.stopLoss),
      takeProfit: p.takeProfit === undefined ? '0' : wirePriceToDecimalString(p.takeProfit),
      trailingStop: p.trailingStopLoss ?? false,
      guaranteedStop: p.guaranteedStopLoss ?? false,
      observedAt,
    };
  }

  async getOpenPositions(): Promise<BrokerPosition[]> {
    const session = this.requireCurrentSession();
    try {
      const positions = await this.fetchReconcilePositions(session);
      return await this.enrichPositions(session, positions);
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /** Dashboard P&L comes straight from the broker, independently of spot subscriptions. */
  async getOpenPositionDisplay(): Promise<BrokerPositionDisplay[]> {
    const session = this.requireCurrentSession();
    try {
      const positions = await this.fetchReconcilePositions(session);
      if (positions.length === 0) return [];
      const pnls = await this.fetchUnrealizedPnl(session);
      const observedAt = new Date();
      // Display must not depend on another consumer having warmed its quote
      // cache. Request at most one stale/missing symbol per refresh, using
      // the existing account-scoped single flight. Do not await spot here:
      // independently measured P&L must remain available during a quote timeout.
      const now = observedAt.getTime();
      const quoteKeys = [...new Set(positions.map((position) => position.tradeData.symbolId))]
        .map((symbolId) => ({
          symbolId,
          key: `${session.env}:${session.accountId}:${symbolId}`,
        }))
        .filter(({ key }) => {
          const timestamp = Number(this.displayQuotes.get(key)?.timestamp);
          return (
            (!Number.isFinite(timestamp) || now - timestamp > 15_000) &&
            !this.spotQuoteFlights.has(key) &&
            now - (this.displayQuoteAttempts.get(key) ?? 0) >= 15_000
          );
        })
        .sort(
          (left, right) =>
            (this.displayQuoteAttempts.get(left.key) ?? 0) -
            (this.displayQuoteAttempts.get(right.key) ?? 0),
        );
      const refresh = quoteKeys[0];
      if (refresh) {
        this.displayQuoteAttempts.set(refresh.key, now);
        void this.fetchSpotQuote(session, refresh.symbolId).catch(() => undefined);
      }
      const byPosition = new Map<number, number>();
      const duplicates = new Set<number>();
      const seenPnlIds = new Set<number>();
      for (const entry of pnls.entries) {
        if (!entry || !Number.isSafeInteger(entry.positionId) || entry.positionId <= 0) continue;
        if (seenPnlIds.has(entry.positionId)) duplicates.add(entry.positionId);
        seenPnlIds.add(entry.positionId);
        if (!Number.isSafeInteger(entry.netUnrealizedPnL)) continue;
        byPosition.set(entry.positionId, entry.netUnrealizedPnL);
      }
      const validDigits =
        Number.isInteger(pnls.moneyDigits) && pnls.moneyDigits >= 0 && pnls.moneyDigits <= 8;
      return positions.map<BrokerPositionDisplay>((position) => {
        const pnl = byPosition.get(position.positionId);
        const quote = this.displayQuotes.get(
          `${session.env}:${session.accountId}:${position.tradeData.symbolId}`,
        );
        const quoteTime = Number(quote?.timestamp);
        const age = observedAt.getTime() - quoteTime;
        const currentPrice =
          quote?.bid != null &&
          quote.ask != null &&
          Number.isFinite(quoteTime) &&
          age >= -SPOT_EVENT_MAX_CLOCK_AHEAD_MS &&
          age <= 30_000
            ? spotMidPrice(quote.bid, quote.ask)
            : null;
        const unrealisedPnl =
          pnls.accountEvidenceVerified &&
          validDigits &&
          pnl !== undefined &&
          !duplicates.has(position.positionId)
            ? moneyToDecimalString(pnl, pnls.moneyDigits)
            : null;
        return {
          externalOrderId: String(position.positionId),
          currentPrice,
          unrealisedPnl,
          markSource: unrealisedPnl !== null || currentPrice !== null ? 'PROVIDER' : null,
          markObservedAt:
            unrealisedPnl !== null || currentPrice !== null
              ? new Date(
                  currentPrice !== null
                    ? Math.min(quoteTime, observedAt.getTime())
                    : observedAt.getTime(),
                )
              : null,
          markIsStale: false,
          commission: moneyToDecimalString(position.commission ?? 0, position.moneyDigits ?? 2),
          swap: moneyToDecimalString(position.swap ?? 0, position.moneyDigits ?? 2),
        };
      });
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async getPositionById(externalOrderId: string): Promise<BrokerPosition | null> {
    const session = this.requireCurrentSession();
    try {
      const positions = await this.fetchReconcilePositions(session);
      const match = positions.find((p) => String(p.positionId) === externalOrderId);
      if (!match) return null;
      const [position] = await this.enrichPositions(session, [match]);
      return position ?? null;
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /**
   * Resolve an OPEN cTrader position by the iRexPro client reference carried
   * in ProtoOA tradeData.label/comment. This is intentionally provider-specific
   * and is used by DEMO validation cleanup when a MARKET dispatch outcome is
   * uncertain and no provider order/position id was returned.
   */
  async findPositionByClientReference(clientReference: string): Promise<BrokerPosition | null> {
    const session = this.requireCurrentSession();
    const reference = String(clientReference ?? '');
    if (!reference) return null;
    try {
      const positions = await this.fetchReconcilePositions(session);
      const label = reference.slice(0, 100);
      const comment = reference.slice(0, 512);
      const matches = positions.filter(
        (position) => position.tradeData.label === label || position.tradeData.comment === comment,
      );
      if (matches.length > 1) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          `cTrader returned ${matches.length} open positions for one client reference; refusing ambiguous cleanup.`,
        );
      }
      if (matches.length === 0) return null;
      const [mapped] = await this.enrichPositions(session, [matches[0]!]);
      return mapped ?? null;
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /**
   * Removes only stale exposure created by the DEMO validation harness.
   * Validation orders carry an idempotency reference beginning `harness-` in
   * cTrader tradeData.label/comment. Ordinary AI/user exposure is never
   * selected by this cleanup surface.
   */
  async cleanupDemoValidationExposure(): Promise<{
    positionsClosed: number;
    ordersCancelled: number;
    remainingPositions: number;
    remainingOrders: number;
  }> {
    if (this.mode !== BrokerMode.DEMO) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'Validation-exposure cleanup is restricted to cTrader DEMO mode.',
      );
    }
    const session = this.requireCurrentSession();
    try {
      const before = await this.fetchReconcile(session);
      const stalePositions = before.positions.filter(
        (position) =>
          position.positionStatus === CtraderPositionStatus.POSITION_STATUS_OPEN &&
          this.isDemoValidationReference(position.tradeData),
      );
      const staleOrders = before.orders.filter(
        (order) =>
          order.orderStatus === CtraderOrderStatus.ORDER_STATUS_ACCEPTED &&
          this.mapProtoOrderKind(order.orderType) !== null &&
          this.isDemoValidationReference(order.tradeData),
      );

      let positionsClosed = 0;
      for (const position of stalePositions) {
        const positionId = String(position.positionId);
        const result = await this.closeOrder(positionId);
        if (!result.success || result.status !== 'FILLED') {
          throw new BrokerAdapterError(
            BrokerErrorCode.BROKER_SERVER_ERROR,
            `Validation position "${positionId}" could not be closed safely.`,
          );
        }
        positionsClosed += 1;
      }

      let ordersCancelled = 0;
      for (const order of staleOrders) {
        const orderId = String(order.orderId);
        const result = await this.cancelOrder(orderId);
        if (!result.success || result.status !== 'FILLED') {
          throw new BrokerAdapterError(
            BrokerErrorCode.BROKER_SERVER_ERROR,
            `Validation working order "${orderId}" could not be cancelled safely.`,
          );
        }
        ordersCancelled += 1;
      }

      const after = await this.fetchReconcile(session);
      const remainingPositions = after.positions.filter(
        (position) =>
          position.positionStatus === CtraderPositionStatus.POSITION_STATUS_OPEN &&
          this.isDemoValidationReference(position.tradeData),
      ).length;
      const remainingOrders = after.orders.filter(
        (order) =>
          order.orderStatus === CtraderOrderStatus.ORDER_STATUS_ACCEPTED &&
          this.mapProtoOrderKind(order.orderType) !== null &&
          this.isDemoValidationReference(order.tradeData),
      ).length;

      if (remainingPositions > 0 || remainingOrders > 0) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          `Stale DEMO validation exposure is still present after cleanup ` +
            `(positions=${remainingPositions}, orders=${remainingOrders}).`,
        );
      }

      return { positionsClosed, ordersCancelled, remainingPositions, remainingOrders };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async getRequiredMargin(params: RequiredMarginParams): Promise<string | null> {
    // Sprint 32 Gate 2 contract: null whenever the margin cannot be safely
    // computed — the Risk Engine then fails closed.
    try {
      const session = this.resolveSession(params.connectionReference);
      if (!session) return null;

      const symbolId = await this.resolveSymbolId(session, params.instrument);
      if (symbolId === null) return null;
      const symbol = await this.resolveSymbolDetails(session, symbolId);
      if (!symbol || !symbol.lotSize) return null;

      let volumeCents: number;
      try {
        volumeCents = unitsToVolumeCents(params.lotSize, symbol.lotSize);
      } catch {
        return null;
      }

      const response = await this.client.request(
        session.env,
        CTRADER_PAYLOAD_TYPE.EXPECTED_MARGIN_REQ,
        {
          ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
          symbolId,
          volume: [volumeCents],
        },
      );
      const payload = expectCtraderPayload<{
        margin?: Array<{ volume?: number; buyMargin?: number; sellMargin?: number }>;
        moneyDigits?: number;
      }>(response, CTRADER_PAYLOAD_TYPE.EXPECTED_MARGIN_RES);
      const entry = Array.isArray(payload.margin) ? payload.margin[0] : undefined;
      if (!entry) return null;
      const rawMargin = params.direction === 'BUY' ? entry.buyMargin : entry.sellMargin;
      if (rawMargin === undefined || rawMargin === null) return null;
      return moneyToDecimalString(rawMargin, payload.moneyDigits ?? 2);
    } catch {
      return null;
    }
  }

  // ─── Market data ──────────────────────────────────────────────────────────

  async getInstrumentList(): Promise<BrokerInstrument[]> {
    const session = this.requireCurrentSession();
    try {
      const lightSymbols = await this.fetchSymbolsList(session);
      const symbolIds = lightSymbols.map((s) => s.symbolId);
      const details = symbolIds.length > 0 ? await this.fetchSymbolDetails(session, symbolIds) : [];
      const instruments: BrokerInstrument[] = [];
      for (const light of lightSymbols) {
        const symbol = details.find((d) => d.symbolId === light.symbolId);
        // Symbols without a lotSize cannot be traded through the normalized
        // contract — excluded honestly instead of reporting fake volumes.
        if (!symbol?.lotSize) continue;
        instruments.push({
          symbol: light.symbolName ?? String(light.symbolId),
          description: light.description ?? light.symbolName ?? String(light.symbolId),
          digits: symbol.digits ?? 5,
          minLot: volumeCentsToLotString(symbol.minVolume ?? 0, symbol.lotSize),
          maxLot: volumeCentsToLotString(symbol.maxVolume ?? 0, symbol.lotSize),
          lotStep: volumeCentsToLotString(symbol.stepVolume ?? 0, symbol.lotSize),
          contractSize: moneyToDecimalString(symbol.lotSize, 2),
          // An explicitly published 0 is a legitimate zero minimum, not
          // missing metadata. Keep absent slDistance UNKNOWN/fail-closed.
          ...(Number.isInteger(symbol.slDistance) &&
          symbol.slDistance !== undefined &&
          symbol.slDistance >= 0 &&
          (symbol.distanceSetIn === undefined ||
            symbol.distanceSetIn === 1 ||
            symbol.distanceSetIn === 2)
            ? {
                minStopLossDistance: String(symbol.slDistance),
                minStopLossDistanceUnit: (symbol.distanceSetIn === 2 ? 'PERCENTAGE' : 'POINTS') as
                  | 'POINTS'
                  | 'PERCENTAGE',
              }
            : {}),
        });
      }
      return instruments;
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async getCurrentPrice(instrument: string): Promise<BrokerPrice> {
    const session = this.requireCurrentSession();
    try {
      const symbolId = await this.resolveSymbolIdOrThrow(session, instrument);
      const spot = await this.fetchSpotQuote(session, symbolId);
      const bid = spotToPrice(spot.bid ?? 0);
      const ask = spotToPrice(spot.ask ?? 0);
      return {
        instrument,
        bid,
        ask,
        spread: subtractDecimalStrings(ask, bid),
        timestamp: spot.timestamp ? new Date(spot.timestamp) : new Date(),
      };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async getOHLCV(instrument: string, timeframe: string, count: number): Promise<OHLCV[]> {
    const session = this.requireCurrentSession();
    try {
      const symbolId = await this.resolveSymbolIdOrThrow(session, instrument);
      const period = CTRADER_TRENDBAR_PERIODS[timeframe.toUpperCase()];
      if (!period) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          `Timeframe "${timeframe}" is not supported by the cTrader adapter.`,
        );
      }
      const periodMs = TRENDBAR_PERIOD_MS[period] ?? 60_000;
      const to = Date.now();
      const from = to - Math.max(count, 1) * periodMs * TRENDBAR_LOOKBACK_FACTOR;
      const response = await this.client.request(
        session.env,
        CTRADER_PAYLOAD_TYPE.GET_TRENDBARS_REQ,
        {
          ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
          fromTimestamp: from,
          toTimestamp: to,
          period,
          symbolId,
          count: Math.max(1, Math.floor(count)),
        },
      );
      const payload = expectCtraderPayload<{
        trendbar?: Array<{
          volume?: number;
          low?: number;
          deltaOpen?: number;
          deltaClose?: number;
          deltaHigh?: number;
          utcTimestampInMinutes?: number;
        }>;
      }>(response, CTRADER_PAYLOAD_TYPE.GET_TRENDBARS_RES);
      const bars = Array.isArray(payload.trendbar) ? payload.trendbar : [];
      return bars.map((bar) => {
        const low = bar.low ?? 0;
        return {
          timestamp: new Date((bar.utcTimestampInMinutes ?? 0) * 60_000),
          open: spotToPrice(low + (bar.deltaOpen ?? 0)),
          high: spotToPrice(low + (bar.deltaHigh ?? 0)),
          low: spotToPrice(low),
          close: spotToPrice(low + (bar.deltaClose ?? 0)),
          volume: String(bar.volume ?? 0),
        };
      });
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /**
   * Read-only cTrader historical ticks (2145/2146) for OFFLINE research.
   * Never exposed via IBrokerAdapter, API controllers, scheduled jobs or
   * any strategy execution path. Requires an authorized DEMO session.
   *
   * The existing client service enforces Spotware's 5/s historical rate cap.
   * A truncated page (hasMore=true) is REJECTED, not used to claim SL/TP
   * first-touch. Narrow the time window when provider pagination occurs.
   */
  async getHistoricalBrokerTicksForResearch(
    instrument: string,
    from: Date,
    to: Date,
  ): Promise<{ bidTicks: CtraderResearchTick[]; askTicks: CtraderResearchTick[] }> {
    if (this.mode !== BrokerMode.DEMO) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'Historical tick research is restricted to DEMO sessions.',
      );
    }
    const session = this.requireCurrentSession();
    if (session.env !== 'DEMO') {
      throw new BrokerAdapterError(
        BrokerErrorCode.ENVIRONMENT_MISMATCH,
        'Historical tick research refuses a LIVE broker session.',
      );
    }
    const start = from instanceof Date ? from.getTime() : NaN;
    const end = to instanceof Date ? to.getTime() : NaN;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'Historical tick research requires bounded valid dates.',
      );
    }
    try {
      validateCtraderResearchTickWindow(start, end);
      const symbolId = await this.resolveSymbolIdOrThrow(session, instrument);
      const accountId = parseCtraderId(session.accountId, 'ctidTraderAccountId');
      const result: { bidTicks: CtraderResearchTick[]; askTicks: CtraderResearchTick[] } = {
        bidTicks: [],
        askTicks: [],
      };
      for (const side of [
        { type: 1, key: 'bidTicks' as const },
        { type: 2, key: 'askTicks' as const },
      ]) {
        const response = await this.client.request('DEMO', CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ, {
          ctidTraderAccountId: accountId,
          symbolId,
          type: side.type,
          fromTimestamp: start,
          toTimestamp: end,
        });
        const payload = expectCtraderPayload<{
          ctidTraderAccountId?: number | string;
          tickData?: unknown;
          hasMore?: unknown;
        }>(response, CTRADER_PAYLOAD_TYPE.GET_TICKDATA_RES);
        if (
          payload.ctidTraderAccountId === undefined ||
          parseCtraderId(payload.ctidTraderAccountId, 'response.ctidTraderAccountId') !== accountId
        ) {
          throw new BrokerAdapterError(
            BrokerErrorCode.BROKER_SERVER_ERROR,
            'Historical tick response account did not match the authorized DEMO account.',
          );
        }
        result[side.key] = decodeCtraderHistoricalTickSide(payload, start, end);
      }
      return result;
    } catch (error) {
      throw this.mapError(error);
    }
  }

  // ─── Order management ─────────────────────────────────────────────────────

  // ─── Order capability contract (Round 6 §7) ──────────────────────────────

  /**
   * cTrader capability matrix (the DECLARED truth): all four normalized
   * kinds; LIMIT/STOP_LIMIT need limitPrice, STOP/STOP_LIMIT need stopPrice.
   * MARKET orders do NOT carry SL/TP on the wire — protection is attached
   * to the FILLED position (proto 2110 amend) — so
   * marketSlTpAttachedAtPlacement is FALSE and §8's protective loop covers
   * the deferred-attach shape.
   */
  getOrderCapabilities(): OrderCapabilityDeclaration {
    return {
      brokerId: this.brokerId,
      supportedOrderKinds: ['MARKET', 'LIMIT', 'STOP', 'STOP_LIMIT'],
      requirements: {
        MARKET: { limitPriceRequired: false, stopPriceRequired: false },
        LIMIT: { limitPriceRequired: true, stopPriceRequired: false },
        STOP: { limitPriceRequired: false, stopPriceRequired: true },
        STOP_LIMIT: { limitPriceRequired: true, stopPriceRequired: true },
      },
      marketSlTpAttachedAtPlacement: false,
    };
  }

  async placeOrder(
    order: BrokerOrderRequest,
    nativeIdentity?: NativeExposureIdentity,
  ): Promise<BrokerOrderResult> {
    const session = this.resolveSession(order.connectionReference);
    if (!session) throw this.notConnected();
    try {
      if (
        nativeIdentity &&
        (nativeIdentity.connectionId !== this.handoverConnectionId ||
          nativeIdentity.providerAccountId !== session.accountId ||
          nativeIdentity.accountMode !== session.env ||
          order.connectionReference !== nativeIdentity.providerAccountId)
      )
        throw new BrokerAdapterError(
          BrokerErrorCode.ENVIRONMENT_MISMATCH,
          'Managed native entry account identity mismatch',
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      // Order-direction invariant: a malformed runtime direction must NEVER
      // fall through the BUY/SELL protobuf ternary and become a SELL order.
      // This is a local, pre-send rejection (no provider request made).
      if (order.direction !== 'BUY' && order.direction !== 'SELL') {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          'cTrader order direction must be exactly BUY or SELL',
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      }
      // Fail-closed order-kind dispatch (Sprint 50 PR-3): never silently
      // downgrade a non-market kind. All four normalized kinds are supported
      // by the ProtoOANewOrderReq surface.
      const kind = order.orderKind ?? 'MARKET';
      if (kind !== 'MARKET' && kind !== 'LIMIT' && kind !== 'STOP' && kind !== 'STOP_LIMIT') {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_ORDER_TYPE,
          `Unsupported order kind: ${String(kind)}`,
        );
      }
      // Price validation BEFORE any request (fail-fast, MT-adapter style).
      if (
        (kind === 'LIMIT' || kind === 'STOP_LIMIT') &&
        !this.isPositiveDecimal(order.limitPrice)
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_PRICE,
          'LIMIT order requires a positive decimal limitPrice',
        );
      }
      if ((kind === 'STOP' || kind === 'STOP_LIMIT') && !this.isPositiveDecimal(order.stopPrice)) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_PRICE,
          'STOP order requires a positive decimal stopPrice',
        );
      }

      const symbolId = await this.resolveSymbolIdOrThrow(session, order.instrument);
      const symbol = await this.resolveSymbolDetails(session, symbolId);
      if (!symbol?.lotSize) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_INSTRUMENT,
          `Symbol "${order.instrument}" has no lot size — refusing to convert the volume.`,
        );
      }
      const volumeCents = unitsToVolumeCents(order.lotSize, symbol.lotSize);
      const idem = buildIdempotencyFields(order.idempotencyKey);
      // Client-order-id wiring (Sprint 50 PR-3): a caller-supplied stable
      // identifier takes the proto clientOrderId slot (FIX ClOrderID
      // semantics, ≤50 chars); otherwise the idempotencyKey occupies it —
      // label (≤100) + comment (≤512) always carry the idempotency key.
      const clientOrderId =
        order.clientOrderId !== undefined && order.clientOrderId !== ''
          ? order.clientOrderId.slice(0, 50)
          : idem.clientOrderId;
      const ctid = parseCtraderId(session.accountId, 'ctidTraderAccountId');
      const protoOrderType = this.mapOrderKindToProto(kind);

      // Time-in-force mapping: explicit contract value first; protocol-safe
      // defaults otherwise (MARKET → IOC, resting orders → GTC).
      const protoTif =
        order.timeInForce !== undefined
          ? contractTimeInForceToProto(order.timeInForce)
          : protoOrderType === CtraderOrderType.MARKET
            ? CtraderTimeInForce.IMMEDIATE_OR_CANCEL
            : CtraderTimeInForce.GOOD_TILL_CANCEL;

      // Spotware ProtoOANewOrderReq supports an atomic relativeStopLoss for
      // MARKET orders (1/100000 of quote-price units). Unlike an absolute
      // stopLoss, this is included in the ORIGINAL 2106 request, before any
      // position can exist. No broker order is submitted on malformed or
      // ambiguous dual-protection input.
      let marketRelativeStopLoss: number | null = null;
      let marketRelativeTakeProfit: number | null = null;
      let liveFullProtectionAtomic = false;
      let relativeRequestEvidence: RelativeRequestEvidence | null = null;
      if (order.relativeStopLoss !== undefined) {
        const raw = order.relativeStopLoss;
        if (
          kind !== 'MARKET' ||
          !/^[1-9]\d*$/.test(raw) ||
          !Number.isSafeInteger(Number(raw)) ||
          this.isNonZeroPrice(order.stopLoss) ||
          this.isNonZeroPrice(order.takeProfit)
        ) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_REQUEST,
            'MARKET relativeStopLoss must be a safe positive integer and exclusive of absolute SL/TP',
            undefined,
            false,
            ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          );
        }
        marketRelativeStopLoss = Number(raw);
      } else if (session.env === 'LIVE' && kind === 'MARKET') {
        // Production cTrader MARKET entries require BOTH SL and TP in the
        // ORIGINAL 2106 order. Waiting for a position and then sending 2110
        // left a real-money exposure interval with no broker stop. Use a
        // fresh, account+symbol scoped provider quote and the model's ABSOLUTE
        // stop/target to compute the provider's atomic RELATIVE distances.
        // fetchSpotQuote enforces broker timestamp freshness; no cache,
        // midpoint, hypothetical quote or guessed distance is permitted.
        const sl = ExactDecimal.tryParse(order.stopLoss);
        const tp = ExactDecimal.tryParse(order.takeProfit);
        if (!sl?.isPositive() || !tp?.isPositive()) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_REQUEST,
            'LIVE cTrader MARKET requires positive model SL and TP before broker dispatch',
            undefined,
            false,
            ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          );
        }
        const spot = await this.fetchSpotQuote(session, symbolId);
        const bid = ExactDecimal.tryParse(spotToPrice(spot.bid ?? 0));
        const ask = ExactDecimal.tryParse(spotToPrice(spot.ask ?? 0));
        if (!bid?.isPositive() || !ask?.isPositive() || ask.lt(bid)) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_PRICE,
            'LIVE broker bid/ask quote invalid; refusing unprotected MARKET order',
            undefined,
            false,
            ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          );
        }
        const reference = order.direction === 'BUY' ? ask : bid;
        if (
          order.direction === 'BUY'
            ? !sl.lt(reference) || !tp.gt(reference)
            : !sl.gt(reference) || !tp.lt(reference)
        ) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_PRICE,
            'LIVE broker quote has crossed model SL or TP; refusing MARKET order',
            undefined,
            false,
            ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          );
        }
        const stopPoints = reference.sub(sl).abs().mulByPowerOfTen(5).toString();
        const targetPoints = tp.sub(reference).abs().mulByPowerOfTen(5).toString();
        // Open API requires int64 point distances; JS transports safely encode
        // only positive safe integers. Never round up the model's risk or
        // fabricate a missing stop. The risk gate already checked lot size,
        // stop-cost envelope, spread and margin.
        if (
          ![stopPoints, targetPoints].every(
            (n) => /^[1-9]\d*$/.test(n) && Number.isSafeInteger(Number(n)),
          )
        ) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_REQUEST,
            'LIVE relative SL/TP cannot be represented exactly in broker points',
            undefined,
            false,
            ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          );
        }
        marketRelativeStopLoss = Number(stopPoints);
        marketRelativeTakeProfit = Number(targetPoints);
        liveFullProtectionAtomic = true;
        if (Number.isSafeInteger(spot.timestamp) && Number.isInteger(symbol.digits)) {
          relativeRequestEvidence = {
            accountId: session.accountId,
            symbolId: String(symbolId),
            symbolDigits: symbol.digits!,
            instrument: order.instrument,
            direction: order.direction,
            lotSize: order.lotSize,
            quote: reference.toString(),
            quoteObservedAt: new Date(spot.timestamp!).toISOString(),
            requestObservedAt: new Date().toISOString(),
            modelStopLoss: order.stopLoss,
            modelTakeProfit: order.takeProfit,
            relativeStopPoints: stopPoints,
            relativeTargetPoints: targetPoints,
            volumeCents,
            symbolLotSizeCents: symbol.lotSize,
            clientOrderId,
          };
        }
      }
      const payload: Record<string, unknown> = {
        ctidTraderAccountId: ctid,
        symbolId,
        orderType: protoOrderType,
        tradeSide: order.direction === 'BUY' ? CtraderTradeSide.BUY : CtraderTradeSide.SELL,
        volume: volumeCents,
        timeInForce: protoTif,
        clientOrderId,
        label: idem.label,
        comment: idem.comment,
      };
      if (marketRelativeStopLoss !== null) {
        payload.relativeStopLoss = marketRelativeStopLoss;
      }
      if (marketRelativeTakeProfit !== null) {
        payload.relativeTakeProfit = marketRelativeTakeProfit;
      }
      // DAY time-in-force → GOOD_TILL_DATE needs an expiration timestamp:
      // the end of the current UTC trading day (proto field 6, Unix ms).
      if (protoTif === CtraderTimeInForce.GOOD_TILL_DATE) {
        payload.expirationTimestamp = this.nextUtcMidnightMs();
      }
      // Absolute limit/stop prices (protocol doubles) for pending orders.
      if (
        protoOrderType === CtraderOrderType.LIMIT ||
        protoOrderType === CtraderOrderType.STOP_LIMIT
      ) {
        payload.limitPrice = decimalStringToWirePrice(order.limitPrice ?? '', 'limitPrice');
      }
      if (
        protoOrderType === CtraderOrderType.STOP ||
        protoOrderType === CtraderOrderType.STOP_LIMIT
      ) {
        payload.stopPrice = decimalStringToWirePrice(order.stopPrice ?? '', 'stopPrice');
      }
      // Absolute SL/TP are NOT supported for MARKET orders on the wire (proto
      // comment) — they are attached to the filled position below instead.
      if (protoOrderType !== CtraderOrderType.MARKET) {
        this.applyProtectionPrices(payload, order.stopLoss, order.takeProfit, symbol.digits ?? 5);
      }

      if (
        nativeIdentity &&
        (this.requireCurrentSession() !== session ||
          this.resolveSession(order.connectionReference) !== session)
      )
        throw new BrokerAdapterError(
          BrokerErrorCode.ENVIRONMENT_MISMATCH,
          'Managed native entry session changed',
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      if (relativeRequestEvidence)
        relativeRequestEvidence.requestObservedAt = new Date().toISOString();
      const response = await this.client.request(
        session.env,
        CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ,
        payload,
      );

      // ProtoOAOrderErrorEvent (2132) — a typed rejection of OUR request.
      if (response.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT) {
        const errorPayload = (response.payload ?? {}) as {
          errorCode?: string;
          description?: string;
        };
        throw mapCtraderError(errorPayload.errorCode, errorPayload.description);
      }
      if (response.payloadType !== CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT) {
        throw mapCtraderError(
          undefined,
          `Unexpected order response payloadType ${response.payloadType}`,
        );
      }

      let result = this.mapExecutionEventToOrderResult(response, symbol.lotSize);
      if (relativeRequestEvidence) {
        // Capture the actual request immediately before handing it to the
        // client, and require the original correlated full execution echo.
        // Failure to observe evidence never changes an already executed fill.
        try {
          const receipt = captureRelativeProtectionReceipt(
            relativeRequestEvidence,
            expectCtraderPayload<CtraderExecutionEventPayload>(
              response,
              CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
            ),
          );
          if (receipt) result.liveRelativeProtectionReceipt = receipt;
        } catch {
          // No receipt; the existing conservative protection gate remains.
        }
      }
      // cTrader can acknowledge a MARKET order as ORDER_ACCEPTED before the
      // fill event is visible to the request/response path. Do a short,
      // read-only reconciliation by our exact idempotency label/comment so a
      // fill that already exists becomes OPEN immediately. If the provider
      // has not exposed the position yet (or the read fails), retain PENDING
      // and let the normal reconciliation loop converge it later. Never
      // resubmit and never invent a fill.
      if (protoOrderType === CtraderOrderType.MARKET && result.status === 'PENDING') {
        const reconciledFill = await this.reconcileAcceptedMarketFill(
          session,
          idem.label,
          idem.comment,
          symbol.lotSize,
        );
        if (reconciledFill) {
          // The execution ACK may contain an order ID even when its position
          // fill is only confirmed later through ReconcileRes. Preserve that
          // *native order* ID rather than discarding it when replacing the
          // PENDING order result with the independently observed position.
          // Reconciled position IDs must never stand in for an order ID.
          result = {
            ...reconciledFill,
            brokerNativeOrderId:
              result.brokerNativeOrderId ??
              (result.externalOrderId && /^[1-9]\d*$/.test(result.externalOrderId)
                ? result.externalOrderId
                : undefined),
          };
        }
      }

      // MARKET + SL/TP: attach the protection to the FILLED position (2110).
      if (
        protoOrderType === CtraderOrderType.MARKET &&
        result.status === 'FILLED' &&
        result.externalOrderId &&
        this.hasProtection(order) &&
        !liveFullProtectionAtomic
      ) {
        // LIVE full protection was included atomically in 2106. Never
        // overwrite its fill-relative stops with stale absolute pre-fill
        // prices, which could silently widen live risk after slippage.
        await this.amendPositionProtection(
          session,
          result.externalOrderId,
          order,
          symbol.digits ?? 5,
        );
      }
      return result;
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async modifyOrder(
    externalOrderId: string,
    modifications: BrokerOrderModification,
    nativeBefore?: NativeProtectionPosition,
  ): Promise<BrokerOrderResult> {
    const session = this.requireCurrentSession();
    try {
      if (
        nativeBefore &&
        (nativeBefore.connectionId !== this.handoverConnectionId ||
          nativeBefore.providerAccountId !== session.accountId ||
          nativeBefore.accountMode !== session.env ||
          nativeBefore.positionId !== externalOrderId ||
          !(nativeBefore.observedAt instanceof Date) ||
          !Number.isFinite(nativeBefore.observedAt.getTime()) ||
          nativeBefore.observedAt.getTime() > Date.now() ||
          Date.now() - nativeBefore.observedAt.getTime() > 15_000 ||
          nativeBefore.trailingStop ||
          nativeBefore.guaranteedStop ||
          !modifications.newStopLoss ||
          !modifications.newTakeProfit ||
          modifications.newTrailingStop !== undefined)
      )
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          'Native protection repair scope mismatch',
        );
      const ctid = parseCtraderId(session.accountId, 'ctidTraderAccountId');
      const { positions, orders } = await this.fetchReconcile(session);

      const asPosition = positions.find((p) => String(p.positionId) === externalOrderId);
      const asOrder = orders.find((o) => String(o.orderId) === externalOrderId);
      if (!asPosition && !asOrder) {
        throw new BrokerAdapterError(
          BrokerErrorCode.POSITION_NOT_FOUND,
          `No open position or working order "${externalOrderId}" on the cTrader account.`,
        );
      }
      const protectionSymbol = await this.resolveSymbolDetails(
        session,
        (asPosition ?? asOrder!).tradeData.symbolId,
      );
      const protectionDigits = protectionSymbol?.digits ?? 5;

      if (nativeBefore) {
        // Validate compare-before-send against the *same* raw position read
        // used for this mutation. A disappearance, position replacement,
        // manual tighter stop, symbol/volume change, or switched account
        // must never be interpreted as permission to amend a working order.
        const t = asPosition?.tradeData;
        const eq = (a: string, b: string) =>
          ExactDecimal.tryParse(a)?.eq(ExactDecimal.parse(b)) === true;
        const stop =
          asPosition?.stopLoss === undefined ? '0' : wirePriceToDecimalString(asPosition.stopLoss);
        const target =
          asPosition?.takeProfit === undefined
            ? '0'
            : wirePriceToDecimalString(asPosition.takeProfit);
        const desiredStop = ExactDecimal.tryParse(modifications.newStopLoss!);
        const desiredTarget = ExactDecimal.tryParse(modifications.newTakeProfit!);
        const currentStop = ExactDecimal.tryParse(stop);
        if (
          !asPosition ||
          asPosition.positionStatus !== CtraderPositionStatus.POSITION_STATUS_OPEN ||
          !t ||
          String(t.symbolId) !== nativeBefore.nativeSymbolId ||
          String(t.volume) !== nativeBefore.nativeVolume ||
          this.symbolName(session, t.symbolId) !== nativeBefore.instrument ||
          (t.tradeSide === CtraderTradeSide.BUY
            ? 'BUY'
            : t.tradeSide === CtraderTradeSide.SELL
              ? 'SELL'
              : null) !== nativeBefore.direction ||
          !eq(wirePriceToDecimalString(asPosition.price), nativeBefore.openPrice) ||
          !eq(stop, nativeBefore.stopLoss) ||
          !eq(target, nativeBefore.takeProfit) ||
          (asPosition.trailingStopLoss ?? false) ||
          (asPosition.guaranteedStopLoss ?? false) ||
          !protectionSymbol ||
          !Number.isInteger(protectionSymbol.digits) ||
          !desiredStop?.isPositive() ||
          !desiredTarget?.isPositive() ||
          !desiredStop.eq(
            ExactDecimal.parse(
              wirePriceToDecimalString(
                this.protectionPriceForSymbol(
                  modifications.newStopLoss!,
                  'stopLoss',
                  protectionDigits,
                ),
              ),
            ),
          ) ||
          !desiredTarget.eq(
            ExactDecimal.parse(
              wirePriceToDecimalString(
                this.protectionPriceForSymbol(
                  modifications.newTakeProfit!,
                  'takeProfit',
                  protectionDigits,
                ),
              ),
            ),
          ) ||
          !currentStop ||
          (currentStop.isPositive() &&
            (nativeBefore.direction === 'BUY'
              ? desiredStop.lt(currentStop)
              : desiredStop.gt(currentStop))) ||
          Date.now() - nativeBefore.observedAt.getTime() > 15_000 ||
          this.requireCurrentSession() !== session
        )
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_REQUEST,
            'Native protection repair position changed',
          );
      }

      let response: CtraderMessageEnvelope;
      if (asPosition) {
        // Amend position SL/TP (2110) — absolute prices.
        response = await this.client.request(
          session.env,
          CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ,
          this.buildPositionProtectionPayload(
            ctid,
            parseCtraderId(asPosition.positionId, 'positionId'),
            modifications,
            protectionDigits,
          ),
        );
      } else {
        // Amend working order (2109). cTrader treats omitted execution fields
        // on some pending-order amendments as zero/default values, so preserve
        // the existing volume + trigger price while changing protection only.
        const workingOrder = asOrder!;
        const orderKind = this.mapProtoOrderKind(workingOrder.orderType);
        if (!orderKind) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_ORDER_TYPE,
            `Provider order "${externalOrderId}" is not a modifiable pending order.`,
          );
        }
        const payload: Record<string, unknown> = {
          ctidTraderAccountId: ctid,
          orderId: parseCtraderId(workingOrder.orderId, 'orderId'),
          volume: workingOrder.tradeData.volume,
        };
        if (orderKind === 'LIMIT' || orderKind === 'STOP_LIMIT') {
          if (workingOrder.limitPrice === undefined) {
            throw new BrokerAdapterError(
              BrokerErrorCode.INVALID_PRICE,
              `Working ${orderKind} order "${externalOrderId}" has no limitPrice to preserve.`,
            );
          }
          payload.limitPrice = workingOrder.limitPrice;
        }
        if (orderKind === 'STOP' || orderKind === 'STOP_LIMIT') {
          if (workingOrder.stopPrice === undefined) {
            throw new BrokerAdapterError(
              BrokerErrorCode.INVALID_PRICE,
              `Working ${orderKind} order "${externalOrderId}" has no stopPrice to preserve.`,
            );
          }
          payload.stopPrice = workingOrder.stopPrice;
        }
        if (workingOrder.expirationTimestamp !== undefined) {
          payload.expirationTimestamp = workingOrder.expirationTimestamp;
        }
        if (workingOrder.stopLoss !== undefined) payload.stopLoss = workingOrder.stopLoss;
        if (workingOrder.takeProfit !== undefined) payload.takeProfit = workingOrder.takeProfit;
        this.applyProtectionPrices(
          payload,
          modifications.newStopLoss ?? '',
          modifications.newTakeProfit ?? '',
          protectionDigits,
        );
        if (modifications.newTrailingStop !== undefined && modifications.newTrailingStop !== '0') {
          payload.trailingStopLoss = true;
        }
        response = await this.client.request(
          session.env,
          CTRADER_PAYLOAD_TYPE.AMEND_ORDER_REQ,
          payload,
        );
      }

      if (response.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT) {
        const errorPayload = (response.payload ?? {}) as {
          errorCode?: string;
          description?: string;
        };
        throw mapCtraderError(errorPayload.errorCode, errorPayload.description);
      }
      const event = expectCtraderPayload<CtraderExecutionEventPayload>(
        response,
        CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
      );
      if (event.executionType === CtraderExecutionType.ORDER_REJECTED) {
        return {
          success: false,
          externalOrderId,
          status: 'REJECTED',
          brokerMessage: event.errorCode ?? 'Amendment rejected',
        };
      }
      return {
        success: true,
        externalOrderId,
        status: 'FILLED',
        brokerMessage: `Amended (executionType ${event.executionType})`,
        rawResponse: response.payload,
      };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async closeOrder(
    externalOrderId: string,
    lotSize?: string,
    nativeIdentity?: NativeFullCloseIdentity,
  ): Promise<BrokerOrderResult> {
    const session = this.requireCurrentSession();
    try {
      if (
        nativeIdentity &&
        (nativeIdentity.connectionId !== this.handoverConnectionId ||
          nativeIdentity.providerAccountId !== session.accountId ||
          nativeIdentity.accountMode !== session.env ||
          nativeIdentity.positionId !== externalOrderId ||
          !lotSize ||
          !ExactDecimal.tryParse(lotSize)?.eq(ExactDecimal.parse(nativeIdentity.lotSize)))
      )
        throw new BrokerAdapterError(
          BrokerErrorCode.ENVIRONMENT_MISMATCH,
          'Managed native close account identity mismatch',
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      const positions = await this.fetchReconcilePositions(session);
      const position = positions.find((p) => String(p.positionId) === externalOrderId);
      if (!position) {
        throw new BrokerAdapterError(
          BrokerErrorCode.POSITION_NOT_FOUND,
          `"${externalOrderId}" is not an open position on the cTrader account.`,
        );
      }
      const symbol = await this.resolveSymbolDetails(session, position.tradeData.symbolId);
      if (!symbol?.lotSize) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_INSTRUMENT,
          'Symbol lot size unavailable — cannot convert the close volume.',
        );
      }
      let volumeCents: number;
      if (lotSize !== undefined && lotSize !== '') {
        volumeCents = unitsToVolumeCents(lotSize, symbol.lotSize);
        if (volumeCents > position.tradeData.volume) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_LOT_SIZE,
            `Close volume ${lotSize} exceeds the open position volume.`,
          );
        }
      } else {
        volumeCents = position.tradeData.volume;
      }
      if (nativeIdentity) {
        await this.fetchSymbolsList(session);
        const observedDirection =
          position.tradeData.tradeSide === CtraderTradeSide.BUY
            ? 'BUY'
            : position.tradeData.tradeSide === CtraderTradeSide.SELL
              ? 'SELL'
              : null;
        const observedInstrument = session.symbols.idToName.get(position.tradeData.symbolId);
        if (
          !observedInstrument ||
          normalizeInstrumentName(observedInstrument) !==
            normalizeInstrumentName(nativeIdentity.instrument) ||
          observedDirection !== nativeIdentity.direction ||
          volumeCents !== position.tradeData.volume ||
          !ExactDecimal.parse(volumeCentsToLotString(volumeCents, symbol.lotSize)).eq(
            ExactDecimal.parse(nativeIdentity.lotSize),
          ) ||
          this.requireCurrentSession() !== session
        )
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_REQUEST,
            'Managed native full-close position changed',
            undefined,
            false,
            ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          );
      }
      return await this.closePositionVolume(session, position, volumeCents, symbol.lotSize);
    } catch (err) {
      throw this.mapError(err);
    }
  }

  // ─── ADDITIVE CONCRETE SURFACE — NOT part of IBrokerAdapter ───────────────

  /**
   * Cancels a WORKING order through ProtoOACancelOrderReq (2108).
   *
   * ADDITIVE CONCRETE METHOD (Sprint 50/51 contract decision): cancelOrder is
   * deliberately NOT declared on the shared IBrokerAdapter interface. The
   * provider-verification harness narrows with `'cancelOrder' in adapter` to
   * exercise it on adapters that implement it. Do NOT widen the shared
   * interface for this method; do NOT remove it from this adapter.
   */
  async cancelOrder(externalOrderId: string): Promise<BrokerOrderResult> {
    const session = this.requireCurrentSession();
    try {
      const { orders } = await this.fetchReconcile(session);
      const order = orders.find((o) => String(o.orderId) === externalOrderId);
      if (!order) {
        throw new BrokerAdapterError(
          BrokerErrorCode.POSITION_NOT_FOUND,
          `"${externalOrderId}" is not a working order on the cTrader account.`,
        );
      }
      const response = await this.client.request(
        session.env,
        CTRADER_PAYLOAD_TYPE.CANCEL_ORDER_REQ,
        {
          ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
          orderId: parseCtraderId(order.orderId, 'orderId'),
        },
      );
      if (response.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT) {
        const errorPayload = (response.payload ?? {}) as {
          errorCode?: string;
          description?: string;
        };
        throw mapCtraderError(errorPayload.errorCode, errorPayload.description);
      }
      const event = expectCtraderPayload<CtraderExecutionEventPayload>(
        response,
        CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
      );
      if (event.executionType === CtraderExecutionType.ORDER_CANCEL_REJECTED) {
        return {
          success: false,
          externalOrderId,
          status: 'REJECTED',
          brokerMessage: event.errorCode ?? 'Cancellation rejected',
        };
      }
      return {
        success: true,
        externalOrderId,
        status: 'FILLED',
        brokerMessage: `Cancelled (executionType ${event.executionType})`,
        rawResponse: response.payload,
      };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  async closeAllOrders(): Promise<BrokerCloseAllResult> {
    const session = this.requireCurrentSession();
    let closedCount = 0;
    let failedCount = 0;
    const errors: string[] = [];
    try {
      const positions = await this.fetchReconcilePositions(session);
      // Sequential closes respect the 50 req/s connection budget.
      for (const position of positions) {
        try {
          const symbol = await this.resolveSymbolDetails(session, position.tradeData.symbolId);
          if (!symbol?.lotSize) {
            throw new BrokerAdapterError(
              BrokerErrorCode.INVALID_INSTRUMENT,
              'Symbol lot size unavailable — cannot convert the close volume.',
            );
          }
          const result = await this.closePositionVolume(
            session,
            position,
            position.tradeData.volume,
            symbol.lotSize,
          );
          if (result.success && result.status === 'FILLED') closedCount++;
          else {
            failedCount++;
            errors.push(`${position.positionId}: ${result.brokerMessage ?? 'failed'}`);
          }
        } catch (err) {
          failedCount++;
          const mapped = this.mapError(err);
          errors.push(`${position.positionId}: ${mapped.message}`);
        }
      }
    } catch (err) {
      const mapped = this.mapError(err);
      errors.push(mapped.message);
    }
    return { closedCount, failedCount, errors };
  }

  // ─── Trade history ────────────────────────────────────────────────────────

  async getClosedTrades(from: Date, to: Date): Promise<BrokerClosedTrade[]> {
    const session = this.requireCurrentSession();
    try {
      await this.fetchSymbolsList(session);
      const ctid = parseCtraderId(session.accountId, 'ctidTraderAccountId');
      const trades: BrokerClosedTrade[] = [];
      let pageFrom = from.getTime();
      const toMs = to.getTime();

      for (let page = 0; page < MAX_DEAL_LIST_PAGES; page++) {
        const response = await this.client.request(
          session.env,
          CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ,
          {
            ctidTraderAccountId: ctid,
            fromTimestamp: pageFrom,
            toTimestamp: toMs,
            maxRows: DEAL_LIST_MAX_ROWS,
          },
        );
        const payload = expectCtraderPayload<{
          deal?: CtraderDeal[];
          hasMore?: boolean;
        }>(response, CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES);
        const deals = Array.isArray(payload.deal) ? payload.deal : [];
        const closingDeals = deals.filter((deal) => deal?.closePositionDetail !== undefined);

        for (const deal of closingDeals) {
          trades.push(await this.mapClosedDeal(session, deal));
        }

        if (payload.hasMore !== true || deals.length === 0) {
          break;
        }
        // Advance past the last returned deal (ascending-order assumption;
        // chunk semantics are not officially documented — hard page cap above).
        const lastTimestamp = deals[deals.length - 1].executionTimestamp;
        pageFrom = lastTimestamp + 1;
      }
      return trades;
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /** Strict single-page DEMO history, never lossy pagination. */
  private async readCompleteDemoDealPage(from: Date, to: Date): Promise<CtraderDeal[]> {
    return this.readCompleteDealPage(from, to, BrokerMode.DEMO);
  }

  private async readCompleteDealPage(
    from: Date,
    to: Date,
    mode: BrokerMode,
    pinnedSession?: AdapterSession,
  ): Promise<CtraderDeal[]> {
    const session = pinnedSession ?? this.requireCurrentSession();
    const start = from.getTime();
    const end = to.getTime();
    if (
      this.mode !== mode ||
      session.env !== mode ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start <= 0 ||
      end <= start ||
      end - start > 7 * 86_400_000
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'Strict history requires a bounded authenticated matching-mode interval.',
      );
    }
    try {
      await this.fetchSymbolsList(session);
      const response = await this.client.request(session.env, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, {
        ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
        fromTimestamp: start,
        toTimestamp: end,
        maxRows: DEAL_LIST_MAX_ROWS,
      });
      const payload = expectCtraderPayload<{
        ctidTraderAccountId?: number;
        deal?: CtraderDeal[];
        hasMore?: boolean;
      }>(response, CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES);
      if (
        payload.ctidTraderAccountId !== parseCtraderId(session.accountId, 'ctidTraderAccountId') ||
        payload.hasMore !== false ||
        !Array.isArray(payload.deal) ||
        payload.deal.length >= DEAL_LIST_MAX_ROWS ||
        payload.deal.some(
          (deal) =>
            !deal ||
            !Number.isSafeInteger(deal.dealId) ||
            deal.dealId <= 0 ||
            !Number.isSafeInteger(deal.positionId) ||
            deal.positionId <= 0 ||
            !Number.isSafeInteger(deal.executionTimestamp) ||
            deal.executionTimestamp < start ||
            deal.executionTimestamp > end,
        ) ||
        new Set(payload.deal.map((deal) => deal.dealId)).size !== payload.deal.length
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'Complete unique cTrader history page not proven.',
        );
      }
      return payload.deal;
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * Recover a legacy order-or-position reference from a complete native
   * opening-deal page. The ID relation must be unique BEFORE any economic
   * filtering. Partial, duplicate, foreign and mismatched fills fail closed.
   */
  async getDemoOpeningPositionRef(input: {
    reference: string;
    instrument: string;
    direction: 'BUY' | 'SELL';
    lotSize: string;
    fillPrice: string;
    openedAt: Date;
  }): Promise<string | null> {
    if (
      !/^[1-9]\d*$/.test(input.reference) ||
      !input.instrument ||
      !['BUY', 'SELL'].includes(input.direction) ||
      !ExactDecimal.tryParse(input.lotSize)?.isPositive() ||
      !ExactDecimal.tryParse(input.fillPrice)?.isPositive() ||
      !Number.isFinite(input.openedAt.getTime())
    )
      return null;
    const opened = input.openedAt.getTime();
    const page = await this.readCompleteDemoDealPage(
      new Date(opened - 60_000),
      new Date(opened + 60_000),
    );
    const matching = page.filter(
      (d) =>
        d.closePositionDetail == null &&
        (String(d.orderId) === input.reference || String(d.positionId) === input.reference),
    );
    if (matching.length !== 1) return null;
    const entry = matching[0];
    if (
      entry.dealStatus !== CtraderDealStatus.FILLED ||
      !Number.isSafeInteger(entry.orderId) ||
      entry.orderId <= 0 ||
      !Number.isSafeInteger(entry.filledVolume) ||
      entry.filledVolume <= 0 ||
      entry.volume !== entry.filledVolume ||
      !Number.isFinite(entry.executionPrice) ||
      Number(entry.executionPrice) <= 0 ||
      entry.tradeSide !== (input.direction === 'BUY' ? CtraderTradeSide.BUY : CtraderTradeSide.SELL)
    )
      return null;
    // Reject multi-entry/partial-open positions even if one native ID matched.
    if (
      page.filter((d) => d.positionId === entry.positionId && d.closePositionDetail == null)
        .length !== 1
    )
      return null;
    const session = this.requireCurrentSession();
    const symbol = await this.resolveSymbolDetails(session, entry.symbolId);
    if (!symbol?.lotSize || symbol.lotSize <= 0) return null;
    const normalized = (name: string) => name.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (
      normalized(this.symbolName(session, entry.symbolId)) !== normalized(input.instrument) ||
      !ExactDecimal.parse(volumeCentsToLotString(entry.filledVolume, symbol.lotSize)).eq(
        ExactDecimal.parse(input.lotSize),
      ) ||
      !ExactDecimal.parse(wirePriceToDecimalString(entry.executionPrice)).eq(
        ExactDecimal.parse(input.fillPrice),
      )
    )
      return null;
    return String(entry.positionId);
  }

  /**
   * Strictly position-scoped native identity proof for a legacy
   * NULL-position reference: the retained reference is only a CANDIDATE,
   * never proven identity, and is validated from the position's OWN
   * authenticated complete pages (`DealListByPositionId` /
   * `OrderListByPositionId`) under the same complete-page discipline as the
   * planner's scoped history read (account-bound pages, complete page,
   * unique ids, every deal order-linked on the scoped order page).
   *
   * Proof requirements — exactly one FILLED single-full-open entry deal
   * (`volume === filledVolume`, positive execution price, side matching the
   * local direction, execution within ±60 s of the local opening time) plus
   * exactly one closing deal, correct account ownership (page
   * `ctidTraderAccountId` binding), exact instrument (authenticated symbol
   * list), exact volume (authenticated symbol lot size) and exact entry
   * price. BOTH native ids (position id and native opening order id) are
   * returned only when all of that is proven from the scoped pages.
   *
   * No `DealListByTime` request is ever issued on this path. Empty,
   * partial, foreign, unlinked, truncated or mismatched pages — and a
   * candidate that is not a position on the account — return `null`
   * (candidate unproven, never an error, never a widening of scope); the
   * caller's other proof paths stay untouched and fail closed on their
   * own. A non-DEMO session refuses with INVALID_REQUEST.
   */
  async proveDemoPositionScopedIdentity(input: {
    reference: string;
    instrument: string;
    direction: 'BUY' | 'SELL';
    lotSize: string;
    fillPrice: string;
    openedAt: Date;
  }): Promise<{ positionId: number; openingOrderId: number } | null> {
    if (this.mode !== BrokerMode.DEMO) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'Position-scoped identity proof requires a DEMO session.',
      );
    }
    const session = this.requireCurrentSession();
    if (session.env !== 'DEMO') {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'Position-scoped identity proof requires a DEMO session.',
      );
    }
    if (
      !/^[1-9]\d*$/.test(input.reference) ||
      !input.instrument ||
      !['BUY', 'SELL'].includes(input.direction) ||
      !ExactDecimal.tryParse(input.lotSize)?.isPositive() ||
      !ExactDecimal.tryParse(input.fillPrice)?.isPositive() ||
      !Number.isFinite(input.openedAt.getTime())
    )
      return null;
    const num = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN;
    const opened = input.openedAt.getTime();
    const candidate = parseCtraderId(input.reference, 'positionId');
    try {
      await this.fetchSymbolsList(session);
      // The position's OWN authenticated pages only — never a broad
      // time-scoped deal list. readDemoPositionHistory enforces the
      // complete-page discipline (account-bound, hasMore=false, unique ids,
      // every row on the candidate position, deal→order linkage) and throws
      // POSITION_HISTORY_* on any violation; that means the candidate is
      // unproven, never an error.
      const history = await readDemoPositionHistory(
        (env, payloadType, payload) => this.client.request(env, payloadType, payload),
        {
          accountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
          positionId: candidate,
          fromTimestamp: opened - 60_000,
          toTimestamp: Date.now(),
        },
      );
      const entries = history.deals.filter((deal) => deal.closePositionDetail == null);
      const closes = history.deals.filter((deal) => deal.closePositionDetail != null);
      if (entries.length !== 1 || closes.length !== 1) return null;
      const entry = entries[0];
      const orderId = num(entry.orderId);
      const filledVolume = num(entry.filledVolume);
      const volume = num(entry.volume);
      const executionPrice = num(entry.executionPrice);
      const executionTimestamp = num(entry.executionTimestamp);
      const tradeSide = num(entry.tradeSide);
      const symbolId = num(entry.symbolId);
      if (
        num(entry.dealStatus) !== CtraderDealStatus.FILLED ||
        !Number.isSafeInteger(orderId) ||
        orderId <= 0 ||
        !Number.isSafeInteger(filledVolume) ||
        filledVolume <= 0 ||
        volume !== filledVolume ||
        !Number.isFinite(executionPrice) ||
        executionPrice <= 0 ||
        !Number.isSafeInteger(executionTimestamp) ||
        Math.abs(executionTimestamp - opened) > 60_000 ||
        tradeSide !== (input.direction === 'BUY' ? CtraderTradeSide.BUY : CtraderTradeSide.SELL) ||
        !Number.isSafeInteger(symbolId) ||
        symbolId <= 0
      )
        return null;
      const symbol = await this.resolveSymbolDetails(session, symbolId);
      if (!symbol?.lotSize || symbol.lotSize <= 0) return null;
      const normalized = (name: string) => name.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (
        normalized(this.symbolName(session, symbolId)) !== normalized(input.instrument) ||
        !ExactDecimal.parse(volumeCentsToLotString(filledVolume, symbol.lotSize)).eq(
          ExactDecimal.parse(input.lotSize),
        ) ||
        !ExactDecimal.parse(wirePriceToDecimalString(executionPrice)).eq(
          ExactDecimal.parse(input.fillPrice),
        )
      )
        return null;
      return { positionId: candidate, openingOrderId: orderId };
    } catch {
      // Unproven, never an error: empty/partial/foreign/unlinked/truncated
      // scoped pages (POSITION_HISTORY_*), a candidate that is not a
      // position on the account, or a failed scoped read all leave the
      // candidate unproven so the caller's other proof paths fail closed on
      // their own. No exception here can widen the evidence scope.
      return null;
    }
  }

  async getCompleteClosedTrades(from: Date, to: Date): Promise<BrokerClosedTrade[]> {
    const session = this.requireCurrentSession();
    try {
      const deals = await this.readCompleteDemoDealPage(from, to);
      const closed: BrokerClosedTrade[] = [];
      for (const deal of deals) {
        if (deal.closePositionDetail == null) continue;
        const close = deal.closePositionDetail;
        if (
          deal.dealStatus !== CtraderDealStatus.FILLED ||
          !Number.isSafeInteger(deal.orderId) ||
          deal.orderId <= 0 ||
          ![CtraderTradeSide.BUY, CtraderTradeSide.SELL].some((side) => side === deal.tradeSide) ||
          !Number.isFinite(deal.executionPrice) ||
          Number(deal.executionPrice) <= 0 ||
          !Number.isFinite(close.entryPrice) ||
          close.entryPrice <= 0 ||
          !Number.isSafeInteger(close.closedVolume) ||
          Number(close.closedVolume) <= 0 ||
          ![close.grossProfit, close.commission, close.swap].every(Number.isSafeInteger) ||
          !Number.isInteger(close.moneyDigits) ||
          Number(close.moneyDigits) < 0 ||
          Number(close.moneyDigits) > 8
        ) {
          throw new BrokerAdapterError(
            BrokerErrorCode.BROKER_SERVER_ERROR,
            'Complete native closing deal economics not proven.',
          );
        }

        const symbol = await this.resolveSymbolDetails(session, deal.symbolId);
        if (!symbol?.lotSize || symbol.lotSize <= 0) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_INSTRUMENT,
            'Closed-deal lot conversion unavailable.',
          );
        }
        closed.push(await this.mapClosedDeal(session, deal));
      }
      return closed;
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /** Exact account-scoped native history. This is a READ, not a close order. */
  async getVerifiedLiveTerminalClose(
    input: LiveTerminalCloseFingerprint,
  ): Promise<VerifiedLiveTerminalClose | null> {
    const session = this.requireCurrentSession();
    if (
      this.mode !== BrokerMode.LIVE ||
      session.env !== 'LIVE' ||
      session.accountId !== input.accountId ||
      !/^[1-9]\d*$/.test(input.positionId) ||
      !Number.isFinite(input.openedAt.getTime())
    )
      return null;
    const observedAt = new Date();
    const from = new Date(input.openedAt.getTime() - 60_000);
    // Longer or truncated histories remain unresolved rather than guessed.
    if (
      observedAt.getTime() <= from.getTime() ||
      observedAt.getTime() - from.getTime() > 7 * 86_400_000
    )
      return null;
    const trader = await this.fetchTrader(session);
    if (
      String(trader.ctidTraderAccountId) !== input.accountId ||
      (await this.resolveCurrency(session, trader)) !== input.currency
    )
      return null;
    const deals = await this.readCompleteDealPage(from, observedAt, BrokerMode.LIVE, session);
    const opening = deals.find(
      (d) => String(d.positionId) === input.positionId && d.closePositionDetail == null,
    );
    if (!opening) return null;
    const symbol = await this.resolveSymbolDetails(session, opening.symbolId);
    if (!symbol?.lotSize) return null;
    const proof = proveSingleLiveTerminalDeal(
      input,
      deals,
      {
        id: opening.symbolId,
        name: this.symbolName(session, opening.symbolId),
        lotSize: symbol.lotSize,
      },
      observedAt,
    );
    if (!proof) return null;
    const terminal = await this.mapClosedDeal(session, proof.closing);
    // Raw reconcile rather than filtered listOrders(): no malformed or
    // unrecognized working order can silently disappear from this proof.
    const snapshot = await this.fetchReconcile(session);
    if (
      this.mode !== BrokerMode.LIVE ||
      this.resolveSession(input.accountId) !== session ||
      snapshot.positions.some((p) => String(p.positionId) === input.positionId) ||
      snapshot.orders.length !== 0
    )
      return null;
    return {
      ...terminal,
      openedAt: new Date(proof.opening.executionTimestamp),
      nativeProof: {
        accountId: input.accountId,
        currency: input.currency,
        openingOrderId: String(proof.opening.orderId),
        openingDealId: String(proof.opening.dealId),
        verifiedAt: new Date(),
      },
    };
  }

  // ─── z.ai P1: independent cTrader DEMO partial-exit provider read ────────

  /**
   * READ-ONLY concrete adapter seam (NOT part of IBrokerAdapter). An isolated
   * service can use it after authenticating the exact broker connection.
   * This does not dispatch, reserve or confirm a partial close.
   *
   * DealList is capped at 200 rows. A truncated response FAILS CLOSED:
   * timestamp-based pagination is not proven lossless at identical ms.
   * The returned observation deliberately leaves brokerLotsBefore NULL and
   * fee signs unverified. The accounting writer must not accept this alone.
   */
  async readDemoPartialCloseProviderEvidence(input: {
    accountId: string;
    positionId: string;
    dealId: string;
    from: Date;
    to: Date;
  }): Promise<CtraderDemoPartialBrokerRead | null> {
    const session = this.requireCurrentSession();
    if (this.mode !== BrokerMode.DEMO || session.env !== 'DEMO') {
      throw new BrokerAdapterError(
        BrokerErrorCode.ENVIRONMENT_MISMATCH,
        'cTrader partial-close evidence is DEMO-only; LIVE is not eligible.',
      );
    }
    const accountId = parseCtraderId(input.accountId, 'accountId');
    const positionId = parseCtraderId(input.positionId, 'positionId');
    const dealId = parseCtraderId(input.dealId, 'dealId');
    if (
      accountId <= 0 ||
      positionId <= 0 ||
      dealId <= 0 ||
      accountId !== parseCtraderId(session.accountId, 'ctidTraderAccountId')
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'cTrader partial-close evidence account or provider ids do not match the active session.',
      );
    }
    const fromMs = input.from instanceof Date ? input.from.getTime() : NaN;
    const toMs = input.to instanceof Date ? input.to.getTime() : NaN;
    if (
      !Number.isSafeInteger(fromMs) ||
      !Number.isSafeInteger(toMs) ||
      fromMs <= 0 ||
      toMs <= fromMs ||
      toMs - fromMs > 7 * 86_400_000
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'cTrader partial-close deal window must be a positive interval of at most seven days.',
      );
    }
    try {
      const response = await this.client.request(session.env, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, {
        ctidTraderAccountId: accountId,
        fromTimestamp: fromMs,
        toTimestamp: toMs,
        maxRows: DEAL_LIST_MAX_ROWS,
      });
      const payload = expectCtraderPayload<{ deal?: CtraderDeal[]; hasMore?: boolean }>(
        response,
        CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
      );
      if (payload.hasMore !== false || !Array.isArray(payload.deal)) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'cTrader deal page is incomplete or truncated; no partial-close proof accepted.',
        );
      }
      const found = payload.deal.filter((deal) => deal?.dealId === dealId);
      if (found.length === 0) return null;
      if (found.length !== 1) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'Duplicate broker deal identity in cTrader partial-close history.',
        );
      }
      const deal = found[0];
      if (
        deal.positionId !== positionId ||
        !Number.isSafeInteger(deal.executionTimestamp) ||
        deal.executionTimestamp < fromMs ||
        deal.executionTimestamp > toMs
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'Broker deal identity, position or execution timestamp is inconsistent.',
        );
      }
      const symbol = await this.resolveSymbolDetails(session, deal.symbolId);
      if (!symbol?.lotSize) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_INSTRUMENT,
          'cTrader symbol lot size unavailable for partial-close reconciliation.',
        );
      }
      const positions = await this.fetchReconcilePositions(session);
      const residuals = positions.filter((position) => position.positionId === positionId);
      if (residuals.length > 1) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'Duplicate residual positions in cTrader reconciliation snapshot.',
        );
      }
      const currency = await this.resolveCurrency(session, await this.fetchTrader(session));
      return mapCtraderDemoPartialBrokerRead({
        accountId: session.accountId,
        accountCurrency: currency,
        expectedPositionId: positionId,
        expectedDealId: dealId,
        deal,
        openPosition: residuals[0] ?? null,
        symbolLotSizeCents: symbol.lotSize,
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  // ─── Provider order state (Sprint 50 PR-4 — reconciliation read surface) ──

  /**
   * Working orders from ProtoOAReconcileReq (2124): the provider's pending
   * order snapshot — pending LIMIT/STOP/STOP_LIMIT orders plus transient
   * states, exactly the WORKING set the contract requires (completed orders
   * are NOT included; they are reachable through getOrderById).
   *
   * Protection orders (STOP_LOSS_TAKE_PROFIT, MARKET_RANGE) and symbols
   * without a lot size stay OUT of the normalized surface — reported
   * honestly by omission (never by fabricated quantities), mirroring the
   * orphan's documented behavior.
   */
  async listOrders(): Promise<BrokerOrderState[]> {
    const session = this.requireCurrentSession();
    try {
      await this.fetchSymbolsList(session);
      const { orders } = await this.fetchReconcile(session);
      const states: BrokerOrderState[] = [];
      for (const order of orders) {
        // WORKING surface only (contract: no history/completed orders) —
        // ACCEPTED covers pending + in-flight + partially-filled-still-working.
        if (order.orderStatus !== CtraderOrderStatus.ORDER_STATUS_ACCEPTED) continue;
        if (this.mapProtoOrderKind(order.orderType) === null) continue; // protection orders
        const symbol = await this.resolveSymbolDetails(session, order.tradeData.symbolId);
        if (!symbol?.lotSize) continue;
        states.push(this.mapOrderToState(session, order, symbol.lotSize));
      }
      return states;
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /**
   * Single provider order by id — INCLUDING completed (history) orders — via
   * ProtoOAOrderDetailsReq (2181: "getting Order and its related Deals").
   *
   * null is returned ONLY for a legitimate provider not-found answer (the
   * mapped ORDER_NOT_FOUND error) — never as an error fallback (Directive
   * §AN #7). A malformed response fails closed with BROKER_SERVER_ERROR.
   */
  async getOrderById(providerOrderId: string): Promise<BrokerOrderState | null> {
    const session = this.requireCurrentSession();
    try {
      const response = await this.client.request(
        session.env,
        CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ,
        {
          ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
          orderId: this.orderIdForWire(providerOrderId),
        },
      );
      if (response.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT) {
        const errorPayload = (response.payload ?? {}) as {
          errorCode?: string;
          description?: string;
        };
        throw mapCtraderError(errorPayload.errorCode, errorPayload.description);
      }
      const payload = expectCtraderPayload<{
        ctidTraderAccountId: number;
        order?: CtraderOrder;
        deal?: CtraderDeal[];
      }>(response, CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES);
      if (!payload.order) {
        // A 200-style answer without the order object is malformed — NEVER
        // interpreted as "not found" (null is reserved for the provider's
        // legitimate not-found answer, Directive §AN #7).
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'cTrader order-details response is missing the order payload — outcome cannot be recorded.',
        );
      }
      const relatedDeals = payload.deal ?? [];
      if (
        payload.ctidTraderAccountId !== parseCtraderId(session.accountId, 'ctidTraderAccountId') ||
        String(payload.order.orderId) !== providerOrderId ||
        (payload.deal !== undefined && !Array.isArray(payload.deal)) ||
        relatedDeals.some(
          (deal) =>
            !deal ||
            deal.orderId !== payload.order!.orderId ||
            !Number.isSafeInteger(deal.positionId) ||
            deal.positionId <= 0,
        ) ||
        new Set(relatedDeals.map((deal) => deal.positionId)).size > 1
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'cTrader order-details response identity is inconsistent.',
        );
      }
      await this.fetchSymbolsList(session);
      const symbol = await this.resolveSymbolDetails(session, payload.order.tradeData.symbolId);
      if (!symbol?.lotSize) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_INSTRUMENT,
          `cTrader order instrument "${payload.order.tradeData.symbolId}" has no lot size — cannot convert quantities honestly.`,
        );
      }
      if (this.mapProtoOrderKind(payload.order.orderType) === null) {
        // Protection/market-range orders are outside the normalized contract.
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_ORDER_TYPE,
          `Provider order "${providerOrderId}" is a protection order — outside the normalized order contract.`,
        );
      }
      return this.mapOrderToState(session, payload.order, symbol.lotSize, payload.deal ?? []);
    } catch (err) {
      const mapped = this.mapError(err);
      // null is ONLY allowed for a legitimate provider not-found — never
      // as an error fallback (Directive §AN #7).
      if (mapped.code === BrokerErrorCode.POSITION_NOT_FOUND) return null;
      throw mapped;
    }
  }

  /**
   * Strictly read-only native ORDER identity evidence for a just-opened
   * certification canary. The cTrader ReconcileRes position snapshot only
   * carries positionId; DealListRes carries the originating DEAL.orderId.
   *
   * Never fabricate an order ID, infer it from a position ID, paginate with
   * unproven timestamp ordering, or accept ambiguous deals (e.g. scale-ins).
   * If history is stale/incomplete, return null so certification fails closed.
   * Not part of IBrokerAdapter, not used for execution or risk authority.
   */
  async findOpeningOrderIdForPosition(positionId: string): Promise<string | null> {
    const session = this.requireCurrentSession();
    const normalizedPositionId = String(parseCtraderId(positionId, 'positionId'));
    const now = Date.now();
    const from = now - 15 * 60_000;
    const to = now + 15_000;
    try {
      const response = await this.client.request(session.env, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, {
        ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
        fromTimestamp: from,
        toTimestamp: to,
        maxRows: DEAL_LIST_MAX_ROWS,
      });
      const payload = expectCtraderPayload<{ deal?: CtraderDeal[]; hasMore?: boolean }>(
        response,
        CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
      );
      // At the 200-row cap, an incomplete or unmarked page could conceal
      // another opening deal, making a native order identity ambiguous.
      if (payload.hasMore !== false || !Array.isArray(payload.deal)) return null;
      const openDeals = payload.deal.filter(
        (deal) =>
          String(deal.positionId) === normalizedPositionId &&
          deal.closePositionDetail == null &&
          Number.isSafeInteger(Number(deal.executionTimestamp)) &&
          Number(deal.executionTimestamp) >= from &&
          Number(deal.executionTimestamp) <= to &&
          Number.isSafeInteger(Number(deal.orderId)) &&
          Number(deal.orderId) > 0,
      );
      const uniqueOrderIds = [...new Set(openDeals.map((deal) => String(deal.orderId)))];
      return uniqueOrderIds.length === 1 && openDeals.length === 1 ? uniqueOrderIds[0] : null;
    } catch {
      // It is safer to leave the order uncertified than to obscure a native
      // provider-read failure with a guessed order/position mapping.
      return null;
    }
  }

  // ─── Internals: session + provider reads ──────────────────────────────────

  private notConnected(): BrokerAdapterError {
    return new BrokerAdapterError(
      BrokerErrorCode.NOT_CONNECTED,
      'No active cTrader connection. Call connect() first.',
      undefined,
      false,
    );
  }

  private requireCurrentSession(): AdapterSession {
    const session = this.resolveSession(undefined);
    if (!session) {
      throw this.notConnected();
    }
    return session;
  }

  /** Session routing: explicit account reference first, current session otherwise. */
  private resolveSession(connectionReference?: string): AdapterSession | null {
    const accountId = connectionReference ?? this.currentAccountId;
    if (!accountId) return null;
    const session = this.sessions.get(accountId);
    if (!session) return null;
    if (!this.client.hasAccountSession(session.env, session.accountId)) {
      return null;
    }
    return session;
  }

  private requireAccessToken(credentials: DecryptedBrokerCredentials): string {
    const token = credentials.apiKey;
    if (!token || token.trim() === '') {
      throw new BrokerAdapterError(
        BrokerErrorCode.AUTHENTICATION_FAILED,
        'cTrader connections require the OAuth access token as credentials.apiKey.',
      );
    }
    return token;
  }

  private verifyAccountEnvironment(
    discovered: CtraderDiscoveredAccount[],
    accountId: string,
    env: CtraderEnvironment,
  ): CtraderDiscoveredAccount {
    const account = discovered.find((entry) => String(entry.ctidTraderAccountId) === accountId);
    if (!account) {
      throw new BrokerAdapterError(
        BrokerErrorCode.AUTHENTICATION_FAILED,
        'The account is not granted to this cTrader access token.',
      );
    }
    const expectedLive = env === 'LIVE';
    if (account.isLive !== expectedLive) {
      throw new BrokerAdapterError(
        BrokerErrorCode.AUTHENTICATION_FAILED,
        `The account is a ${account.isLive ? 'LIVE' : 'DEMO'} cTrader account — connect through ` +
          `${account.isLive ? 'LIVE' : 'DEMO'} mode (environments are strictly separated).`,
      );
    }
    return account;
  }

  private async fetchTrader(session: AdapterSession): Promise<CtraderTrader> {
    const response = await this.client.request(session.env, CTRADER_PAYLOAD_TYPE.TRADER_REQ, {
      ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
    });
    const payload = expectCtraderPayload<{ trader?: CtraderTrader }>(
      response,
      CTRADER_PAYLOAD_TYPE.TRADER_RES,
    );
    if (!payload.trader) {
      throw new BrokerAdapterError(
        BrokerErrorCode.BROKER_SERVER_ERROR,
        'cTrader account summary response is missing the trader payload.',
      );
    }
    return payload.trader;
  }

  private async resolveCurrency(session: AdapterSession, trader: CtraderTrader): Promise<string> {
    if (session.assets.size === 0) {
      const response = await this.client.request(session.env, CTRADER_PAYLOAD_TYPE.ASSET_LIST_REQ, {
        ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
      });
      const payload = expectCtraderPayload<{ asset?: CtraderAsset[] }>(
        response,
        CTRADER_PAYLOAD_TYPE.ASSET_LIST_RES,
      );
      for (const asset of Array.isArray(payload.asset) ? payload.asset : []) {
        if (asset && typeof asset.assetId === 'number' && typeof asset.name === 'string') {
          session.assets.set(asset.assetId, asset.name);
        }
      }
    }
    const currency = session.assets.get(trader.depositAssetId);
    if (!currency) {
      throw new BrokerAdapterError(
        BrokerErrorCode.BROKER_SERVER_ERROR,
        'The account deposit currency could not be resolved from the cTrader asset list.',
      );
    }
    return currency;
  }

  private async fetchReconcile(session: AdapterSession): Promise<{
    positions: CtraderPosition[];
    orders: CtraderOrder[];
  }> {
    const response = await this.client.request(session.env, CTRADER_PAYLOAD_TYPE.RECONCILE_REQ, {
      ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
      returnProtectionOrders: false,
    });
    const payload = expectCtraderPayload<{
      ctidTraderAccountId: number;
      position?: CtraderPosition[];
      order?: CtraderOrder[];
    }>(response, CTRADER_PAYLOAD_TYPE.RECONCILE_RES);
    // The response account is required by the provider contract. An omitted
    // repeated field denotes an empty list, but a malformed list is not
    // evidence that the account has no open positions or working orders.
    if (
      payload.ctidTraderAccountId !== parseCtraderId(session.accountId, 'ctidTraderAccountId') ||
      (payload.position !== undefined && !Array.isArray(payload.position)) ||
      (payload.order !== undefined && !Array.isArray(payload.order))
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.BROKER_SERVER_ERROR,
        'cTrader reconciliation snapshot account or list structure is invalid.',
      );
    }
    const positions = payload.position ?? [];
    const positionIds = new Set<number>();
    for (const position of positions) {
      if (
        !position ||
        !Number.isSafeInteger(position.positionId) ||
        position.positionId <= 0 ||
        positionIds.has(position.positionId) ||
        !Object.values(CtraderPositionStatus).some((status) => status === position.positionStatus)
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'cTrader reconciliation snapshot contains invalid or duplicate position identity.',
        );
      }
      positionIds.add(position.positionId);
    }
    return { positions, orders: payload.order ?? [] };
  }

  private async reconcileAcceptedMarketFill(
    session: AdapterSession,
    label: string,
    comment: string,
    symbolLotSizeCents: number,
  ): Promise<BrokerOrderResult | null> {
    for (const delayMs of MARKET_ACCEPTED_RECONCILE_DELAYS_MS) {
      if (delayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
      try {
        const { positions } = await this.fetchReconcile(session);
        const matches = positions.filter(
          (position) =>
            position.positionStatus === CtraderPositionStatus.POSITION_STATUS_OPEN &&
            (position.tradeData.label === label || position.tradeData.comment === comment),
        );
        if (matches.length > 1) {
          this.logger.warn(
            `cTrader MARKET acceptance reconciliation found ${matches.length} positions for one client reference; retaining PENDING for authoritative reconciliation.`,
          );
          return null;
        }
        const position = matches[0];
        if (!position) continue;
        return {
          success: true,
          externalOrderId: String(position.positionId),
          filledPrice:
            position.price !== undefined ? wirePriceToDecimalString(position.price) : undefined,
          filledQuantity: volumeCentsToLotString(position.tradeData.volume, symbolLotSizeCents),
          filledAt: position.tradeData.openTimestamp
            ? new Date(position.tradeData.openTimestamp)
            : new Date(),
          status: 'FILLED',
          brokerMessage: 'Market order filled (reconciled after acceptance)',
          rawResponse: position,
        };
      } catch (error) {
        this.logger.warn(
          `cTrader MARKET acceptance reconciliation deferred: ${(error as Error).message}`,
        );
        return null;
      }
    }
    return null;
  }

  private async fetchReconcilePositions(session: AdapterSession): Promise<CtraderPosition[]> {
    const { positions } = await this.fetchReconcile(session);
    // Only genuinely OPEN positions (POSITION_STATUS_CREATED is an empty shell
    // for pending orders; CLOSED positions are history).
    return positions.filter((p) => p.positionStatus === CtraderPositionStatus.POSITION_STATUS_OPEN);
  }

  private async fetchUnrealizedPnl(session: AdapterSession): Promise<{
    entries: CtraderPositionUnrealizedPnl[];
    moneyDigits: number;
    accountEvidenceVerified: boolean;
  }> {
    const response = await this.client.request(
      session.env,
      CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ,
      { ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId') },
    );
    const payload = expectCtraderPayload<{
      ctidTraderAccountId?: number;
      positionUnrealizedPnL?: CtraderPositionUnrealizedPnl[];
      moneyDigits?: number;
    }>(response, CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES);
    return {
      entries: Array.isArray(payload.positionUnrealizedPnL) ? payload.positionUnrealizedPnL : [],
      moneyDigits: payload.moneyDigits ?? 2,
      accountEvidenceVerified:
        payload.ctidTraderAccountId === parseCtraderId(session.accountId, 'ctidTraderAccountId') &&
        Number.isInteger(payload.moneyDigits),
    };
  }

  private sumNetPnl(pnl: { entries: CtraderPositionUnrealizedPnl[]; moneyDigits: number }): string {
    let total = '0';
    for (const entry of pnl.entries) {
      total = addDecimalStrings(
        total,
        moneyToDecimalString(entry.netUnrealizedPnL, pnl.moneyDigits),
      );
    }
    return total;
  }

  private async fetchSymbolsList(session: AdapterSession): Promise<CtraderLightSymbol[]> {
    if (session.symbols.symbolsLoaded) {
      return Array.from(session.symbols.idToName.entries()).map(([symbolId, symbolName]) => ({
        symbolId,
        symbolName,
      }));
    }
    const response = await this.client.request(session.env, CTRADER_PAYLOAD_TYPE.SYMBOLS_LIST_REQ, {
      ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
      includeArchivedSymbols: false,
    });
    const payload = expectCtraderPayload<{ symbol?: CtraderLightSymbol[] }>(
      response,
      CTRADER_PAYLOAD_TYPE.SYMBOLS_LIST_RES,
    );
    const symbols = Array.isArray(payload.symbol) ? payload.symbol : [];
    for (const symbol of symbols) {
      const name = symbol.symbolName ?? '';
      session.symbols.nameToId.set(normalizeInstrumentName(name), symbol.symbolId);
      session.symbols.idToName.set(symbol.symbolId, name);
    }
    session.symbols.symbolsLoaded = true;
    return symbols;
  }

  private async fetchSymbolDetails(
    session: AdapterSession,
    symbolIds: number[],
  ): Promise<CtraderSymbol[]> {
    const missing = symbolIds.filter((id) => !session.symbols.details.has(id));
    if (missing.length > 0) {
      const response = await this.client.request(
        session.env,
        CTRADER_PAYLOAD_TYPE.SYMBOL_BY_ID_REQ,
        {
          ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
          symbolId: missing,
        },
      );
      const payload = expectCtraderPayload<{ symbol?: CtraderSymbol[] }>(
        response,
        CTRADER_PAYLOAD_TYPE.SYMBOL_BY_ID_RES,
      );
      for (const symbol of Array.isArray(payload.symbol) ? payload.symbol : []) {
        session.symbols.details.set(symbol.symbolId, symbol);
      }
    }
    return symbolIds
      .map((id) => session.symbols.details.get(id))
      .filter((symbol): symbol is CtraderSymbol => symbol !== undefined);
  }

  private async resolveSymbolId(
    session: AdapterSession,
    instrument: string,
  ): Promise<number | null> {
    await this.fetchSymbolsList(session);
    const symbolId = session.symbols.nameToId.get(normalizeInstrumentName(instrument));
    return symbolId ?? null;
  }

  private async resolveSymbolIdOrThrow(
    session: AdapterSession,
    instrument: string,
  ): Promise<number> {
    const symbolId = await this.resolveSymbolId(session, instrument);
    if (symbolId === null) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_INSTRUMENT,
        `Instrument "${instrument}" was not found on the cTrader account.`,
      );
    }
    return symbolId;
  }

  private async resolveSymbolDetails(
    session: AdapterSession,
    symbolId: number,
  ): Promise<CtraderSymbol | null> {
    const [symbol] = await this.fetchSymbolDetails(session, [symbolId]);
    return symbol ?? null;
  }

  private symbolName(session: AdapterSession, symbolId: number): string {
    return session.symbols.idToName.get(symbolId) ?? String(symbolId);
  }

  /** Subscribe→await one full spot event→unsubscribe (request/response pricing). */
  private fetchSpotQuote(
    session: AdapterSession,
    symbolId: number,
  ): Promise<CtraderSpotEventPayload> {
    const flightKey = `${session.env}:${session.accountId}:${symbolId}`;
    const existing = this.spotQuoteFlights.get(flightKey);
    if (existing) return existing;

    const flight = this.fetchSpotQuoteOnce(session, symbolId);
    this.spotQuoteFlights.set(flightKey, flight);
    // Observe successful native quotes for the dashboard without changing
    // the strict quote promise, subscription lifecycle or execution gates.
    void flight
      .then((quote) => {
        const active = this.sessions.get(session.accountId);
        if (
          this.currentAccountId === session.accountId &&
          active?.env === session.env &&
          active.accessToken === session.accessToken
        ) {
          this.displayQuotes.set(flightKey, quote);
        }
      })
      .catch(() => undefined);
    void flight
      .finally(() => {
        if (this.spotQuoteFlights.get(flightKey) === flight) {
          this.spotQuoteFlights.delete(flightKey);
        }
      })
      .catch(() => undefined);
    return flight;
  }

  private async fetchSpotQuoteOnce(
    session: AdapterSession,
    symbolId: number,
  ): Promise<CtraderSpotEventPayload> {
    const ctid = parseCtraderId(session.accountId, 'ctidTraderAccountId');
    // Only count events for THIS account and symbol. A shared cTrader socket
    // may carry other tenants' events; their presence is never disclosed.
    // These counters are observational only and cannot make a quote admissible.
    const rejectedSpotEvents = {
      matching: 0,
      partial: 0,
      invalidTimestamp: 0,
      staleTimestamp: 0,
      futureTimestamp: 0,
    };
    const eventPromise = this.client.awaitEvent(
      session.env,
      (message) => {
        if (message.payloadType !== CTRADER_PAYLOAD_TYPE.SPOT_EVENT) return false;
        const payload = message.payload as Partial<CtraderSpotEventPayload> | undefined | null;
        if (!payload) return false;
        // cTrader JSON may encode int64 account/symbol IDs as decimal strings.
        // Parse exactly as we do for account authentication; unsafe, malformed
        // or cross-account IDs never satisfy the waiter.
        let eventAccountId: number;
        let eventSymbolId: number;
        try {
          eventAccountId = parseCtraderId(payload?.ctidTraderAccountId, 'ctidTraderAccountId');
          eventSymbolId = parseCtraderId(payload?.symbolId, 'symbolId');
        } catch {
          return false;
        }
        if (eventAccountId !== ctid || eventSymbolId !== symbolId) {
          return false;
        }
        rejectedSpotEvents.matching += 1;
        if (payload.bid == null || payload.ask == null) {
          rejectedSpotEvents.partial += 1;
          return false;
        }
        const providerTimestampMs = Number(payload.timestamp);
        if (!Number.isFinite(providerTimestampMs) || providerTimestampMs <= 0) {
          rejectedSpotEvents.invalidTimestamp += 1;
          return false;
        }
        const ageMs = Date.now() - providerTimestampMs;
        if (ageMs < -SPOT_EVENT_MAX_CLOCK_AHEAD_MS) {
          rejectedSpotEvents.futureTimestamp += 1;
          return false;
        }
        if (ageMs > SPOT_EVENT_MAX_AGE_MS) {
          rejectedSpotEvents.staleTimestamp += 1;
          return false;
        }
        return true;
      },
      10_000,
    );
    // The waiter exists before the subscribe request so we cannot miss an
    // immediate spot event. Observe its rejection immediately as well: if the
    // subscribe request fails (or shutdown happens while it is in flight), the
    // waiter otherwise becomes an abandoned promise that can later surface as
    // an unhandled rejection when the client tears down the connection.
    void eventPromise.catch(() => undefined);

    const subscription = {
      ctidTraderAccountId: ctid,
      symbolId: [symbolId],
      // Spotware only includes SPOT_EVENT.timestamp when explicitly requested.
      // The freshness waiter below requires the provider timestamp.
      subscribeToSpotTimestamp: true,
    };
    const unsubscription = { ctidTraderAccountId: ctid, symbolId: [symbolId] };
    let subscribed = false;
    try {
      try {
        await this.client.request(
          session.env,
          CTRADER_PAYLOAD_TYPE.SUBSCRIBE_SPOTS_REQ,
          subscription,
        );
      } catch (error) {
        if (
          !(error instanceof BrokerAdapterError) ||
          !/an attempt to subscribe twice/i.test(error.message)
        ) {
          throw error;
        }
        // A previous one-shot waiter may have timed out while the provider
        // kept its spot subscription (e.g. lost UNSUBSCRIBE acknowledgement).
        // Reconcile this ONE account/symbol only, with one bounded retry.
        // Never treat the duplicate response as fresh price evidence.
        const cleanup = await this.client.request(
          session.env,
          CTRADER_PAYLOAD_TYPE.UNSUBSCRIBE_SPOTS_REQ,
          unsubscription,
        );
        if (cleanup.payloadType !== CTRADER_PAYLOAD_TYPE.UNSUBSCRIBE_SPOTS_RES) {
          throw new BrokerAdapterError(
            BrokerErrorCode.BROKER_SERVER_ERROR,
            'cTrader spot subscription cleanup was not acknowledged; no quote will be accepted.',
          );
        }
        await this.client.request(
          session.env,
          CTRADER_PAYLOAD_TYPE.SUBSCRIBE_SPOTS_REQ,
          subscription,
        );
      }
      subscribed = true;
      const event = await eventPromise;
      return event.payload as unknown as CtraderSpotEventPayload;
    } catch (error) {
      // A provider acknowledgement alone does not establish a usable price.
      // Preserve the fail-closed timeout, but identify whether no quote arrived
      // for this account/symbol, or events arrived with unusable provenance.
      // Do not include account IDs, prices, tokens, or other tenants' activity.
      if (
        subscribed &&
        error instanceof BrokerAdapterError &&
        error.code === BrokerErrorCode.CONNECTION_TIMEOUT &&
        /Timed out waiting for a cTrader (DEMO|LIVE) event\./.test(error.message)
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.CONNECTION_TIMEOUT,
          'cTrader spot event timed out after subscription acknowledgement ' +
            '(matching=' +
            rejectedSpotEvents.matching +
            ', partial=' +
            rejectedSpotEvents.partial +
            ', invalidTimestamp=' +
            rejectedSpotEvents.invalidTimestamp +
            ', staleTimestamp=' +
            rejectedSpotEvents.staleTimestamp +
            ', futureTimestamp=' +
            rejectedSpotEvents.futureTimestamp +
            '); market quote remains unavailable.',
          undefined,
          true,
        );
      }
      throw error;
    } finally {
      // Only send 2129 after cTrader acknowledged 2127. This preserves the
      // existing single-flight lifecycle while avoiding a phantom unsubscribe
      // when the subscription itself was rejected.
      if (subscribed) {
        await this.client
          .request(session.env, CTRADER_PAYLOAD_TYPE.UNSUBSCRIBE_SPOTS_REQ, unsubscription)
          .catch(() => undefined);
      }
    }
  }

  private async enrichPositions(
    session: AdapterSession,
    positions: CtraderPosition[],
  ): Promise<BrokerPosition[]> {
    if (positions.length === 0) return [];
    // Symbol NAMES come from the (cached) symbols list — ensure it is loaded so
    // positions never fall back to bare symbolId strings.
    await this.fetchSymbolsList(session);
    const pnls = await this.fetchUnrealizedPnl(session);
    const pnlReceivedAt = Date.now();
    const pnlByPosition = new Map<number, number>();
    const duplicatePnl = new Set<number>();
    const validDigits =
      Number.isInteger(pnls.moneyDigits) && pnls.moneyDigits >= 0 && pnls.moneyDigits <= 8;
    const seenPnlIds = new Set<number>();
    for (const entry of pnls.entries) {
      if (!entry || !Number.isSafeInteger(entry.positionId) || entry.positionId <= 0) continue;
      if (seenPnlIds.has(entry.positionId)) duplicatePnl.add(entry.positionId);
      seenPnlIds.add(entry.positionId);
      if (!Number.isSafeInteger(entry.netUnrealizedPnL)) continue;
      pnlByPosition.set(entry.positionId, entry.netUnrealizedPnL);
    }
    // One batched SymbolById for every distinct symbol, one spot quote each.
    const symbolIds = Array.from(new Set(positions.map((p) => p.tradeData.symbolId)));
    const symbols = await this.fetchSymbolDetails(session, symbolIds);
    const symbolById = new Map(symbols.map((symbol) => [symbol.symbolId, symbol]));
    const quoteBySymbol = new Map<number, string>();
    const quoteTimestampBySymbol = new Map<number, number>();
    for (const symbolId of symbolIds) {
      const spot = await this.fetchSpotQuote(session, symbolId);
      quoteBySymbol.set(symbolId, spotMidPrice(spot.bid ?? 0, spot.ask ?? 0));
      quoteTimestampBySymbol.set(symbolId, Number(spot.timestamp));
    }
    return positions.map<BrokerPosition>((position) => {
      const symbol = symbolById.get(position.tradeData.symbolId);
      const lotSizeCents = symbol?.lotSize;
      const lotSize =
        lotSizeCents !== undefined
          ? volumeCentsToLotString(position.tradeData.volume, lotSizeCents)
          : String(position.tradeData.volume);
      const netPnl = pnlByPosition.get(position.positionId);
      const quoteTimestamp = quoteTimestampBySymbol.get(position.tradeData.symbolId);
      const validMark =
        pnls.accountEvidenceVerified &&
        validDigits &&
        netPnl !== undefined &&
        !duplicatePnl.has(position.positionId) &&
        lotSizeCents !== undefined &&
        quoteTimestamp !== undefined &&
        Number.isFinite(quoteTimestamp) &&
        quoteTimestamp > 0 &&
        quoteTimestamp <= Date.now() &&
        Number(quoteBySymbol.get(position.tradeData.symbolId)) > 0;
      // Keep the legacy string-valued position contract for reconciliation.
      // The compatibility zero is explicitly NOT an executable native mark.
      const markObservedAt = validMark ? new Date(Math.min(pnlReceivedAt, quoteTimestamp!)) : null;
      return {
        externalOrderId: String(position.positionId),
        instrument: this.symbolName(session, position.tradeData.symbolId),
        direction: position.tradeData.tradeSide === CtraderTradeSide.BUY ? 'BUY' : 'SELL',
        lotSize,
        openPrice: wirePriceToDecimalString(position.price),
        currentPrice: quoteBySymbol.get(position.tradeData.symbolId) ?? '0',
        stopLoss:
          position.stopLoss !== undefined ? wirePriceToDecimalString(position.stopLoss) : '0',
        takeProfit:
          position.takeProfit !== undefined ? wirePriceToDecimalString(position.takeProfit) : '0',
        unrealisedPnl: moneyToDecimalString(
          pnls.accountEvidenceVerified &&
            validDigits &&
            netPnl !== undefined &&
            !duplicatePnl.has(position.positionId)
            ? netPnl
            : 0,
          validDigits ? pnls.moneyDigits : 2,
        ),
        markObservedAt,
        markSource: validMark ? 'PROVIDER' : null,
        markIsStale: !validMark || Date.now() - markObservedAt!.getTime() > 10_000,
        openedAt: position.tradeData.openTimestamp
          ? new Date(position.tradeData.openTimestamp)
          : new Date(),
        commission: moneyToDecimalString(position.commission ?? 0, position.moneyDigits ?? 2),
        swap: moneyToDecimalString(position.swap ?? 0, position.moneyDigits ?? 2),
      };
    });
  }

  private async mapClosedDeal(
    session: AdapterSession,
    deal: CtraderDeal,
  ): Promise<BrokerClosedTrade> {
    const close = deal.closePositionDetail!;
    const symbol = await this.resolveSymbolDetails(session, deal.symbolId);
    const lotSizeCents = symbol?.lotSize;
    const closedVolume = close.closedVolume ?? deal.filledVolume;
    const rawConversionFee = (close as unknown as { pnlConversionFee?: unknown }).pnlConversionFee;
    return {
      externalOrderId: String(deal.positionId),
      instrument: this.symbolName(session, deal.symbolId),
      direction: deal.tradeSide === CtraderTradeSide.BUY ? 'BUY' : 'SELL',
      lotSize:
        lotSizeCents !== undefined
          ? volumeCentsToLotString(closedVolume, lotSizeCents)
          : String(closedVolume),
      openPrice: wirePriceToDecimalString(close.entryPrice),
      closePrice: wirePriceToDecimalString(deal.executionPrice),
      stopLoss: '0',
      takeProfit: '0',
      realisedPnl: moneyToDecimalString(close.grossProfit, close.moneyDigits ?? 2),
      // cTrader deals carry no position-open timestamp — execution time used
      // for both (honest limitation, mirrors the MetaTrader deal mapping).
      openedAt: new Date(deal.executionTimestamp),
      closedAt: new Date(deal.executionTimestamp),
      commission: moneyToDecimalString(close.commission, close.moneyDigits ?? 2),
      swap: moneyToDecimalString(close.swap, close.moneyDigits ?? 2),
      closeReason: 'UNKNOWN',
      // Native identifiers — separated from externalOrderId (the POSITION
      // id). Never substitute one for the other; absent brokers omit them.
      providerAccountId: String(session.accountId),
      ...(typeof rawConversionFee === 'number' && Number.isFinite(rawConversionFee)
        ? { pnlConversionFee: moneyToDecimalString(rawConversionFee, close.moneyDigits ?? 2) }
        : {}),
      ...(Number.isSafeInteger(deal.dealId) ? { providerDealId: String(deal.dealId) } : {}),
      ...(Number.isSafeInteger(deal.orderId)
        ? { providerNativeOrderId: String(deal.orderId) }
        : {}),
    };
  }

  private extractClosingEconomics(deal: CtraderDeal): {
    realisedPnl?: string;
    commission?: string;
    swap?: string;
  } {
    const close = deal.closePositionDetail;
    if (!close) return {};
    const digits = close.moneyDigits ?? 2;
    const result: { realisedPnl?: string; commission?: string; swap?: string } = {};
    if (typeof close.grossProfit === 'number' && Number.isFinite(close.grossProfit)) {
      result.realisedPnl = moneyToDecimalString(close.grossProfit, digits);
    }
    if (typeof close.commission === 'number' && Number.isFinite(close.commission)) {
      result.commission = moneyToDecimalString(close.commission, digits);
    }
    if (typeof close.swap === 'number' && Number.isFinite(close.swap)) {
      result.swap = moneyToDecimalString(close.swap, digits);
    }
    return result;
  }

  private async lookupClosingDealEconomics(
    session: AdapterSession,
    positionId: number,
    deal: CtraderDeal,
  ): Promise<{ realisedPnl?: string; commission?: string; swap?: string }> {
    const inline = this.extractClosingEconomics(deal);
    if (
      inline.realisedPnl !== undefined &&
      inline.commission !== undefined &&
      inline.swap !== undefined
    ) {
      return inline;
    }
    const fromTimestamp = Math.max(0, deal.executionTimestamp - 60_000);
    const accountId = parseCtraderId(session.accountId, 'ctidTraderAccountId');
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 250 * attempt));
      }
      try {
        const response = await this.client.request(
          session.env,
          CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ,
          {
            ctidTraderAccountId: accountId,
            fromTimestamp,
            toTimestamp: Date.now() + 60_000,
            maxRows: 50,
          },
          2_000,
        );
        const payload = expectCtraderPayload(response, CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES) as {
          deal?: CtraderDeal[];
        };
        const matched = (payload.deal ?? []).find(
          (d) =>
            d.dealId === deal.dealId &&
            d.orderId === deal.orderId &&
            d.positionId === positionId &&
            d.closePositionDetail != null,
        );
        if (matched) {
          const fetched = this.extractClosingEconomics(matched);
          if (
            fetched.realisedPnl !== undefined &&
            fetched.commission !== undefined &&
            fetched.swap !== undefined
          ) {
            return fetched;
          }
        }
      } catch {
        // Best-effort post-close lookup; never fail or retry a proven close.
      }
    }
    return inline;
  }

  private async closePositionVolume(
    session: AdapterSession,
    position: CtraderPosition,
    volumeCents: number,
    symbolLotSizeCents?: number,
  ): Promise<BrokerOrderResult> {
    const response = await this.client.request(
      session.env,
      CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ,
      {
        ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
        positionId: parseCtraderId(position.positionId, 'positionId'),
        volume: volumeCents,
      },
    );
    if (response.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT) {
      const errorPayload = (response.payload ?? {}) as { errorCode?: string; description?: string };
      throw mapCtraderError(errorPayload.errorCode, errorPayload.description);
    }
    let event = expectCtraderPayload<CtraderExecutionEventPayload>(
      response,
      CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
    );
    // A correlated envelope does not by itself establish account/position
    // identity. Never report a foreign execution as this close's outcome.
    if (
      event.isServerEvent === true ||
      event.ctidTraderAccountId !== parseCtraderId(session.accountId, 'ctidTraderAccountId') ||
      (event.position?.positionId != null && event.position.positionId !== position.positionId) ||
      (event.order?.positionId != null && event.order.positionId !== position.positionId) ||
      (event.deal?.positionId != null && event.deal.positionId !== position.positionId)
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.BROKER_SERVER_ERROR,
        'Close response identity is inconsistent; provider outcome unresolved',
        undefined,
        false,
        ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
      );
    }
    if (event.executionType === CtraderExecutionType.ORDER_REJECTED) {
      return {
        success: false,
        externalOrderId: String(position.positionId),
        status: 'REJECTED',
        brokerMessage: event.errorCode ?? 'Close rejected',
        rawResponse: response.payload,
      };
    }
    if (event.executionType === CtraderExecutionType.ORDER_ACCEPTED) {
      // Position disappearance proves neither the identity nor the economics of
      // this request: a protective or manual close can win the race. Only an
      // actual native order id from the correlated acknowledgement is eligible
      // for a bounded, read-only details lookup. Never send another close.
      const acknowledgedOrderId = event.order?.orderId;
      try {
        if (
          acknowledgedOrderId === undefined ||
          !Number.isSafeInteger(acknowledgedOrderId) ||
          acknowledgedOrderId <= 0 ||
          event.order?.orderType !== CtraderOrderType.MARKET
        ) {
          throw new Error('Native MARKET close acknowledgement identity unavailable');
        }
        // A single immediate read races the provider's own fill processing:
        // the acknowledgement is accepted before the deal exists. Poll the
        // read-only ORDER_DETAILS endpoint inside a bounded window. The close
        // itself is NEVER re-sent, and a foreign order is never retried.
        const deadline = Date.now() + 5_000;
        // Once the provider reports the order FILLED, the deal is already
        // materialised; allow only a short grace window for the deal payload
        // to become visible, then fail closed instead of spinning.
        let filledSeenAt: number | null = null;
        let resolved = false;
        while (!resolved) {
          // Bound EVERY attempt to the remaining window. The transport's own
          // timeout is 10s, so without this the nominal 5s loop could block for
          // up to 15s on its final read.
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            throw new Error('Native terminal close proof unavailable');
          }
          const details = await this.client.request(
            session.env,
            CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ,
            {
              ctidTraderAccountId: parseCtraderId(session.accountId, 'ctidTraderAccountId'),
              orderId: acknowledgedOrderId,
            },
            Math.max(1, remainingMs),
          );
          const payload = expectCtraderPayload<{
            ctidTraderAccountId: number;
            order?: CtraderOrder;
            deal?: CtraderDeal[];
          }>(details, CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES);
          const nativeOrder = payload.order;
          const nativeDeal =
            Array.isArray(payload.deal) && payload.deal.length === 1 ? payload.deal[0] : undefined;
          // Identity is exact on EVERY read. A foreign account, order or
          // position is a hard mismatch, never a retryable race.
          if (
            payload.ctidTraderAccountId !== event.ctidTraderAccountId ||
            !nativeOrder ||
            nativeOrder.orderId !== acknowledgedOrderId ||
            nativeOrder.positionId !== position.positionId ||
            nativeOrder.orderType !== CtraderOrderType.MARKET
          ) {
            throw new Error('Native close identity mismatch');
          }
          if (
            nativeOrder.orderStatus === CtraderOrderStatus.ORDER_STATUS_REJECTED ||
            nativeOrder.orderStatus === CtraderOrderStatus.ORDER_STATUS_CANCELLED ||
            nativeOrder.orderStatus === CtraderOrderStatus.ORDER_STATUS_EXPIRED
          ) {
            throw new Error('Native close order terminated without a fill');
          }
          if (nativeOrder.orderStatus === CtraderOrderStatus.ORDER_STATUS_FILLED) {
            if (filledSeenAt == null) filledSeenAt = Date.now();
            if (
              Date.now() - filledSeenAt >= 1_000 &&
              !(
                nativeOrder.closingOrder === true &&
                nativeOrder.executedVolume === volumeCents &&
                nativeDeal &&
                nativeDeal.orderId === acknowledgedOrderId &&
                nativeDeal.closePositionDetail?.closedVolume === volumeCents &&
                nativeOrder.executionPrice === nativeDeal.executionPrice
              )
            ) {
              throw new Error('Native terminal close proof unavailable');
            }
          }
          if (
            nativeOrder.orderStatus === CtraderOrderStatus.ORDER_STATUS_FILLED &&
            nativeOrder.closingOrder === true &&
            nativeOrder.executedVolume === volumeCents &&
            nativeDeal &&
            nativeDeal.orderId === acknowledgedOrderId &&
            nativeDeal.closePositionDetail?.closedVolume === volumeCents &&
            nativeOrder.executionPrice === nativeDeal.executionPrice
          ) {
            event = {
              ctidTraderAccountId: payload.ctidTraderAccountId,
              executionType: CtraderExecutionType.ORDER_FILLED,
              order: nativeOrder,
              deal: nativeDeal,
            };
            resolved = true;
            break;
          }
          if (Date.now() >= deadline) {
            throw new Error('Native terminal close proof unavailable');
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 150));
        }
      } catch {
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          'Close acknowledged; native execution remains unresolved',
          undefined,
          false,
          ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
        );
      }
    }
    const deal = event.deal;
    // Only a correlated, complete native deal proves this requested close.
    // A partial or malformed response may have reduced exposure but must not
    // close the local trade or imply that the request can be sent again.
    if (
      event.executionType !== CtraderExecutionType.ORDER_FILLED ||
      event.isServerEvent === true ||
      !deal ||
      deal.positionId !== position.positionId ||
      !Number.isSafeInteger(deal.orderId) ||
      deal.orderId <= 0 ||
      !Number.isSafeInteger(deal.dealId) ||
      deal.dealId <= 0 ||
      (event.order != null &&
        (event.order.orderId !== deal.orderId ||
          event.order.orderType !== CtraderOrderType.MARKET ||
          event.order.orderStatus !== CtraderOrderStatus.ORDER_STATUS_FILLED ||
          event.order.positionId !== position.positionId ||
          event.order.tradeData?.symbolId !== deal.symbolId ||
          event.order.tradeData?.tradeSide !== deal.tradeSide ||
          event.order.executedVolume !== volumeCents)) ||
      (deal.closePositionDetail?.closedVolume !== undefined &&
        deal.closePositionDetail.closedVolume !== volumeCents) ||
      deal.symbolId !== position.tradeData.symbolId ||
      deal.tradeSide !==
        (position.tradeData.tradeSide === CtraderTradeSide.BUY
          ? CtraderTradeSide.SELL
          : CtraderTradeSide.BUY) ||
      deal.dealStatus !== CtraderDealStatus.FILLED ||
      deal.filledVolume !== volumeCents ||
      deal.volume !== volumeCents ||
      typeof deal.executionPrice !== 'number' ||
      !Number.isFinite(deal.executionPrice) ||
      deal.executionPrice <= 0 ||
      !Number.isSafeInteger(deal.executionTimestamp) ||
      deal.executionTimestamp <= 0 ||
      symbolLotSizeCents === undefined
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.BROKER_SERVER_ERROR,
        'Complete native close evidence unavailable; provider outcome unresolved',
        undefined,
        false,
        ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
      );
    }
    const closingEconomics = await this.lookupClosingDealEconomics(
      session,
      position.positionId,
      deal,
    );

    return {
      success: true,
      externalOrderId: String(position.positionId),
      brokerNativeOrderId: String(deal.orderId),
      brokerNativeDealId: String(deal.dealId),
      filledPrice: wirePriceToDecimalString(deal.executionPrice),
      filledQuantity: volumeCentsToLotString(deal.filledVolume, symbolLotSizeCents),
      filledAt: new Date(deal.executionTimestamp),
      ...closingEconomics,
      status: 'FILLED',
      brokerMessage: `Close executionType ${event.executionType}`,
      rawResponse: response.payload,
    };
  }

  // ─── Internals: order mapping ─────────────────────────────────────────────

  private mapOrderKindToProto(orderKind: 'MARKET' | 'LIMIT' | 'STOP' | 'STOP_LIMIT'): number {
    switch (orderKind) {
      case 'MARKET':
        return CtraderOrderType.MARKET;
      case 'LIMIT':
        return CtraderOrderType.LIMIT;
      case 'STOP':
        return CtraderOrderType.STOP;
      case 'STOP_LIMIT':
        return CtraderOrderType.STOP_LIMIT;
      default:
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_ORDER_TYPE,
          `Unsupported order kind "${String(orderKind)}".`,
        );
    }
  }

  private mapProtoOrderKind(
    protoOrderType: number,
  ): 'MARKET' | 'LIMIT' | 'STOP' | 'STOP_LIMIT' | null {
    switch (protoOrderType) {
      case CtraderOrderType.MARKET:
        return 'MARKET';
      case CtraderOrderType.LIMIT:
        return 'LIMIT';
      case CtraderOrderType.STOP:
        return 'STOP';
      case CtraderOrderType.STOP_LIMIT:
        return 'STOP_LIMIT';
      default:
        return null; // STOP_LOSS_TAKE_PROFIT / MARKET_RANGE protection orders
    }
  }

  /**
   * ProtoOAOrderStatus → BrokerOrderState.status (directive-strict, fail
   * closed): ACCEPTED → WORKING (or PARTIALLY_FILLED when part of the volume
   * has executed and the rest still works); FILLED/REJECTED/EXPIRED/CANCELLED
   * map 1:1; anything else → UNKNOWN (reconciliation must not guess).
   */
  private mapOrderStateStatus(order: CtraderOrder): BrokerOrderState['status'] {
    const requested = order.tradeData.volume;
    const executed = order.executedVolume ?? 0;
    switch (order.orderStatus) {
      case CtraderOrderStatus.ORDER_STATUS_ACCEPTED:
        if (executed > 0 && executed < requested) return 'PARTIALLY_FILLED';
        return 'WORKING';
      case CtraderOrderStatus.ORDER_STATUS_FILLED:
        return 'FILLED';
      case CtraderOrderStatus.ORDER_STATUS_REJECTED:
        return 'REJECTED';
      case CtraderOrderStatus.ORDER_STATUS_EXPIRED:
        return 'EXPIRED';
      case CtraderOrderStatus.ORDER_STATUS_CANCELLED:
        return 'CANCELLED';
      default:
        return 'UNKNOWN';
    }
  }

  /** ProtoOAOrder → BrokerOrderState (the reconciliation read surface). */
  private mapOrderToState(
    session: AdapterSession,
    order: CtraderOrder,
    symbolLotSizeCents: number,
    relatedDeals: CtraderDeal[] = [],
  ): BrokerOrderState {
    const status = this.mapOrderStateStatus(order);
    const providerPositionId = relatedDeals.find((deal) => deal.positionId > 0)?.positionId;
    const orderKind = this.mapProtoOrderKind(order.orderType);
    const requestedQuantity = volumeCentsToLotString(order.tradeData.volume, symbolLotSizeCents);
    const filledQuantity = volumeCentsToLotString(order.executedVolume ?? 0, symbolLotSizeCents);
    const hasFill = status === 'FILLED' || status === 'PARTIALLY_FILLED';
    return {
      providerOrderId: String(order.orderId),
      providerPositionId: providerPositionId !== undefined ? String(providerPositionId) : null,
      clientOrderId: order.clientOrderId ?? null,
      status,
      instrument: this.symbolName(session, order.tradeData.symbolId),
      direction: order.tradeData.tradeSide === CtraderTradeSide.BUY ? 'BUY' : 'SELL',
      requestedQuantity,
      filledQuantity,
      // executionPrice is the provider's fill price (VWAP for partial fills
      // per the proto comment "Price at which an order was executed").
      avgFillPrice: hasFill
        ? order.executionPrice !== undefined
          ? wirePriceToDecimalString(order.executionPrice)
          : null
        : null,
      orderKind,
      limitPrice:
        orderKind === 'LIMIT' || orderKind === 'STOP_LIMIT'
          ? order.limitPrice !== undefined
            ? wirePriceToDecimalString(order.limitPrice)
            : null
          : null,
      stopPrice:
        orderKind === 'STOP' || orderKind === 'STOP_LIMIT'
          ? order.stopPrice !== undefined
            ? wirePriceToDecimalString(order.stopPrice)
            : null
          : null,
      timeInForce: protoTimeInForceToString(order.timeInForce),
      placedAt: order.tradeData.openTimestamp ? new Date(order.tradeData.openTimestamp) : null,
      updatedAt: order.utcLastUpdateTimestamp ? new Date(order.utcLastUpdateTimestamp) : null,
      raw: order,
    };
  }

  /**
   * Order ids are provider int64s; numeric ids are safety-checked through
   * parseCtraderId. A NON-numeric identifier cannot exist in the provider's
   * id space — it is passed through verbatim so the PROVIDER (never the
   * adapter) rules on it, surfacing as either a typed error or a legitimate
   * not-found. Production callers only ever pass provider-issued numeric ids
   * (from BrokerOrderResult.externalOrderId / BrokerOrderState).
   */
  private orderIdForWire(providerOrderId: string): number | string {
    try {
      return parseCtraderId(providerOrderId, 'orderId');
    } catch {
      return providerOrderId;
    }
  }

  private hasProtection(order: BrokerOrderRequest): boolean {
    return this.isNonZeroPrice(order.stopLoss) || this.isNonZeroPrice(order.takeProfit);
  }

  private isNonZeroPrice(value: string | undefined): boolean {
    return value !== undefined && value.trim() !== '' && value.trim() !== '0';
  }

  private isPositiveDecimal(value: string | undefined): boolean {
    if (value === undefined) return false;
    const trimmed = value.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return false;
    return parseFloat(trimmed) > 0;
  }

  private isDemoValidationReference(tradeData: { label?: string; comment?: string }): boolean {
    return (
      (typeof tradeData.label === 'string' && tradeData.label.startsWith('harness-')) ||
      (typeof tradeData.comment === 'string' && tradeData.comment.startsWith('harness-'))
    );
  }

  /** End of the current UTC trading day, in Unix ms (for DAY/GOOD_TILL_DATE). */
  private nextUtcMidnightMs(): number {
    const now = new Date();
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  }

  private protectionPriceForSymbol(value: string, field: string, digits: number): number {
    const wirePrice = decimalStringToWirePrice(value, field);
    const normalizedDigits = Number.isInteger(digits) && digits >= 0 ? Math.min(digits, 10) : 5;
    const factor = 10 ** normalizedDigits;
    return Math.round((wirePrice + Number.EPSILON) * factor) / factor;
  }

  private applyProtectionPrices(
    payload: Record<string, unknown>,
    stopLoss: string | undefined,
    takeProfit: string | undefined,
    digits: number,
  ): void {
    if (this.isNonZeroPrice(stopLoss)) {
      payload.stopLoss = this.protectionPriceForSymbol(stopLoss!, 'stopLoss', digits);
    }
    if (this.isNonZeroPrice(takeProfit)) {
      payload.takeProfit = this.protectionPriceForSymbol(takeProfit!, 'takeProfit', digits);
    }
  }

  private buildPositionProtectionPayload(
    ctid: number,
    positionId: number,
    modifications: BrokerOrderModification,
    digits: number,
  ): Record<string, unknown> {
    const payload: Record<string, unknown> = { ctidTraderAccountId: ctid, positionId };
    if (this.isNonZeroPrice(modifications.newStopLoss)) {
      payload.stopLoss = this.protectionPriceForSymbol(
        modifications.newStopLoss!,
        'newStopLoss',
        digits,
      );
    }
    if (this.isNonZeroPrice(modifications.newTakeProfit)) {
      payload.takeProfit = this.protectionPriceForSymbol(
        modifications.newTakeProfit!,
        'newTakeProfit',
        digits,
      );
    }
    if (modifications.newTrailingStop !== undefined && modifications.newTrailingStop !== '0') {
      payload.trailingStopLoss = true;
    }
    return payload;
  }

  /** MARKET-order SL/TP attached to the filled position via 2110. */
  private async amendPositionProtection(
    session: AdapterSession,
    positionId: string,
    order: BrokerOrderRequest,
    digits: number,
  ): Promise<void> {
    const response = await this.client.request(
      session.env,
      CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ,
      this.buildPositionProtectionPayload(
        parseCtraderId(session.accountId, 'ctidTraderAccountId'),
        parseCtraderId(positionId, 'positionId'),
        { newStopLoss: order.stopLoss, newTakeProfit: order.takeProfit },
        digits,
      ),
    );
    if (response.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT) {
      const errorPayload = (response.payload ?? {}) as { errorCode?: string; description?: string };
      throw mapCtraderError(errorPayload.errorCode, errorPayload.description);
    }
    if (response.payloadType !== CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT) {
      throw mapCtraderError(undefined, 'Unexpected SL/TP amendment response');
    }
  }

  /**
   * Maps the ProtoOAExecutionEvent (the ASYNC response to order requests) into
   * the normalized BrokerOrderResult. Fills use the deal's execution price and
   * timestamp; accepted pending orders report PENDING with the order id.
   * Sprint 50 PR-3: filledQuantity reports the provider's filled volume
   * (deal.filledVolume, falling back to the order's executedVolume).
   */
  private mapExecutionEventToOrderResult(
    response: CtraderMessageEnvelope,
    symbolLotSizeCents: number,
  ): BrokerOrderResult {
    const event = expectCtraderPayload<CtraderExecutionEventPayload>(
      response,
      CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
    );
    const deal = event.deal;
    const position = event.position;
    const protoOrder = event.order;

    switch (event.executionType) {
      case CtraderExecutionType.ORDER_FILLED:
      case CtraderExecutionType.ORDER_PARTIAL_FILL: {
        const externalId = String(
          position?.positionId ?? deal?.positionId ?? protoOrder?.orderId ?? '',
        );
        const filledCents = deal?.filledVolume ?? protoOrder?.executedVolume;
        return {
          success: true,
          externalOrderId: externalId !== '' ? externalId : undefined,
          brokerNativeOrderId:
            protoOrder?.orderId !== undefined
              ? String(protoOrder.orderId)
              : deal?.orderId !== undefined
                ? String(deal.orderId)
                : undefined,
          filledPrice:
            deal?.executionPrice !== undefined
              ? wirePriceToDecimalString(deal.executionPrice)
              : protoOrder?.executionPrice !== undefined
                ? wirePriceToDecimalString(protoOrder.executionPrice)
                : undefined,
          filledQuantity:
            filledCents !== undefined && filledCents > 0
              ? volumeCentsToLotString(filledCents, symbolLotSizeCents)
              : undefined,
          filledAt:
            deal?.executionTimestamp !== undefined
              ? new Date(deal.executionTimestamp)
              : protoOrder?.tradeData?.openTimestamp !== undefined
                ? new Date(protoOrder.tradeData.openTimestamp)
                : new Date(),
          status: 'FILLED',
          brokerMessage:
            event.executionType === CtraderExecutionType.ORDER_PARTIAL_FILL
              ? 'Order partially filled'
              : 'Order filled',
          rawResponse: response.payload,
        };
      }
      case CtraderExecutionType.ORDER_ACCEPTED:
        return {
          success: true,
          externalOrderId:
            protoOrder?.orderId !== undefined ? String(protoOrder.orderId) : undefined,
          status: 'PENDING',
          brokerMessage: 'Order accepted (working)',
          rawResponse: response.payload,
        };
      case CtraderExecutionType.ORDER_REJECTED:
        return {
          success: false,
          externalOrderId:
            protoOrder?.orderId !== undefined ? String(protoOrder.orderId) : undefined,
          status: 'REJECTED',
          brokerMessage: event.errorCode ?? 'Order rejected',
          rawResponse: response.payload,
        };
      case CtraderExecutionType.ORDER_CANCELLED:
      case CtraderExecutionType.ORDER_EXPIRED:
      case CtraderExecutionType.ORDER_CANCEL_REJECTED:
      case CtraderExecutionType.ORDER_REPLACED:
        // Abnormal as the DIRECT response to a new-order request — reported
        // honestly as FAILED instead of pretending success.
        return {
          success: false,
          externalOrderId:
            protoOrder?.orderId !== undefined ? String(protoOrder.orderId) : undefined,
          status: 'FAILED',
          brokerMessage: `Unexpected executionType ${event.executionType} for a new order`,
          rawResponse: response.payload,
        };
      default:
        // SWAP / DEPOSIT_WITHDRAW / BONUS_* are account events, never a
        // new-order response — fail closed with a typed protocol error.
        throw new BrokerAdapterError(
          BrokerErrorCode.BROKER_SERVER_ERROR,
          `cTrader returned account event ${event.executionType} in answer to an order request.`,
        );
    }
  }

  /**
   * Error normalization: BrokerAdapterError passes through; anything else is
   * redacted and typed UNKNOWN (never raw provider text, never credentials).
   *
   * WRITE-CERTAINTY (Sprint 56 correction round 4, architect findings 5-6):
   * errors already classified by the transport/client layer (frame-level
   * accounting) keep their precise classification; adapter-level errors get
   * the code-based default (pre-send validation → DEFINITELY_NOT_SENT;
   * provider-answered rejections → SENT_RESPONSE_RECEIVED). An UNCLASSIFIED
   * raw error is conservatively MAY_HAVE_REACHED_PROVIDER — the orchestrator
   * reconciles instead of resending.
   */
  private mapError(err: unknown): BrokerAdapterError {
    if (err instanceof BrokerAdapterError) {
      return withDefaultCertainty(err);
    }
    const message = err instanceof Error ? err.message : String(err);
    const sanitized = redactString(message);
    this.logger.warn(`cTrader adapter call failed: ${sanitized}`);
    return new BrokerAdapterError(
      BrokerErrorCode.UNKNOWN,
      sanitized,
      sanitized,
      false,
      ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
    );
  }
}
