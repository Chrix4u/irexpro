/**
 * IREX-APG-001 — Position Lifecycle: per-position isolated state machine.
 *
 * The guardian instantiates exactly ONE ApgPositionLifecycle per position, keyed
 * by positionId. Peak, recovery, pullback and decision state NEVER cross
 * positions (audit 00 §3.6). State is rebuilt from persisted telemetry after a
 * process restart (resume, not reset) so a restart cannot erase a peak.
 */
import {
  ApgBrokerMark,
  ApgPathTelemetry,
  ApgPositionFacts,
} from './apg-contracts';

export type ApgLifecyclePhase =
  | 'OPEN' // fresh, no peak yet
  | 'PEAK_NEW' // a new MFE was observed this tick
  | 'PULLBACK' // below peak, no recovery yet
  | 'RECOVERY' // rising back from a pullback trough
  | 'EXHAUSTION_WATCH' // pullback + adverse momentum evidence
  | 'REVERSAL_CONFIRMED' // structure break + adverse momentum + depth
  | 'THESIS_INVALIDATED' // entry thesis structurally failed
  | 'TERMINAL'; // position closed (guardian stops tracking)

export interface ApgRecoveryAttempt {
  /** Trough R when the recovery attempt started. */
  troughR: number;
  startedAtTick: string;
  /** Highest R reached during the attempt. */
  maxRDuringAttempt: number;
  resolved: boolean;
  resolvedReachedPeak: boolean;
}

export interface ApgLifecycleSnapshot {
  positionId: string;
  phase: ApgLifecyclePhase;
  peakR: number;
  peakPnl: number;
  peakObservedAt: Date | null;
  troughR: number;
  /** Deepest pullback from peak, in R (>= 0). */
  maxPullbackR: number;
  currentR: number;
  recoveryAttempts: ApgRecoveryAttempt[];
  ticksObserved: number;
  positionAgeMinutes: number;
  /** True when currentR is within tolerance of peakR (healthy). */
  nearPeak: boolean;
  lastTickAt: string | null;
}

/** Rebuildable, serializable state (evidence-grade, stored in decision rows). */
export interface ApgLifecycleState {
  positionId: string;
  peakPnl: number;
  peakObservedAt: Date | null;
  troughPnl: number;
  maxPullbackPnl: number;
  ticksObserved: number;
  recoveryAttempts: ApgRecoveryAttempt[];
  lastTickAt: string | null;
  lastPhase: ApgLifecyclePhase;
}

const NEAR_PEAK_TOLERANCE_R = 0.05;

