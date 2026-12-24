import { PositionSizingError, PositionSizingService } from './position-sizing.service';
import { RiskProfile } from '../../risk/entities/risk-profile.entity';
import { BrokerService } from '../../broker/broker.service';
import { RiskOrderGeometryService } from '../../risk/risk-order-geometry.service';
import type { BrokerInstrument } from '../../broker/interfaces/broker-adapter.interface';
import { ExactDecimal } from '../../../common/utils/exact-decimal';
import { DataSource } from 'typeorm';
import { ModuleRef } from '@nestjs/core';

/**
 * PositionSizingService (Round 6 live-execution completion §4) — the
 * deterministic fail-closed sizing matrix.
 *
 * Collaborators are mocked at the SEAM (the authoritative account state, the
 * risk-geometry quote/contract-size proof and the durable profile row); the
 * SIZING MATH itself is the real production code under test and every
 * expected value is verified as an EXACT decimal string — the test never
 * uses JavaScript floating-point to assert sizing outputs.
 *
 * Matrix (§4):
 *   - happy path: lots = risk budget / (SL distance × contract size),
 *     clamped by profile cap + instrument max, normalized DOWN to the
 *     volume step; capital commitment = broker-required margin, while gross
 *     notional is retained only as sizing evidence
 *   - every missing/unprovable input → the TYPED fail-closed code
 *     (equity, free margin, currency, spec, contract size, stop loss,
 *     entry quote, profile) — NEVER a guessed volume
 *   - currency honesty: quote currency must equal the account currency
 *     (no invented FX conversion)
 *   - below-minimum: rounding UP to minLot would exceed the risk budget —
 *     typed rejection, never a round-up
 *   - step normalization rounds DOWN (conservative for risk)
 */

const USER = '11111111-1111-4111-8111-111111111111';
const CONN = '22222222-2222-4222-8222-222222222222';

const EURUSD_SPEC: BrokerInstrument = {
  symbol: 'EURUSD',
  description: 'Euro vs US Dollar',
  digits: 5,
  minLot: '0.01',
  maxLot: '10.00',
  lotStep: '0.01',
  contractSize: '100000',
};

const USDJPY_SPEC: BrokerInstrument = {
  symbol: 'USDJPY',
  description: 'US Dollar vs Japanese Yen',
  digits: 3,
  minLot: '0.01',
  maxLot: '10.00',
  lotStep: '0.01',
  contractSize: '100000',
};

const profileRow = (overrides: Partial<RiskProfile> = {}): RiskProfile =>
  ({
    userId: USER,
    maxTradeRiskPercent: '2.00',
    maxPositionSizeLot: '1.0000',
    maxLeverageAllowed: 30,
    ...overrides,
  }) as RiskProfile;

const accountState = (
  overrides: Partial<{
    balance: string;
    equity: string;
    freeMargin: string;
    currency: string;
  }> = {},
) => ({
  balance: '10000.00',
  equity: '10000.00',
  freeMargin: '9500.00',
  currency: 'USD',
  ...overrides,
});

const geometry = (
  overrides: Partial<{
    contractSize: ExactDecimal | null;
    freshQuote: ExactDecimal | null;
    instrumentSpec: BrokerInstrument | null;
  }> = {},
) => ({
  contractSize: ExactDecimal.parse('100000'),
  freshQuote: ExactDecimal.parse('1.08500'),
  quoteRef: { source: 'M1' },
  instrumentSpec: EURUSD_SPEC,
  ...overrides,
});

