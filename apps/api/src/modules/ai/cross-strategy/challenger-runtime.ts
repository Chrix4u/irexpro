/**
 * Independent V2 Challenger runtime contract (2026-12-02 V2 challenger
 * directive, section 8).
 *
 * The challenger must be comparable to V1 without being able to interfere with
 * it. This module defines and enforces that isolation as a pure contract:
 *
 *   - Independent identifiers: the challenger carries its own engine, model and
 *     strategy version ids, never V1's.
 *   - Identical inputs: a challenger decision records the SAME snapshot
 *     fingerprint V1 would consume, so the comparison is matched.
 *   - Separate attribution: every challenger decision is labelled CHALLENGER
 *     and can never be written into a V1 decision record.
 *   - Independent risk accounting: the challenger books to its own paper
 *     ledger; it cannot read, reserve or release a V1 allocation.
 *   - Shadow / paper only: LIVE is refused at the contract boundary. A
 *     challenger never inherits LIVE authority because V1 has it.
 *   - No duplicate ownership: one decision id owns at most one paper order.
 *
 * The contract is deliberately pure: it cannot submit, size or modify a broker
 * order. The runtime that uses it is responsible for calling
 * `assertChallengerIsolation` before any state change.
 */

export const CHALLENGER_RUNTIME_VERSION = 'irexpro-v2-challenger-runtime-v1';
export const CHALLENGER_ENGINE_ID = 'V2_CROSS_STRATEGY_ARBITER';
export const CHALLENGER_MODEL_VERSION = 'v2-challenger-model-uncalibrated-heuristic-v1';

export type ChallengerMode = 'SHADOW' | 'PAPER' | 'LIVE';

export type ChallengerRiskAccountKind = 'CHALLENGER_PAPER' | 'CHALLENGER_SHADOW' | 'V1_LIVE';

export interface ChallengerIdentity {
  engineId: typeof CHALLENGER_ENGINE_ID;
  runtimeVersion: typeof CHALLENGER_RUNTIME_VERSION;
  modelVersion: string;
  strategyVersion: string;
}

export interface ChallengerDecisionAttribution {
  challenger: ChallengerIdentity;
  decisionId: string;
  instrument: string;
  decisionTime: string;
  /** The SAME snapshot fingerprint V1 would consume for a matched comparison. */
  snapshotFingerprint: string;
  /** UNTRUSTED: LIVE is refused by the isolation contract, not by the type. */
  mode: ChallengerMode;
  /** Always CHALLENGER; never a V1 authority path. */
  attribution: 'CHALLENGER';
}

export interface ChallengerPaperOrder {
  orderId: string;
  decisionId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lots: number;
  openedAt: string;
  closedAt: string | null;
  netPnlUsd: number | null;
}

/**
 * UNTRUSTED risk-account shape: the isolation contract must be able to
 * receive (and refuse) a V1 live account or a V1 allocation reference, so the
 * wide type is accepted here and narrowed by `assertChallengerIsolation`.
 */
export interface ChallengerRiskAccount {
  accountId: string;
  kind: ChallengerRiskAccountKind;
  currency: string;
  startingBalanceUsd: number;
  /** Must be null for the challenger; any V1 pool reference is refused. */
  allocationPoolId: string | null;
}

export type IsolationViolation =
  | 'LIVE_MODE_REFUSED'
  | 'V1_RISK_ACCOUNT_REFUSED'
  | 'V1_ALLOCATION_REFERENCE_REFUSED'
  | 'DUPLICATE_DECISION_OWNERSHIP'
  | 'IDENTITY_MISMATCH'
  | 'MODE_ATTRIBUTION_MISMATCH';

export interface IsolationResult {
  allowed: boolean;
  violations: IsolationViolation[];
  detail: string[];
}

/**
 * Fail-closed isolation check. Any violation refuses the whole operation; the
 * caller must not partially apply a refused challenger action.
 */
export function assertChallengerIsolation(input: {
  mode: ChallengerMode;
  attribution: ChallengerDecisionAttribution;
  riskAccount: ChallengerRiskAccount;
  existingOrderForDecision?: ChallengerPaperOrder | null;
}): IsolationResult {
  const violations: IsolationViolation[] = [];
  const detail: string[] = [];

  if (input.mode === 'LIVE') {
    violations.push('LIVE_MODE_REFUSED');
    detail.push(
      'The challenger never holds LIVE authority; LIVE is refused at the contract boundary.',
    );
  }
  if (input.attribution.mode === 'LIVE') {
    violations.push('MODE_ATTRIBUTION_MISMATCH');
    detail.push('A challenger attribution can never carry LIVE mode.');
  }
  if (input.attribution.attribution !== 'CHALLENGER') {
    violations.push('IDENTITY_MISMATCH');
    detail.push('Challenger attribution must be CHALLENGER, never a V1 authority path.');
  }
  if (input.attribution.challenger.engineId !== CHALLENGER_ENGINE_ID) {
    violations.push('IDENTITY_MISMATCH');
    detail.push('Challenger engine id must be the independent V2 engine id.');
  }
  if (input.riskAccount.kind === 'V1_LIVE') {
    violations.push('V1_RISK_ACCOUNT_REFUSED');
    detail.push('The challenger cannot book into a V1 live risk account.');
  }
  if (input.riskAccount.allocationPoolId !== null) {
    violations.push('V1_ALLOCATION_REFERENCE_REFUSED');
    detail.push('The challenger must not reference a V1 allocation pool.');
  }
  if (input.mode === 'PAPER' && input.riskAccount.kind !== 'CHALLENGER_PAPER') {
    violations.push('V1_RISK_ACCOUNT_REFUSED');
    detail.push('PAPER mode requires the challenger paper risk account.');
  }
  if (input.mode === 'SHADOW' && input.riskAccount.kind !== 'CHALLENGER_SHADOW') {
    violations.push('V1_RISK_ACCOUNT_REFUSED');
    detail.push('SHADOW mode requires the challenger shadow risk account.');
  }
  if (input.existingOrderForDecision) {
    violations.push('DUPLICATE_DECISION_OWNERSHIP');
    detail.push(
      `Decision ${input.existingOrderForDecision.decisionId} already owns paper order ${input.existingOrderForDecision.orderId}.`,
    );
  }

  return {
    allowed: violations.length === 0,
    violations,
    detail,
  };
}

