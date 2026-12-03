import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import { M1TacticalEvidenceService } from './m1-tactical-evidence.service';
import { parseOptionalUuid } from './m1-tactical-evidence.service';

/**
 * Response contract — mirrors @irexpro/types/strategy-intelligence (the API
 * deliberately does not depend on the frontend-safe types package; the
 * contract test pins the two together).
 */
interface StrategyIntelligenceSnapshotResponse {
  decisions: Record<string, unknown>[];
  strategyEconomics: Array<{
    strategy: string;
    currency: string;
    closedTrades: number;
    unsettledTrades: number;
    closedMissingCloseTime: number;
    grossGains: number;
    grossLosses: number;
    commissions: number;
    swaps: number;
    netPnl: number;
  }>;
  readOnly: true;
  executionAuthority: 'NONE';
}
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
  ): Promise<StrategyIntelligenceSnapshotResponse> {
    const instrumentList = (instruments ?? '')
      .split(',')
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
    // Independent review finding 2 (2026-12-01): reject a non-uuid connection
    // filter with an explicit 400 instead of letting a text value reach the
    // uuid comparison in the evidence queries.
    let connectionId: string | null;
    try {
      connectionId = parseOptionalUuid(brokerConnectionId, 'brokerConnectionId');
    } catch {
      throw new BadRequestException(
        'brokerConnectionId must be a valid connection uuid or omitted',
      );
    }
    const [rows, economics] = await Promise.all([
      this.evidence.loadRecentCrossStrategyDecisions({
        userId,
        brokerConnectionId: connectionId ?? undefined,
        instruments: instrumentList.length > 0 ? instrumentList : undefined,
        limit: 12,
      }),
      this.evidence.loadStrategyEconomics({
        userId,
        brokerConnectionId: connectionId ?? undefined,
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
