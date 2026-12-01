import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import { M1TacticalEvidenceService } from './m1-tactical-evidence.service';

@ApiTags('AI')
@Controller('ai')
export class StrategyIntelligenceController {
  constructor(private readonly evidence: M1TacticalEvidenceService) {}

  @Get('strategy-intelligence')
  @ApiOperation({
    summary:
      'Read-only Strategy Intelligence snapshot: cross-strategy arbitration, six-evaluator assessments and per-strategy economics',
    description:
      'Returns a strict read-only projection of the most recent cross-strategy decisions and the after-cost economics of linked closed trades. The evaluators and the arbitration engine have no execution authority; this endpoint cannot place, size or modify orders and never returns credentials or private account identifiers.',
  })
  async getStrategyIntelligence(
    @CurrentUserId() userId: string,
    @Query('brokerConnectionId') brokerConnectionId?: string,
    @Query('instruments') instruments?: string,
  ): Promise<{
    decisions: unknown[];
    strategyEconomics: unknown[];
    readOnly: true;
    executionAuthority: 'NONE';
  }> {
    const instrumentList = (instruments ?? '')
      .split(',')
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
    const connectionId = brokerConnectionId?.trim() || undefined;
    const [rows, economics] = await Promise.all([
      this.evidence.loadRecentCrossStrategyDecisions({
        userId,
        brokerConnectionId: connectionId,
        instruments: instrumentList.length > 0 ? instrumentList : undefined,
        limit: 12,
      }),
      this.evidence.loadStrategyEconomics({
        userId,
        brokerConnectionId: connectionId,
        days: 30,
      }),
    ]);
    return {
      decisions: rows,
      strategyEconomics: economics,
      readOnly: true,
      executionAuthority: 'NONE',
    };
  }
}
