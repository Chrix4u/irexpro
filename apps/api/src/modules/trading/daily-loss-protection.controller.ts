import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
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

/**
 * Account-scoped daily-loss protection status + explicit owner decisions
 * (2026-12-22 directive, requirement A).
 *
 * Authentication is enforced by the global JWT guard; every read and write
 * is isolated to the authenticated owner's exact broker connection.
 *
 * LIVE accounts: KEEP_PROTECTION records the owner acknowledgement.
 * RESET_AND_RESUME fails closed with
 * LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW — no LIVE reset path exists
 * in this release; the separately reviewable LIVE design package specifies
 * the approval it would require.
 */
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
  @HttpCode(200)
  @ApiOperation({
    summary: 'Explicit owner decision for the triggered daily-loss protection',
    description:
      'KEEP_PROTECTION records the acknowledgement and keeps the protection with ' +
      'the remaining waiting time. RESET_AND_RESUME (DEMO only in this release) ' +
      'delegates to the reviewed reset paths, preserves historical P&L and resumes ' +
      'automated trading. LIVE RESET_AND_RESUME fails closed pending reviewed ' +
      'approval. acknowledged=true and a unique requestId are required; duplicate ' +
      'requests are idempotent.',
  })
  async decide(
    @CurrentUserId() userId: string,
    @Body()
    body: {
      brokerConnectionId: string;
      action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME';
      acknowledged: boolean;
      requestId: string;
    },
  ): Promise<DailyLossProtectionDecisionResult> {
    return this.service.recordDecision(userId, {
      brokerConnectionId: String(body.brokerConnectionId ?? ''),
      action: body.action,
      acknowledged: body.acknowledged,
      requestId: String(body.requestId ?? ''),
    });
  }

  @Post('live-recovery-approval')
  @Throttle({ default: { ttl: 15 * 60 * 1000, limit: 10 } })
  @HttpCode(200)
  @ApiOperation({
    summary: 'Owner-initiated account-scoped LIVE daily-loss recovery authorization',
    description:
      'Records an explicit, step-up verified, idempotent additional risk allowance ' +
      'for a LIVE broker connection without altering historical realized losses.',
  })
  async authorizeLiveRecovery(
    @CurrentUserId() userId: string,
    @Body()
    body: {
      brokerConnectionId: string;
      expectedRecordedLossUsd: string;
      fullDayLossLimitUsd: string;
      acknowledged: boolean;
      idempotencyKey: string;
      confirmationPassword?: string;
      confirmationMfaCode?: string;
    },
  ): Promise<DailyLossProtectionStatus> {
    const verificationMethod = await this.authService.verifyDailyLossOwnerConfirmation(
      userId,
      body?.confirmationPassword,
      body?.confirmationMfaCode,
    );
    return this.service.createLiveRecoveryApproval(userId, {
      brokerConnectionId: body.brokerConnectionId,
      expectedRecordedLossUsd: body.expectedRecordedLossUsd,
      fullDayLossLimitUsd: body.fullDayLossLimitUsd,
      acknowledged: body.acknowledged,
      idempotencyKey: body.idempotencyKey,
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