describe('PositionSizingService — deterministic fail-closed sizing (Round 6 §4)', () => {
  let service: PositionSizingService;
  let brokerService: {
    getBrokerAccountState: jest.Mock;
    getCurrentPriceForConnection: jest.Mock;
    getRequiredMargin: jest.Mock;
    findConnectionById: jest.Mock;
  };
  let orderGeometry: { resolveOrderGeometry: jest.Mock };
  let profileRepo: { findOne: jest.Mock };

  const baseParams = (
    overrides: Partial<{
      userId: string;
      brokerConnectionId: string;
      instrument: string;
      direction: 'BUY' | 'SELL';
      entryType: 'MARKET' | 'LIMIT';
      requestedEntryPrice: string | null;
      stopLoss: string | null;
      requestedLotUpperBound: string;
    }> = {},
  ) => ({
    userId: USER,
    brokerConnectionId: CONN,
    instrument: 'EURUSD',
    direction: 'BUY' as const,
    entryType: 'MARKET' as const,
    requestedEntryPrice: null,
    stopLoss: '1.07500',
    requestedLotUpperBound: '10.00',
    ...overrides,
  });

  beforeEach(() => {
    brokerService = {
      getBrokerAccountState: jest.fn().mockResolvedValue(accountState()),
      getCurrentPriceForConnection: jest.fn().mockResolvedValue(null),
      findConnectionById: jest.fn().mockResolvedValue({ accountType: 'DEMO' }),
      getRequiredMargin: jest
        .fn()
        .mockImplementation(async (_connectionId: string, params: { lotSize: string }) => {
          const lotMargins: Record<string, string> = {
            '0.01': '10.85',
            '0.1': '108.50',
            '0.2': '217.00',
            '0.25': '271.25',
            '0.256': '277.76',
          };
          return lotMargins[params.lotSize] ?? '217.00';
        }),
    };
    orderGeometry = {
      resolveOrderGeometry: jest.fn().mockResolvedValue(geometry()),
    };
    profileRepo = { findOne: jest.fn().mockResolvedValue(profileRow()) };
    service = new PositionSizingService(
      brokerService as unknown as BrokerService,
      orderGeometry as unknown as RiskOrderGeometryService,
      profileRepo as never,
    );
  });

  describe('account-authorized larger LIVE sizing with a simulated broker', () => {
    const connection = {
      id: CONN,
      userId: USER,
      logicalAccountKey: 'USD-TEST-LIVE',
      brokerId: 'pepperstone-ctrader',
      providerBrokerIdentity: 'pepperstone',
      accountType: 'LIVE',
      accountCurrency: 'USD',
      accountLeverage: 30,
    };
    function prepare(cap: string | undefined, freeMargin = '95000') {
      brokerService.findConnectionById.mockResolvedValue(connection);
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ balance: '100000', equity: '100000', freeMargin }),
      );
      brokerService.getRequiredMargin.mockImplementation(
        async (_connectionId: string, { lotSize }: { lotSize: string }) =>
          ExactDecimal.parse(lotSize).mul(ExactDecimal.parse('1000')).toString(),
      );
      profileRepo.findOne.mockResolvedValue(
        profileRow({
          revision: 7,
          riskAcknowledgementAccepted: true,
          approvedLiveRiskPolicy: {
            brokerConnectionId: CONN,
            logicalAccountKey: connection.logicalAccountKey,
            profileRevision: 7,
            currencyExposureReducePercent: 2,
            currencyExposureBlockPercent: 3,
            policy: {
              version: 1,
              maxTradeRiskPercent: '2',
              maxDailyLossPercent: '4',
              maxEffectiveLeverage: 30,
              preferredLots: '0.1',
              maxLotsPerOrder: cap,
            },
          },
        }),
      );
    }
    it.each([
      [undefined, '10', '1'],
      ['10', '0.01', '0.01'],
      ['10', '0.10', '0.1'],
      ['10', '4', '4'],
      ['10', '10', '10'],
      ['4', '10', '4'],
    ])('cap %s and signal %s produce %s only when supported', async (cap, signal, expected) => {
      prepare(cap);
      const sized = await service.sizePosition(
        baseParams({
          requestedLotUpperBound: signal,
          stopLoss: '1.084',
        }),
      );
      expect(sized.lots).toBe(expected);
      expect(sized.inputs.liveMicroPilotEnvelope).toMatchObject({ maxLots: cap ?? '1' });
    });

    it('uses the largest valid increment when margin cannot carry the signal', async () => {
      prepare('10', '4375');
      const sized = await service.sizePosition(baseParams({ stopLoss: '1.084' }));
      expect(sized.lots).toBe('4.37');
      expect(sized.allocatedCapital).toBe('4370');
    });

    it('does not inherit another broker connection’s larger cap', async () => {
      prepare('10');
      brokerService.findConnectionById.mockResolvedValue({
        ...connection,
        logicalAccountKey: 'OTHER',
      });
      const sized = await service.sizePosition(baseParams({ stopLoss: '1.084' }));
      expect(sized.lots).toBe('1');
    });
  });

  // ─── The sizing math (exact strings, never floats) ──────────────────────

  describe('sizing math', () => {
    it('computes risk-budget lots, clamps and normalizes exactly', async () => {
      // equity 10000 × 2% = 200 risk; SL distance |1.085 − 1.075| = 0.010;
      // risk per lot = 0.010 × 100000 = 1000 → 200/1000 = 0.20 lots;
      // gross notional = 0.20 × 100000 × 1.085 = 21700, but at the
      // adapter's margin rules only 217.00 is capital committed.
      const sized = await service.sizePosition(baseParams());

      expect(sized.lots).toBe('0.2');
      expect(sized.allocatedCapital).toBe('217');
      expect(sized.accountCurrency).toBe('USD');
      expect(sized.entryPrice).toBe('1.085');
      expect(sized.inputs.riskAmount).toBe('200');
      expect(sized.inputs.stopLossDistance).toBe('0.01');
      expect(sized.inputs.lotsByRiskBudget).toBe('0.2');
      expect(sized.inputs.entryPriceSource).toBe('MARKET_QUOTE');
      expect(sized.inputs.contractSize).toBe('100000');
      expect(sized.inputs.minLot).toBe('0.01');
      expect(sized.inputs.grossNotional).toBe('21700');
      expect(sized.inputs.requiredMargin).toBe('217');
      expect(sized.inputs.computedAt).toBeTruthy();
      expect(orderGeometry.resolveOrderGeometry).toHaveBeenCalledWith(
        expect.objectContaining({
          instrument: 'EURUSD',
          direction: 'BUY',
          needFreshQuote: true,
        }),
      );
    });

    it('reserves margin rather than leveraged notional so a 1,000 USD AI allocation can admit normal FX sizing', async () => {
      brokerService.getRequiredMargin.mockResolvedValue('110.15');
      const sized = await service.sizePosition(baseParams({ stopLoss: '1.07500' }));

      expect(sized.allocatedCapital).toBe('110.15');
      expect(ExactDecimal.parse(sized.inputs.grossNotional).gt(ExactDecimal.parse('1000'))).toBe(
        true,
      );
      expect(ExactDecimal.parse(sized.allocatedCapital).lt(ExactDecimal.parse('1000'))).toBe(true);
    });

    it('steps a qualified volume down to the largest broker-margin-affordable lot instead of rejecting the trade', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ balance: '645.53', equity: '645.53', freeMargin: '645.53' }),
      );
      profileRepo.findOne.mockResolvedValue(
        profileRow({ maxTradeRiskPercent: '2.00', maxLeverageAllowed: 50 }),
      );
      brokerService.getRequiredMargin.mockImplementation(
        async (_connectionId: string, params: { lotSize: string }) =>
          ExactDecimal.parse(params.lotSize).mul(ExactDecimal.parse('4475.35')).toFixed(2, 'UP'),
      );

      const sized = await service.sizePosition(
        baseParams({ stopLoss: '1.08440', requestedLotUpperBound: '0.20' }),
      );

      expect(sized.lots).toBe('0.14');
      expect(sized.allocatedCapital).toBe('626.55');
      expect(ExactDecimal.parse(sized.allocatedCapital).lte(ExactDecimal.parse('645.53'))).toBe(
        true,
      );
    });

    it('allows promoted DEMO sizing to fall below preferred 0.20 when broker margin requires it', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ balance: '645.53', equity: '645.53', freeMargin: '645.53' }),
      );
      profileRepo.findOne.mockResolvedValue(
        profileRow({ maxTradeRiskPercent: '2.00', maxLeverageAllowed: 50 }),
      );
      brokerService.getRequiredMargin.mockImplementation(
        async (_connectionId: string, params: { lotSize: string }) =>
          ExactDecimal.parse(params.lotSize).mul(ExactDecimal.parse('4475.35')).toFixed(2, 'UP'),
      );

      const sized = await service.sizePosition({
        ...baseParams({ stopLoss: '1.08440', requestedLotUpperBound: '0.20' }),
        paperAllocationSizing: {
          executionMode: 'FULL_AUTO',
          allocatedCapital: '900',
          confidenceTier: 'BASE',
          minimumExecutableLot: '0.20',
        },
      });

      expect(sized.lots).toBe('0.14');
      expect(sized.allocatedCapital).toBe('626.55');
    });

    it('normalizes DOWN to the instrument volume step (0.2567 → 0.25 at step 0.01)', async () => {
      // risk 200 / (0.00775 × 100000) = 0.25806451... → step-down → 0.25
      const sized = await service.sizePosition(baseParams({ stopLoss: '1.07725' }));
      expect(sized.lots).toBe('0.25');
    });

    it('clamps to the instrument maxLot', async () => {
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({ instrumentSpec: { ...EURUSD_SPEC, maxLot: '0.10' } }),
      );
      const sized = await service.sizePosition(baseParams());
      expect(sized.lots).toBe('0.1');
    });

    it('clamps to the profile maxPositionSizeLot', async () => {
      profileRepo.findOne.mockResolvedValue(profileRow({ maxPositionSizeLot: '0.1000' }));
      const sized = await service.sizePosition(baseParams());
      expect(sized.lots).toBe('0.1');
      expect(sized.inputs.profileMaxPositionSizeLot).toBe('0.1');
    });

    it('never upsizes beyond the AI-requested lot ceiling', async () => {
      const sized = await service.sizePosition(baseParams({ requestedLotUpperBound: '0.01' }));
      expect(sized.inputs.lotsByRiskBudget).toBe('0.2');
      expect(sized.inputs.requestedLotUpperBound).toBe('0.01');
      expect(sized.lots).toBe('0.01');
      expect(sized.allocatedCapital).toBe('10.85');
    });

    it('steps a qualified EURUSD size down to the largest lot strictly below the leverage ceiling', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({
          currency: 'EUR',
          equity: '953.38',
          balance: '953.38',
          freeMargin: '953.38',
        }),
      );
      brokerService.getRequiredMargin.mockResolvedValue('735.00');

      const sized = await service.sizePosition(
        baseParams({
          direction: 'SELL',
          stopLoss: '1.08550',
          requestedLotUpperBound: '0.30',
        }),
      );

      expect(sized.lots).toBe('0.28');
      expect(sized.inputs.maxLeverageAllowed).toBe('30');
      expect(sized.inputs.lotsByLeverageCeiling).toBe('0.28');
      expect(
        ExactDecimal.parse(sized.inputs.finalEffectiveLeverage).lt(ExactDecimal.parse('30')),
      ).toBe(true);
    });

    it('steps down one lot increment when the requested size lands exactly on the leverage limit', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({
          currency: 'EUR',
          equity: '1000.00',
          balance: '1000.00',
          freeMargin: '1000.00',
        }),
      );
      brokerService.getRequiredMargin.mockResolvedValue('725.00');

      const sized = await service.sizePosition(
        baseParams({
          direction: 'SELL',
          stopLoss: '1.08550',
          requestedLotUpperBound: '0.30',
        }),
      );

      expect(sized.lots).toBe('0.29');
      expect(sized.inputs.lotsByLeverageCeiling).toBe('0.29');
      expect(
        ExactDecimal.parse(sized.inputs.finalEffectiveLeverage).lt(ExactDecimal.parse('30')),
      ).toBe(true);
    });

    it('uses the REQUESTED price for LIMIT entries', async () => {
      const sized = await service.sizePosition({
        ...baseParams(),
        entryType: 'LIMIT',
        requestedEntryPrice: '1.08000',
        stopLoss: '1.07000',
      });
      expect(sized.entryPrice).toBe('1.08');
      expect(sized.inputs.entryPriceSource).toBe('REQUESTED_LIMIT');
      // risk 200 / (0.01 × 100000) = 0.2 lots; gross notional is 21600,
      // while the adapter-proved margin remains the capital commitment.
      expect(sized.lots).toBe('0.2');
      expect(sized.allocatedCapital).toBe('217');
      expect(sized.inputs.grossNotional).toBe('21600');
    });
  });

  // ─── Round 7.1 (P1): volume-step + equality boundaries ──────────────────

  describe('Round 7.1 (P1): volume-step + equality boundaries', () => {
    it('exotic lotStep 0.001: a 0.2567… risk-budget volume floors to 0.256 (step-down, never rounded up)', async () => {
      // distance |1.085 − 1.07721| = 0.00779 → risk per lot = 779 →
      // 200 / 779 = 0.2567394… → floor at step 0.001 → 0.256.
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({ instrumentSpec: { ...EURUSD_SPEC, lotStep: '0.001' } }),
      );
      const sized = await service.sizePosition(baseParams({ stopLoss: '1.07721' }));
      expect(sized.lots).toBe('0.256');
      expect(sized.inputs.lotStep).toBe('0.001');
      expect(sized.inputs.lotsByRiskBudget).toBe('0.2567394');
      expect(sized.inputs.lotsBeforeStepNormalization).toBe('0.2567394');
    });

    it('coarse lotStep 0.1: a 0.25806451… risk-budget volume floors to 0.2 (the same budget sizes smaller at a coarser step)', async () => {
      // distance |1.085 − 1.07725| = 0.00775 → risk per lot = 775 →
      // 200 / 775 = 0.25806451… → floor at step 0.1 → 0.2. (Canonical form
      // strips the trailing zero: 0.2580645.)
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({ instrumentSpec: { ...EURUSD_SPEC, lotStep: '0.1' } }),
      );
      const sized = await service.sizePosition(baseParams({ stopLoss: '1.07725' }));
      expect(sized.lots).toBe('0.2');
      expect(sized.inputs.lotStep).toBe('0.1');
    });

    it('equality boundary: lotsByRiskBudget EXACTLY equal to the instrument maxLot stays at maxLot (no off-by-one clamp)', async () => {
      // Default budget computes exactly 0.2 lots; a maxLot of exactly 0.20
      // must clamp to ITSELF — an equality boundary must never lose a step.
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({ instrumentSpec: { ...EURUSD_SPEC, maxLot: '0.20' } }),
      );
      const sized = await service.sizePosition(baseParams());
      expect(sized.inputs.lotsByRiskBudget).toBe('0.2');
      expect(sized.lots).toBe('0.2');
      expect(sized.lots).toBe(sized.inputs.maxLot);
    });

    it('equality boundary: lotsByRiskBudget EXACTLY equal to profileMaxLots stays at profileMaxLots (no off-by-one clamp)', async () => {
      profileRepo.findOne.mockResolvedValue(profileRow({ maxPositionSizeLot: '0.2000' }));
      const sized = await service.sizePosition(baseParams());
      expect(sized.inputs.lotsByRiskBudget).toBe('0.2');
      expect(sized.lots).toBe('0.2');
      expect(sized.lots).toBe(sized.inputs.profileMaxPositionSizeLot);
    });

    it('minLot == lotStep: an exactly-minimum risk-budget volume IS allowed (minimum-exact sizing)', async () => {
      // equity 100 × 2% = 2 risk; distance |1.085 − 1.083| = 0.002 →
      // risk per lot = 200 → 2 / 200 = exactly 0.01 lots = minLot = lotStep.
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ equity: '100.00', balance: '100.00' }),
      );
      const sized = await service.sizePosition(baseParams({ stopLoss: '1.08300' }));
      expect(sized.inputs.lotsByRiskBudget).toBe('0.01');
      expect(sized.lots).toBe('0.01');
      expect(sized.lots).toBe(sized.inputs.minLot);
    });

    it('pathological spec minLot > maxLot: typed POSITION_SIZE_BELOW_MINIMUM (pin current behavior — the spec itself is inconsistent)', async () => {
      // A self-contradictory instrument spec (minLot 0.50 > maxLot 0.10) can
      // never admit a volume: the clamp lands at/below maxLot < minLot, so
      // the typed below-minimum rejection fires. NOTE: this pins CURRENT
      // behavior — a dedicated INSTRUMENT_SPEC_INCONSISTENT code would be
      // cleaner, but no such distinction exists today and the sizing never
      // invents a volume for an unprovable spec.
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({
          instrumentSpec: { ...EURUSD_SPEC, minLot: '0.50', maxLot: '0.10' },
        }),
      );
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'POSITION_SIZE_BELOW_MINIMUM',
      });
    });
  });

  // ─── Typed fail-closed matrix — a missing input NEVER guesses a volume ──

  describe('typed fail-closed guards', () => {
    it('EQUITY_UNPROVABLE when no authoritative account state exists (§1c)', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(null);
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'EQUITY_UNPROVABLE',
      });
    });

    it('EQUITY_UNPROVABLE when equity is not a provable positive decimal', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(accountState({ equity: '0' }));
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'EQUITY_UNPROVABLE',
      });
    });

    it('FREE_MARGIN_UNPROVABLE when free margin is unparseable', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(accountState({ freeMargin: 'n/a' }));
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'FREE_MARGIN_UNPROVABLE',
      });
    });

    it('ACCOUNT_CURRENCY_UNPROVABLE for a non-ISO currency', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(accountState({ currency: 'us' }));
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'ACCOUNT_CURRENCY_UNPROVABLE',
      });
    });

    it('RISK_PROFILE_UNPROVABLE when no profile row exists', async () => {
      profileRepo.findOne.mockResolvedValue(null);
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'RISK_PROFILE_UNPROVABLE',
      });
    });

    it('RISK_BUDGET_UNPARSEABLE when the risk percent is not provable', async () => {
      profileRepo.findOne.mockResolvedValue(profileRow({ maxTradeRiskPercent: '0' }));
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'RISK_BUDGET_UNPARSEABLE',
      });
    });

    it('REQUIRED_MARGIN_UNPROVABLE when the broker cannot prove capital consumption', async () => {
      brokerService.getRequiredMargin.mockResolvedValue(null);
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'REQUIRED_MARGIN_UNPROVABLE',
      });
    });

    it('CONTRACT_SIZE_UNPROVABLE when the seam cannot prove it', async () => {
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({ contractSize: null, instrumentSpec: null }),
      );
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'CONTRACT_SIZE_UNPROVABLE',
      });
    });

    it('INSTRUMENT_SPEC_UNPROVABLE when the spec is missing', async () => {
      orderGeometry.resolveOrderGeometry.mockResolvedValue(geometry({ instrumentSpec: null }));
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'INSTRUMENT_SPEC_UNPROVABLE',
      });
    });

    it('ENTRY_PRICE_UNPROVABLE for a MARKET entry without a fresh quote', async () => {
      orderGeometry.resolveOrderGeometry.mockResolvedValue(geometry({ freshQuote: null }));
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'ENTRY_PRICE_UNPROVABLE',
      });
    });

    it('STOP_LOSS_REQUIRED when the decision carries no stop', async () => {
      await expect(service.sizePosition(baseParams({ stopLoss: null }))).rejects.toMatchObject({
        code: 'STOP_LOSS_REQUIRED',
      });
    });

    it('STOP_LOSS_DISTANCE_INVALID when the stop equals the entry', async () => {
      await expect(service.sizePosition(baseParams({ stopLoss: '1.08500' }))).rejects.toMatchObject(
        { code: 'STOP_LOSS_DISTANCE_INVALID' },
      );
    });

    it('sizes USDJPY for a USD account using the proven entry as USD-to-JPY conversion', async () => {
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({
          contractSize: ExactDecimal.parse('100000'),
          freshQuote: ExactDecimal.parse('150.000'),
          instrumentSpec: USDJPY_SPEC,
        }),
      );
      brokerService.getRequiredMargin.mockResolvedValue('600.00');

      const result = await service.sizePosition(
        baseParams({
          instrument: 'USDJPY',
          stopLoss: '149.500',
        }),
      );

      expect(result.lots).toBe('0.6');
      expect(result.inputs.riskAmount).toBe('200');
      expect(result.inputs.baseCurrency).toBe('USD');
      expect(result.inputs.quoteCurrency).toBe('JPY');
      expect(result.inputs.riskAmountInQuoteCurrency).toBe('30000');
      expect(result.inputs.riskCurrencyConversion).toBe('ACCOUNT_IS_BASE_USING_ENTRY');
      expect(result.inputs.lotsByRiskBudget).toBe('0.6');
      expect(result.inputs.requiredMargin).toBe('600');
    });

    it('sizes a third-currency FX pair using a fresh direct broker conversion quote', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ currency: 'EUR', equity: '10000.00', balance: '10000.00' }),
      );
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({
          contractSize: ExactDecimal.parse('100000'),
          freshQuote: ExactDecimal.parse('150.000'),
          instrumentSpec: USDJPY_SPEC,
        }),
      );
      brokerService.getCurrentPriceForConnection.mockResolvedValue({
        instrument: 'EURJPY',
        bid: '162.000',
        ask: '162.020',
        spread: '0.020',
        timestamp: new Date(),
      });

      const result = await service.sizePosition(
        baseParams({ instrument: 'USDJPY', stopLoss: '149.500' }),
      );

      expect(brokerService.getCurrentPriceForConnection).toHaveBeenCalledWith(
        USER,
        CONN,
        'EURJPY',
        { propagateProviderError: true },
      );
      expect(result.lots).toBe('0.64');
      expect(result.inputs.riskAmount).toBe('200');
      expect(result.inputs.riskAmountInQuoteCurrency).toBe('32400');
      expect(result.inputs.riskCurrencyConversion).toBe('ACCOUNT_TO_QUOTE_USING_BROKER_BID');
      expect(result.inputs.riskCurrencyConversionInstrument).toBe('EURJPY');
      expect(result.inputs.riskCurrencyConversionRate).toBe('162');
    });

    it('uses fresh cached broker-native conversion evidence before requesting another provider quote', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ currency: 'EUR', equity: '10000.00', balance: '10000.00' }),
      );
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({
          contractSize: ExactDecimal.parse('100000'),
          freshQuote: ExactDecimal.parse('150.000'),
          instrumentSpec: USDJPY_SPEC,
        }),
      );
      brokerService.getCurrentPriceForConnection.mockResolvedValue(null);
      const fxConversion = {
        resolveCachedBid: jest.fn().mockResolvedValue({
          rate: '165',
          path: ['EURUSD', 'USDJPY'],
          source: 'BROKER_NATIVE_CACHE_USD_BRIDGE',
          observedAt: new Date(),
        }),
      };
      const cachedService = new PositionSizingService(
        brokerService as unknown as BrokerService,
        orderGeometry as unknown as RiskOrderGeometryService,
        profileRepo as never,
        { get: jest.fn().mockReturnValue(fxConversion) } as never,
      );

      const result = await cachedService.sizePosition(
        baseParams({ instrument: 'USDJPY', stopLoss: '149.500' }),
      );

      expect(fxConversion.resolveCachedBid).toHaveBeenCalledWith(
        CONN,
        'EUR',
        'JPY',
        expect.any(Date),
      );
      expect(brokerService.getCurrentPriceForConnection).not.toHaveBeenCalled();
      expect(result.lots).toBe('0.66');
      expect(result.inputs.riskCurrencyConversion).toBe(
        'ACCOUNT_TO_QUOTE_USING_BROKER_NATIVE_EVIDENCE',
      );
      expect(result.inputs.riskCurrencyConversionInstrument).toBe('EURUSD>USDJPY');
      expect(result.inputs.riskCurrencyConversionRate).toBe('165');
    });

    it('CURRENCY_MISMATCH when a third-currency conversion quote cannot be proven', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(accountState({ currency: 'EUR' }));
      brokerService.getCurrentPriceForConnection.mockResolvedValue(null);
      await expect(
        service.sizePosition(baseParams({ instrument: 'GBPJPY' })),
      ).rejects.toMatchObject({ code: 'CURRENCY_MISMATCH' });
    });

    it('CURRENCY_MISMATCH for non-standard symbols whose quote currency cannot be proven', async () => {
      await expect(service.sizePosition(baseParams({ instrument: 'XAU' }))).rejects.toMatchObject({
        code: 'CURRENCY_MISMATCH',
      });
    });

    it('POSITION_SIZE_BELOW_MINIMUM — rounding UP to minLot would exceed the risk budget', async () => {
      // equity 1000 × 2% = 20 risk; per lot = 0.01 × 100000 = 1000 → 0.02
      // lots — a nonzero volume below the 0.10 minimum. NEVER rounded up
      // (rounding up would exceed the risk budget).
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ equity: '1000.00', balance: '1000.00' }),
      );
      orderGeometry.resolveOrderGeometry.mockResolvedValue(
        geometry({ instrumentSpec: { ...EURUSD_SPEC, minLot: '0.10' } }),
      );
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'POSITION_SIZE_BELOW_MINIMUM',
      });
    });

    it('rejects below the broker minimum when the account cannot afford a volume step', async () => {
      brokerService.getBrokerAccountState.mockResolvedValue(
        accountState({ equity: '0.50', balance: '0.50' }),
      );
      await expect(service.sizePosition(baseParams())).rejects.toMatchObject({
        code: 'POSITION_SIZE_BELOW_MINIMUM',
      });
    });
  });

  // ─── Error shape ────────────────────────────────────────────────────────

  it('PositionSizingError carries the stable machine code + message', async () => {
    brokerService.getBrokerAccountState.mockResolvedValue(null);
    try {
      await service.sizePosition(baseParams());
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(PositionSizingError);
      expect((err as PositionSizingError).code).toBe('EQUITY_UNPROVABLE');
      expect((err as Error).message).toContain('EQUITY_UNPROVABLE');
    }
  });
});

