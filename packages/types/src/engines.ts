/**
 * Multi-engine runtime shared types (web + mobile + api-client).
 */

export type EngineCodeLiteral = 'STANDARD_AI' | 'RAPID_SCALPING' | 'EXTENDED_SCALPING';

export type EngineEffectiveStatusLiteral = 'ACTIVE' | 'DRAINING' | 'SHADOW' | 'INACTIVE';

export interface EngineDescriptorView {
  code: EngineCodeLiteral;
  displayName: string;
  harvestWindowSeconds: readonly number[];
  defaultEnabled: boolean;
  modeEnvVar: string | null;
  researchStatus: string;
  liveExecutionPossible: false;
}

export interface EngineWindowConfigView {
  allowedHarvestWindowSeconds: readonly number[];
  harvestWindowSeconds: number;
}

export interface EngineConfigView {
  window: EngineWindowConfigView;
  batch: { requestedConcurrentPositions: number };
  lotSizing: { preference: 'RISK_BASED' | 'FIXED_LOTS'; fixedLots: string };
  profitTarget: {
    mode: 'FIXED_MONETARY' | 'RISK_ADJUSTED' | 'ADAPTIVE';
    fixedNetTarget: string;
    riskFraction: number;
    adaptiveGivebackMultiple: number;
  };
  apg: { profile: 'STANDARD' | 'MICRO' | 'EXTENDED'; enabled: boolean };
  recovery: {
    enabled: boolean;
    maxRecoverySeconds: number;
    maxConcurrentRecovery: number;
  };
  risk: { maxConcurrentPositions: number };
}

export interface EngineAccountConfigView {
  enabled: boolean;
  config: EngineConfigView;
  revision: number;
}

export interface EngineListView {
  engines: Array<
    EngineDescriptorView & {
      configs: { DEMO: EngineAccountConfigView; LIVE: EngineAccountConfigView };
    }
  >;
}

export interface EngineStatusView {
  engine: EngineCodeLiteral;
  accountType: 'DEMO' | 'LIVE';
  userEnabled: boolean;
  operatingMode: string;
  effectiveStatus: EngineEffectiveStatusLiteral;
  inactivityReasons: string[];
  researchStatus: string;
  liveExecutionPossible: false;
  config?: EngineConfigView;
}

export interface EngineStatusResponse {
  accountType: 'DEMO' | 'LIVE';
  operatingModes: Record<EngineCodeLiteral, string>;
  engines: EngineStatusView[];
}

export interface EngineUpsertRequest {
  accountType: 'DEMO' | 'LIVE';
  engine: EngineCodeLiteral;
  enabled: boolean;
  config?: Record<string, unknown>;
}

/** Per-strategy performance (assignment §11). */
export interface EnginePerformanceRow {
  engine: string;
  accountType: 'DEMO' | 'LIVE' | 'ALL';
  opened: number;
  closed: number;
  openNow: number;
  grossProfit: string;
  grossLoss: string;
  netRealized: string;
  floatingPnl: string;
  transactionCosts: string;
  winRate: string;
  averageHoldSeconds: string;
  profitFactor: string;
  expectancyPerTrade: string;
  maxDrawdown: string;
  maxAdverseExcursion: string;
  maxFavorableExcursion: string;
  peakSurrender: string;
  recoveryFrequency: string;
  recoveryHarvestRate: string;
  rejectedOrders: number;
}

export interface EnginePerformanceResponse {
  rows: EnginePerformanceRow[];
  instruments: Array<{
    engine: string;
    instrument: string;
    trades: number;
    netRealized: string;
  }>;
  /** Realized and floating are ALSO reported combined — losing open positions never hide. */
  combinedFloatingIncluded: true;
  generatedAt: string;
}
