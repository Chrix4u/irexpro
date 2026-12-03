import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import { AccountPerformanceReportingPeriodService } from './account-performance-reporting-period.service';

class StartReportingPeriodDto {
  @IsUUID()
  requestId: string;
}

@ApiTags('Trading Reports')
@Controller('trading/reports/performance-period')
export class AccountPerformanceReportingPeriodController {
  constructor(private readonly periods: AccountPerformanceReportingPeriodService) {}

  @Get(':brokerConnectionId')
  @ApiOperation({ summary: 'Read the latest report-only period for an owned broker account' })
  get(
    @CurrentUserId() userId: string,
    @Param('brokerConnectionId', ParseUUIDPipe) brokerConnectionId: string,
  ) {
    return this.periods.get(userId, brokerConnectionId);
  }

  @Post(':brokerConnectionId')
  @ApiOperation({ summary: 'Start a new reporting period without changing trading or accounting' })
  start(
    @CurrentUserId() userId: string,
    @Param('brokerConnectionId', ParseUUIDPipe) brokerConnectionId: string,
    @Body() dto: StartReportingPeriodDto,
  ) {
    return this.periods.start(userId, brokerConnectionId, dto?.requestId);
  }
}
