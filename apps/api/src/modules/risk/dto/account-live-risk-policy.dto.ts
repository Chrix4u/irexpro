import { IsInt, IsString, IsUUID, Max, Min } from 'class-validator';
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
}