describe('2026-11-12 Pepperstone DEMO cost-aware sizing pilot', () => {
  const testUser = '11111111-1111-4111-8111-111111111111';
  const testConnection = '22222222-2222-4222-8222-222222222222';
  const now = new Date();
  const quote = {
    contractSize: ExactDecimal.parse('100000'),
    freshQuote: ExactDecimal.parse('1.10931'),
    quoteRef: {
      bid: '1.10931',
      ask: '1.10941',
      observedAt: now.toISOString(),
      source: 'broker-current-price',
    },
    instrumentSpec: EURUSD_SPEC,
  };
  const paper = {
    executionMode: 'FULL_AUTO',
    allocatedCapital: '40000',
    confidenceTier: 'BASE' as const,
    minimumExecutableLot: '0.20',
    marketReferenceEntryPrice: '1.10930',
  };
  const params = {
    userId: testUser,
    brokerConnectionId: testConnection,
    instrument: 'EURUSD',
    direction: 'SELL' as const,
    entryType: 'MARKET' as const,
    requestedEntryPrice: null,
    stopLoss: '1.10980',
    requestedLotUpperBound: '2',
    paperAllocationSizing: paper,
  };
  function setup(
    brokerId = 'pepperstone-ctrader',
    fees: Array<{ sample_count: number; p90_fee_per_lot: string | null }> = [
      { sample_count: 12, p90_fee_per_lot: '6' },
    ],
  ) {
    const db = { query: jest.fn().mockResolvedValue(fees) };
    const module = { get: jest.fn((key: unknown) => (key === DataSource ? db : null)) };
    const broker = {
      getBrokerAccountState: jest.fn().mockResolvedValue({
        equity: '40000',
        freeMargin: '38000',
        balance: '40000',
        currency: 'USD',
      }),
      findConnectionById: jest.fn().mockResolvedValue({ brokerId, accountType: 'DEMO' }),
      getRequiredMargin: jest.fn().mockResolvedValue('2000'),
      getCurrentPriceForConnection: jest.fn().mockResolvedValue(null),
    };
    const orderGeometry = { resolveOrderGeometry: jest.fn().mockResolvedValue(quote) };
    const profileRepo = {
      findOne: jest
        .fn()
        .mockResolvedValue(profileRow({ maxPositionSizeLot: '100', maxLeverageAllowed: 30 })),
    };
    const service = new PositionSizingService(
      broker as unknown as BrokerService,
      orderGeometry as unknown as RiskOrderGeometryService,
      profileRepo as never,
      module as unknown as ModuleRef,
    );
    return { service, db, broker, orderGeometry };
  }

  it('uses P90 prior paid commission plus two broker-observed spreads to resize without blocking SELL entry', async () => {
    const { service, db, broker } = setup();
    const sized = await service.sizePosition(params);
    expect(sized.lots).toBe('1.31'); // original 2 lots * $50 / ($50 + 2*$10 spread + $6 fees)
    expect(sized.inputs.finalRiskAtStop).toBe('65.5');
    expect(sized.inputs.demoExecutionRiskEnvelope).toMatchObject({
      artifact: 'pepperstone-demo-cost-aware-risk-sizing-v1',
      originalLots: '2',
      adjustedLots: '1.31',
      initialGrossStopRisk: '100',
      conservativeEstimatedStopRisk: '99.56',
      observedSpread: '0.0001',
      historicalFeePerLot: '6',
      feeSource: 'SAME_SYMBOL',
      commissionIncluded: true,
      isGuaranteedMaximumLoss: false,
    });
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('closed_at < $4::timestamptz'),
      expect.any(Array),
    );
    expect(broker.getRequiredMargin).toHaveBeenCalledWith(
      testConnection,
      expect.objectContaining({ lotSize: '1.31' }),
    );
  });

  it('uses documented spread-only sizing when paid fee evidence is missing, without claiming commission is included', async () => {
    const { service } = setup('pepperstone-ctrader', [{ sample_count: 1, p90_fee_per_lot: '6' }]);
    const sized = await service.sizePosition(params);
    expect(sized.lots).toBe('1.42');
    expect(sized.inputs.demoExecutionRiskEnvelope).toMatchObject({
      commissionIncluded: false,
      feeSource: 'UNAVAILABLE',
      historicalFeePerLot: null,
      conservativeEstimatedStopRisk: '99.4',
      isGuaranteedMaximumLoss: false,
    });
  });

  it('keeps a 0.01-lot qualified DEMO probe when the actual account risk budget covers fee and spread', async () => {
    // Original 0.01 * $50/lot stop = $0.50. The prior algorithm made
    // $0.50 the *entire* cost budget, then divided by ($50 + spread +
    // broker commission) and rounded to ZERO on 0.01-lot steps.
    // Effective $40k account/0.25% risk budget is $100, so the
    // actual 0.01-lot all-in risk is affordable without rounding UP.
    const { service, broker, orderGeometry } = setup();
    const scopedProfile = profileRow({
      maxTradeRiskPercent: '0.25',
      maxPositionSizeLot: '100',
      maxLeverageAllowed: 30,
    });
    const seeded = service as any;
    // Test the real sizing code, with only its risk-profile collaborator
    // replaced. Broker account and contract specs remain native.
    seeded.profileRepo.findOne = jest.fn().mockResolvedValue(scopedProfile);
    orderGeometry.resolveOrderGeometry.mockResolvedValue({
      contractSize: ExactDecimal.parse('100000'),
      freshQuote: ExactDecimal.parse('0.68030'),
      quoteRef: {
        bid: '0.68029',
        ask: '0.68039',
        observedAt: new Date().toISOString(),
        source: 'broker-current-price',
      },
      instrumentSpec: { ...EURUSD_SPEC, symbol: 'AUDUSD' },
    });
    const sizing = await service.sizePosition({
      ...params,
      instrument: 'AUDUSD',
      direction: 'SELL',
      stopLoss: '0.68079',
      requestedLotUpperBound: '0.01',
      paperAllocationSizing: {
        ...paper,
        marketReferenceEntryPrice: '0.68029',
      },
    });
    expect(sizing.lots).toBe('0.01');
    expect(sizing.inputs.riskAmount).toBe('100');
    expect(sizing.inputs.finalRiskAtStop).toBe('0.5');
    expect(sizing.inputs.demoExecutionRiskEnvelope).toMatchObject({
      originalLots: '0.01',
      adjustedLots: '0.01',
      initialGrossStopRisk: '0.5',
      historicalFeePerLot: '6',
      commissionIncluded: true,
    });
    expect(
      ExactDecimal.parse(
        sizing.inputs.demoExecutionRiskEnvelope!.conservativeEstimatedStopRisk,
      ).lte(ExactDecimal.parse(sizing.inputs.riskAmount)),
    ).toBe(true);
    expect(broker.getRequiredMargin).toHaveBeenCalledWith(
      testConnection,
      expect.objectContaining({ instrument: 'AUDUSD', lotSize: '0.01' }),
    );
  });

  it('still declines minimum-lot DEMO when actual cost-inclusive risk cannot fit the budget', async () => {
    const { service, broker, orderGeometry } = setup();
    (service as any).profileRepo.findOne = jest
      .fn()
      .mockResolvedValue(profileRow({ maxTradeRiskPercent: '0.5', maxPositionSizeLot: '100' }));
    broker.getBrokerAccountState.mockResolvedValue({
      equity: '100',
      freeMargin: '100',
      balance: '100',
      currency: 'USD',
    });
    broker.getRequiredMargin.mockResolvedValue('2');
    orderGeometry.resolveOrderGeometry.mockResolvedValue({
      contractSize: ExactDecimal.parse('100000'),
      freshQuote: ExactDecimal.parse('0.68030'),
      quoteRef: {
        bid: '0.68029',
        ask: '0.68039',
        observedAt: new Date().toISOString(),
        source: 'broker-current-price',
      },
      instrumentSpec: { ...EURUSD_SPEC, symbol: 'AUDUSD' },
    });
    await expect(
      service.sizePosition({
        ...params,
        instrument: 'AUDUSD',
        direction: 'SELL',
        stopLoss: '0.68079',
        requestedLotUpperBound: '0.01',
        paperAllocationSizing: {
          ...paper,
          allocatedCapital: '100',
          marketReferenceEntryPrice: '0.68029',
        },
      }),
    ).rejects.toMatchObject({ code: 'POSITION_SIZE_BELOW_MINIMUM' });
  });

  it('never changes other brokers or LIVE sizing under the DEMO cost pilot', async () => {
    const { service, db } = setup('ctrader');
    const sized = await service.sizePosition(params);
    expect(sized.lots).toBe('2');
    expect(sized.inputs.demoExecutionRiskEnvelope).toBeUndefined();
    expect(db.query).not.toHaveBeenCalled();
  });
});
