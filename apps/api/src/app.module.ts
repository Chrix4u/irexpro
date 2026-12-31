import { DynamicModule, Module, ModuleMetadata } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';

import configuration from './config/configuration';
import { getDatabaseSslOptions } from './config/database-tls';
import { validationSchema } from './config/validation.schema';

import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';

import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { SharedControlPlaneModule } from './modules/execution-authority/shared-control-plane.module';
import { AuditModule } from './modules/audit/audit.module';
import { GlobalConfigModule } from './modules/global-config/global-config.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { BrokerModule } from './modules/broker/broker.module';
import { AiModule } from './modules/ai/ai.module';
import { RiskModule } from './modules/risk/risk.module';
import { ExecutionModule } from './modules/execution/execution.module';
import { TradingModule } from './modules/trading/trading.module';
import { EventsModule } from './modules/events/events.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { StrategyModule } from './modules/strategy/strategy.module';
import { HealthModule } from './health/health.module';
import { MarketDataModule } from './modules/market-data/market-data.module';
import { AiEngineClientModule } from './modules/ai-engine-client/ai-engine-client.module';
import { PerformanceFeesModule } from './modules/performance-fees/performance-fees.module';
import { BrokerReconciliationModule } from './modules/broker-reconciliation/broker-reconciliation.module';
import { PerformanceBillingModule } from './modules/performance-billing/performance-billing.module';
import { ExecutionControlModule } from './modules/execution-control/execution-control.module';
import { LiveAccountModule } from './modules/live-account/live-account.module';
import { AdminLiveAccountModule } from './modules/admin-live-account/admin-live-account.module';
// Round 7 (P1 metrics — audit R7-audit-C A6): dependency-free in-process
// metrics pipeline + internal /metrics scrape endpoint. Pure leaf module;
// instrumented services reach MetricsService lazily via ModuleRef (strict:
// false) so no consumer module imports it.
import { MetricsModule } from './modules/metrics/metrics.module';
import { AdminSystemModule } from './modules/admin-system/admin-system.module';
import { ManagedRuntimeBindingsModule } from './modules/execution/runtime-handover/managed-runtime-composition';
import { ManagedRuntimeHost } from './modules/execution/runtime-handover/managed-runtime-host';
import { ManagedNewAccountAdmissionService } from './modules/execution/runtime-handover/managed-new-account-admission.service';
import { ManagedControlPlaneHost } from './modules/execution/runtime-handover/managed-control-plane-host';
import type { RuntimeWorkerIdentity } from './modules/execution/runtime-handover/account-runtime-worker-directory';

function rootMetadata(identity?: RuntimeWorkerIdentity): ModuleMetadata {
  return {
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        load: [configuration],
        validationSchema,
        validationOptions: { abortEarly: false },
      }),
      BullModule.forRootAsync({
        ...(identity ? { extraOptions: { manualRegistration: true } } : {}),
        imports: [ConfigModule],
        inject: [ConfigService],
        useFactory: (configService: ConfigService) => ({
          connection: {
            host: configService.get<string>('redis.host', 'localhost'),
            port: configService.get<number>('redis.port', 6379),
            password: configService.get<string>('redis.password') || undefined,
            db: configService.get<number>('redis.db', 0),
          },
          prefix: configService.get<string>('redis.keyPrefix', 'irexpro:'),
        }),
      }),
      TypeOrmModule.forRootAsync({
        imports: [ConfigModule],
        inject: [ConfigService],
        useFactory: (configService: ConfigService) => ({
          type: 'postgres',
          host: configService.get<string>('database.host'),
          port: configService.get<number>('database.port'),
          database: configService.get<string>('database.name'),
          username: configService.get<string>('database.user'),
          password: configService.get<string>('database.password'),
          ssl: getDatabaseSslOptions(configService.get<boolean>('database.ssl')),
          synchronize: false,
          logging: configService.get<boolean>('database.logging'),
          autoLoadEntities: true,
          extra: { max: configService.get<number>('database.maxConnections') },
        }),
      }),
      ...(identity ? [ManagedRuntimeBindingsModule.forIdentity(identity)] : []),
      EventsModule,
      AuthModule,
      UsersModule,
      AuditModule,
      // Round 6 (#363): deployment-time shared control-plane sync (trading
      // policy + provider verification catalog revisions — fail-closed boot).
      SharedControlPlaneModule,
      GlobalConfigModule,
      // Subscription-retirement (SUBSCRIPTION-RETIREMENT-IMPL):
      // SubscriptionsModule is no longer imported. The system now operates on a
      // performance-fee-only model — users do NOT need a subscription to trade.
      // The SubscriptionsModule code is retained under apps/api/src/modules/subscriptions
      // for historical compatibility but is no longer loaded at runtime.
      PaymentsModule,
      NotificationsModule,
      BrokerModule,
      RiskModule,
      ExecutionModule,
      TradingModule,
      StrategyModule,
      AiModule,
      RealtimeModule,
      HealthModule,
      MarketDataModule,
      AiEngineClientModule,
      PerformanceFeesModule,
      BrokerReconciliationModule,
      PerformanceBillingModule,
      // Sprint 50 — server-side emergency control plane (fail-closed).
      // Registered before execution-side consumers so the DI graph resolves
      // ExecutionControlService for the RiskModule gate.
      ExecutionControlModule,
      // Sprint 50 PR-5 — user Live Account read API (Directive PHASE J).
      // Read-only aggregation over PR-1..PR-4 state.
      LiveAccountModule,
      // Sprint 50 PR-6 — admin live-operations + audit investigation read API
      // (Directive PHASE L §39). ADMIN/SUPER_ADMIN RBAC at the controllers.
      AdminLiveAccountModule,
      // Admin-only operational readiness for MFA, email, SMS and payments.
      AdminSystemModule,
      // Round 7 (P1 metrics — audit R7-audit-C A6): in-process counters/gauges
      // + the internal-key-guarded GET /api/v1/metrics Prometheus endpoint.
      MetricsModule,
    ],
    providers: [
      ...(identity
        ? [ManagedRuntimeHost, ManagedControlPlaneHost, ManagedNewAccountAdmissionService]
        : []),
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
      { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
    ],
  };
}

@Module(rootMetadata())
export class AppModule {}

/** Explicit managed application graph for certification. No legacy main.ts
 * startup path selects it. Do not initialize/listen until the entire
 * multi-runtime startup and ingress audit is complete. */
@Module({})
export class ManagedAppModule {
  static forIdentity(identity: RuntimeWorkerIdentity): DynamicModule {
    return { module: ManagedAppModule, ...rootMetadata(identity) };
  }
}
