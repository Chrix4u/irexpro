/**
 * Engine position valuation (architect re-review P0 "monetary valuation").
 *
 * EVERY engine money decision (RSE/ESE harvest, Smart Recovery facts,
 * micro-APG SHADOW evidence, counterfactual SHADOW outcomes) flows through
 * this service so that the net-profit cost model receives PROVEN inputs:
 *
 *   UNITS      = lots × contract size. The broker's own instrument
 *                specification is the only accepted source for the contract
 *                size (BrokerService.getInstrumentSpecForConnection — the
 *                same proven seam the Risk Engine uses). An unprovable
 *                contract size makes the valuation UNVERIFIABLE — the
 *                caller must not decide on it. Never "lots as units"
 *                (0.01 FX lots is 1,000 units, not 0.01 units).
 *
 *   CONVERSION = quote currency → account currency. A conversion of 1 is
 *                legitimate ONLY when the account currency IS the quote
 *                currency (proven by identity). Otherwise the broker-native
 *                FX conversion evidence (BrokerFxConversionService — direct,
 *                inverse or USD-bridge from the same connection's quote
 *                cache) is required. No fresh evidence → UNVERIFIABLE.
 *
 *   COSTS      = provider-reported SIGNED commission/swap (negative = charge
 *                on cTrader/MetaApi). Charges are counted by magnitude; a
 *                positive swap CREDIT is ignored (conservative — a credit
 *                must never inflate a harvest decision). The closing
 *                commission leg is estimated as the mirror of the reported
 *                open leg while the position is open (the provider reports
 *                the close deal only after it happens).
 *
 *   SLIPPAGE   = a conservative fraction of the current spread × units ×
 *                conversion. Never a hardcoded zero.
 *
 *   PRICES     = the executable side for the exit (bid for BUY, ask for SELL)
 *                is applied inside projectNetProfit; the caller passes the
 *                raw two-sided quote.
 */
import { Injectable, Logger } from '@nestjs/common';
import { ExactDecimal } from '../../../common/utils/exact-decimal';
import { BrokerService } from '../../broker/broker.service';
import { BrokerFxConversionService } from '../../market-data/services/broker-fx-conversion.service';
import {
  projectNetProfit,
  type NetProfitBasis,
  type TradeDirectionLiteral,
} from './net-profit-cost-model';

export type EngineValuationFailureCode =
  | 'ENTRY_PRICE_MISSING'
  | 'LOT_SIZE_INVALID'
  | 'QUOTE_INVALID'
  | 'ACCOUNT_CURRENCY_UNKNOWN'
  | 'INSTRUMENT_GEOMETRY_UNSUPPORTED'
  | 'CONTRACT_SIZE_UNPROVEN'
  | 'CONVERSION_UNPROVEN';

/** Conservative slippage estimate: this fraction of one spread, in units. */
export const ENGINE_SLIPPAGE_SPREAD_FRACTION = '0.5';
/** Minimum free-margin fraction of equity for recovery headroom to be OK. */
export const ENGINE_MIN_FREE_MARGIN_FRACTION = '0.30';
/** RISK_BASED requested upper bound when the broker max lot is unprovable (the Risk Engine still decides the size). */
export const ENGINE_RISK_BASED_LOT_UPPER_BOUND_FALLBACK = '1.00';

export interface EngineValuationInput {
  userId: string;
  brokerConnectionId: string;
  instrument: string;
  direction: TradeDirectionLiteral;
  /** Authoritative confirmed fill (trading.trades.fill_price) — never requested price, never 0. */
  entryPrice: string | null;
  /** Risk-Engine-capped lot size (trading.trades.lot_size). */
  lots: string | null;
  bid: string;
  ask: string;
  /** Provider-reported total commission for the position (signed; negative = charge). */
  commission: string | null;
  /** Provider-reported accumulated swap (signed; negative = charge). */
  swap: string | null;
  /** Account currency the trade's economics are denominated in (trades.account_currency). */
  accountCurrency: string | null;
  nowMs: number;
}

export interface EngineCostEstimate {
  commissionOpen: string;
  commissionCloseEstimate: string;
  slippageEstimate: string;
  financingEstimate: string;
  accountConversionRate: string;
}

export interface VerifiedEngineValuation {
  verifiable: true;
  basis: NetProfitBasis;
  /** Position size in units (lots × contract size). */
  units: string;
  contractSize: string;
  conversionRate: string;
  conversionPath: string[];
  costs: EngineCostEstimate;
  accountCurrency: string;
  quoteCurrency: string;
  /** Proven instrument specification (lot sizing preferences use maxLot). */
  instrumentMaxLot: string;
}

export type EngineValuation =
  | VerifiedEngineValuation
  | { verifiable: false; code: EngineValuationFailureCode; reason: string };

/** Signed provider cost → conservative charge magnitude (credits ignored). */
export function chargeMagnitude(signed: string | null | undefined): string {
  const parsed = ExactDecimal.tryParse(signed ?? '0');
  if (!parsed) return '0';
  return parsed.isNegative() ? parsed.abs().toString() : '0';
}

