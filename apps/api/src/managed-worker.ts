import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { getBootstrapLogLevels } from './config/bootstrap-diagnostics';
import { configureApiApplication } from './config/configure-api-application';
import {
  ManagedHttpIngress,
  hasManagedIngressAuthority,
} from './modules/execution/runtime-handover/managed-http-ingress';
import { DataSource } from 'typeorm';
import { ManagedWorkerControl } from './modules/execution/runtime-handover/managed-worker-control';
import { verifyManagedWorkerLaunch } from './modules/execution/runtime-handover/managed-worker-launch';
import type { RuntimeWorkerIdentity } from './modules/execution/runtime-handover/account-runtime-worker-directory';

const logger = new Logger('ManagedWorkerBootstrap');
function send(message: unknown, done?: () => void) {
  // Disconnect is not permission to terminate an account owner. An orphaned
  // worker retains its safety loops until an independently authorized recovery.
  if (!process.connected || !process.send) return;
  try {
    process.send(message as object, (error) => {
      if (!error) done?.();
    });
  } catch {
    logger.error('Managed worker control channel unavailable');
  }
}

/** Explicit candidate-only process. Intentionally NO public listener and
 * NO automatic activation/initial admission. Parent receives readiness only
 * after actual Nest init and persisted runtime registration succeed. */
async function bootstrap(identity: Readonly<RuntimeWorkerIdentity>) {
  const { ManagedAppModule } = await import('./app.module');
  const { ManagedRuntimeHost } =
    await import('./modules/execution/runtime-handover/managed-runtime-host');
  const { ManagedControlPlaneHost } =
    await import('./modules/execution/runtime-handover/managed-control-plane-host');
  const app = await NestFactory.create<NestExpressApplication>(
    ManagedAppModule.forIdentity(identity),
    {
      logger: getBootstrapLogLevels(process.env.NODE_ENV),
      rawBody: true,
      abortOnError: false,
    },
  );
  let initialized = false;
  let realtimeDrain: (() => Promise<void>) | undefined;
  const ingress = new ManagedHttpIngress(
    app,
    () => hasManagedIngressAuthority(app.get(DataSource), identity),
    async () => {
      if (!realtimeDrain) throw Error('Managed realtime drain unavailable');
      await realtimeDrain();
    },
  );
  try {
    const configured = configureApiApplication(app, {
      beforeRequest: ingress.middleware,
      realtimeAdmission: () => ingress.accepting,
    });
    realtimeDrain = () => configured.realtimeAdapter.drainLocalConnections();
    await app.init();
    initialized = true;
  } finally {
    if (!initialized) await app.close();
  }
  // Do not use enableShutdownHooks: ordinary process-manager SIGTERM is not
  // authorization to kill a worker owning accounts or the global control role.
  const held = () => logger.error('Managed worker shutdown held; persisted retirement required');
  process.on('SIGINT', held);
  process.on('SIGTERM', held);
  process.on('disconnect', () =>
    logger.error('Managed worker supervisor disconnected; protection retained'),
  );
  const control = new ManagedWorkerControl(
    identity,
    app.get(ManagedRuntimeHost),
    app.get(ManagedControlPlaneHost),
    async () => {
      await app.close();
      process.removeListener('SIGINT', held);
      process.removeListener('SIGTERM', held);
    },
    ingress,
  );
  process.on('message', (message: unknown) => {
    void control
      .handle(message)
      .then((reply) => {
        send(reply, () => {
          if (reply.ok && reply.result.retired === true && process.connected)
            process.disconnect?.();
        });
      })
      .catch(() => logger.error('Managed worker control response unavailable'));
  });
  // An uncertain registration is never retried under this identity. Keep the
  // process available for inspection; no ready acknowledgement on failure.
  try {
    await control.start();
    send({ event: 'READ_READY', ...identity });
  } catch {
    logger.error('Managed worker registration held');
    send({ event: 'REGISTRATION_HELD', ...identity });
  }
}
if (require.main === module) {
  try {
    const identity = verifyManagedWorkerLaunch(
      process.argv.slice(2),
      __filename,
      process.connected === true && typeof process.send === 'function',
    );
    void bootstrap(identity).catch(() => {
      logger.error('Managed worker bootstrap failed before readiness');
      process.exitCode = 1;
    });
  } catch {
    logger.error('Managed worker launch refused');
    process.exitCode = 1;
  }
}