/**
 * Independent challenger paper ledger. It owns its own balance and order
 * book; it has no reference to any V1 position, allocation or account.
 */
export class ChallengerPaperLedger {
  readonly account: ChallengerRiskAccount;
  /** Keyed by DECISION id so duplicate ownership is impossible by construction. */
  private readonly orders = new Map<string, ChallengerPaperOrder>();

  constructor(account: ChallengerRiskAccount) {
    if (account.kind === 'V1_LIVE') {
      throw new Error('V1_RISK_ACCOUNT_REFUSED: challenger ledger cannot use a V1 account');
    }
    if (account.allocationPoolId !== null) {
      throw new Error(
        'V1_ALLOCATION_REFERENCE_REFUSED: challenger ledger cannot reference a V1 allocation pool',
      );
    }
    this.account = { ...account, allocationPoolId: null };
  }

  /**
   * Open one paper order for a decision. Refuses a second order for the same
   * decision (duplicate ownership) and refuses any non-challenger attribution.
   */
  open(input: {
    attribution: ChallengerDecisionAttribution;
    mode: ChallengerMode;
    direction: 'BUY' | 'SELL';
    lots: number;
  }): { order: ChallengerPaperOrder; isolation: IsolationResult } | { isolation: IsolationResult } {
    const isolation = assertChallengerIsolation({
      mode: input.mode,
      attribution: input.attribution,
      riskAccount: this.account,
      existingOrderForDecision: this.orders.get(input.attribution.decisionId) ?? null,
    });
    if (!isolation.allowed) return { isolation };
    const order: ChallengerPaperOrder = {
      orderId: `challenger-paper-${input.attribution.decisionId}`,
      decisionId: input.attribution.decisionId,
      instrument: input.attribution.instrument,
      direction: input.direction,
      lots: input.lots,
      openedAt: input.attribution.decisionTime,
      closedAt: null,
      netPnlUsd: null,
    };
    this.orders.set(order.decisionId, order);
    return { order, isolation };
  }

  close(orderId: string, netPnlUsd: number): ChallengerPaperOrder | null {
    for (const [decisionId, order] of this.orders) {
      if (order.orderId !== orderId) continue;
      if (order.closedAt != null) return null;
      const closed: ChallengerPaperOrder = {
        ...order,
        closedAt: new Date().toISOString(),
        netPnlUsd,
      };
      this.orders.set(decisionId, closed);
      return closed;
    }
    return null;
  }

  balance(): number {
    let balance = this.account.startingBalanceUsd;
    for (const order of this.orders.values()) {
      if (order.netPnlUsd != null) balance += order.netPnlUsd;
    }
    return balance;
  }

  openOrders(): ChallengerPaperOrder[] {
    return [...this.orders.values()].filter((order) => order.closedAt == null);
  }

  closedOrders(): ChallengerPaperOrder[] {
    return [...this.orders.values()].filter((order) => order.closedAt != null);
  }
}

export interface ChallengerComparisonRow {
  engine: 'V1_PRODUCTION_ROUTE' | 'V2_CROSS_STRATEGY_ARBITER';
  phase: string;
  trades: number;
  netPnlUsd: number;
  profitFactor: number | null;
  expectancyR: number | null;
  sharpeAnnualized: number | null;
  maxDrawdownUsd: number;
  balancedAccuracy: number | null;
}

/**
 * Build the comparison projection for the dashboard. Accepts the comparative
 * replay report and returns a flat, label-explicit table. Simulated figures are
 * labelled as such by the caller (the report carries its own caveats).
 */
export function buildChallengerComparison(report: {
  metrics: Record<string, Record<string, Record<string, unknown>>>;
}): ChallengerComparisonRow[] {
  const rows: ChallengerComparisonRow[] = [];
  for (const engine of ['V1_PRODUCTION_ROUTE', 'V2_CROSS_STRATEGY_ARBITER'] as const) {
    const phases = report.metrics[engine] ?? {};
    for (const [phase, metrics] of Object.entries(phases)) {
      rows.push({
        engine,
        phase,
        trades: Number(metrics.simulatedTrades ?? 0),
        netPnlUsd: Number(metrics.netPnlUsd ?? 0),
        profitFactor: metrics.profitFactor == null ? null : Number(metrics.profitFactor),
        expectancyR: metrics.expectancyR == null ? null : Number(metrics.expectancyR),
        sharpeAnnualized:
          metrics.sharpeAnnualized == null ? null : Number(metrics.sharpeAnnualized),
        maxDrawdownUsd: Number(metrics.maxDrawdownUsd ?? 0),
        balancedAccuracy:
          metrics.balancedAccuracy == null ? null : Number(metrics.balancedAccuracy),
      });
    }
  }
  return rows;
}
