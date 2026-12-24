import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from '../auth/auth.service';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ParseUUIDPipe } from '@nestjs/common';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import {
  DailyLossProtectionService,
  type DailyLossProtectionDecisionResult,
  type DailyLossProtectionStatus,
} from './daily-loss-protection.service';

/** Owner-scoped daily-loss settings, status and step-up decisions. */
@ApiTags('Trading Daily-Loss Protection')
@Controller('trading/daily-loss')
export class DailyLossProtectionController {
  constructor(
    private readonly service: DailyLossProtectionService,
    private readonly authService: AuthService,
  ) {}

  @Get('protection-status')
  @ApiOperation({
    summary: 'Account-scoped daily-loss protection status',
    description:
      'Protection state, recorded losses, the cap basis, the remaining waiting ' +
      'time until the next applicable risk period, recorded owner acknowledgements, and ' +
      'the effective concurrent-position authority (including the missing LIVE ' +
      'policy investigation surface). Read-only — never an execution authority.',
  })
  async getStatus(
    @CurrentUserId() userId: string,
    @Query('brokerConnectionId', ParseUUIDPipe) brokerConnectionId: string,
  ): Promise<DailyLossProtectionStatus> {
    return this.service.getStatus(userId, brokerConnectionId);
  }

  @Post('protection-decision')
  @Throttle({ default: { ttl: 15 * 60 * 1000, limit: 10 } })
  @HttpCode(200)
  @ApiOperation({ summary: 'Acknowledge that the current daily-loss pause stays in effect' })
  async decide(
    @CurrentUserId() userId: string,
    @Body()
    body: {
      brokerConnectionId: string;
      action: 'KEEP_PROTECTION';
      acknowledged: boolean;
      requestId: string;
    },
  ): Promise<DailyLossProtectionDecisionResult> {
    if (body?.action !== 'KEEP_PROTECTION') {
      throw new BadRequestException(
        'Use the owner-confirmation endpoint to reset daily-loss protection.',
      );
    }
    return this.service.recordDecision(userId, {
      brokerConnectionId: String(body.brokerConnectionId ?? ''),
      action: 'KEEP_PROTECTION',
      acknowledged: body.acknowledged,
      requestId: String(body.requestId ?? ''),
    });
  }

  @Post('protection-reset')
  @Throttle({ default: { ttl: 15 * 60 * 1000, limit: 10 } })
  @HttpCode(200)
  @ApiOperation({
    summary: 'Confirm and reset the owner’s exact daily-loss window',
    description:
      'Always verifies current owner credentials. It preserves P&L and does not start a session.',
  })
  async reset(
    @CurrentUserId() userId: string,
    @Body()
    body: {
      brokerConnectionId: string;
      acknowledged: boolean;
      requestId: string;
      confirmationPassword?: string;
      confirmationMfaCode?: string;
    },
  ): Promise<DailyLossProtectionDecisionResult> {
    const verificationMethod = await this.authService.verifyDailyLossOwnerConfirmation(
      userId,
      body?.confirmationPassword,
      body?.confirmationMfaCode,
    );
    return this.service.recordDecision(userId, {
      brokerConnectionId: String(body.brokerConnectionId ?? ''),
      action: 'RESET_AND_RESUME',
      acknowledged: body.acknowledged,
      requestId: String(body.requestId ?? ''),
      verificationMethod,
    });
  }

  @Get('protection-settings')
  async getProtectionSettings(
    @CurrentUserId() userId: string,
    @Query('brokerConnectionId', ParseUUIDPipe) brokerConnectionId: string,
  ) {
    return this.service.getProtectionSettings(userId, brokerConnectionId);
  }

  @Post('protection-settings')
  @Throttle({ default: { ttl: 15 * 60 * 1000, limit: 10 } })
  @HttpCode(200)
  async updateProtectionSettings(
    @CurrentUserId() userId: string,
    @Body()
    body: {
      brokerConnectionId: string;
      mode: 'AUTOMATIC_PROTECTION' | 'OWNER_DECISION' | 'DISABLED';
      configuredDailyLossPercent?: string | null;
      configuredDailyLossUsd?: string | null;
      acknowledged: boolean;
      verificationMethod?: string;
      confirmationPassword?: string;
      confirmationMfaCode?: string;
    },
  ) {
    const verificationMethod = await this.authService.verifyDailyLossOwnerConfirmation(
      userId,
      body?.confirmationPassword,
      body?.confirmationMfaCode,
    );
    return this.service.updateProtectionSettings(userId, {
      brokerConnectionId: body.brokerConnectionId,
      mode: body.mode,
      configuredDailyLossPercent: body.configuredDailyLossPercent,
      configuredDailyLossUsd: body.configuredDailyLossUsd,
      acknowledged: body.acknowledged,
      verificationMethod,
    });
  }
}
