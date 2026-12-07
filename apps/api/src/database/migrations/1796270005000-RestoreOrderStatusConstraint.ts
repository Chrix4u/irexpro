import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Forward-only schema integrity repair. The historical-disposition migration
 * replaced the Round 6 status CHECK but accidentally omitted the pre-existing
 * DISPATCH_COMMITTED state. Keep every established order status and leave the
 * disposition-no-fill CHECK, maintenance fence, authority and all rows intact.
 * Do not edit the previously applied migration or replay rejected requests.
 */
export class RestoreOrderStatusConstraint1796270005000 implements MigrationInterface {
  name = 'RestoreOrderStatusConstraint1796270005000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE trading.orders
        DROP CONSTRAINT chk_orders_status,
        ADD CONSTRAINT chk_orders_status CHECK (status IN (
          'CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED',
          'PARTIALLY_FILLED','FILLED','REJECTED','CANCELLED','EXPIRED',
          'RECONCILIATION_PENDING','PROVIDER_CLOSED_UNATTRIBUTED'
        ))
    `);
  }

  async down(_queryRunner: QueryRunner): Promise<void> {
    // Reinstating the known-broken constraint would reject existing valid
    // order states. Runtime rollback retains additive schema repairs.
    throw new Error(
      'Order status integrity repair is forward-only; refusing to restore the known-broken constraint.',
    );
  }
}