export class ApgPositionLifecycle {
  private peakPnl: number;
  private peakObservedAt: Date | null;
  private troughPnl: number;
  private maxPullbackPnl: number;
  private ticksObserved: number;
  private recoveryAttempts: ApgRecoveryAttempt[] = [];
  private lastTickAt: string | null = null;
  private phase: ApgLifecyclePhase = 'OPEN';
  private recoveryHighWaterPnl = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly facts: ApgPositionFacts,
    restored?: ApgLifecycleState,
  ) {
    this.peakPnl = restored?.peakPnl ?? 0;
    this.peakObservedAt = restored?.peakObservedAt ?? null;
    this.troughPnl = restored?.troughPnl ?? 0;
    this.maxPullbackPnl = restored?.maxPullbackPnl ?? 0;
    this.ticksObserved = restored?.ticksObserved ?? 0;
    this.recoveryAttempts = restored?.recoveryAttempts ?? [];
    this.lastTickAt = restored?.lastTickAt ?? null;
    this.phase = restored?.lastPhase ?? 'OPEN';
    // Clamp restored telemetry to broker-observed truth if provided.
  }

  /** Seed from the deployed observer's persisted telemetry (restart resume). */
  seedFromTelemetry(telemetry: ApgPathTelemetry, lastObservedPnl?: number | null): void {
    this.peakPnl = Math.max(this.peakPnl, telemetry.maxFavorablePnl);
    this.troughPnl = Math.min(this.troughPnl, telemetry.maxAdversePnl);
    const latest = lastObservedPnl ?? null;
    this.maxPullbackPnl = Math.max(
      this.maxPullbackPnl,
      latest !== null
        ? Math.max(0, telemetry.maxFavorablePnl - latest)
        : 0,
    );
    if (!this.peakObservedAt && telemetry.peakObservedAt) {
      this.peakObservedAt = telemetry.peakObservedAt;
    }
  }

  get state(): ApgLifecycleState {
    return {
      positionId: this.facts.positionId,
      peakPnl: this.peakPnl,
      peakObservedAt: this.peakObservedAt,
      troughPnl: this.troughPnl,
      maxPullbackPnl: this.maxPullbackPnl,
      ticksObserved: this.ticksObserved,
      recoveryAttempts: this.recoveryAttempts,
      lastTickAt: this.lastTickAt,
      lastPhase: this.phase,
    };
  }

  /**
   * Advance one tick with the verified broker mark. Returns the snapshot used
   * by features/detectors. `riskPnl` may be null (unprovable) — R quantities
   * are then null and decisions degrade fail-closed upstream.
   */
  tick(mark: ApgBrokerMark, riskPnl: number | null, now: Date): ApgLifecycleSnapshot {
    this.ticksObserved += 1;
    this.lastTickAt = now.toISOString();
    const currentPnl = mark.netPnl;
    const previousPeak = this.peakPnl;
    const isNewPeak = currentPnl > previousPeak;
    if (isNewPeak) {
      this.peakPnl = currentPnl;
      this.peakObservedAt = mark.markObservedAt ?? now;
      // A new peak resolves any open recovery attempt as successful.
      const open = this.recoveryAttempts.find((a) => !a.resolved);
      if (open) {
        open.resolved = true;
        open.resolvedReachedPeak = true;
        open.maxRDuringAttempt = Math.max(open.maxRDuringAttempt, this.toR(currentPnl, riskPnl) ?? 0);
      }
      this.phase = 'PEAK_NEW';
      this.recoveryHighWaterPnl = Number.NEGATIVE_INFINITY;
    } else {
      this.troughPnl = Math.min(this.troughPnl, currentPnl);
      const pullback = Math.max(0, this.peakPnl - currentPnl);
      this.maxPullbackPnl = Math.max(this.maxPullbackPnl, pullback);
      const rising = currentPnl > this.troughPnl && pullback > 0;
      if (rising) {
        let open = this.recoveryAttempts.find((a) => !a.resolved);
        if (!open) {
          open = {
            troughR: this.toR(this.troughPnl, riskPnl) ?? 0,
            startedAtTick: now.toISOString(),
            maxRDuringAttempt: this.toR(currentPnl, riskPnl) ?? 0,
            resolved: false,
            resolvedReachedPeak: false,
          };
          this.recoveryAttempts.push(open);
          if (this.recoveryAttempts.length > 8) this.recoveryAttempts.shift();
        }
        const currentAttemptR = this.toR(currentPnl, riskPnl) ?? 0;
        open.maxRDuringAttempt = Math.max(open.maxRDuringAttempt, currentAttemptR);
        this.phase = 'RECOVERY';
      } else if (pullback > 0) {
        this.phase = 'PULLBACK';
      } else {
        this.phase = 'OPEN';
      }
    }
    // EXHAUSTION/REVERSAL/THESIS phases are set by the detectors each tick;
    // without detector input the lifecycle reports the price-path phase only.
    // Detector-set phases persist for exactly one tick: unless re-confirmed
    // (detectors call markExhaustion/markReversalConfirmed/markThesisInvalidated
    // BEFORE the NEXT tick()), revert to the price-path phase here.
    const phaseNow = this.currentPhase();
    if (
      phaseNow === 'EXHAUSTION_WATCH' ||
      phaseNow === 'REVERSAL_CONFIRMED' ||
      phaseNow === 'THESIS_INVALIDATED'
    ) {
      this.phase = this.phaseFromPrice(currentPnl, riskPnl);
    }
    return this.snapshot(mark, riskPnl, now);
  }

  markExhaustion(): void {
    if (this.phase !== 'TERMINAL') this.phase = 'EXHAUSTION_WATCH';
  }

  markReversalConfirmed(): void {
    if (this.phase !== 'TERMINAL') this.phase = 'REVERSAL_CONFIRMED';
  }

  markThesisInvalidated(): void {
    if (this.phase !== 'TERMINAL') this.phase = 'THESIS_INVALIDATED';
  }

  markTerminal(): void {
    this.phase = 'TERMINAL';
  }

  /** Widening read (defeats control-flow narrowing for the phase revert check). */
  private currentPhase(): ApgLifecyclePhase {
    return this.phase as ApgLifecyclePhase;
  }

  private phaseFromPrice(currentPnl: number, _riskPnl: number | null): ApgLifecyclePhase {
    const pullback = Math.max(0, this.peakPnl - currentPnl);
    if (pullback > 0) return currentPnl > this.troughPnl ? 'RECOVERY' : 'PULLBACK';
    return 'OPEN';
  }

  private snapshot(mark: ApgBrokerMark, riskPnl: number | null, now: Date): ApgLifecycleSnapshot {
    const currentR = this.toR(mark.netPnl, riskPnl);
    const peakR = this.toR(this.peakPnl, riskPnl);
    return {
      positionId: this.facts.positionId,
      phase: this.phase,
      peakR: peakR ?? 0,
      peakPnl: this.peakPnl,
      peakObservedAt: this.peakObservedAt,
      troughR: this.toR(this.troughPnl, riskPnl) ?? 0,
      maxPullbackR: this.toR(this.maxPullbackPnl, riskPnl) ?? 0,
      currentR: currentR ?? 0,
      recoveryAttempts: this.recoveryAttempts,
      ticksObserved: this.ticksObserved,
      positionAgeMinutes:
        (now.getTime() - this.facts.openedAt.getTime()) / 60_000,
      nearPeak:
        currentR !== null &&
        peakR !== null &&
        currentR >= peakR - NEAR_PEAK_TOLERANCE_R,
      lastTickAt: this.lastTickAt,
    };
  }

  private toR(pnl: number, riskPnl: number | null): number | null {
    if (riskPnl === null || !Number.isFinite(riskPnl) || riskPnl <= 0) return null;
    return pnl / riskPnl;
  }
}
