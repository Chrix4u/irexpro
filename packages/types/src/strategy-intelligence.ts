/**
 * Frontend-safe Strategy Intelligence contract (directive 2026-12-02,
 * section 10). Read-only projection of the cross-strategy arbitration and
 * the six independent evaluator assessments. No broker credentials, no
 * private account economics, no execution authority: this view can never
 * place, size or modify orders.
 */

export type StrategyIntelligenceRecommendation = 'BUY' | 'SELL' | 'ABSTAIN' | 'WAIT';
export type StrategyIntelligenceEntryConfirmation = 'CONFIRMED' | 'PENDING' | 'REJECTED';
export type StrategyIntelligenceFamily =
  | 'TREND_CONTINUATION'
  | 'CONFIRMED_REVERSAL'
  | 'EARLY_TRANSITION';
export type StrategyIntelligenceProvenance =
  | 'BROKER_NATIVE'
  | 'VERIFIED_THIRD_PARTY'
  | 'SYNTHETIC'
  | 'PAPER_PROVIDER_SIMULATION';
export type StrategyIntelligenceArbitrationOutcome =
  | 'AUTHORIZE_CONTINUATION'
  | 'AUTHORIZE_REVERSAL'
  | 'ABSTAIN_CONFLICT_UNRESOLVED'
  | 'ABSTAIN_ALL_UNCERTAIN'
  | 'ABSTAIN_PULLBACK_NOT_REVERSAL'
  | 'ABSTAIN_COST_FLOOR_NOT_MET'
  | 'ABSTAIN_FAIL_CLOSED';

export interface StrategyIntelligenceAssessmentView {
  strategyId: string;
  family: StrategyIntelligenceFamily;
  recommendation: StrategyIntelligenceRecommendation;
  score: number;
  entryConfirmation: StrategyIntelligenceEntryConfirmation;
  trendStrength: number;
  trendExhaustion: number;
  marketStructure: {
    classification: string;
    direction: 'LONG' | 'SHORT' | 'NEUTRAL';
    trendState: string;
    reasons: string[];
    window: number | null;
  };
  afterCostExpectedR: number | null;
  /** null when no calibrated cohort exists — never fabricated. */
  calibratedProbability: number | null;
  calibrationBasis: string;
}

export interface StrategyIntelligenceArbitrationRuleTraceView {
  rule: string;
  detail: string;
  outcome: 'APPLY' | 'SKIP' | 'OBSERVE';
}

export interface StrategyIntelligenceArbitrationView {
  decision: 'BUY' | 'SELL' | 'ABSTAIN';
  outcome: StrategyIntelligenceArbitrationOutcome;
  selectedFamily: StrategyIntelligenceFamily | null;
  confidence: number;
  afterCostExpectedR: number | null;
  decisionId: string;
  snapshotFingerprint: string;
  ruleTrace: StrategyIntelligenceArbitrationRuleTraceView[];
  authorized: boolean;
}

export interface StrategyIntelligenceQuarantineView {
  blocked: boolean;
  reason: string;
  quarantinedPath: string | null;
  m1Route: string;
  strategyRoute: string | null;
  researchEvidencePreserved: boolean;
}

export interface StrategyIntelligenceWindowView {
  window: number;
  bars: number;
  available: boolean;
}

export interface StrategyIntelligenceDecisionView {
  instrument: string;
  direction: 'BUY' | 'SELL';
  route: string;
  barTime: string;
  evaluatedAt: string;
  executionAuthority: string;
  blockers: string[];
  crossStrategy: {
    snapshotFingerprint: string;
    provenance: StrategyIntelligenceProvenance;
    primaryWindow: number | null;
    complete: boolean;
    stalenessReasons: string[];
    dataCompleteness: {
      m1Available: number;
      m5Available: number;
      windows: StrategyIntelligenceWindowView[];
    };
    arbitration: StrategyIntelligenceArbitrationView;
    assessments: StrategyIntelligenceAssessmentView[];
  } | null;
  reversalQuarantine: StrategyIntelligenceQuarantineView | null;
}

export interface StrategyIntelligenceView {
  decisions: StrategyIntelligenceDecisionView[];
  readOnly: true;
  executionAuthority: 'NONE';
}
