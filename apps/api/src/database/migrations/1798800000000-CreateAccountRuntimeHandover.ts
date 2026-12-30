import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Additive authority contract for a future warm, read-only candidate runtime.
 * Deliberately unseeded: existing brokers are NOT opted into overlapping workers.
 * Do not activate until every provider mutation and scheduler is fenced and
 * the native evidence/rollback protocol is independently rehearsed.
 *
 * A persisted operation does not expire on a worker crash. Only confirmed
 * reconciliation/settlement can release it. Open positions are not a blocker:
 * two independently observed, matching native-exposure digests are required.
 */
export class CreateAccountRuntimeHandover1798800000000 implements MigrationInterface {
  name = 'CreateAccountRuntimeHandover1798800000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE trading.account_runtime_ownership (
        broker_connection_id uuid PRIMARY KEY REFERENCES broker.broker_connections(id),
        owner_instance uuid NOT NULL,
        owner_source_sha text NOT NULL CHECK (owner_source_sha ~ '^[0-9a-f]{40}$'),
        generation bigint NOT NULL DEFAULT 1 CHECK (generation >= 1),
        phase text NOT NULL DEFAULT 'ACTIVE' CHECK (phase IN ('ACTIVE','PREPARED','DRAINING')),
        operation_id uuid,
        candidate_instance uuid,
        candidate_source_sha text CHECK (candidate_source_sha ~ '^[0-9a-f]{40}$'),
        candidate_proof text CHECK (candidate_proof ~ '^[0-9a-f]{64}$'),
        candidate_observed_at timestamptz,
        drain_started_at timestamptz,
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CHECK (candidate_instance IS NULL OR candidate_instance <> owner_instance),
        CHECK ((phase = 'ACTIVE' AND candidate_instance IS NULL AND candidate_source_sha IS NULL
                  AND candidate_proof IS NULL AND candidate_observed_at IS NULL AND drain_started_at IS NULL)
          OR (phase IN ('PREPARED','DRAINING') AND candidate_instance IS NOT NULL AND candidate_source_sha IS NOT NULL
                  AND candidate_proof IS NOT NULL AND candidate_observed_at IS NOT NULL
                  AND ((phase = 'DRAINING') = (drain_started_at IS NOT NULL))))
      )
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_operation_receipts (
        broker_connection_id uuid NOT NULL REFERENCES trading.account_runtime_ownership(broker_connection_id),
        operation_id uuid NOT NULL,
        owner_instance uuid NOT NULL,
        generation bigint NOT NULL CHECK (generation >= 1),
        status text NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED','DISPATCHING','SETTLED')),
        reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        dispatch_claimed_at timestamptz,
        settled_at timestamptz,
        PRIMARY KEY (broker_connection_id, operation_id),
        CHECK ((status = 'SETTLED') = (settled_at IS NOT NULL)),
        CHECK (status <> 'RESERVED' OR dispatch_claimed_at IS NULL),
        CHECK (status <> 'DISPATCHING' OR dispatch_claimed_at IS NOT NULL)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.reserve_account_runtime_operation(
        account uuid, worker uuid, expected_generation bigint, operation uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE trading.account_runtime_ownership
           SET operation_id = operation, changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = worker
            AND generation = expected_generation AND phase IN ('ACTIVE','PREPARED')
            AND operation_id IS NULL AND operation IS NOT NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime operation admission refused' USING ERRCODE = 'PHO01'; END IF;
        INSERT INTO trading.account_runtime_operation_receipts
          (broker_connection_id, operation_id, owner_instance, generation)
          VALUES (account, operation, worker, expected_generation)
          ON CONFLICT (broker_connection_id, operation_id) DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime operation identity already used' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_account_runtime_operation_dispatch(
        account uuid, worker uuid, expected_generation bigint, operation uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Take the same ownership row lock used by reserve, settle and transfer.
        -- No provider call may follow a mere read-only ownership check.
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id = account AND owner_instance = worker
            AND generation = expected_generation AND operation_id = operation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime dispatch ownership refused' USING ERRCODE = 'PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts
           SET status = 'DISPATCHING', dispatch_claimed_at = clock_timestamp()
         WHERE broker_connection_id = account AND operation_id = operation
            AND owner_instance = worker AND generation = expected_generation AND status = 'RESERVED';
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime dispatch already claimed or unavailable' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.settle_account_runtime_operation(
        account uuid, worker uuid, expected_generation bigint, operation uuid, settlement_proven boolean
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- No timeout or implicit retry. A possibly-sent call stays reserved
        -- until independent provider/ledger reconciliation proves settlement.
        UPDATE trading.account_runtime_ownership
           SET operation_id = NULL, changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = worker
            AND generation = expected_generation AND operation_id = operation AND settlement_proven IS TRUE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime operation settlement refused' USING ERRCODE = 'PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts
           SET status = 'SETTLED', settled_at = clock_timestamp()
         WHERE broker_connection_id = account AND operation_id = operation
            AND owner_instance = worker AND generation = expected_generation AND status IN ('RESERVED','DISPATCHING');
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime operation receipt settlement refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.prepare_account_runtime_handover(
        account uuid, predecessor uuid, expected_generation bigint, candidate uuid,
        source_sha text, exposure_proof text, observed_at timestamptz
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- The caller is an authenticated operator/runtime coordinator. The
        -- native readback and canonical digest itself are verified outside SQL.
        UPDATE trading.account_runtime_ownership
           SET phase = CASE WHEN phase = 'ACTIVE' THEN 'PREPARED' ELSE phase END,
               candidate_instance = candidate, candidate_source_sha = source_sha,
               candidate_proof = exposure_proof, candidate_observed_at = observed_at,
               changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND candidate IS NOT NULL AND candidate <> predecessor
            AND source_sha ~ '^[0-9a-f]{40}$' AND exposure_proof ~ '^[0-9a-f]{64}$'
            AND observed_at BETWEEN clock_timestamp() - interval '15 seconds' AND clock_timestamp()
            AND (phase = 'ACTIVE' OR (candidate_instance = candidate AND candidate_source_sha = source_sha))
            AND (candidate_observed_at IS NULL OR observed_at >= candidate_observed_at);
        IF NOT FOUND THEN RAISE EXCEPTION 'Candidate readiness refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.drain_account_runtime_handover(
        account uuid, predecessor uuid, expected_generation bigint, candidate uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE trading.account_runtime_ownership
           SET phase = 'DRAINING', drain_started_at = clock_timestamp(), changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND phase = 'PREPARED' AND candidate_instance = candidate
            AND candidate_observed_at BETWEEN clock_timestamp() - interval '15 seconds' AND clock_timestamp();
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime drain refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.transfer_account_runtime_handover(
        account uuid, predecessor uuid, expected_generation bigint, candidate uuid,
        predecessor_proof text, predecessor_observed_at timestamptz
      ) RETURNS bigint LANGUAGE plpgsql AS $$
      DECLARE new_generation bigint;
      BEGIN
        UPDATE trading.account_runtime_ownership
           SET owner_instance = candidate_instance, owner_source_sha = candidate_source_sha,
               generation = generation + 1, phase = 'ACTIVE', candidate_instance = NULL,
               candidate_source_sha = NULL, candidate_proof = NULL, candidate_observed_at = NULL,
               drain_started_at = NULL, changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND phase = 'DRAINING' AND candidate_instance = candidate
            AND operation_id IS NULL AND predecessor_proof = candidate_proof
            AND predecessor_observed_at >= drain_started_at AND candidate_observed_at >= drain_started_at
            AND predecessor_observed_at BETWEEN clock_timestamp() - interval '15 seconds' AND clock_timestamp()
            AND candidate_observed_at BETWEEN clock_timestamp() - interval '15 seconds' AND clock_timestamp()
         RETURNING generation INTO new_generation;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime ownership transfer refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN new_generation;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.abort_account_runtime_handover(
        account uuid, predecessor uuid, expected_generation bigint, candidate uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE trading.account_runtime_ownership
           SET phase = 'ACTIVE', candidate_instance = NULL, candidate_source_sha = NULL,
               candidate_proof = NULL, candidate_observed_at = NULL, drain_started_at = NULL,
               changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND phase IN ('PREPARED','DRAINING') AND candidate_instance = candidate;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime handover abort refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
  }

  async down(_q: QueryRunner): Promise<void> {
    throw new Error('Runtime ownership state is durable; retain the additive schema for rollback.');
  }
}
