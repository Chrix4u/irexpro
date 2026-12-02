import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Durable cutover admission fence, including predecessor compatibility.
 * The singleton row is shared-locked by the exact session/commitment write,
 * exclusively updated by the operator. A committed fence therefore cannot
 * miss a concurrent admission. It is NOT a broker drain certificate.
 */
export class AddMaintenanceAdmissionBarrier1796241600000 implements MigrationInterface {
  name = 'AddMaintenanceAdmissionBarrier1796241600000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE trading.maintenance_admission (
        id smallint PRIMARY KEY CHECK (id = 1),
        revision bigint NOT NULL CHECK (revision >= 1),
        operator_token uuid,
        operator_label text,
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CHECK ((operator_token IS NULL) = (operator_label IS NULL))
      )
    `);
    await q.query('INSERT INTO trading.maintenance_admission (id, revision) VALUES (1, 1)');
    await q.query(`
      CREATE TABLE trading.maintenance_admission_history (
        revision bigint PRIMARY KEY,
        action text NOT NULL CHECK (action IN ('ACQUIRE', 'RELEASE')),
        operator_label text NOT NULL,
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.acquire_maintenance_admission(
        expected_revision bigint, owner_token uuid, owner_label text
      ) RETURNS bigint LANGUAGE plpgsql AS $$
      DECLARE next_revision bigint;
      BEGIN
        IF owner_token IS NULL OR owner_label IS NULL OR length(btrim(owner_label)) NOT BETWEEN 1 AND 120 THEN
          RAISE EXCEPTION 'Invalid maintenance operator identity' USING ERRCODE = 'PMA02';
        END IF;
        UPDATE trading.maintenance_admission
          SET revision = revision + 1, operator_token = owner_token,
              operator_label = owner_label, changed_at = clock_timestamp()
          WHERE id = 1 AND revision = expected_revision AND operator_token IS NULL
          RETURNING revision INTO next_revision;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Maintenance acquisition conflict' USING ERRCODE = 'PMA02';
        END IF;
        INSERT INTO trading.maintenance_admission_history (revision, action, operator_label)
          VALUES (next_revision, 'ACQUIRE', owner_label);
        RETURN next_revision;
      END
      $$
    `);
    await q.query(`
      CREATE FUNCTION trading.release_maintenance_admission(
        expected_revision bigint, owner_token uuid
      ) RETURNS bigint LANGUAGE plpgsql AS $$
      DECLARE
        next_revision bigint;
        previous_label text;
      BEGIN
        SELECT operator_label INTO previous_label
          FROM trading.maintenance_admission
          WHERE id = 1 AND revision = expected_revision AND operator_token = owner_token
          FOR UPDATE;
        IF NOT FOUND OR owner_token IS NULL THEN
          RAISE EXCEPTION 'Maintenance release conflict' USING ERRCODE = 'PMA02';
        END IF;
        UPDATE trading.maintenance_admission
          SET revision = revision + 1, operator_token = NULL,
              operator_label = NULL, changed_at = clock_timestamp()
          WHERE id = 1 AND revision = expected_revision AND operator_token = owner_token
          RETURNING revision INTO next_revision;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Maintenance release conflict' USING ERRCODE = 'PMA02';
        END IF;
        INSERT INTO trading.maintenance_admission_history (revision, action, operator_label)
          VALUES (next_revision, 'RELEASE', previous_label);
        RETURN next_revision;
      END
      $$
    `);
    await q.query(`
      CREATE FUNCTION trading.enforce_maintenance_admission()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        held_token uuid;
        target_status text;
      BEGIN
        -- Only activation and the existing NEW-exposure commitment edge.
        -- Close/CANCEL, fill booking, reconciliation and session ending are
        -- not gated. The trigger works on the predecessor without app changes.
        IF TG_TABLE_NAME = 'trading_sessions' THEN
          target_status := 'ACTIVE';
        ELSIF TG_TABLE_NAME = 'orders' THEN
          target_status := 'DISPATCH_COMMITTED';
        ELSE
          RAISE EXCEPTION 'Unexpected maintenance trigger relation' USING ERRCODE = 'PMA01';
        END IF;
        IF NEW.status::text IS DISTINCT FROM target_status THEN RETURN NEW; END IF;
        IF TG_OP = 'UPDATE' THEN
          IF OLD.status::text = target_status THEN RETURN NEW; END IF;
        END IF;
        SELECT operator_token INTO held_token
          FROM trading.maintenance_admission WHERE id = 1 FOR SHARE;
        IF NOT FOUND OR held_token IS NOT NULL THEN
          RAISE EXCEPTION 'Trading maintenance admission closed or unverifiable'
            USING ERRCODE = 'PMA01';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await q.query(`
      CREATE TRIGGER trg_maintenance_session_admission
      BEFORE INSERT OR UPDATE OF status ON trading.trading_sessions
      FOR EACH ROW EXECUTE FUNCTION trading.enforce_maintenance_admission()
    `);
    await q.query(`
      CREATE TRIGGER trg_maintenance_order_commitment
      BEFORE INSERT OR UPDATE OF status ON trading.orders
      FOR EACH ROW EXECUTE FUNCTION trading.enforce_maintenance_admission()
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    // Runtime rollback should retain this additive migration and its fence.
    // Never remove the barrier while a maintenance owner holds it.
    await q.query('LOCK TABLE trading.maintenance_admission IN ACCESS EXCLUSIVE MODE');
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM trading.maintenance_admission WHERE id = 1 AND operator_token IS NULL) THEN
          RAISE EXCEPTION 'Maintenance barrier cannot be removed while closed or missing';
        END IF;
      END
      $$
    `);
    await q.query('DROP TRIGGER trg_maintenance_order_commitment ON trading.orders');
    await q.query('DROP TRIGGER trg_maintenance_session_admission ON trading.trading_sessions');
    await q.query('DROP FUNCTION trading.enforce_maintenance_admission()');
    await q.query('DROP FUNCTION trading.acquire_maintenance_admission(bigint, uuid, text)');
    await q.query('DROP FUNCTION trading.release_maintenance_admission(bigint, uuid)');
    await q.query('DROP TABLE trading.maintenance_admission_history');
    await q.query('DROP TABLE trading.maintenance_admission');
  }
}
