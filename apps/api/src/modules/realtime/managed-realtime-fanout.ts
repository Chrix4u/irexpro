import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { AccountRuntimeWorkerDirectory } from '../execution/runtime-handover/account-runtime-worker-directory';
import { ManagedRealtimeDelivery, ManagedRealtimeEnvelope } from './managed-realtime-envelope';

/** Best-effort UI notifications only. Neither Redis delivery nor its failure
 * grants authority to trade, changes account ownership or controls protection.
 * Each receiving process performs its own current socket/user authorization. */
@Injectable()
export class ManagedRealtimeFanout {
  private readonly logger = new Logger(ManagedRealtimeFanout.name);
  private sender?: Redis;
  private receiver?: Redis;
  private codec?: ManagedRealtimeEnvelope;
  private channel?: string;
  private active = false;
  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly directory?: AccountRuntimeWorkerDirectory,
  ) {}

  async start(deliver: (event: ManagedRealtimeDelivery) => Promise<void>): Promise<void> {
    if (!this.directory) return;
    if (this.active) throw Error('Managed realtime fanout already started');
    const prefix = this.config.get<string>('redis.keyPrefix', 'irexpro:');
    const db = this.config.get<number>('redis.db', 0);
    this.channel = prefix + 'db' + db + ':managed-realtime-v1';
    this.codec = new ManagedRealtimeEnvelope(
      this.config.get<string>('jwt.secret', ''),
      this.channel,
      this.directory.identity.instanceId,
    );
    const options = {
      host: this.config.get<string>('redis.host', 'localhost'),
      port: this.config.get<number>('redis.port', 6379),
      password: this.config.get<string>('redis.password') || undefined,
      db,
      lazyConnect: true,
      enableOfflineQueue: false,
      connectTimeout: 2000,
      commandTimeout: 2000,
      maxRetriesPerRequest: 0,
      retryStrategy: (attempt: number) => Math.min(1000 * attempt, 5000),
    };
    const sender = (this.sender = new Redis(options));
    const receiver = (this.receiver = new Redis(options));
    for (const client of [sender, receiver])
      client.on('error', () => this.logger.warn('Managed realtime transport unavailable'));
    receiver.on('message', (channel: string, wire: string) => {
      if (!this.active || channel !== this.channel) return;
      const event = this.codec?.decode(wire);
      if (event)
        void deliver(event).catch(() =>
          this.logger.warn('Managed realtime local delivery failed closed'),
        );
    });
    try {
      await Promise.all([sender.connect(), receiver.connect()]);
      await receiver.subscribe(this.channel);
      this.active = true;
    } catch {
      this.stop();
      throw Error('Managed realtime transport startup not confirmed');
    }
  }

  async publish(event: ManagedRealtimeDelivery): Promise<void> {
    if (!this.active || !this.sender || !this.channel) return;
    const wire = this.codec?.encode(event.userId, event.sessionId, event.event, event.payload);
    if (!wire) return;
    try {
      await this.sender.publish(this.channel, wire);
    } catch {
      this.logger.warn('Managed realtime remote delivery unavailable; local delivery retained');
    }
  }

  stop(): void {
    this.active = false;
    this.receiver?.disconnect();
    this.sender?.disconnect();
    this.receiver = undefined;
    this.sender = undefined;
  }
}
