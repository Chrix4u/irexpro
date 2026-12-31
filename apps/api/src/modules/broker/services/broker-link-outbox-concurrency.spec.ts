import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { BrokerLinkOutbox } from '../entities/broker-link-outbox.entity';
import { BrokerLinkOutboxService } from './broker-link-outbox.service';
import type { AuditService } from '../../audit/audit.service';
import type { DomainEventBus } from '../../events/event-bus.service';

describe('broker-link outbox concurrent sweep', () => {
  it('two workers with the same pending snapshot cannot both claim the same attempt', async () => {
    const db = await new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [BrokerLinkOutbox],
      synchronize: true,
    }).initialize();
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    let tasks: Promise<unknown>[] = [];
    try {
      const repo = db.getRepository(BrokerLinkOutbox);
      const row = await repo.save(
        repo.create({
          connectionId: randomUUID(),
          eventType: 'connection-created-audit',
          payload: { actorUserId: randomUUID(), action: 'BROKER_CONNECTION_CREATED' },
          updatedAt: new Date(Date.now() - 10000),
        }),
      );
      let bothRead!: () => void;
      const barrier = new Promise<void>((r) => {
        bothRead = r;
      });
      let fetched = 0;
      const original = repo.createQueryBuilder.bind(repo);
      jest.spyOn(repo, 'createQueryBuilder').mockImplementation((alias, queryRunner) => {
        const builder = original(alias, queryRunner);
        if (alias === 'outbox') {
          const getMany = builder.getMany.bind(builder);
          builder.getMany = async () => {
            const result = await getMany();
            if (++fetched === 2) bothRead();
            await barrier;
            return result;
          };
        }
        return builder;
      });
      const log = jest.fn(async () => {
        await hold;
      });
      const a = new BrokerLinkOutboxService(
        repo,
        { log } as unknown as AuditService,
        {} as DomainEventBus,
      );
      const b = new BrokerLinkOutboxService(
        repo,
        { log } as unknown as AuditService,
        {} as DomainEventBus,
      );
      tasks = [a.sweep(), b.sweep()];
      await barrier;
      // One CAS loser must finish while the winner is still delivering.
      let loserCompleted = false;
      const loser = Promise.race(tasks).then(() => {
        loserCompleted = true;
      });
      await Promise.race([loser, new Promise<void>((r) => setTimeout(r, 500))]);
      expect(loserCompleted).toBe(true);
      expect(log).toHaveBeenCalledTimes(1);
      release();
      await Promise.all(tasks);
      expect((await repo.findOneByOrFail({ id: row.id })).attempts).toBe(1);
    } finally {
      release();
      await Promise.allSettled(tasks);
      await db.destroy();
    }
  });
});
