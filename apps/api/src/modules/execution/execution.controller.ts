import {
  BadRequestException,
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Optional,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import {
  PaperBrokerStateService,
  type PaperOpenPositionTelemetry,
} from '../broker/services/paper-broker-state.service';
import { ExecutionReadService } from './execution-read.service';
import { ExecutionService } from './execution.service';
import { ManagedManualCloseService } from './runtime-handover/managed-manual-close.service';
import { TradeCloseReason } from './entities/trade.entity';
import {
  AllocationError,
  AllocationService,
  type UserCapitalAllocationState,
} from './services/allocation.service';
import { SetCapitalAllocationDto } from './dto/set-capital-allocation.dto';
import { AccountLiveRiskPolicyProposalDto } from '../risk/dto/account-live-risk-policy.dto';
import {
  TradeExecutionResponseDto,
  toTradeExecutionResponse,
} from './dto/trade-execution-response.dto';

/**
 * Frontend-safe execution read API.
 *
 * All routes are protected by the global JwtAuthGuard. The controller accepts
 * only the authenticated user's UUID and returns explicit DTOs rather than raw
 * execution entities.
 */
@ApiTags('Execution')
@Controller('execution')
export class ExecutionController {
  constructor(
    private readonly executionReadService: ExecutionReadService,
    private readonly allocationService: AllocationService,
    private readonly executionService: ExecutionService,
    private readonly paperBrokerStateService: PaperBrokerStateService,
    @Optional() private readonly managedManualClose?: ManagedManualCloseService,
  ) {}

  @Get('capital-allocation')
  @ApiOperation({ summary: 'Read explicit AI capital allocation for one broker account' })
  @ApiQuery({ name: 'brokerConnectionId', required: true, type: String })
  async getCapitalAllocation(
    @CurrentUserId() userId: string,
    @Query('brokerConnectionId') brokerConnectionId: string,
  ): Promise<UserCapitalAllocationState> {
    try {
      return await this.allocationService.getUserCapitalAllocationState(userId, brokerConnectionId);
    } catch (error) {
      if (error instanceof AllocationError) {
        throw new BadRequestException({ code: error.code, message: error.message });
      }
      throw error;
    }
  }

  @Post('capital-allocation')
  @ApiOperation({ summary: 'Set the capital amount the AI may allocate for one broker account' })
  async setCapitalAllocation(
    @CurrentUserId() userId: string,
    @Body() dto: SetCapitalAllocationDto,
  ): Promise<UserCapitalAllocationState> {
    try {
      return await this.allocationService.setUserCapitalBudget(
        userId,
        dto.brokerConnectionId,
        dto.amount,
      );
    } catch (error) {
      if (error instanceof AllocationError) {
        throw new BadRequestException({ code: error.code, message: error.message });
      }
      throw error;
    }
  }

  @Get('account-live-risk-policy')
  @ApiOperation({ summary: 'Read current LIVE limits and the separate account risk proposal' })
  @ApiQuery({ name: 'brokerConnectionId', required: true, type: String })
  async getAccountLiveRiskPolicy(
    @CurrentUserId() userId: string,
    @Query('brokerConnectionId', ParseUUIDPipe) brokerConnectionId: string,
  ) {
    return this.allocationService.getAccountLiveRiskPolicy(userId, brokerConnectionId);
  }

  @Post('account-live-risk-policy/proposal')
  @ApiOperation({
    summary: 'Save account-specific risk preferences for review only, not activation',
  })
  async saveAccountLiveRiskPolicyProposal(
    @CurrentUserId() userId: string,
    @Body() dto: AccountLiveRiskPolicyProposalDto,
  ) {
    return this.allocationService.saveAccountLiveRiskPolicyProposal(userId, dto);
  }

  @Get('trades/:tradeId/lot-sizing')
  @ApiOperation({
    summary: 'Read historical lot sizing evidence for an owned trade and broker account',
  })
  @ApiQuery({ name: 'brokerConnectionId', required: true, type: String })
  async getTradeLotSizingEvidence(
    @CurrentUserId() userId: string,
    @Param('tradeId', ParseUUIDPipe) tradeId: string,
    @Query('brokerConnectionId', ParseUUIDPipe) brokerConnectionId: string,
  ) {
    return {
      evidence: await this.allocationService.getTradeLotSizingEvidence(
        userId,
        brokerConnectionId,
        tradeId,
      ),
    };
  }

  @Get('positions/open')
  @ApiOperation({ summary: 'List current open positions for the authenticated user' })
  @ApiQuery({ name: 'brokerConnectionId', required: false, type: String })
  @ApiResponse({ status: 200, type: TradeExecutionResponseDto, isArray: true })
  async listOpenPositions(
    @CurrentUserId() userId: string,
    @Query('brokerConnectionId') brokerConnectionId?: string,
  ): Promise<TradeExecutionResponseDto[]> {
    const trades = await this.executionReadService.listOpenPositions(userId, brokerConnectionId);
    const telemetryByPosition = new Map<string, PaperOpenPositionTelemetry>();
    const connectionIds = [...new Set(trades.map((trade) => trade.brokerConnectionId))];

    await Promise.all(
      connectionIds.map(async (connectionId) => {
        try {
          const telemetry =
            await this.paperBrokerStateService.loadOpenPositionTelemetry(connectionId);
          for (const position of telemetry) {
            telemetryByPosition.set(`${connectionId}:${position.externalPositionId}`, position);
          }
        } catch {
          // UI telemetry is best-effort only. Persisted trade state remains the
          // authoritative fallback and no provider/broker call is attempted here.
        }
      }),
    );

    return trades.map((trade) => {
      const externalPositionId = trade.externalPositionId ?? trade.externalOrderId;
      const telemetry = externalPositionId
        ? (telemetryByPosition.get(`${trade.brokerConnectionId}:${externalPositionId}`) ?? null)
        : null;
      return toTradeExecutionResponse(trade, telemetry);
    });
  }

  @Post('positions/close-all')
  @ApiOperation({ summary: 'Close all AI-opened positions for the authenticated user' })
  async closeAllAiPositions(@CurrentUserId() userId: string) {
    if (this.managedManualClose?.enabled)
      return this.managedManualClose.closeAllAiOpenPositions(userId);
    return this.executionService.closeAllAiOpenPositions(userId, TradeCloseReason.MANUAL_CLOSE);
  }

  @Post('positions/:tradeId/close')
  @ApiOperation({ summary: 'Close one open position for the authenticated user' })
  @ApiResponse({ status: 200, type: TradeExecutionResponseDto })
  async closePosition(
    @CurrentUserId() userId: string,
    @Param('tradeId') tradeId: string,
  ): Promise<TradeExecutionResponseDto> {
    if (this.managedManualClose?.enabled)
      return this.managedManualClose.closeOwnedTrade(userId, tradeId);
    const trade = await this.executionService.closeTrade(
      tradeId,
      userId,
      TradeCloseReason.MANUAL_CLOSE,
    );
    return toTradeExecutionResponse(trade);
  }

  @Get('trades/closed/report')
  @ApiOperation({
    summary: 'Report closed trades with filters, pagination, and realized P&L totals',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'pageSize', required: false, type: Number, example: 25 })
  @ApiQuery({ name: 'brokerConnectionId', required: false, type: String })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiQuery({ name: 'instrument', required: false, type: String })
  @ApiQuery({ name: 'direction', required: false, enum: ['BUY', 'SELL'] })
  @ApiQuery({ name: 'outcome', required: false, enum: ['ALL', 'WIN', 'LOSS', 'FLAT'] })
  @ApiQuery({ name: 'closeReason', required: false, enum: TradeCloseReason })
  async getClosedTradeReport(
    @CurrentUserId() userId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('pageSize', new DefaultValuePipe(25), ParseIntPipe) pageSize: number,
    @Query('brokerConnectionId') brokerConnectionId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('instrument') instrument?: string,
    @Query('direction') direction?: string,
    @Query('outcome') outcome?: string,
    @Query('closeReason') closeReason?: string,
  ) {
    const report = await this.executionReadService.listClosedTradeReport(userId, {
      page,
      pageSize,
      brokerConnectionId,
      from,
      to,
      instrument,
      direction,
      outcome,
      closeReason,
    });

    return {
      ...report,
      trades: report.trades.map((trade) => toTradeExecutionResponse(trade)),
    };
  }

  @Get('trades/closed')
  @ApiOperation({
    summary: 'List recent closed trades with realized P&L for the authenticated user',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 50 })
  @ApiQuery({ name: 'brokerConnectionId', required: false, type: String })
  @ApiResponse({ status: 200, type: TradeExecutionResponseDto, isArray: true })
  async listClosedExecutions(
    @CurrentUserId() userId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('brokerConnectionId') brokerConnectionId?: string,
  ): Promise<TradeExecutionResponseDto[]> {
    const trades = await this.executionReadService.listClosedExecutions(
      userId,
      limit,
      brokerConnectionId,
    );
    return trades.map((trade) => toTradeExecutionResponse(trade));
  }

  @Get('trades/recent')
  @ApiOperation({ summary: 'List recent execution lifecycle records for the authenticated user' })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 50 })
  @ApiQuery({ name: 'brokerConnectionId', required: false, type: String })
  @ApiResponse({ status: 200, type: TradeExecutionResponseDto, isArray: true })
  async listRecentExecutions(
    @CurrentUserId() userId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('brokerConnectionId') brokerConnectionId?: string,
  ): Promise<TradeExecutionResponseDto[]> {
    const trades = await this.executionReadService.listRecentExecutions(
      userId,
      limit,
      brokerConnectionId,
    );
    return trades.map((trade) => toTradeExecutionResponse(trade));
  }
}
