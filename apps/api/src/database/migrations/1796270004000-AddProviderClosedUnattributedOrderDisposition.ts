import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Terminal disposition status for historical orders whose position the
 * provider provably closed while the local request that may have caused the
 * closure could not be attributed (schema-5 native evidence proves the
 * provider market closure, never which local request produced it).
 *
 * A dispositioned order records NO local fill: filled_quantity stays 0,
 * avg_fill_price and the provider identifiers stay NULL. The authenticated
 * broker closure evidence lives exclusively in the append-only
 * trading.historical_demo_closure_observations ledger (classification
 * PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN), which references the order.
 *
 * The status is written only by the offline maintenance adjudication
 * transaction core (under the maintenance admission fence, with the fence
 * revision and receipt hash bound into every observation row). It is
 * terminal: the OrderStateMachine declares no outgoing transitions.
 *
 * DOWN is fail-closed: a rollback that would orphan retained closure
 * evidence is refused while any order carries the status.
 */
export class AddProviderClosedUnattributedOrderDisposition1796270004000 implements MigrationInterface {
  name = 'AddProviderClosedUnattributedOrderDisposition1796270004000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE trading.orders
        DROP CONSTRAINT chk_orders_status
    `);
    await queryRunner.query(`
      ALTER TABLE trading.orders
        ADD CONSTRAINT chk_orders_status CHECK (status IN (
          'CREATED','SUBMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED',
          'REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING',
          'PROVIDER_CLOSED_UNATTRIBUTED'
        ))
    `);
    await queryRunner.query(`
      ALTER TABLE trading.orders
        DROP CONSTRAINT IF EXISTS chk_orders_disposition_no_fill
    `);
    await queryRunner.query(`
      ALTER TABLE trading.orders
        ADD CONSTRAINT chk_orders_disposition_no_fill CHECK (
          status <> 'PROVIDER_CLOSED_UNATTRIBUTED'
          OR (
            filled_quantity = 0
            AND avg_fill_price IS NULL
            AND provider_order_id IS NULL
            AND provider_position_id IS NULL
            AND provider_deal_id IS NULL
          )
        )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DO $$ BEGIN
      IF EXISTS (
        SELECT 1 FROM trading.orders
        WHERE status = 'PROVIDER_CLOSED_UNATTRIBUTED'
      ) THEN
        RAISE EXCEPTION 'Dispositioned historical orders retain closure evidence; dropping the disposition status would orphan it';
      END IF;
    END $$`);
    await queryRunner.query(`
      ALTER TABLE trading.orders
        DROP CONSTRAINT IF EXISTS chk_orders_disposition_no_fill
    `);
    await queryRunner.query(`
      ALTER TABLE trading.orders
        DROP CONSTRAINT chk_orders_status
    `);
    await queryRunner.query(`
      ALTER TABLE trading.orders
        ADD CONSTRAINT chk_orders_status CHECK (status IN (
          'CREATED','SUBMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED',
          'REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING'
        ))
    `);
  }
}
