import { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive evidence only; legacy snapshots remain NULL (no membership proof). */
export class AddCountedBrokerPositionIdentities1796270006000 implements MigrationInterface {
  name = 'AddCountedBrokerPositionIdentities1796270006000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      'ALTER TABLE broker.broker_account_snapshots ADD COLUMN provider_position_ids TEXT',
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE broker.broker_account_snapshots DROP COLUMN provider_position_ids');
  }
}
