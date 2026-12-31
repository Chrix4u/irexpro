import {
  ManagedResearchFence,
  type ResearchJob,
  RESEARCH_CADENCES,
} from '../execution/runtime-handover/managed-research-fence';
import { EnsemblePostEntryProtectionShadowService } from './ensemble-post-entry-protection-shadow.service';
import { M1DelayedEntryParityService } from './m1-delayed-entry-parity.service';
import { M1ProbationCausalCostStressService } from './m1-probation-causal-cost-stress.service';
import { M1ProbationMissedOpportunityShadowService } from './m1-probation-missed-opportunity-shadow.service';
import { M1ReversalTimingFusionShadowService } from './m1-reversal-timing-fusion-shadow.service';
import { PostClosePathForensicsService } from './post-close-path-forensics.service';
import { PostEntryMinute1TelemetryService } from './post-entry-minute1-telemetry.service';
import { PostEntryProtectionShadowService } from './post-entry-protection-shadow.service';
import { ProfitExitAlternativesService } from './profit-exit-alternatives.service';
import { ProfitProtectionCounterfactualService } from './profit-protection-counterfactual.service';
import { TradeEntryPathForensicsService } from './trade-entry-path-forensics.service';
describe('actual managed research services', () => {
  it('candidates start no legacy timers, read no cohorts, and cannot bypass the exact research job scope', async () => {
    const fence = new ManagedResearchFence({ instanceId: 'worker', sourceSha: 'source' });
    const db = { query: jest.fn().mockResolvedValue([]) };
    const config = { get: jest.fn((_key, fallback) => fallback ?? 'fixture') };
    const ai = {
      getPlanBV85PostEntryStatus: jest
        .fn()
        .mockResolvedValue({ loaded: true, execution_authority: 'NONE' }),
    };
    const jobs: Record<
      ResearchJob,
      { onModuleInit(): void | Promise<void>; runOnce(): Promise<void> }
    > = {
      'ensemble-post-entry-protection-shadow': new EnsemblePostEntryProtectionShadowService(
        config as never,
        db as never,
        ai as never,
        fence,
      ),
      'm1-delayed-entry-parity': new M1DelayedEntryParityService(db as never, fence),
      'm1-probation-causal-cost-stress': new M1ProbationCausalCostStressService(db as never, fence),
      'm1-probation-missed-opportunity-shadow': new M1ProbationMissedOpportunityShadowService(
        db as never,
        fence,
      ),
      'm1-reversal-timing-fusion-shadow': new M1ReversalTimingFusionShadowService(
        db as never,
        fence,
      ),
      'post-close-path-forensics': new PostClosePathForensicsService(db as never, fence),
      'post-entry-minute1-telemetry': new PostEntryMinute1TelemetryService(
        config as never,
        db as never,
        fence,
      ),
      'post-entry-protection-shadow': new PostEntryProtectionShadowService(
        config as never,
        db as never,
        ai as never,
        fence,
      ),
      'profit-exit-alternatives': new ProfitExitAlternativesService(db as never, fence),
      'profit-protection-counterfactual': new ProfitProtectionCounterfactualService(
        db as never,
        fence,
      ),
      'trade-entry-path-forensics': new TradeEntryPathForensicsService(db as never, fence),
    };
    const timers = jest.spyOn(global, 'setInterval');
    const timeouts = jest.spyOn(global, 'setTimeout');
    try {
      expect(Object.keys(jobs)).toEqual(Object.keys(RESEARCH_CADENCES));
      for (const service of Object.values(jobs)) {
        await service.onModuleInit();
        await service.runOnce();
      }
      expect(db.query).not.toHaveBeenCalled();
      expect(ai.getPlanBV85PostEntryStatus).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
      expect(timeouts).not.toHaveBeenCalled();
      await fence.run('post-entry-minute1-telemetry', 1, () =>
        jobs['m1-delayed-entry-parity'].runOnce(),
      );
      expect(db.query).not.toHaveBeenCalled();
      await fence.run('m1-delayed-entry-parity', 1, () =>
        jobs['m1-delayed-entry-parity'].runOnce(),
      );
      expect(db.query).toHaveBeenCalled();
      await fence.run('post-entry-protection-shadow', 1, () =>
        jobs['post-entry-protection-shadow'].runOnce(),
      );
      expect(ai.getPlanBV85PostEntryStatus).toHaveBeenCalledTimes(1);
    } finally {
      timers.mockRestore();
      timeouts.mockRestore();
    }
  });
});
