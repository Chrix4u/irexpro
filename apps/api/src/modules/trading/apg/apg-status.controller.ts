/**
 * IREX-APG-001 — read-only APG status projection for the dashboard.
 *
 * Never an execution authority. Reports operating mode, evidence counts,
 * recent decisions and model registry state for the authenticated owner,
 * scoped to their own rows only.
 */
import { Controller, Get, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';
import { ApgDecisionEvidenceService } from './decision-evidence.service';
import { ApgModelRegistryService } from './decision-evidence.service';
import { ApgOperatingMode, parseApgMode } from './apg-contracts';
import { parseApgTrailSettings } from './trail-protection';

@UseGuards(JwtAuthGuard)
@Controller('trading/apg')
export class ApgStatusController {
  constructor(
    private readonly evidence: ApgDecisionEvidenceService,
    private readonly registry: ApgModelRegistryService,
  ) {}

  @Get('status')
  async status(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query('brokerConnectionId', new ParseUUIDPipe({ optional: true })) brokerConnectionId?: string,
  ): Promise<{
    operatingMode: ApgOperatingMode;
    liveReachable: false;
    evidence: Record<string, number>;
    models: Array<{ kind: string; version: string; qualification: string }>;
    trailProtection: {
      demoMode: string;
      liveMode: string;
      k: number;
      atrBars: number;
      activationBar: number;
      liveExecutionPossible: false;
    };
  }> {
    const mode = parseApgMode(process.env.IREXPRO_APG_MODE);
    const [shadow, active] = await Promise.all([
      this.evidence.countByMode('SHADOW', principal.userId, brokerConnectionId),
      this.evidence.countByMode('DEMO_ACTIVE', principal.userId, brokerConnectionId),
    ]);
    const models = await this.registry.listActive();
    const trail = parseApgTrailSettings();
    return {
      operatingMode: mode,
      liveReachable: false, // structural: this subsystem can never activate LIVE
      evidence: { SHADOW: shadow, DEMO_ACTIVE: active },
      models: models.map((m) => ({
        kind: m.modelKind,
        version: m.version,
        qualification: m.qualification,
      })),
      trailProtection: {
        demoMode: trail.demoMode,
        liveMode: trail.liveMode,
        k: trail.k,
        atrBars: trail.atrBars,
        activationBar: trail.activationBar,
        liveExecutionPossible: false, // structural: LIVE mode space has no executing value
      },
    };
  }
}