/** Signed provider commission → magnitude (commissions are always charges when non-zero). */
export function commissionMagnitude(signed: string | null | undefined): string {
  const parsed = ExactDecimal.tryParse(signed ?? '0');
  if (!parsed) return '0';
  return parsed.abs().toString();
}

@Injectable()
export class EngineValuationService {
  private readonly logger = new Logger(EngineValuationService.name);

  constructor(
    private readonly broker: BrokerService,
    private readonly fxConversion: BrokerFxConversionService,
  ) {}

  /**
   * Resolve the account currency for a trade scope: the trade's immutable
   * account_currency provenance first, then the broker account's own
   * currency (connection projection or accepted snapshot). Null = unknown.
   */
  async resolveAccountCurrency(
    brokerConnectionId: string,
    tradeAccountCurrency: string | null,
  ): Promise<string | null> {
    const fromTrade = (tradeAccountCurrency ?? '').trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(fromTrade)) return fromTrade;
    try {
      const state = await this.broker.getBrokerAccountState(brokerConnectionId);
      const currency = (state?.currency ?? '').trim().toUpperCase();
      return /^[A-Z]{3}$/.test(currency) ? currency : null;
    } catch {
      return null;
    }
  }

  /** Proven contract size for an instrument on a connection (null = unprovable). */
  async resolveContractSize(
    userId: string,
    brokerConnectionId: string,
    instrument: string,
  ): Promise<{ contractSize: ExactDecimal; maxLot: string } | null> {
    try {
      const spec = await this.broker.getInstrumentSpecForConnection(
        userId,
        brokerConnectionId,
        instrument,
      );
      const contractSize = spec?.contractSize ? ExactDecimal.tryParse(spec.contractSize) : null;
      if (!contractSize || !contractSize.isPositive()) return null;
      const maxLot = spec?.maxLot ? ExactDecimal.tryParse(spec.maxLot) : null;
      return {
        contractSize,
        maxLot: maxLot && maxLot.isPositive() ? maxLot.toString() : '1',
      };
    } catch (error) {
      this.logger.warn(
        `contract size unprovable for ${instrument} on connection ${brokerConnectionId}: ${String(error)}`,
      );
      return null;
    }
  }

  /**
   * Requested lot UPPER BOUND for the standard risk sizer, derived from the
   * user's lot-sizing preference (re-review: "both engines request fixed
   * suggestedVolume 0.01; ensure preferences are propagated through existing
   * risk sizing, not around it"):
   *   FIXED_LOTS → the user's fixed lots (the Risk Engine still caps it);
   *   RISK_BASED → the broker's proven maxLot so the Risk Engine's own risk
   *                budget decides the actual size; a conservative fallback
   *                when the specification is unprovable.
   */
  async requestedLotUpperBound(
    userId: string,
    brokerConnectionId: string,
    instrument: string,
    lotSizing: { preference: 'RISK_BASED' | 'FIXED_LOTS'; fixedLots: string },
  ): Promise<{ lots: number; basis: string }> {
    if (lotSizing.preference === 'FIXED_LOTS') {
      const fixed = ExactDecimal.tryParse(lotSizing.fixedLots);
      if (fixed && fixed.isPositive()) {
        return { lots: Number(fixed.toString()), basis: 'USER_FIXED_LOTS' };
      }
    }
    const geometry = await this.resolveContractSize(userId, brokerConnectionId, instrument);
    if (geometry)
      return { lots: Number(geometry.maxLot), basis: 'BROKER_MAX_LOT_RISK_ENGINE_SIZES' };
    return {
      lots: Number(ENGINE_RISK_BASED_LOT_UPPER_BOUND_FALLBACK),
      basis: 'FALLBACK_UPPER_BOUND_RISK_ENGINE_SIZES',
    };
  }

  /**
   * Verified valuation of closing a position NOW at the executable price.
   * Fail-closed: any unprovable input yields { verifiable: false } and the
   * caller must abstain from the money decision (never substitute zero).
   */
  async valuePosition(input: EngineValuationInput): Promise<EngineValuation> {
    const entry = ExactDecimal.tryParse(input.entryPrice ?? '');
    if (!entry || !entry.isPositive()) {
      return {
        verifiable: false,
        code: 'ENTRY_PRICE_MISSING',
        reason: 'authoritative fill price missing — valuation refused (no zero substitution)',
      };
    }
    const lots = ExactDecimal.tryParse(input.lots ?? '');
    if (!lots || !lots.isPositive()) {
      return {
        verifiable: false,
        code: 'LOT_SIZE_INVALID',
        reason: 'position lot size missing or non-positive — valuation refused',
      };
    }
    const bid = ExactDecimal.tryParse(input.bid);
    const ask = ExactDecimal.tryParse(input.ask);
    if (!bid || !ask || !bid.isPositive() || ask.lt(bid)) {
      return {
        verifiable: false,
        code: 'QUOTE_INVALID',
        reason: 'two-sided executable quote invalid — valuation refused',
      };
    }

    const accountCurrency = await this.resolveAccountCurrency(
      input.brokerConnectionId,
      input.accountCurrency,
    );
    if (!accountCurrency) {
      return {
        verifiable: false,
        code: 'ACCOUNT_CURRENCY_UNKNOWN',
        reason: 'account currency unprovable for the trade scope — conversion refused',
      };
    }

    // FX geometry only (same discipline as the Risk Engine): base/quote legs
    // must be provable from a 6-letter symbol. Other instrument families are
    // not valued by the engines until a proven quote-currency seam exists.
    const symbol = input.instrument.trim().toUpperCase();
    if (!/^[A-Z]{6}$/.test(symbol)) {
      return {
        verifiable: false,
        code: 'INSTRUMENT_GEOMETRY_UNSUPPORTED',
        reason: `instrument ${symbol} has no provable FX base/quote geometry — valuation refused`,
      };
    }
    const quoteCurrency = symbol.slice(3, 6);

    const geometry = await this.resolveContractSize(
      input.userId,
      input.brokerConnectionId,
      input.instrument,
    );
    if (!geometry) {
      return {
        verifiable: false,
        code: 'CONTRACT_SIZE_UNPROVEN',
        reason: `broker contract size for ${symbol} not provable — valuation refused (no invented pip value)`,
      };
    }

    let conversionRate: ExactDecimal;
    let conversionPath: string[] = [];
    if (accountCurrency === quoteCurrency) {
      // Identity conversion — proven, not assumed.
      conversionRate = ExactDecimal.parse('1');
    } else {
      const evidence = await this.fxConversion
        .resolveCachedBid(
          input.brokerConnectionId,
          accountCurrency,
          quoteCurrency,
          new Date(input.nowMs),
        )
        .catch(() => null);
      const rate = evidence ? ExactDecimal.tryParse(evidence.rate) : null;
      if (!rate || !rate.isPositive()) {
        return {
          verifiable: false,
          code: 'CONVERSION_UNPROVEN',
          reason: `no fresh broker-native ${accountCurrency}/${quoteCurrency} conversion evidence — valuation refused`,
        };
      }
      conversionRate = rate;
      conversionPath = evidence ? [...evidence.path, evidence.source] : [];
    }

    const units = lots.mul(geometry.contractSize);
    const spread = ask.sub(bid);
    const slippage = spread
      .mul(units)
      .mul(conversionRate)
      .mul(ExactDecimal.parse(ENGINE_SLIPPAGE_SPREAD_FRACTION));

    const openCommission = commissionMagnitude(input.commission);
    const costs: EngineCostEstimate = {
      commissionOpen: openCommission,
      // While the position is open the provider has reported only the opening
      // deal's commission; the closing leg is estimated as its mirror.
      commissionCloseEstimate: openCommission,
      slippageEstimate: slippage.toString(),
      // Negative swap = charge; positive swap = credit (ignored, conservative).
      financingEstimate: chargeMagnitude(input.swap),
      accountConversionRate: conversionRate.toString(),
    };

    const basis = projectNetProfit({
      direction: input.direction,
      entryPrice: entry.toString(),
      units: units.toString(),
      currentBid: bid.toString(),
      currentAsk: ask.toString(),
      commissionOpen: costs.commissionOpen,
      commissionCloseEstimate: costs.commissionCloseEstimate,
      slippageEstimate: costs.slippageEstimate,
      financingEstimate: costs.financingEstimate,
      accountConversionRate: costs.accountConversionRate,
    });

    return {
      verifiable: true,
      basis,
      units: units.toString(),
      contractSize: geometry.contractSize.toString(),
      conversionRate: conversionRate.toString(),
      conversionPath,
      costs,
      accountCurrency,
      quoteCurrency,
      instrumentMaxLot: geometry.maxLot,
    };
  }

  /**
   * Account margin headroom for recovery decisions: OK when the accepted
   * account state proves a healthy free-margin share of equity. An
   * UNAVAILABLE account state is reported as unverified (no evidence of
   * deterioration — the recovery timeout bound still closes the position).
   */
  async assessRiskHeadroom(
    brokerConnectionId: string,
  ): Promise<{ ok: boolean; verified: boolean; freeMarginFraction: string | null }> {
    let state: Awaited<ReturnType<BrokerService['getBrokerAccountState']>>;
    try {
      state = await this.broker.getBrokerAccountState(brokerConnectionId);
    } catch {
      state = null;
    }
    if (!state) return { ok: true, verified: false, freeMarginFraction: null };
    const equity = ExactDecimal.tryParse(state.equity ?? '');
    const freeMargin = ExactDecimal.tryParse(state.freeMargin ?? '');
    if (!equity || !equity.isPositive() || !freeMargin) {
      return { ok: true, verified: false, freeMarginFraction: null };
    }
    const fraction = freeMargin.divDown(equity, 6);
    const ok = fraction.gte(ExactDecimal.parse(ENGINE_MIN_FREE_MARGIN_FRACTION));
    return { ok, verified: true, freeMarginFraction: fraction.toString() };
  }
}
