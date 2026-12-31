import { readFileSync } from 'fs';
import { join } from 'path';
import type { ServerOptions } from 'socket.io';
import {
  createRealtimeSocketOptions,
  REALTIME_MAX_INBOUND_MESSAGE_BYTES,
} from './realtime-io.adapter';

describe('RealtimeIoAdapter transport policy', () => {
  const corsOrigins = ['https://irexpro.example', 'https://admin.irexpro.example'];

  it('passes the canonical configured origins and central inbound-size ceiling to Socket.IO', () => {
    const options = createRealtimeSocketOptions(corsOrigins);

    expect(options.cors).toEqual({
      origin: corsOrigins,
      credentials: true,
    });
    expect(options.cors).not.toEqual(expect.objectContaining({ origin: '*' }));
    expect(options.maxHttpBufferSize).toBe(REALTIME_MAX_INBOUND_MESSAGE_BYTES);
  });

  it('preserves gateway transport options while central security policy wins', () => {
    const gatewayOptions: Partial<ServerOptions> = {
      transports: ['websocket', 'polling'],
      maxHttpBufferSize: REALTIME_MAX_INBOUND_MESSAGE_BYTES * 4,
      cors: {
        origin: '*',
        credentials: false,
      },
    };

    const options = createRealtimeSocketOptions(corsOrigins, gatewayOptions);

    expect(options.transports).toEqual(['websocket', 'polling']);
    expect(options.maxHttpBufferSize).toBe(REALTIME_MAX_INBOUND_MESSAGE_BYTES);
    expect(options.cors).toEqual({
      origin: corsOrigins,
      credentials: true,
    });
  });

  it('preserves a deliberately smaller inbound-message ceiling', () => {
    const smallerLimit = 16 * 1024;
    const options = createRealtimeSocketOptions(corsOrigins, {
      maxHttpBufferSize: smallerLimit,
    });

    expect(options.maxHttpBufferSize).toBe(smallerLimit);
  });

  it('clamps an attempted larger inbound-message ceiling', () => {
    const options = createRealtimeSocketOptions(corsOrigins, {
      maxHttpBufferSize: REALTIME_MAX_INBOUND_MESSAGE_BYTES + 1,
    });

    expect(options.maxHttpBufferSize).toBe(REALTIME_MAX_INBOUND_MESSAGE_BYTES);
  });

  it('falls back to the central ceiling for invalid non-positive values', () => {
    const options = createRealtimeSocketOptions(corsOrigins, {
      maxHttpBufferSize: 0,
    });

    expect(options.maxHttpBufferSize).toBe(REALTIME_MAX_INBOUND_MESSAGE_BYTES);
  });

  it('copies the origin list instead of exposing mutable configuration state', () => {
    const mutableOrigins = ['https://irexpro.example'];
    const options = createRealtimeSocketOptions(mutableOrigins);

    mutableOrigins.push('https://later.example');

    expect(options.cors).toEqual({
      origin: ['https://irexpro.example'],
      credentials: true,
    });
  });

  it('keeps wildcard CORS out of the realtime gateway decorator', () => {
    const gatewaySource = readFileSync(
      join(__dirname, '../modules/realtime/realtime.gateway.ts'),
      'utf8',
    );

    expect(gatewaySource).not.toContain("origin: '*'");
    expect(gatewaySource).not.toMatch(/cors\s*:/u);
  });
});

it('managed Socket.IO admission drains local transports without closing the HTTP server', async () => {
  const { createServer } = await import('node:http');
  // The repository includes older @types/socket.io-client; runtime is v4.
  const { createRequire } = await import('node:module');
  const { io } = createRequire(__filename)('socket.io-client') as {
    io: (
      uri: string,
      options: Record<string, unknown>,
    ) => {
      once(event: 'connect', handler: () => void): void;
      once(event: 'connect_error', handler: (error: Error) => void): void;
      once(event: 'disconnect', handler: (reason: string) => void): void;
      disconnect(): void;
    };
  };
  const { RealtimeIoAdapter } = await import('./realtime-io.adapter');
  const server = createServer();
  let admitting = true;
  const adapter = new RealtimeIoAdapter(
    server as never,
    ['http://localhost:3001'],
    () => admitting,
  );
  const socketServer = adapter.createIOServer(0, { transports: ['websocket'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Fixture missed loopback address');
  const origin = 'http://127.0.0.1:' + address.port;
  const socket = io(origin, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    timeout: 3000,
  });
  let rejected: ReturnType<typeof io> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    expect(socketServer.engine.clientsCount).toBe(1);
    const disconnected = new Promise<string>((resolve) => socket.once('disconnect', resolve));
    admitting = false;
    await adapter.drainLocalConnections();
    expect(await disconnected).toBe('transport close');
    expect(server.listening).toBe(true);
    rejected = io(origin, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      timeout: 3000,
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        rejected!.once('connect', () => resolve());
        rejected!.once('connect_error', reject);
      }),
    ).rejects.toThrow();
    expect(socketServer.engine.clientsCount).toBe(0);
  } finally {
    socket.disconnect();
    rejected?.disconnect();
    await socketServer.close();
  }
}, 10000);
