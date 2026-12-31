import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { getBootstrapLogLevels } from './config/bootstrap-diagnostics';
import { handleBootstrapFailure } from './config/bootstrap-failure';
import { configureApiApplication } from './config/configure-api-application';

const bootstrapLogger = new Logger('Bootstrap');

async function bootstrap() {
  // rawBody: true preserves the unparsed request body on req.rawBody, which is
  // REQUIRED for payment webhook signature verification
  // (POST /payments/webhooks/:provider). Without this, req.rawBody is undefined
  // and provider signature checks cannot be performed.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: getBootstrapLogLevels(process.env.NODE_ENV),
    rawBody: true,
  });

  // Legacy runtime alone permits conventional shutdown hooks.
  app.enableShutdownHooks();
  const { configService, apiPrefix, port, host, swaggerAvailable } = configureApiApplication(app);
  await app.listen(port, host);
  bootstrapLogger.log(`iRexPro API running on http://${host}:${port}/${apiPrefix}`);

  if (swaggerAvailable) {
    bootstrapLogger.log(
      `Swagger docs: http://${host}:${port}/${configService.get('swagger.path', 'api/docs')}`,
    );
  }
}

void bootstrap().catch(() => {
  handleBootstrapFailure(bootstrapLogger);
});
