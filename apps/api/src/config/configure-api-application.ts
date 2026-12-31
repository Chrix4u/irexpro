import { ClassSerializerInterceptor, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as compression from 'compression';
import * as cookieParser from 'cookie-parser';
import type { Express, NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import {
  createCorrelationId,
  runWithCorrelationId,
} from '../common/utils/request-correlation.util';
import { isSwaggerAvailable } from './bootstrap-diagnostics';
import { isTrustedReverseProxy } from './proxy-trust';
import { RealtimeIoAdapter } from './realtime-io.adapter';
import { setupSwagger } from './swagger.config';

interface ApiOptions {
  beforeRequest?: (req: Request, res: Response, next: NextFunction) => void;
  realtimeAdmission?: () => boolean;
}
/** Shared security and serialization pipeline for legacy and managed HTTP.
 * Invocation must occur before app.init or app.listen. */
export function configureApiApplication(app: NestExpressApplication, options: ApiOptions = {}) {
  if (options.beforeRequest) app.use(options.beforeRequest);
  // Make the API request-body ceiling explicit instead of depending on the
  // Express default. Nest's useBodyParser() preserves the rawBody option, so
  // signed webhook verification keeps access to the exact received bytes.
  app.useBodyParser('json', { limit: '100kb' });
  app.useBodyParser('urlencoded', { limit: '100kb' });

  const configService = app.get(ConfigService);
  const apiPrefix = configService.get<string>('app.apiPrefix', 'api/v1');
  const port = configService.get<number>('app.port', 3000);
  const env = configService.get<string>('app.env', 'development');
  const host = configService.get<string>(
    'app.host',
    env === 'production' ? '127.0.0.1' : '0.0.0.0',
  );
  const corsOrigins = configService.get<string[]>('app.corsOrigins', ['http://localhost:3001']);
  const swaggerAvailable = isSwaggerAvailable(
    env,
    configService.get<boolean>('swagger.enabled', true),
  );

  // The verified VPS topology has exactly one reverse proxy hop: same-host
  // Nginx connects to NestJS over loopback. Trust forwarded client metadata
  // only from that immediate loopback peer; direct/public/private-network
  // callers cannot make Express honor arbitrary X-Forwarded-For values.
  const expressApp = app.getHttpAdapter().getInstance() as Express;
  expressApp.set('trust proxy', isTrustedReverseProxy);
  // This API serves dynamic, authenticated trading state. Disable Express ETags
  // so browser/proxy revalidation cannot turn JSON reads into bodyless 304s.
  // Client-side reads still use cache: 'no-store' as an additional safeguard.
  expressApp.disable('etag');

  app.setGlobalPrefix(apiPrefix);
  const realtimeAdapter = new RealtimeIoAdapter(app, corsOrigins, options.realtimeAdmission);
  app.useWebSocketAdapter(realtimeAdapter);

  // Server-owned request correlation. Never reuse a caller-supplied request ID:
  // doing so would allow forged correlation between unrelated audit/log events.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const correlationId = createCorrelationId();
    res.setHeader('X-Correlation-Id', correlationId);
    runWithCorrelationId(correlationId, next);
  });

  // Security
  app.use(helmet());
  app.use(compression());
  app.use(cookieParser(configService.get<string>('cookie.secret')));

  // CORS
  app.enableCors({
    origin: corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['X-Correlation-Id'],
    credentials: true,
  });

  // Global pipes
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // Serialiser — strips @Exclude() fields (e.g. passwordHash, mfaSecret)
  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));

  // Swagger is never exposed in production, even if SWAGGER_ENABLED is set.
  if (swaggerAvailable) {
    setupSwagger(app);
  }

  return { configService, apiPrefix, port, host, swaggerAvailable, realtimeAdapter };
}
