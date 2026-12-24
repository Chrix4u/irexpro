import {
  Equals,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  ValidateIf,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class AccountLiveRiskPolicyProposalDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  brokerConnectionId: string;

  @ApiProperty({ description: 'Proposed per-trade risk limit as a decimal percentage string' })
  @IsString()
  maxTradeRiskPercent: string;

  @ApiProperty({
    description: 'Separately chosen proposed daily loss limit as a decimal percentage string',
  })
  @IsString()
  maxDailyLossPercent: string;

  @ApiProperty({ minimum: 1, maximum: 500 })
  @IsInt()
  @Min(1)
  @Max(500)
  maxEffectiveLeverage: number;

  @ApiProperty({ description: 'Preferred lot target, not an executable minimum' })
  @IsString()
  preferredLots: string;

  @ApiProperty({ required: false, description: 'Owner-authorized maximum per order, 1 to 10 lots' })
  @ValidateIf((_dto, value) => value !== undefined)
  @IsString()
  maxLotsPerOrder?: string;

  @ApiProperty({
    required: false,
    description: 'Explicit aligned-currency exposure reduction threshold, percent',
  })
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  @Max(20)
  currencyExposureReducePercent?: number;

  @ApiProperty({
    required: false,
    description: 'Explicit aligned-currency exposure blocking threshold, percent',
  })
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  @Max(20)
  currencyExposureBlockPercent?: number;

  @ApiProperty({
    required: false,
    minimum: 1,
    maximum: 5,
    description:
      'LIVE concurrent open/pending/in-flight position limit. Absent means the baseline of one.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  maxConcurrentPositions?: number;

  @ApiProperty({
    required: false,
    description: 'Explicit acknowledgement of the exact proposed automated-trading limits',
  })
  @IsOptional()
  @IsBoolean()
  acknowledgeRisk?: boolean;
}

/** Authenticated owner consent, bound to the exact displayed profile revision. */
export class AuthorizeAccountLiveRiskPolicyDto extends AccountLiveRiskPolicyProposalDto {
  @IsInt()
  @Min(1)
  expectedProfileRevision: number;

  @Equals(true)
  declare acknowledgeRisk: true;
}

/** Admin review is separately authorized and bound to the unchanged owner proposal. */
export class ApproveAccountLiveRiskPolicyDto {
  @IsUUID()
  userId: string;
  @IsUUID()
  brokerConnectionId: string;
  @IsInt()
  @Min(1)
  expectedProfileRevision: number;
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  reviewFingerprint: string;
}

/** Explicit return to the ordinary profile after a reviewed account policy. */
export class RevokeAccountLiveRiskPolicyDto {
  @IsUUID()
  brokerConnectionId: string;
  @IsInt()
  @Min(1)
  expectedProfileRevision: number;
  @Equals(true)
  acknowledgeReturnToBaseline: true;
}
