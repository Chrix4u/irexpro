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
      CREATE TABLE trading.account_runtime_workers (
        instance_id uuid PRIMARY KEY,
        source_sha text NOT NULL CHECK (source_sha ~ '^[0-9a-f]{40}$'),
        state text NOT NULL DEFAULT 'READ_READY' CHECK (state IN ('READ_READY','RETIRED')),
        registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        retired_at timestamptz,
        UNIQUE (instance_id,source_sha),
        CHECK ((state='RETIRED')=(retired_at IS NOT NULL))
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.register_account_runtime_worker(worker uuid, source text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Operator/process-entrypoint supplies the exact certified source
        -- and new process UUID; registration never creates an account owner.
        IF worker IS NULL OR source IS NULL OR source !~ '^[0-9a-f]{40}$' THEN
          RAISE EXCEPTION 'Runtime worker identity refused' USING ERRCODE='PHO01';
        END IF;
        INSERT INTO trading.account_runtime_workers(instance_id,source_sha)
          VALUES(worker,source) ON CONFLICT(instance_id) DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime worker identity already registered' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.heartbeat_account_runtime_worker(worker uuid, source text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE trading.account_runtime_workers SET heartbeat_at=clock_timestamp()
          WHERE instance_id=worker AND source_sha=source AND state='READ_READY';
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime worker heartbeat refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_ownership (
        broker_connection_id uuid PRIMARY KEY REFERENCES broker.broker_connections(id),
        owner_instance uuid NOT NULL,
        owner_source_sha text NOT NULL CHECK (owner_source_sha ~ '^[0-9a-f]{40}$'),
        generation bigint NOT NULL DEFAULT 1 CHECK (generation >= 1),
        provider_kind text NOT NULL DEFAULT 'CTRADER' CHECK (provider_kind IN ('CTRADER','PAPER')),
        phase text NOT NULL DEFAULT 'ACTIVE' CHECK (phase IN ('ACTIVE','PREPARED','DRAINING','RETIRED')),
        operation_id uuid,
        lifecycle_work_id uuid,
        active_work_count bigint NOT NULL DEFAULT 0 CHECK (active_work_count >= 0),
        candidate_instance uuid,
        candidate_source_sha text CHECK (candidate_source_sha ~ '^[0-9a-f]{40}$'),
        candidate_proof text CHECK (candidate_proof ~ '^[0-9a-f]{64}$'),
        candidate_observed_at timestamptz,
        candidate_credential_generation integer CHECK(candidate_credential_generation>=0),
        drain_started_at timestamptz,
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        FOREIGN KEY (owner_instance,owner_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha),
        FOREIGN KEY (candidate_instance,candidate_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha),
        CHECK (candidate_instance IS NULL OR candidate_instance <> owner_instance),
        CHECK ((phase IN ('ACTIVE','RETIRED') AND candidate_instance IS NULL AND candidate_source_sha IS NULL
                  AND candidate_proof IS NULL AND candidate_observed_at IS NULL AND candidate_credential_generation IS NULL AND drain_started_at IS NULL)
          OR (phase IN ('PREPARED','DRAINING') AND candidate_instance IS NOT NULL AND candidate_source_sha IS NOT NULL
                  AND candidate_proof IS NOT NULL AND candidate_observed_at IS NOT NULL AND candidate_credential_generation IS NOT NULL
                  AND ((phase = 'DRAINING') = (drain_started_at IS NOT NULL))))
      )
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_bootstrap_receipts (
        broker_connection_id uuid PRIMARY KEY REFERENCES trading.account_runtime_ownership(broker_connection_id),
        initial_worker uuid NOT NULL REFERENCES trading.account_runtime_workers(instance_id),
        initial_source_sha text NOT NULL CHECK(initial_source_sha ~ '^[0-9a-f]{40}$'),
        fence_revision bigint NOT NULL CHECK(fence_revision>=1),
        native_flat_digest text NOT NULL CHECK(native_flat_digest ~ '^[0-9a-f]{64}$'),
        native_observed_at timestamptz NOT NULL,
        credential_generation integer NOT NULL CHECK(credential_generation>=0),
        bootstrapped_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_control_plane (
        id smallint PRIMARY KEY CHECK(id=1),
        owner_instance uuid NOT NULL,
        owner_source_sha text NOT NULL CHECK(owner_source_sha~'^[a-f0-9]{40}$'),
        generation bigint NOT NULL CHECK(generation>=1),
        initial_fence_revision bigint NOT NULL CHECK(initial_fence_revision>=1),
        changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        FOREIGN KEY(owner_instance,owner_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.enable_managed_control_plane(worker uuid, source text, expected_fence_revision bigint, fence_token uuid)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- The operator must independently prove the legacy queue/ingress
        -- producers and consumers drained under this exact held fence.
        PERFORM 1 FROM trading.maintenance_admission WHERE id=1 AND revision=expected_fence_revision
          AND operator_token=fence_token AND fence_token IS NOT NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Managed global maintenance fence refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=worker AND w.source_sha=source
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Managed global maintenance worker refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_control_plane(id,owner_instance,owner_source_sha,generation,initial_fence_revision)
          VALUES(1,worker,source,1,expected_fence_revision) ON CONFLICT(id) DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'Managed global maintenance already enabled' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.transfer_managed_control_plane(predecessor uuid, expected_generation bigint,candidate uuid,source text)
      RETURNS bigint LANGUAGE plpgsql AS $$
      DECLARE next_generation bigint;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=candidate AND w.source_sha=source
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND OR candidate=predecessor THEN RAISE EXCEPTION 'Managed global maintenance candidate refused' USING ERRCODE='PHO01'; END IF;
        -- Match the exact independent session locks used by each actual
        -- maintenance cycle. No healthy job can straddle owner transfer.
        IF NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:broker-link-outbox:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:execution-expiry:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:new-account-admission:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:ensemble-post-entry-protection-shadow:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:m1-delayed-entry-parity:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:m1-probation-causal-cost-stress:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:m1-probation-missed-opportunity-shadow:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:m1-reversal-timing-fusion-shadow:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:post-close-path-forensics:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:post-entry-minute1-telemetry:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:post-entry-protection-shadow:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:profit-exit-alternatives:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:profit-protection-counterfactual:v1',0))
          OR NOT pg_try_advisory_xact_lock(hashtextextended('irexpro:managed-control-plane:trade-entry-path-forensics:v1',0)) THEN
          RAISE EXCEPTION 'Managed global maintenance job still running' USING ERRCODE='PHO01';
        END IF;
        PERFORM 1 FROM trading.account_runtime_control_plane c WHERE c.id=1 AND c.owner_instance=predecessor AND c.generation=expected_generation FOR UPDATE;
        IF NOT FOUND OR EXISTS(SELECT 1 FROM trading.account_runtime_new_accounts n WHERE n.connect_request_state='CLAIMED') THEN
          RAISE EXCEPTION 'Managed new account connect still held or owner changed' USING ERRCODE='PHO01';
        END IF;
        UPDATE trading.account_runtime_control_plane SET owner_instance=candidate,owner_source_sha=source,
          generation=generation+1,changed_at=clock_timestamp()
          WHERE id=1 AND owner_instance=predecessor AND generation=expected_generation RETURNING generation INTO next_generation;
        IF NOT FOUND THEN RAISE EXCEPTION 'Managed global maintenance owner changed' USING ERRCODE='PHO01'; END IF;
        RETURN next_generation;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.retire_account_runtime_worker(worker uuid, source text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Lock the worker first, the same order as prepare/transfer/bootstrap.
        -- A process is not retired while even one assigned account remains.
        PERFORM 1 FROM trading.account_runtime_workers
          WHERE instance_id=worker AND source_sha=source AND state='READ_READY' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime worker retirement refused' USING ERRCODE='PHO01'; END IF;
        IF EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE (o.owner_instance=worker AND o.phase<>'RETIRED') OR o.candidate_instance=worker)
          OR EXISTS(SELECT 1 FROM trading.account_runtime_control_plane c WHERE c.owner_instance=worker) THEN
          RAISE EXCEPTION 'Runtime worker still assigned' USING ERRCODE='PHO01';
        END IF;
        UPDATE trading.account_runtime_workers SET state='RETIRED',retired_at=clock_timestamp()
          WHERE instance_id=worker AND source_sha=source AND state='READ_READY';
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.route_account_runtime_owner(account_user uuid, account uuid)
      RETURNS TABLE(owner_instance uuid,owner_source_sha text,generation bigint)
      LANGUAGE sql STABLE AS $$
        SELECT o.owner_instance,o.owner_source_sha,o.generation
        FROM trading.account_runtime_ownership o
        JOIN broker.broker_connections b ON b.id=o.broker_connection_id AND b.user_id=account_user AND b.deleted_at IS NULL
        JOIN trading.account_runtime_workers w ON w.instance_id=o.owner_instance AND w.source_sha=o.owner_source_sha
        WHERE o.broker_connection_id=account AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN statement_timestamp()-interval '30 seconds' AND statement_timestamp()
      $$
    `);
    await q.query(`
      CREATE FUNCTION trading.lock_paper_runtime_proof(account uuid)
      RETURNS TABLE(digest text,position_count integer) LANGUAGE plpgsql AS $$
      DECLARE snapshot jsonb;
      DECLARE snapshot_version integer;
      DECLARE account_user uuid;
      DECLARE native_account text;
      DECLARE p jsonb;
      DECLARE n integer;
      BEGIN
        -- The committed simulator state is its provider authority. Acquire
        -- the broker/state row locks after the owner row (on handover) to
        -- verify the exact snapshot before advancing a generation.
        SELECT s.state,s.state_version,b.user_id,b.account_id
          INTO snapshot,snapshot_version,account_user,native_account
          FROM broker.broker_connections b JOIN broker.paper_broker_states s ON s.connection_id=b.id
          WHERE b.id=account AND b.deleted_at IS NULL AND b.broker_id='paper-broker'
            AND b.account_id='paper-account-001' AND b.account_type::text='DEMO' FOR SHARE OF b,s;
        IF NOT FOUND THEN
          SELECT b.user_id,b.account_id INTO account_user,native_account
            FROM broker.broker_connections b WHERE b.id=account AND b.deleted_at IS NULL AND b.broker_id='paper-broker'
              AND b.account_type::text='DEMO' AND b.account_id='paper-account-001' AND b.status::text='DISCONNECTED' FOR SHARE;
          IF NOT FOUND OR NOT trading.is_uninitialized_new_paper_account(account) THEN
            RAISE EXCEPTION 'PAPER state proof refused' USING ERRCODE='PHO01';
          END IF;
          RETURN QUERY SELECT encode(sha256(convert_to(jsonb_build_object('kind','PAPER_NEW_UNINITIALIZED_V1','connectionId',account::text,'providerAccountId',native_account,'userId',account_user::text)::text,'UTF8')),'hex'),0;
          RETURN;
        END IF;
        IF snapshot_version IS DISTINCT FROM 1 OR snapshot->'version' IS DISTINCT FROM '1'::jsonb
          OR coalesce(snapshot->>'orderCounter','') !~ '^[0-9]{1,16}$'
          OR coalesce(snapshot->>'marketTickCounter','') !~ '^[0-9]{1,16}$'
          OR coalesce(snapshot->>'balance','') !~ '^[+-]?[0-9]+([.][0-9]+)?$'
          OR jsonb_typeof(snapshot->'orderCounter') IS DISTINCT FROM 'number'
          OR jsonb_typeof(snapshot->'marketTickCounter') IS DISTINCT FROM 'number'
          OR jsonb_typeof(snapshot->'balance') IS DISTINCT FROM 'string'
          OR jsonb_typeof(snapshot->'working') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'positions') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'closedTrades') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'orderStates') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'resultsByDedupeKey') IS DISTINCT FROM 'array' THEN
          RAISE EXCEPTION 'PAPER state proof refused' USING ERRCODE='PHO01';
        END IF;
        IF (snapshot->>'orderCounter')::numeric>9007199254740991
          OR (snapshot->>'marketTickCounter')::numeric>9007199254740991
          OR jsonb_array_length(snapshot->'working')<>0 THEN
          RAISE EXCEPTION 'PAPER counter or pending-order proof refused' USING ERRCODE='PHO01';
        END IF;
        n=jsonb_array_length(snapshot->'positions');
        IF n<>(SELECT count(DISTINCT x.p->>'positionId') FROM jsonb_array_elements(snapshot->'positions') x(p)) THEN
          RAISE EXCEPTION 'PAPER position identity proof refused' USING ERRCODE='PHO01';
        END IF;
        FOR p IN SELECT x.v FROM jsonb_array_elements(snapshot->'positions') x(v) LOOP
          IF jsonb_typeof(p) IS DISTINCT FROM 'object'
            OR jsonb_typeof(p->'positionId') IS DISTINCT FROM 'string'
            OR length(coalesce(p->>'positionId','')) NOT BETWEEN 1 AND 255
            OR jsonb_typeof(p->'instrument') IS DISTINCT FROM 'string'
            OR length(coalesce(p->>'instrument','')) NOT BETWEEN 1 AND 255
            OR coalesce(p->>'direction','') NOT IN ('BUY','SELL')
            OR jsonb_typeof(p->'units') IS DISTINCT FROM 'string' OR coalesce(p->>'units','') !~ '^[1-9][0-9]{0,99}$'
            OR jsonb_typeof(p->'lotSize') IS DISTINCT FROM 'string' OR coalesce(p->>'lotSize','') !~ '^[0-9]+([.][0-9]+)?$'
            OR jsonb_typeof(p->'entryPrice') IS DISTINCT FROM 'string' OR coalesce(p->>'entryPrice','') !~ '^[0-9]+([.][0-9]+)?$'
            OR jsonb_typeof(p->'stopLoss') IS DISTINCT FROM 'string' OR coalesce(p->>'stopLoss','') !~ '^[0-9]+([.][0-9]+)?$'
            OR jsonb_typeof(p->'takeProfit') IS DISTINCT FROM 'string' OR coalesce(p->>'takeProfit','') !~ '^[0-9]+([.][0-9]+)?$'
            OR jsonb_typeof(p->'openedAt') IS DISTINCT FROM 'string' OR coalesce(p->>'openedAt','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN
            RAISE EXCEPTION 'PAPER position structure refused' USING ERRCODE='PHO01';
          END IF;
          IF (p->>'lotSize')::numeric<=0 OR (p->>'entryPrice')::numeric<=0 OR (p->>'stopLoss')::numeric<=0
            OR (p->>'takeProfit')::numeric<0 OR (p->>'openedAt')::timestamptz>clock_timestamp()
            OR NOT EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account
              AND t.user_id=account_user AND t.status::text='OPEN'
              AND coalesce(t.external_position_id,t.external_order_id)=p->>'positionId'
              AND t.instrument=p->>'instrument' AND t.direction::text=p->>'direction'
              AND t.lot_size=(p->>'lotSize')::numeric AND t.fill_price=(p->>'entryPrice')::numeric) THEN
            RAISE EXCEPTION 'PAPER protected position ledger proof refused' USING ERRCODE='PHO01';
          END IF;
        END LOOP;
        IF n<>(SELECT count(*) FROM trading.trades t WHERE t.broker_connection_id=account AND t.user_id=account_user AND t.status::text='OPEN')
          OR EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account AND (t.user_id<>account_user OR t.status::text IN ('PENDING','RECONCILIATION_PENDING')))
          OR EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account AND o.status::text IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')) THEN
          RAISE EXCEPTION 'PAPER unresolved ledger proof refused' USING ERRCODE='PHO01';
        END IF;
        RETURN QUERY SELECT encode(sha256(convert_to(jsonb_build_object('kind','PAPER_DURABLE_STATE_V1','connectionId',account::text,'providerAccountId',native_account,'state',snapshot)::text,'UTF8')),'hex'),n;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.bootstrap_flat_account_runtime(
        account uuid, worker uuid, source text, expected_fence_revision bigint, fence_token uuid,
        native_digest text, observed_at timestamptz, position_count integer, proof_credential_generation integer
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE native_account text;
      DECLARE native_mode text;
      DECLARE canonical_empty text;
      DECLARE broker_kind text;
      DECLARE actual_digest text;
      DECLARE actual_count integer;
      BEGIN
        -- Only during the existing protected flat maintenance cutover,
        -- after the external operator verified predecessor worker+ingress
        -- drain. The fence itself is not process or broker-flat evidence.
        PERFORM 1 FROM trading.account_runtime_workers WHERE instance_id=worker AND source_sha=source
          AND state='READ_READY' AND heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime bootstrap worker refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.maintenance_admission WHERE id=1 AND revision=expected_fence_revision
          AND operator_token=fence_token AND fence_token IS NOT NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime bootstrap maintenance fence refused' USING ERRCODE='PHO01'; END IF;
        SELECT b.account_id,b.account_type::text,b.broker_id INTO native_account,native_mode,broker_kind
          FROM broker.broker_connections b WHERE b.id=account AND b.deleted_at IS NULL AND b.credential_generation=proof_credential_generation AND proof_credential_generation>=0 AND b.credential_refresh_lease_owner IS NULL AND b.credential_refresh_lease_expires_at IS NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime bootstrap unsupported broker identity or credential generation' USING ERRCODE='PHO01'; END IF;
        IF broker_kind='paper-broker' THEN
          SELECT p.digest,p.position_count INTO actual_digest,actual_count FROM trading.lock_paper_runtime_proof(account) p;
        ELSIF broker_kind IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader')
            AND native_account ~ '^[1-9][0-9]*$' AND native_mode IN ('LIVE','DEMO') THEN
          -- Same canonical empty exposure digest produced by NativeExposureProof.
          canonical_empty='{"version":1,"connectionId":'||to_json(account::text)::text||
            ',"providerAccountId":'||to_json(native_account)::text||',"accountMode":'||to_json(native_mode)::text||',"positions":[],"orders":[]}';
          actual_digest=encode(sha256(convert_to(canonical_empty,'UTF8')),'hex');
          actual_count=0;
        ELSE
          RAISE EXCEPTION 'Runtime bootstrap unsupported broker identity' USING ERRCODE='PHO01';
        END IF;
        IF position_count IS DISTINCT FROM 0 OR actual_count IS DISTINCT FROM 0 OR native_digest IS DISTINCT FROM actual_digest
          OR observed_at IS NULL OR observed_at NOT BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp()
          OR trading.has_unresolved_runtime_demo_stop(account)
          OR EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account AND t.status::text IN ('OPEN','PENDING','RECONCILIATION_PENDING'))
          OR EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account AND o.status::text IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')) THEN
          RAISE EXCEPTION 'Runtime bootstrap flat exposure refused' USING ERRCODE='PHO01';
        END IF;
        INSERT INTO trading.account_runtime_ownership(broker_connection_id,owner_instance,owner_source_sha,provider_kind)
          VALUES(account,worker,source,CASE WHEN broker_kind='paper-broker' THEN 'PAPER' ELSE 'CTRADER' END) ON CONFLICT(broker_connection_id) DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime account already bootstrapped' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_bootstrap_receipts(broker_connection_id,initial_worker,initial_source_sha,fence_revision,native_flat_digest,native_observed_at,credential_generation)
          VALUES(account,worker,source,expected_fence_revision,native_digest,observed_at,proof_credential_generation);
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_new_accounts (
        broker_connection_id uuid PRIMARY KEY REFERENCES broker.broker_connections(id),
        user_id uuid NOT NULL,
        broker_id text NOT NULL,
        account_id text NOT NULL,
        account_mode text NOT NULL CHECK(account_mode IN ('LIVE','DEMO')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        admitted_at timestamptz,
        admitted_worker uuid REFERENCES trading.account_runtime_workers(instance_id),
        admitted_source_sha text,
        global_generation bigint,
        credential_generation integer,
        proof_kind text CHECK(proof_kind IN ('NATIVE_FLAT','PAPER_UNINITIALIZED')),
        paper_initialized_at timestamptz CHECK(paper_initialized_at IS NULL OR proof_kind='PAPER_UNINITIALIZED'),
        connect_request_id uuid UNIQUE,
        connect_request_state text CHECK(connect_request_state IN ('REQUESTED','CLAIMED','CONNECTED','UNKNOWN')),
        connect_requested_at timestamptz,
        connect_expires_at timestamptz,
        connect_credential_generation integer CHECK(connect_credential_generation>=0),
        connect_dispatched_at timestamptz,
        connect_worker uuid REFERENCES trading.account_runtime_workers(instance_id),
        connect_global_generation bigint CHECK(connect_global_generation>=1),
        CHECK((connect_request_state IS NULL AND connect_request_id IS NULL AND connect_requested_at IS NULL AND connect_expires_at IS NULL AND connect_credential_generation IS NULL AND connect_worker IS NULL AND connect_global_generation IS NULL AND connect_dispatched_at IS NULL)
          OR (connect_request_state IS NOT NULL AND connect_request_id IS NOT NULL AND connect_requested_at IS NOT NULL AND connect_expires_at IS NOT NULL AND connect_credential_generation IS NOT NULL
            AND ((connect_request_state='REQUESTED' AND connect_worker IS NULL AND connect_global_generation IS NULL AND connect_dispatched_at IS NULL)
              OR (connect_request_state IN ('CLAIMED','CONNECTED','UNKNOWN') AND connect_worker IS NOT NULL AND connect_global_generation IS NOT NULL)))),

        native_digest text CHECK(native_digest ~ '^[a-f0-9]{64}$'),
        native_observed_at timestamptz,
        CHECK ((admitted_at IS NULL AND admitted_worker IS NULL AND admitted_source_sha IS NULL AND global_generation IS NULL AND credential_generation IS NULL AND proof_kind IS NULL AND native_digest IS NULL AND native_observed_at IS NULL)
          OR (admitted_at IS NOT NULL AND admitted_worker IS NOT NULL AND admitted_source_sha IS NOT NULL AND global_generation>=1 AND credential_generation>=0 AND
              ((proof_kind='NATIVE_FLAT' AND native_digest IS NOT NULL AND native_observed_at IS NOT NULL)
               OR (proof_kind='PAPER_UNINITIALIZED' AND native_digest IS NULL AND native_observed_at IS NULL))))
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.stage_managed_new_account() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        -- This trigger is inert until protected managed activation is complete.
        -- No existing row is backfilled or eligible for implicit adoption.
        IF NEW.deleted_at IS NULL AND NEW.account_id IS NOT NULL
          AND ((NEW.broker_id='paper-broker' AND NEW.account_id='paper-account-001' AND NEW.account_type::text='DEMO')
            OR (NEW.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND NEW.account_id ~ '^[1-9][0-9]*$' AND NEW.account_type::text IN ('LIVE','DEMO')))
          AND EXISTS(SELECT 1 FROM trading.account_runtime_control_plane WHERE id=1)
          AND EXISTS(SELECT 1 FROM trading.maintenance_admission WHERE id=1 AND operator_token IS NULL) THEN
          INSERT INTO trading.account_runtime_new_accounts(broker_connection_id,user_id,broker_id,account_id,account_mode)
            VALUES(NEW.id,NEW.user_id,NEW.broker_id,NEW.account_id,NEW.account_type::text);
        END IF;
        RETURN NEW;
      END $$
    `);
    await q.query(`
      CREATE TRIGGER stage_managed_new_account AFTER INSERT ON broker.broker_connections
        FOR EACH ROW EXECUTE FUNCTION trading.stage_managed_new_account()
    `);
    await q.query(`
      CREATE FUNCTION trading.is_uninitialized_new_paper_account(account uuid)
      RETURNS boolean LANGUAGE plpgsql STABLE AS $$
      BEGIN
        -- The marker is proof of a newly admitted, never-initialized simulator.
        -- Missing state on any formerly initialized or legacy account is NOT flat.
        IF NOT EXISTS(SELECT 1 FROM trading.account_runtime_new_accounts n JOIN broker.broker_connections b ON b.id=n.broker_connection_id
          WHERE n.broker_connection_id=account AND n.proof_kind='PAPER_UNINITIALIZED' AND n.admitted_at IS NOT NULL AND n.paper_initialized_at IS NULL
            AND b.user_id=n.user_id AND b.account_id=n.account_id AND b.account_id='paper-account-001' AND b.broker_id='paper-broker'
            AND b.account_type::text='DEMO' AND b.deleted_at IS NULL AND b.status::text IN ('DISCONNECTED','CONNECTING')) THEN RETURN false; END IF;
        RETURN NOT EXISTS(SELECT 1 FROM broker.paper_broker_states s WHERE s.connection_id=account)
          AND NOT EXISTS(SELECT 1 FROM trading.trading_sessions s WHERE s.broker_connection_id=account)
          AND NOT EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account)
          AND NOT EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account);
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.request_managed_new_account_connect(account uuid, account_user uuid, sender uuid, sender_sha text, request uuid)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE n trading.account_runtime_new_accounts%ROWTYPE;
      DECLARE b broker.broker_connections%ROWTYPE;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=sender AND w.source_sha=sender_sha AND w.state='READ_READY'
          AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account connect sender refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.maintenance_admission WHERE id=1 AND operator_token IS NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account connect maintenance hold' USING ERRCODE='PHO01'; END IF;
        SELECT a.* INTO n FROM trading.account_runtime_new_accounts a WHERE a.broker_connection_id=account AND a.user_id=account_user AND a.admitted_at IS NULL FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account not eligible for initial connection' USING ERRCODE='PHO01'; END IF;
        SELECT c.* INTO b FROM broker.broker_connections c WHERE c.id=account AND c.user_id=account_user AND c.deleted_at IS NULL AND c.broker_id=n.broker_id
          AND c.account_id=n.account_id AND c.account_type::text=n.account_mode AND c.credential_status::text IN ('CREATED','VERIFIED','ROTATED') FOR SHARE;
        IF NOT FOUND OR EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account) THEN
          RAISE EXCEPTION 'New account identity refused' USING ERRCODE='PHO01'; END IF;
        -- PAPER is assigned before its first actual connection command.
        -- A connected native account only needs independent flat proof.
        IF n.broker_id='paper-broker' OR b.status::text='CONNECTED' THEN RETURN true; END IF;
        IF n.connect_request_state='CLAIMED' OR (n.connect_request_state='REQUESTED' AND n.connect_expires_at>=clock_timestamp()) THEN RETURN true; END IF;
        IF b.status::text NOT IN ('DISCONNECTED','ERROR')
          OR (n.connect_request_state IN ('CONNECTED','UNKNOWN') AND n.connect_credential_generation=b.credential_generation)
          OR request IS NULL THEN
          RAISE EXCEPTION 'New account connection outcome not reconciled' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_new_accounts SET connect_request_id=request,connect_request_state='REQUESTED',
          connect_requested_at=clock_timestamp(),connect_expires_at=clock_timestamp()+interval '45 seconds',
          connect_credential_generation=b.credential_generation,connect_worker=NULL,connect_global_generation=NULL,connect_dispatched_at=NULL,next_attempt_at=clock_timestamp()
          WHERE broker_connection_id=account;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.begin_managed_new_account_connect_dispatch(account uuid, account_user uuid, worker uuid, source text, global_gen bigint, request uuid)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_new_accounts n
          JOIN broker.broker_connections b ON b.id=n.broker_connection_id AND b.user_id=n.user_id AND b.broker_id=n.broker_id AND b.account_id=n.account_id AND b.account_type::text=n.account_mode
          JOIN trading.account_runtime_control_plane c ON c.id=1 AND c.owner_instance=worker AND c.owner_source_sha=source AND c.generation=global_gen
          JOIN trading.account_runtime_workers w ON w.instance_id=worker AND w.source_sha=source AND w.state='READ_READY'
          WHERE n.broker_connection_id=account AND n.user_id=account_user AND n.admitted_at IS NULL AND n.connect_request_state='CLAIMED'
            AND n.connect_request_id=request AND n.connect_worker=worker AND n.connect_global_generation=global_gen AND n.connect_dispatched_at IS NULL
            AND n.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader')
            AND b.deleted_at IS NULL AND b.credential_generation=n.connect_credential_generation
            AND b.status::text IN ('DISCONNECTED','ERROR') AND b.credential_status::text IN ('CREATED','VERIFIED','ROTATED')
            AND w.heartbeat_at BETWEEN statement_timestamp()-interval '30 seconds' AND statement_timestamp()
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account)
            AND NOT EXISTS(SELECT 1 FROM trading.trading_sessions s WHERE s.broker_connection_id=account)
            AND NOT EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account)
            AND NOT EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account) FOR UPDATE OF n;
        IF NOT FOUND THEN RAISE EXCEPTION 'Initial broker connect dispatch refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_new_accounts SET connect_dispatched_at=clock_timestamp() WHERE broker_connection_id=account AND connect_dispatched_at IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'Initial broker connect dispatch replay refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.finish_managed_new_account_connect(account uuid, account_user uuid, worker uuid, source text, global_gen bigint, request uuid, outcome text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE n trading.account_runtime_new_accounts%ROWTYPE;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_control_plane c WHERE c.id=1 AND c.owner_instance=worker AND c.owner_source_sha=source AND c.generation=global_gen FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account connect owner changed' USING ERRCODE='PHO01'; END IF;
        SELECT a.* INTO n FROM trading.account_runtime_new_accounts a WHERE a.broker_connection_id=account AND a.user_id=account_user AND a.admitted_at IS NULL
          AND a.connect_request_state='CLAIMED' AND a.connect_request_id=request AND a.connect_worker=worker AND a.connect_global_generation=global_gen FOR UPDATE;
        IF NOT FOUND OR outcome NOT IN ('CONNECTED','UNKNOWN') OR outcome IS NULL THEN RAISE EXCEPTION 'New account connect completion refused' USING ERRCODE='PHO01'; END IF;
        IF outcome='CONNECTED' AND (n.connect_dispatched_at IS NULL OR NOT EXISTS(SELECT 1 FROM broker.broker_connections b WHERE b.id=account AND b.user_id=account_user AND b.deleted_at IS NULL
          AND b.broker_id=n.broker_id AND b.account_id=n.account_id AND b.account_type::text=n.account_mode AND b.status::text='CONNECTED' AND b.credential_status::text IN ('CREATED','VERIFIED','ROTATED'))) THEN
          RAISE EXCEPTION 'New account connected evidence refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_new_accounts SET connect_request_state=outcome,next_attempt_at=clock_timestamp()
          WHERE broker_connection_id=account;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_managed_new_accounts(worker uuid, source text, global_gen bigint)
      RETURNS TABLE(connection_id uuid,account_user_id uuid,kind text,credential_gen integer,initial_connect_request uuid) LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_control_plane c JOIN trading.account_runtime_workers w ON w.instance_id=c.owner_instance AND w.source_sha=c.owner_source_sha
          WHERE c.id=1 AND c.owner_instance=worker AND c.owner_source_sha=source AND c.generation=global_gen AND w.state='READ_READY'
            AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE OF c;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account owner refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.maintenance_admission WHERE id=1 AND operator_token IS NULL FOR SHARE;
        IF NOT FOUND THEN RETURN; END IF;
        RETURN QUERY WITH due AS (
          SELECT n.broker_connection_id,(n.broker_id<>'paper-broker' AND b.status::text IN ('DISCONNECTED','ERROR')) AS needs_connect
          FROM trading.account_runtime_new_accounts n JOIN broker.broker_connections b ON b.id=n.broker_connection_id
          WHERE n.admitted_at IS NULL AND n.next_attempt_at<=clock_timestamp() AND b.deleted_at IS NULL
            AND b.user_id=n.user_id AND b.broker_id=n.broker_id AND b.account_id=n.account_id AND b.account_type::text=n.account_mode
            AND ((n.broker_id='paper-broker' AND b.status::text='DISCONNECTED')
                 OR (n.broker_id<>'paper-broker' AND b.credential_status::text IN ('CREATED','VERIFIED','ROTATED') AND n.connect_request_state IS DISTINCT FROM 'CLAIMED'
                   AND (b.status::text='CONNECTED' OR (b.status::text IN ('DISCONNECTED','ERROR') AND n.connect_request_state='REQUESTED'
                     AND n.connect_expires_at>=clock_timestamp() AND n.connect_credential_generation=b.credential_generation))))
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=n.broker_connection_id)
          ORDER BY n.next_attempt_at,n.created_at,n.broker_connection_id LIMIT 4 FOR UPDATE OF n SKIP LOCKED
        ), claimed AS (
          UPDATE trading.account_runtime_new_accounts n SET next_attempt_at=clock_timestamp()+interval '60 seconds',
              connect_request_state=CASE WHEN due.needs_connect THEN 'CLAIMED' ELSE n.connect_request_state END,
              connect_worker=CASE WHEN due.needs_connect THEN worker ELSE n.connect_worker END,
              connect_global_generation=CASE WHEN due.needs_connect THEN global_gen ELSE n.connect_global_generation END
            FROM due WHERE n.broker_connection_id=due.broker_connection_id
            RETURNING n.broker_connection_id,n.user_id,n.broker_id,CASE WHEN due.needs_connect THEN n.connect_request_id ELSE NULL END AS initial_request
        )
        SELECT c.broker_connection_id,c.user_id,CASE WHEN c.broker_id='paper-broker' THEN 'PAPER' ELSE 'CTRADER' END,b.credential_generation,c.initial_request
          FROM claimed c JOIN broker.broker_connections b ON b.id=c.broker_connection_id;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.admit_managed_new_account(account uuid, account_user uuid, worker uuid, source text, global_gen bigint,
        proof_credential_generation integer, proof_digest text, proof_observed_at timestamptz, proof_position_count integer)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE marker trading.account_runtime_new_accounts%ROWTYPE;
      DECLARE b broker.broker_connections%ROWTYPE;
      DECLARE canonical_empty text;
      DECLARE kind text;
      BEGIN
        -- Only the fresh designated global owner can assign a never-enrolled account.
        PERFORM 1 FROM trading.account_runtime_control_plane c JOIN trading.account_runtime_workers w ON w.instance_id=c.owner_instance AND w.source_sha=c.owner_source_sha
          WHERE c.id=1 AND c.owner_instance=worker AND c.owner_source_sha=source AND c.generation=global_gen AND w.state='READ_READY'
            AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE OF c,w;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account owner refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.maintenance_admission WHERE id=1 AND operator_token IS NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account during protected maintenance refused' USING ERRCODE='PHO01'; END IF;
        SELECT n.* INTO marker FROM trading.account_runtime_new_accounts n WHERE n.broker_connection_id=account AND n.user_id=account_user AND n.admitted_at IS NULL AND n.connect_request_state IS DISTINCT FROM 'CLAIMED' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account marker missing or consumed' USING ERRCODE='PHO01'; END IF;
        SELECT c.* INTO b FROM broker.broker_connections c WHERE c.id=account AND c.deleted_at IS NULL AND c.user_id=account_user
          AND c.broker_id=marker.broker_id AND c.account_id=marker.account_id AND c.account_type::text=marker.account_mode
          AND c.credential_generation=proof_credential_generation AND proof_credential_generation>=0 AND c.credential_refresh_lease_owner IS NULL AND c.credential_refresh_lease_expires_at IS NULL FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account identity or credentials changed' USING ERRCODE='PHO01'; END IF;
        IF EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account)
          OR EXISTS(SELECT 1 FROM trading.trading_sessions s WHERE s.broker_connection_id=account)
          OR EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account)
          OR EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account) THEN
          RAISE EXCEPTION 'New account already has runtime or trading ledger' USING ERRCODE='PHO01';
        END IF;
        IF b.broker_id='paper-broker' AND b.account_type::text='DEMO' AND b.account_id='paper-account-001' THEN
          IF b.status::text<>'DISCONNECTED' OR proof_digest IS NOT NULL OR proof_observed_at IS NOT NULL OR proof_position_count IS DISTINCT FROM 0
            OR EXISTS(SELECT 1 FROM broker.paper_broker_states s WHERE s.connection_id=account) THEN
            RAISE EXCEPTION 'New PAPER initialization evidence refused' USING ERRCODE='PHO01'; END IF;
          kind='PAPER_UNINITIALIZED';
        ELSIF b.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND b.account_id ~ '^[1-9][0-9]*$' AND b.account_type::text IN ('LIVE','DEMO') THEN
          canonical_empty='{"version":1,"connectionId":'||to_json(account::text)::text||',"providerAccountId":'||to_json(b.account_id)::text||',"accountMode":'||to_json(b.account_type::text)::text||',"positions":[],"orders":[]}';
          IF b.status::text<>'CONNECTED' OR b.credential_status::text NOT IN ('CREATED','VERIFIED','ROTATED')
            OR proof_position_count IS DISTINCT FROM 0 OR proof_digest IS DISTINCT FROM encode(sha256(convert_to(canonical_empty,'UTF8')),'hex')
            OR proof_observed_at IS NULL OR proof_observed_at NOT BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp() THEN
            RAISE EXCEPTION 'New native flat proof refused' USING ERRCODE='PHO01'; END IF;
          kind='NATIVE_FLAT';
        ELSE RAISE EXCEPTION 'New account provider unsupported' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_ownership(broker_connection_id,owner_instance,owner_source_sha,provider_kind)
          VALUES(account,worker,source,CASE WHEN kind='PAPER_UNINITIALIZED' THEN 'PAPER' ELSE 'CTRADER' END);
        UPDATE trading.account_runtime_new_accounts SET admitted_at=clock_timestamp(),admitted_worker=worker,admitted_source_sha=source,
          global_generation=global_gen,credential_generation=proof_credential_generation,proof_kind=kind,native_digest=proof_digest,native_observed_at=proof_observed_at
          WHERE broker_connection_id=account;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_work_claims (
        broker_connection_id uuid NOT NULL REFERENCES trading.account_runtime_ownership(broker_connection_id),
        work_id uuid NOT NULL,
        owner_instance uuid NOT NULL,
        generation bigint NOT NULL CHECK (generation >= 1),
        status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','FINISHED')),
        started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        finished_at timestamptz,
        PRIMARY KEY (broker_connection_id, work_id),
        CHECK ((status='FINISHED')=(finished_at IS NOT NULL))
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.begin_account_runtime_work(
        account uuid, worker uuid, expected_generation bigint, work uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Update the same ownership row used by drain, not just a read lock:
        -- PostgreSQL rechecks this counter after a concurrent row update.
        UPDATE trading.account_runtime_ownership SET active_work_count=active_work_count+1,changed_at=clock_timestamp()
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation
            AND phase IN ('ACTIVE','PREPARED') AND lifecycle_work_id IS NULL AND work IS NOT NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime work admission refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_work_claims (broker_connection_id,work_id,owner_instance,generation)
          VALUES(account,work,worker,expected_generation) ON CONFLICT(broker_connection_id,work_id) DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime work identity already used' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.finish_account_runtime_work(
        account uuid, worker uuid, expected_generation bigint, work uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Finishing orchestration is NOT provider settlement. Order/other
        -- receipts remain untouched; a crashed scope never expires open.
        UPDATE trading.account_runtime_ownership SET active_work_count=active_work_count-1,
          phase=CASE WHEN active_work_count=1 AND EXISTS(SELECT 1 FROM trading.account_runtime_lifecycle_receipts l WHERE l.broker_connection_id=account AND l.action='DELETE_BROKER' AND l.status='COMPLETED') THEN 'RETIRED' ELSE phase END,
          changed_at=clock_timestamp()
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND active_work_count>0;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime work completion refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_work_claims SET status='FINISHED',finished_at=clock_timestamp()
          WHERE broker_connection_id=account AND work_id=work AND owner_instance=worker AND generation=expected_generation AND status='OPEN';
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime work receipt unavailable' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_manual_close_commands (
        request_id uuid PRIMARY KEY,
        sender_instance uuid NOT NULL,
        sender_source_sha text NOT NULL,
        recipient_instance uuid NOT NULL,
        recipient_source_sha text NOT NULL,
        generation bigint NOT NULL CHECK(generation>=1),
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL REFERENCES trading.account_runtime_ownership(broker_connection_id),
        trade_id uuid NOT NULL REFERENCES trading.trades(id),
        ai_only boolean NOT NULL DEFAULT false,
        status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','CLAIMED','COMPLETED','UNKNOWN')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '15 seconds',
        claimed_at timestamptz,
        completed_at timestamptz,
        result jsonb,
        CHECK(sender_instance<>recipient_instance),
        CHECK((status='PENDING')=(claimed_at IS NULL)),
        CHECK((status IN ('COMPLETED','UNKNOWN'))=(completed_at IS NOT NULL)),
        CHECK((status='COMPLETED')=(result IS NOT NULL)),
        FOREIGN KEY(sender_instance,sender_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha),
        FOREIGN KEY(recipient_instance,recipient_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha)
      )
    `);
    await q.query(`
      CREATE INDEX runtime_manual_close_pending_idx ON trading.account_runtime_manual_close_commands(recipient_instance,created_at)
        WHERE status='PENDING'
    `);
    await q.query(`
      CREATE FUNCTION trading.enqueue_runtime_manual_close(
        request uuid, sender uuid, sender_sha text, recipient uuid, recipient_sha text, expected_generation bigint,
        account_user uuid, account uuid, trade_ref uuid, require_ai boolean DEFAULT false
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- The existing private application database is the transport, not a
        -- new network endpoint. Both process identities must be registered
        -- and fresh. Authenticated user is derived by the ingress controller.
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=sender AND w.source_sha=sender_sha
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND OR sender=recipient THEN RAISE EXCEPTION 'Runtime command sender refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=recipient AND w.source_sha=recipient_sha
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command recipient refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o
          JOIN broker.broker_connections b ON b.id=o.broker_connection_id AND b.user_id=account_user AND b.deleted_at IS NULL
          JOIN trading.trades t ON t.broker_connection_id=b.id AND t.user_id=b.user_id
          WHERE o.broker_connection_id=account AND o.owner_instance=recipient AND o.owner_source_sha=recipient_sha
            AND o.generation=expected_generation AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL
            AND t.id=trade_ref AND t.status::text='OPEN'
            AND (require_ai IS FALSE OR (require_ai IS TRUE AND (t.trading_session_id IS NOT NULL OR t.trade_intent_id IS NOT NULL OR t.signal_id IS NOT NULL))) FOR SHARE OF o,b,t;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command route refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_manual_close_commands
          (request_id,sender_instance,sender_source_sha,recipient_instance,recipient_source_sha,generation,user_id,broker_connection_id,trade_id,ai_only)
          VALUES(request,sender,sender_sha,recipient,recipient_sha,expected_generation,account_user,account,trade_ref,require_ai)
          ON CONFLICT(request_id) DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command replay refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_runtime_manual_close(request uuid, worker uuid, source text, expected_generation bigint)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE c trading.account_runtime_manual_close_commands%ROWTYPE;
      BEGIN
        SELECT * INTO c FROM trading.account_runtime_manual_close_commands WHERE request_id=request
          AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation
          AND status='PENDING' AND expires_at>=clock_timestamp();
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command claim unavailable' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=c.sender_instance AND w.source_sha=c.sender_source_sha
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command sender no longer ready' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=worker AND w.source_sha=source
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command claimant not ready' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o JOIN broker.broker_connections b
          ON b.id=o.broker_connection_id AND b.user_id=c.user_id AND b.deleted_at IS NULL
          JOIN trading.trades t ON t.broker_connection_id=b.id AND t.user_id=b.user_id
          WHERE o.broker_connection_id=c.broker_connection_id AND o.owner_instance=worker AND o.owner_source_sha=source
            AND o.generation=expected_generation AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL
            AND t.id=c.trade_id AND t.status::text='OPEN'
            AND (c.ai_only IS FALSE OR (t.trading_session_id IS NOT NULL OR t.trade_intent_id IS NOT NULL OR t.signal_id IS NOT NULL)) FOR UPDATE OF o;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command ownership changed' USING ERRCODE='PHO01'; END IF;
        -- Atomically pin the same generation before the recipient can act.
        -- An uncertain claim is never replayed; its durable work receipt
        -- prevents transfer until completion/reconciliation.
        PERFORM trading.begin_account_runtime_work(c.broker_connection_id,worker,expected_generation,request);
        UPDATE trading.account_runtime_manual_close_commands SET status='CLAIMED',claimed_at=clock_timestamp()
          WHERE request_id=request AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation
            AND status='PENDING' AND expires_at>=clock_timestamp();
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command already claimed or expired' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.finish_runtime_manual_close(request uuid, worker uuid, source text, expected_generation bigint, outcome text, response jsonb)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE c trading.account_runtime_manual_close_commands%ROWTYPE;
      BEGIN
        SELECT * INTO c FROM trading.account_runtime_manual_close_commands WHERE request_id=request
          AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation AND status='CLAIMED';
        IF NOT FOUND OR (outcome='COMPLETED' AND (jsonb_typeof(response) IS DISTINCT FROM 'object'
            OR response->>'id' IS DISTINCT FROM c.trade_id::text OR octet_length(response::text)>32768))
          OR (outcome='UNKNOWN' AND response IS NOT NULL) OR (outcome IN ('COMPLETED','UNKNOWN')) IS NOT TRUE THEN
          RAISE EXCEPTION 'Runtime command completion refused' USING ERRCODE='PHO01';
        END IF;
        -- Release the exact outer work only after terminal response is
        -- durable, in the same transaction. No provider receipt is released.
        PERFORM trading.finish_account_runtime_work(c.broker_connection_id,worker,expected_generation,request);
        UPDATE trading.account_runtime_manual_close_commands SET status=outcome,result=response,completed_at=clock_timestamp()
          WHERE request_id=request AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation AND status='CLAIMED';
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command completion changed' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_owner_commands (
        request_id uuid PRIMARY KEY,
        sender_instance uuid NOT NULL,
        sender_source_sha text NOT NULL,
        recipient_instance uuid NOT NULL,
        recipient_source_sha text NOT NULL,
        generation bigint NOT NULL CHECK(generation>=1),
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL REFERENCES trading.account_runtime_ownership(broker_connection_id),
        action text NOT NULL CHECK(action IN ('START_SESSION','CONFIRM_EXECUTION','CONNECT_BROKER','DISCONNECT_BROKER','DELETE_BROKER','ROTATE_CREDENTIALS')),
        subject_id uuid NOT NULL,
        execution_mode text,
        CHECK((action='START_SESSION' AND subject_id=broker_connection_id AND execution_mode IS NOT NULL AND execution_mode IN ('PAPER_ONLY','SEMI_AUTO','FULL_AUTO'))
          OR (action='CONFIRM_EXECUTION' AND execution_mode IS NULL)
          OR (action IN ('CONNECT_BROKER','DISCONNECT_BROKER','DELETE_BROKER','ROTATE_CREDENTIALS') AND subject_id=broker_connection_id AND execution_mode IS NULL)),
        status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','CLAIMED','COMPLETED','UNKNOWN','REJECTED')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '15 seconds',
        claimed_at timestamptz,
        completed_at timestamptz,
        result jsonb,
        CHECK(sender_instance<>recipient_instance OR action='ROTATE_CREDENTIALS'),
        CHECK((status='PENDING')=(claimed_at IS NULL)),
        CHECK((status IN ('COMPLETED','UNKNOWN','REJECTED'))=(completed_at IS NOT NULL)),
        CHECK((status IN ('COMPLETED','REJECTED'))=(result IS NOT NULL)),
        FOREIGN KEY(sender_instance,sender_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha),
        FOREIGN KEY(recipient_instance,recipient_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha)
      )
    `);
    await q.query(`
      CREATE INDEX runtime_owner_command_pending_idx ON trading.account_runtime_owner_commands(recipient_instance,created_at)
        WHERE status='PENDING'
    `);
    await q.query(`
      CREATE FUNCTION trading.enqueue_runtime_owner_command(
        request uuid, sender uuid, sender_sha text, recipient uuid, recipient_sha text, expected_generation bigint,
        account_user uuid, account uuid, command_action text, subject uuid, mode text
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- The existing private application database is the transport, not a
        -- new network endpoint. Both process identities must be registered
        -- and fresh. Authenticated user is derived by the ingress controller.
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=sender AND w.source_sha=sender_sha
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND OR (sender=recipient AND command_action IS DISTINCT FROM 'ROTATE_CREDENTIALS') THEN RAISE EXCEPTION 'Runtime command sender refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=recipient AND w.source_sha=recipient_sha
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command recipient refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o
          JOIN broker.broker_connections b ON b.id=o.broker_connection_id AND b.user_id=account_user AND b.deleted_at IS NULL
          WHERE o.broker_connection_id=account AND o.owner_instance=recipient AND o.owner_source_sha=recipient_sha
            AND o.generation=expected_generation AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL
            AND ((command_action='START_SESSION' AND subject=account AND mode IN ('PAPER_ONLY','SEMI_AUTO','FULL_AUTO'))
              OR (command_action IN ('CONNECT_BROKER','DISCONNECT_BROKER','DELETE_BROKER','ROTATE_CREDENTIALS') AND subject=account AND mode IS NULL)
              OR (command_action='CONFIRM_EXECUTION' AND mode IS NULL AND EXISTS(SELECT 1 FROM trading.execution_confirmations f
                WHERE f.id=subject AND f.user_id=account_user AND f.broker_connection_id=account AND f.status::text='PENDING' AND f.expires_at>clock_timestamp()))) FOR SHARE OF o,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command route refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_owner_commands
          (request_id,sender_instance,sender_source_sha,recipient_instance,recipient_source_sha,generation,user_id,broker_connection_id,action,subject_id,execution_mode)
          VALUES(request,sender,sender_sha,recipient,recipient_sha,expected_generation,account_user,account,command_action,subject,mode)
          ON CONFLICT(request_id) DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command replay refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_runtime_owner_command(request uuid, worker uuid, source text, expected_generation bigint)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE c trading.account_runtime_owner_commands%ROWTYPE;
      BEGIN
        SELECT * INTO c FROM trading.account_runtime_owner_commands WHERE request_id=request
          AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation
          AND status='PENDING' AND expires_at>=clock_timestamp();
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command claim unavailable' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=c.sender_instance AND w.source_sha=c.sender_source_sha
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command sender no longer ready' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=worker AND w.source_sha=source
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command claimant not ready' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o JOIN broker.broker_connections b
          ON b.id=o.broker_connection_id AND b.user_id=c.user_id AND b.deleted_at IS NULL
          WHERE o.broker_connection_id=c.broker_connection_id AND o.owner_instance=worker AND o.owner_source_sha=source
            AND o.generation=expected_generation AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL
            AND ((c.action='START_SESSION' AND c.subject_id=c.broker_connection_id AND c.execution_mode IN ('PAPER_ONLY','SEMI_AUTO','FULL_AUTO'))
              OR (c.action IN ('CONNECT_BROKER','DISCONNECT_BROKER','DELETE_BROKER') AND c.subject_id=c.broker_connection_id AND c.execution_mode IS NULL)
              OR (c.action='ROTATE_CREDENTIALS' AND c.subject_id=c.broker_connection_id AND c.execution_mode IS NULL
                AND EXISTS(SELECT 1 FROM trading.account_runtime_credential_rotations r WHERE r.request_id=c.request_id AND r.status='SEALED'
                  AND r.credential_generation=b.credential_generation AND r.broker_id=b.broker_id AND r.account_id=b.account_id AND r.account_mode=b.account_type::text AND r.ciphertext IS NOT NULL))
              OR (c.action='CONFIRM_EXECUTION' AND c.execution_mode IS NULL AND EXISTS(SELECT 1 FROM trading.execution_confirmations f
                WHERE f.id=c.subject_id AND f.user_id=c.user_id AND f.broker_connection_id=c.broker_connection_id AND f.status::text='PENDING' AND f.expires_at>clock_timestamp()))) FOR UPDATE OF o;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command ownership changed' USING ERRCODE='PHO01'; END IF;
        -- Atomically pin the same generation before the recipient can act.
        -- An uncertain claim is never replayed; its durable work receipt
        -- prevents transfer until completion/reconciliation.
        PERFORM trading.begin_account_runtime_work(c.broker_connection_id,worker,expected_generation,request);
        UPDATE trading.account_runtime_owner_commands SET status='CLAIMED',claimed_at=clock_timestamp()
          WHERE request_id=request AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation
            AND status='PENDING' AND expires_at>=clock_timestamp();
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command already claimed or expired' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.finish_runtime_owner_command(request uuid, worker uuid, source text, expected_generation bigint, outcome text, response jsonb)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE c trading.account_runtime_owner_commands%ROWTYPE;
      BEGIN
        SELECT * INTO c FROM trading.account_runtime_owner_commands WHERE request_id=request
          AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation AND status='CLAIMED';
        IF NOT FOUND OR (outcome='COMPLETED' AND (jsonb_typeof(response) IS DISTINCT FROM 'object'
            OR octet_length(response::text)>32768
            OR ((c.action='START_SESSION' AND response->>'brokerConnectionId'=c.broker_connection_id::text
              AND response->>'executionMode'=c.execution_mode AND EXISTS(SELECT 1 FROM trading.trading_sessions s
                WHERE s.id::text=response->>'id' AND s.user_id=c.user_id AND s.broker_connection_id=c.broker_connection_id
                  AND s.execution_mode::text=c.execution_mode))
              OR (c.action='CONNECT_BROKER' AND response->>'brokerConnectionId'=c.broker_connection_id::text AND response->>'status'='CONNECTED'
                AND response - 'brokerConnectionId' - 'status'='{}'::jsonb
                AND EXISTS(SELECT 1 FROM broker.broker_connections b WHERE b.id=c.broker_connection_id AND b.user_id=c.user_id AND b.deleted_at IS NULL AND b.status::text='CONNECTED'))
              OR (c.action IN ('DISCONNECT_BROKER','DELETE_BROKER') AND response->>'brokerConnectionId'=c.broker_connection_id::text
                AND response->>'status'=CASE WHEN c.action='DELETE_BROKER' THEN 'DELETED' ELSE 'DISCONNECTED' END
                AND response - 'brokerConnectionId' - 'status'='{}'::jsonb
                AND EXISTS(SELECT 1 FROM trading.account_runtime_lifecycle_receipts l JOIN broker.broker_connections b ON b.id=l.broker_connection_id AND b.user_id=l.user_id
                  WHERE l.broker_connection_id=c.broker_connection_id AND l.user_id=c.user_id AND l.outer_work_id=c.request_id AND l.owner_instance=worker
                  AND l.generation=expected_generation AND l.action=c.action AND l.status='COMPLETED' AND b.status::text='DISCONNECTED'
                  AND ((c.action='DELETE_BROKER')=(b.deleted_at IS NOT NULL))))
              OR (c.action='ROTATE_CREDENTIALS' AND response->>'brokerConnectionId'=c.broker_connection_id::text AND response->>'status'='ROTATED'
                AND response - 'brokerConnectionId' - 'status' - 'credentialGeneration'='{}'::jsonb
                AND EXISTS(SELECT 1 FROM trading.account_runtime_credential_rotations r JOIN broker.broker_connections b ON b.id=c.broker_connection_id AND b.user_id=c.user_id AND b.deleted_at IS NULL
                  WHERE r.request_id=c.request_id AND r.status='COMMITTED' AND b.credential_generation=r.credential_generation+1
                    AND b.credential_status::text='ROTATED' AND b.broker_id=r.broker_id AND b.account_id=r.account_id AND b.account_type::text=r.account_mode AND response->'credentialGeneration'=to_jsonb(b.credential_generation)))
              OR (c.action='CONFIRM_EXECUTION' AND response->>'confirmationId'=c.subject_id::text AND response->>'status'='CONSUMED'
                AND EXISTS(SELECT 1 FROM trading.execution_confirmations f WHERE f.id=c.subject_id AND f.user_id=c.user_id
                  AND f.broker_connection_id=c.broker_connection_id AND f.status::text='CONSUMED'
                  AND EXISTS(SELECT 1 FROM trading.trades t WHERE t.id::text=response->>'tradeId' AND t.user_id=c.user_id
                    AND t.broker_connection_id=c.broker_connection_id AND t.risk_grant_id=f.risk_grant_id AND t.trading_session_id=f.session_id)))) IS NOT TRUE))
          OR (outcome='REJECTED' AND ((jsonb_typeof(response)='object' AND octet_length(response::text)<=1024
              AND ((c.action='START_SESSION' AND response->>'code'='TRADING_NOT_READY'
                AND jsonb_typeof(response->'missingSteps')='array' AND jsonb_array_length(response->'missingSteps')<=3
                AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(response->'missingSteps') v(step) WHERE v.step NOT IN ('PROFILE','ELIGIBILITY','BROKER_CONNECTION'))
                AND response - 'code' - 'missingSteps'='{}'::jsonb)
              OR (c.action IN ('DISCONNECT_BROKER','DELETE_BROKER') AND response->>'code'='BROKER_LIFECYCLE_BLOCKED'
                AND response - 'code'='{}'::jsonb
                AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_lifecycle_receipts l WHERE l.outer_work_id=c.request_id AND l.status<>'ABORTED'))
              OR (c.action='ROTATE_CREDENTIALS' AND response->>'code'='BROKER_ROTATION_REFUSED' AND response - 'code'='{}'::jsonb
                AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_credential_rotations r WHERE r.request_id=c.request_id AND r.status='COMMITTED'))
              OR (c.action='CONFIRM_EXECUTION' AND response->>'code' IN ('RECONFIRMATION_REQUIRED','CONFIRMATION_UNAVAILABLE','CURRENT_RISK_REJECTED')
                AND response - 'code'='{}'::jsonb))) IS NOT TRUE))
          OR (outcome='UNKNOWN' AND response IS NOT NULL) OR (outcome IN ('COMPLETED','UNKNOWN','REJECTED')) IS NOT TRUE THEN
          RAISE EXCEPTION 'Runtime command completion refused' USING ERRCODE='PHO01';
        END IF;
        -- Release the exact outer work only after terminal response is
        -- durable, in the same transaction. No provider receipt is released.
        IF c.action='ROTATE_CREDENTIALS' THEN
          UPDATE trading.account_runtime_credential_rotations SET ciphertext=NULL,iv=NULL,tag=NULL,key_id=NULL,
            status=CASE WHEN status='COMMITTED' THEN status ELSE 'ERASED' END WHERE request_id=request;
        END IF;
        PERFORM trading.finish_account_runtime_work(c.broker_connection_id,worker,expected_generation,request);
        UPDATE trading.account_runtime_owner_commands SET status=outcome,result=response,completed_at=clock_timestamp()
          WHERE request_id=request AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation AND status='CLAIMED';
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime command completion changed' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_operation_receipts (
        broker_connection_id uuid NOT NULL REFERENCES trading.account_runtime_ownership(broker_connection_id),
        operation_id uuid NOT NULL,
        owner_instance uuid NOT NULL,
        generation bigint NOT NULL CHECK (generation >= 1),
        resource_kind text NOT NULL DEFAULT 'UNBOUND' CHECK (resource_kind IN ('UNBOUND','ORDER_ENTRY','ORDER_CLOSE','PAPER_ENTRY','PAPER_CLOSE','PROTECTION_REPAIR','DEMO_POSITIVE_STOP')),
        bound_order_id uuid REFERENCES trading.orders(id),
        status text NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED','DISPATCHING','UNRESOLVED','SETTLED')),
        reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        dispatch_claimed_at timestamptz,
        settled_at timestamptz,
        PRIMARY KEY (broker_connection_id, operation_id),
        CHECK ((resource_kind IN ('UNBOUND','PROTECTION_REPAIR','DEMO_POSITIVE_STOP') AND bound_order_id IS NULL) OR (resource_kind IN ('ORDER_ENTRY','ORDER_CLOSE','PAPER_ENTRY','PAPER_CLOSE') AND bound_order_id IS NOT NULL AND bound_order_id = operation_id)),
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
            AND lifecycle_work_id IS NULL AND operation_id IS NULL AND operation IS NOT NULL;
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
            AND owner_instance = worker AND generation = expected_generation AND resource_kind='UNBOUND' AND status = 'RESERVED';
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
            AND owner_instance = worker AND generation = expected_generation AND resource_kind = 'UNBOUND' AND status IN ('RESERVED','DISPATCHING');
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime operation receipt settlement refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.reserve_order_runtime_operation(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid, order_action text
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Same lock order as reserve/settle/claim/transfer. Scope the immutable
        -- receipt to the actual existing order and its exact user-owned trade.
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id = account AND owner_instance = worker
            AND generation = expected_generation AND phase IN ('ACTIVE','PREPARED')
            AND lifecycle_work_id IS NULL AND provider_kind='CTRADER' AND operation_id IS NULL FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Order runtime ownership refused' USING ERRCODE = 'PHO01'; END IF;
        PERFORM 1 FROM trading.orders o JOIN trading.trades t ON t.id = o.trade_id
          JOIN broker.broker_connections b ON b.id=o.broker_connection_id AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE o.id = order_ref AND o.broker_connection_id = account
            AND t.broker_connection_id = account AND t.user_id = o.user_id
            AND b.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND b.account_id IS NOT NULL AND b.account_type::text IN ('LIVE','DEMO')
            AND o.status::text IN ('CREATED','SUBMITTED') AND o.requested_quantity = t.lot_size
            AND ((order_action = 'ENTRY' AND t.status::text = 'PENDING' AND o.direction::text = t.direction::text
                    AND (t.order_id IS NULL OR t.order_id = o.id))
              OR (order_action = 'CLOSE' AND t.status::text = 'OPEN'
                    AND t.external_position_id IS NOT NULL AND btrim(t.external_position_id) <> ''
                    AND ((o.direction::text = 'BUY' AND t.direction::text = 'SELL') OR (o.direction::text = 'SELL' AND t.direction::text = 'BUY'))))
          FOR SHARE OF o,t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Order runtime binding refused' USING ERRCODE = 'PHO01'; END IF;
        PERFORM trading.reserve_account_runtime_operation(account,worker,expected_generation,order_ref);
        UPDATE trading.account_runtime_operation_receipts
          SET resource_kind = 'ORDER_' || order_action, bound_order_id = order_ref
          WHERE broker_connection_id = account AND operation_id = order_ref
            AND owner_instance = worker AND generation = expected_generation AND resource_kind = 'UNBOUND';
        IF NOT FOUND THEN RAISE EXCEPTION 'Order receipt binding refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_bound_order_runtime_dispatch(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid, action text, terms jsonb
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Bind the exact provider API and request to the persisted order
        -- before its one-shot claim, not merely to the account/generation.
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker
            AND generation=expected_generation AND operation_id=order_ref
            AND phase IN ('ACTIVE','PREPARED') AND provider_kind='CTRADER' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Bound dispatch ownership refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_operation_receipts r
          JOIN trading.orders o ON o.id=r.bound_order_id
          JOIN trading.trades t ON t.id=o.trade_id
          JOIN broker.broker_connections b ON b.id=account AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE r.broker_connection_id=account AND r.operation_id=order_ref AND r.owner_instance=worker
            AND r.generation=expected_generation AND r.status='RESERVED'
            AND o.broker_connection_id=account AND t.broker_connection_id=account AND t.user_id=o.user_id
            AND o.status::text IN ('SUBMITTED','DISPATCH_COMMITTED') AND o.requested_quantity=t.lot_size
            AND jsonb_typeof(terms)='object' AND (terms->>'lotSize')::numeric=o.requested_quantity
            AND b.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND terms->>'connectionId'=account::text
            AND terms->>'providerAccountId'=b.account_id AND terms->>'accountMode'=b.account_type::text
            AND (
              (r.resource_kind='ORDER_ENTRY' AND action='placeOrder' AND t.status::text='PENDING'
                AND o.direction::text=t.direction::text AND (t.order_id IS NULL OR t.order_id=o.id)
                AND terms->>'idempotencyKey'=o.idempotency_key AND terms->>'clientOrderId'=o.client_order_id
                AND terms->>'instrument'=o.instrument AND o.instrument=t.instrument
                AND terms->>'direction'=o.direction::text
                AND terms->>'orderKind'=o.order_kind::text AND terms->>'timeInForce'=o.time_in_force::text
                AND (terms->>'stopLoss')::numeric=t.stop_loss AND (terms->>'takeProfit')::numeric=t.take_profit
                AND (terms->>'limitPrice')::numeric IS NOT DISTINCT FROM o.requested_price
                AND (terms->>'stopPrice')::numeric IS NOT DISTINCT FROM o.stop_price)
              OR
              (r.resource_kind='ORDER_CLOSE' AND action='closeOrder' AND t.status::text='OPEN'
                AND terms->>'positionId'=t.external_position_id AND terms->>'instrument'=t.instrument AND o.instrument=t.instrument
                AND terms->>'direction'=t.direction::text
                AND ((o.direction::text='BUY' AND t.direction::text='SELL') OR (o.direction::text='SELL' AND t.direction::text='BUY')))
            ) FOR SHARE OF o,t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Bound provider request refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts SET status='DISPATCHING',dispatch_claimed_at=clock_timestamp()
          WHERE broker_connection_id=account AND operation_id=order_ref AND owner_instance=worker
            AND generation=expected_generation AND status='RESERVED';
        IF NOT FOUND THEN RAISE EXCEPTION 'Bound dispatch already claimed' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_paper_dispatches (
        broker_connection_id uuid NOT NULL,
        operation_id uuid NOT NULL,
        work_id uuid NOT NULL,
        request_terms jsonb NOT NULL CHECK(jsonb_typeof(request_terms)='object'),
        before_digest text NOT NULL CHECK(before_digest ~ '^[0-9a-f]{64}$'),
        claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(broker_connection_id,operation_id),
        FOREIGN KEY(broker_connection_id,operation_id) REFERENCES trading.account_runtime_operation_receipts(broker_connection_id,operation_id),
        FOREIGN KEY(broker_connection_id,work_id) REFERENCES trading.account_runtime_work_claims(broker_connection_id,work_id)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.reserve_paper_order_runtime_operation(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid, order_action text
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Separate simulator receipt classes: no invented external broker deal
        -- IDs and no accidental settlement through the native order path.
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation
            AND provider_kind='PAPER' AND phase IN ('ACTIVE','PREPARED') AND lifecycle_work_id IS NULL AND operation_id IS NULL FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER order ownership refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.orders o JOIN trading.trades t ON t.id=o.trade_id
          JOIN broker.broker_connections b ON b.id=account AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE o.id=order_ref AND o.broker_connection_id=account AND t.broker_connection_id=account AND t.user_id=o.user_id
            AND b.broker_id='paper-broker' AND b.account_type::text='DEMO' AND b.account_id='paper-account-001'
            AND o.status::text IN ('CREATED','SUBMITTED') AND o.requested_quantity=t.lot_size AND o.requested_quantity>0
            AND o.order_kind::text='MARKET' AND o.instrument=t.instrument
            AND ((order_action='ENTRY' AND t.status::text='PENDING' AND o.direction::text=t.direction::text
                    AND (t.order_id IS NULL OR t.order_id=o.id))
              OR (order_action='CLOSE' AND t.status::text='OPEN'
                    AND btrim(coalesce(t.external_position_id,t.external_order_id,''))<>''
                    AND ((o.direction::text='BUY' AND t.direction::text='SELL') OR (o.direction::text='SELL' AND t.direction::text='BUY'))))
          FOR SHARE OF o,t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER order binding refused' USING ERRCODE='PHO01'; END IF;
        PERFORM trading.reserve_account_runtime_operation(account,worker,expected_generation,order_ref);
        UPDATE trading.account_runtime_operation_receipts SET resource_kind='PAPER_'||order_action,bound_order_id=order_ref
          WHERE broker_connection_id=account AND operation_id=order_ref AND resource_kind='UNBOUND';
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER receipt binding refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_paper_order_runtime_dispatch(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid, work uuid, action text, terms jsonb
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE snapshot jsonb;
      DECLARE kind text;
      BEGIN
        -- This is the inactive market/full-close contract. A later atomic
        -- simulator save must bind the exact before digest AND this receipt.
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation
            AND provider_kind='PAPER' AND operation_id=order_ref AND phase IN ('ACTIVE','PREPARED')
            AND active_work_count>0 FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER dispatch ownership refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account
          AND w.work_id=work AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER dispatch work scope refused' USING ERRCODE='PHO01'; END IF;
        SELECT s.state INTO snapshot FROM broker.paper_broker_states s JOIN broker.broker_connections b ON b.id=s.connection_id
          WHERE s.connection_id=account AND s.state_version=1 AND b.deleted_at IS NULL AND b.broker_id='paper-broker'
            AND b.account_type::text='DEMO' AND b.account_id='paper-account-001' FOR SHARE OF s,b;
        IF NOT FOUND OR snapshot->'version' IS DISTINCT FROM '1'::jsonb
          OR jsonb_typeof(snapshot->'working') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'positions') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'closedTrades') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'orderStates') IS DISTINCT FROM 'array'
          OR jsonb_typeof(snapshot->'resultsByDedupeKey') IS DISTINCT FROM 'array'
          OR jsonb_array_length(snapshot->'working')<>0 THEN
          RAISE EXCEPTION 'PAPER dispatch snapshot refused' USING ERRCODE='PHO01';
        END IF;
        SELECT r.resource_kind INTO kind FROM trading.account_runtime_operation_receipts r
          JOIN trading.orders o ON o.id=r.bound_order_id
          JOIN trading.trades t ON t.id=o.trade_id
          JOIN broker.broker_connections b ON b.id=account AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE r.broker_connection_id=account AND r.operation_id=order_ref AND r.owner_instance=worker AND r.generation=expected_generation
            AND r.status='RESERVED' AND o.broker_connection_id=account AND t.broker_connection_id=account AND t.user_id=o.user_id
            AND o.status::text IN ('SUBMITTED','DISPATCH_COMMITTED') AND o.order_kind::text='MARKET'
            AND o.requested_quantity=t.lot_size AND o.requested_quantity>0 AND o.instrument=t.instrument
            AND jsonb_typeof(terms)='object' AND terms->>'connectionId'=account::text
            AND terms->>'providerAccountId'=b.account_id AND terms->>'accountMode'='DEMO'
            AND terms->>'instrument'=o.instrument AND (terms->>'lotSize')::numeric=o.requested_quantity
            AND ((r.resource_kind='PAPER_ENTRY' AND action='placeOrder' AND t.status::text='PENDING'
                AND o.direction::text=t.direction::text AND (t.order_id IS NULL OR t.order_id=o.id)
                AND terms->>'clientOrderId'=o.client_order_id AND terms->>'idempotencyKey'=o.idempotency_key
                AND btrim(o.client_order_id)<>'' AND btrim(o.idempotency_key)<>'' AND terms->>'direction'=o.direction::text
                AND terms->>'orderKind'='MARKET' AND terms->>'timeInForce'=o.time_in_force::text
                AND (terms->>'stopLoss')::numeric=t.stop_loss AND (terms->>'takeProfit')::numeric=t.take_profit
                AND t.stop_loss>0 AND t.take_profit>0
                AND terms->>'limitPrice' IS NULL AND terms->>'stopPrice' IS NULL
                AND o.requested_price IS NULL AND o.stop_price IS NULL
                AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(snapshot->'resultsByDedupeKey') d(v)
                  WHERE d.v->>0 IN (o.client_order_id,o.idempotency_key)))
              OR (r.resource_kind='PAPER_CLOSE' AND action='closeOrder' AND t.status::text='OPEN'
                AND terms->>'positionId'=coalesce(t.external_position_id,t.external_order_id)
                AND terms->>'direction'=t.direction::text
                AND ((o.direction::text='BUY' AND t.direction::text='SELL') OR (o.direction::text='SELL' AND t.direction::text='BUY'))
                AND (SELECT count(*) FROM jsonb_array_elements(snapshot->'positions') p(v)
                  WHERE p.v->>'positionId'=terms->>'positionId')=1
                AND EXISTS(SELECT 1 FROM jsonb_array_elements(snapshot->'positions') p(v)
                  WHERE p.v->>'positionId'=terms->>'positionId' AND p.v->>'instrument'=t.instrument
                    AND p.v->>'direction'=t.direction::text AND (p.v->>'lotSize')::numeric=t.lot_size
                    AND (p.v->>'entryPrice')::numeric=t.fill_price)))
          FOR SHARE OF o,t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER exact request refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts SET status='DISPATCHING',dispatch_claimed_at=clock_timestamp()
          WHERE broker_connection_id=account AND operation_id=order_ref AND owner_instance=worker
            AND generation=expected_generation AND resource_kind=kind AND status='RESERVED';
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER dispatch already claimed' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_paper_dispatches (broker_connection_id,operation_id,work_id,request_terms,before_digest)
          VALUES(account,order_ref,work,terms,encode(sha256(convert_to(snapshot::text,'UTF8')),'hex'));
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_paper_outcomes (
        broker_connection_id uuid NOT NULL,
        operation_id uuid NOT NULL,
        position_id text NOT NULL CHECK(position_id~'^paper-order-[0-9]+$'),
        quantity numeric NOT NULL CHECK(quantity>0),
        price numeric NOT NULL CHECK(price>0),
        filled_at timestamptz NOT NULL,
        realised_pnl numeric,
        after_digest text NOT NULL CHECK(after_digest~'^[a-f0-9]{64}$'),
        committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(broker_connection_id,operation_id),
        FOREIGN KEY(broker_connection_id,operation_id) REFERENCES trading.account_runtime_paper_dispatches(broker_connection_id,operation_id)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.commit_paper_runtime_outcome(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid, work uuid, next_state jsonb
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE prior jsonb;
      DECLARE terms jsonb;
      DECLARE prior_digest text;
      DECLARE kind text;
      DECLARE position_ref text;
      DECLARE qty numeric;
      DECLARE price_value numeric;
      DECLARE fill_time timestamptz;
      DECLARE pos jsonb;
      DECLARE fill jsonb;
      DECLARE order_state jsonb;
      DECLARE removed jsonb;
      DECLARE n integer;
      BEGIN
        -- One committed simulator state transition plus its operation-specific
        -- outcome, never a separate ACK write. Ignore no other state changes.
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation
            AND provider_kind='PAPER' AND operation_id=order_ref AND phase IN ('ACTIVE','PREPARED') AND active_work_count>0 FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER outcome ownership refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work
          AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER outcome work scope refused' USING ERRCODE='PHO01'; END IF;
        SELECT d.request_terms,d.before_digest,r.resource_kind INTO terms,prior_digest,kind
          FROM trading.account_runtime_paper_dispatches d JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
          JOIN trading.orders o ON o.id=r.bound_order_id JOIN trading.trades t ON t.id=o.trade_id
          JOIN broker.broker_connections b ON b.id=account AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE d.broker_connection_id=account AND d.operation_id=order_ref AND d.work_id=work
            AND r.owner_instance=worker AND r.generation=expected_generation AND r.status='DISPATCHING'
            AND r.resource_kind IN ('PAPER_ENTRY','PAPER_CLOSE') AND r.dispatch_claimed_at IS NOT NULL
            AND o.broker_connection_id=account AND t.broker_connection_id=account AND t.user_id=o.user_id
            AND b.broker_id='paper-broker' AND b.account_id='paper-account-001' AND b.account_type::text='DEMO'
            AND o.status::text IN ('SUBMITTED','DISPATCH_COMMITTED') AND o.order_kind::text='MARKET'
            AND o.requested_quantity=t.lot_size AND o.instrument=t.instrument AND o.instrument=d.request_terms->>'instrument'
            AND o.requested_quantity=(d.request_terms->>'lotSize')::numeric
            AND ((r.resource_kind='PAPER_ENTRY' AND t.status::text='PENDING' AND o.direction::text=t.direction::text
                AND t.direction::text=d.request_terms->>'direction' AND (t.order_id IS NULL OR t.order_id=o.id)
                AND o.client_order_id=d.request_terms->>'clientOrderId' AND o.idempotency_key=d.request_terms->>'idempotencyKey'
                AND o.time_in_force::text=d.request_terms->>'timeInForce'
                AND t.stop_loss=(d.request_terms->>'stopLoss')::numeric AND t.take_profit=(d.request_terms->>'takeProfit')::numeric)
              OR (r.resource_kind='PAPER_CLOSE' AND t.status::text='OPEN' AND t.direction::text=d.request_terms->>'direction'
                AND coalesce(t.external_position_id,t.external_order_id)=d.request_terms->>'positionId'
                AND ((o.direction::text='BUY' AND t.direction::text='SELL') OR (o.direction::text='SELL' AND t.direction::text='BUY'))))
          FOR SHARE OF d,r,o,t,b;
        IF NOT FOUND OR EXISTS(SELECT 1 FROM trading.account_runtime_paper_outcomes e WHERE e.broker_connection_id=account AND e.operation_id=order_ref) THEN
          RAISE EXCEPTION 'PAPER outcome dispatch unavailable' USING ERRCODE='PHO01';
        END IF;
        SELECT state INTO prior FROM broker.paper_broker_states WHERE connection_id=account AND state_version=1 FOR UPDATE;
        IF NOT FOUND OR encode(sha256(convert_to(prior::text,'UTF8')),'hex') IS DISTINCT FROM prior_digest
          OR jsonb_typeof(next_state) IS DISTINCT FROM 'object'
          OR jsonb_typeof(next_state->'positions') IS DISTINCT FROM 'array'
          OR jsonb_typeof(next_state->'closedTrades') IS DISTINCT FROM 'array'
          OR jsonb_typeof(next_state->'orderStates') IS DISTINCT FROM 'array'
          OR jsonb_typeof(next_state->'resultsByDedupeKey') IS DISTINCT FROM 'array' THEN
          RAISE EXCEPTION 'PAPER outcome snapshot changed or invalid' USING ERRCODE='PHO01';
        END IF;
        qty=(terms->>'lotSize')::numeric;
        IF kind='PAPER_ENTRY' THEN
          n=jsonb_array_length(prior->'positions');
          pos=next_state->'positions'->n;
          fill=next_state->'resultsByDedupeKey'->jsonb_array_length(prior->'resultsByDedupeKey')->1;
          order_state=next_state->'orderStates'->jsonb_array_length(prior->'orderStates')->1;
          position_ref=pos->>'positionId';
          price_value=(fill->>'filledPrice')::numeric;
          fill_time=(fill->>'filledAt')::timestamptz;
          -- Arrays must retain all prior facts in order, plus precisely one
          -- new position, order state and deduped placement result.
          IF (position_ref~'^paper-order-[0-9]+$' AND substring(position_ref from 'paper-order-([0-9]+)')::numeric=(prior->>'orderCounter')::numeric+1
            AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(prior->'positions') p(v) WHERE p.v->>'positionId'=position_ref)
            AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(prior->'orderStates') p(v) WHERE p.v->>0=position_ref)
            AND next_state = (prior || jsonb_build_object('orderCounter',(prior->>'orderCounter')::numeric+1,
              'positions',(prior->'positions')||jsonb_build_array(pos),
              'orderStates',(prior->'orderStates')||jsonb_build_array(jsonb_build_array(position_ref,order_state)),
              'resultsByDedupeKey',(prior->'resultsByDedupeKey')||jsonb_build_array(jsonb_build_array(terms->>'clientOrderId',fill))))
            AND pos->>'dedupeKey'=terms->>'clientOrderId' AND pos->>'instrument'=terms->>'instrument' AND pos->>'direction'=terms->>'direction'
            AND (pos->>'lotSize')::numeric=qty AND (pos->>'units')::numeric=qty*100000
            AND (pos->>'entryPrice')::numeric=price_value AND price_value>0
            AND (pos->>'stopLoss')::numeric=(terms->>'stopLoss')::numeric AND (pos->>'takeProfit')::numeric=(terms->>'takeProfit')::numeric
            AND (pos->>'openedAt')::timestamptz BETWEEN fill_time-interval '5 seconds' AND fill_time AND fill_time IS NOT NULL
            AND fill->'success'='true'::jsonb AND fill->>'status'='FILLED' AND fill->>'externalOrderId'=position_ref
            AND (fill->>'filledQuantity')::numeric=qty
            AND order_state->>'providerOrderId'=position_ref AND order_state->>'clientOrderId'=terms->>'clientOrderId'
            AND order_state->>'status'='FILLED' AND order_state->>'instrument'=terms->>'instrument' AND order_state->>'direction'=terms->>'direction'
            AND (order_state->>'requestedQuantity')::numeric=qty AND (order_state->>'filledQuantity')::numeric=qty
            AND (order_state->>'avgFillPrice')::numeric=price_value AND order_state->>'orderKind'='MARKET'
            AND order_state->>'timeInForce'=terms->>'timeInForce') IS NOT TRUE THEN
            RAISE EXCEPTION 'PAPER entry outcome mismatch' USING ERRCODE='PHO01';
          END IF;
        ELSE
          position_ref=terms->>'positionId';
          SELECT p.v INTO pos FROM jsonb_array_elements(prior->'positions') p(v) WHERE p.v->>'positionId'=position_ref;
          IF NOT FOUND THEN RAISE EXCEPTION 'PAPER close position unavailable' USING ERRCODE='PHO01'; END IF;
          SELECT coalesce(jsonb_agg(p.v ORDER BY p.n),'[]'::jsonb) INTO removed
            FROM jsonb_array_elements(prior->'positions') WITH ORDINALITY p(v,n) WHERE p.v->>'positionId' IS DISTINCT FROM position_ref;
          fill=next_state->'closedTrades'->jsonb_array_length(prior->'closedTrades');
          price_value=(fill->>'closePrice')::numeric;
          fill_time=(fill->>'closedAt')::timestamptz;
          IF (next_state = (prior || jsonb_build_object('balance',next_state->'balance','positions',removed,
              'closedTrades',(prior->'closedTrades')||jsonb_build_array(fill)))
            AND jsonb_typeof(next_state->'balance')='string'
            AND (next_state->>'balance')::numeric=(prior->>'balance')::numeric+(fill->>'realisedPnl')::numeric
            AND fill->>'externalOrderId'=position_ref AND fill->>'closeReason'='MANUAL'
            AND fill->>'instrument'=terms->>'instrument' AND fill->>'direction'=terms->>'direction'
            AND (fill->>'lotSize')::numeric=qty AND (pos->>'lotSize')::numeric=qty
            AND (fill->>'openPrice')::numeric=(pos->>'entryPrice')::numeric
            AND price_value>0 AND fill_time IS NOT NULL AND (fill->>'commission')::numeric=0 AND (fill->>'swap')::numeric=0
            AND (pos->>'openedAt')::timestamptz <= fill_time
            AND fill->>'openedAt'=pos->>'openedAt'
            AND fill->>'stopLoss' IS NOT DISTINCT FROM pos->>'stopLoss'
            AND fill->>'takeProfit' IS NOT DISTINCT FROM pos->>'takeProfit') IS NOT TRUE THEN
            RAISE EXCEPTION 'PAPER full-close outcome mismatch' USING ERRCODE='PHO01';
          END IF;
        END IF;
        UPDATE broker.paper_broker_states SET state=next_state,updated_at=now() WHERE connection_id=account AND state_version=1;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER snapshot update refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_paper_outcomes(broker_connection_id,operation_id,position_id,quantity,price,filled_at,realised_pnl,after_digest)
          VALUES(account,order_ref,position_ref,qty,price_value,fill_time,CASE WHEN kind='PAPER_CLOSE' THEN (fill->>'realisedPnl')::numeric ELSE NULL END,encode(sha256(convert_to(next_state::text,'UTF8')),'hex'));
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.settle_paper_order_runtime_operation(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE current_operation uuid;
      BEGIN
        SELECT operation_id INTO current_operation FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation
            AND provider_kind='PAPER' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER settlement ownership refused' USING ERRCODE='PHO01'; END IF;
        -- Match the committed local simulator outcome to the booked order AND
        -- actual trade lifecycle. The normal historical fill ledger calls this
        -- PROVIDER_RESPONSE; it is never upgraded to a fictitious native deal.
        PERFORM 1 FROM trading.account_runtime_paper_outcomes e
          JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
          JOIN trading.orders o ON o.id=r.bound_order_id JOIN trading.trades t ON t.id=o.trade_id
          JOIN broker.broker_connections b ON b.id=account AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE e.broker_connection_id=account AND e.operation_id=order_ref AND r.owner_instance=worker
            AND r.generation=expected_generation AND r.dispatch_claimed_at IS NOT NULL
            AND ((r.status='DISPATCHING' AND current_operation=order_ref) OR r.status='UNRESOLVED')
            AND b.broker_id='paper-broker' AND b.account_id='paper-account-001' AND b.account_type::text='DEMO'
            AND t.broker_connection_id=account AND o.broker_connection_id=account AND t.user_id=o.user_id
            AND o.status::text='FILLED' AND o.finalized_at IS NOT NULL AND o.requested_quantity=e.quantity AND o.filled_quantity=e.quantity
            AND o.avg_fill_price=e.price AND o.provider_order_id=e.position_id AND o.provider_position_id IS NULL AND o.provider_deal_id IS NULL
            AND coalesce(t.external_position_id,t.external_order_id)=e.position_id AND t.lot_size=e.quantity
            AND ((r.resource_kind='PAPER_ENTRY' AND e.realised_pnl IS NULL AND t.status::text IN ('OPEN','CLOSED')
                AND t.order_id=o.id AND t.direction::text=o.direction::text AND t.fill_price=e.price)
              OR (r.resource_kind='PAPER_CLOSE' AND e.realised_pnl IS NOT NULL AND t.status::text='CLOSED' AND t.exit_price=e.price
                AND t.realised_pnl=e.realised_pnl AND t.commission=0 AND t.swap=0
                AND ((o.direction::text='BUY' AND t.direction::text='SELL') OR (o.direction::text='SELL' AND t.direction::text='BUY'))))
            AND (SELECT count(*) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)=1
            AND EXISTS(SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id AND f.broker_connection_id=account
              AND f.quantity=e.quantity AND f.price=e.price AND f.provider_order_id=e.position_id
              AND f.provider_position_id IS NULL AND f.provider_deal_id IS NULL AND f.evidence_class='PROVIDER_RESPONSE')
          FOR SHARE OF e,r,o,t,b;
        IF NOT FOUND THEN
          -- A final zero-fill rejection before any dispatch claim has never
          -- invoked the simulated mutation. Wait for exact trade bookkeeping.
          PERFORM 1 FROM trading.account_runtime_operation_receipts r
            JOIN trading.orders o ON o.id=r.bound_order_id JOIN trading.trades t ON t.id=o.trade_id
            JOIN broker.broker_connections b ON b.id=account AND b.user_id=o.user_id AND b.deleted_at IS NULL
            WHERE r.broker_connection_id=account AND r.operation_id=order_ref AND r.owner_instance=worker
              AND r.generation=expected_generation AND r.dispatch_claimed_at IS NULL
              AND ((r.status='RESERVED' AND current_operation=order_ref) OR r.status='UNRESOLVED')
              AND b.broker_id='paper-broker' AND b.account_id='paper-account-001' AND b.account_type::text='DEMO'
              AND t.broker_connection_id=account AND o.broker_connection_id=account AND t.user_id=o.user_id
              AND o.status::text IN ('REJECTED','CANCELLED','EXPIRED') AND o.finalized_at IS NOT NULL
              AND o.filled_quantity=0 AND o.avg_fill_price IS NULL AND o.provider_order_id IS NULL
              AND o.provider_position_id IS NULL AND o.provider_deal_id IS NULL
              AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_paper_dispatches d WHERE d.broker_connection_id=account AND d.operation_id=order_ref)
              AND NOT EXISTS(SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id)
              AND ((r.resource_kind='PAPER_ENTRY' AND t.status::text IN ('REJECTED','CANCELLED')
                  AND (t.order_id IS NULL OR t.order_id=o.id) AND t.direction::text=o.direction::text)
                OR (r.resource_kind='PAPER_CLOSE' AND t.status::text IN ('OPEN','CLOSED')
                  AND ((o.direction::text='BUY' AND t.direction::text='SELL') OR (o.direction::text='SELL' AND t.direction::text='BUY'))))
            FOR SHARE OF r,o,t,b;
          IF NOT FOUND THEN RAISE EXCEPTION 'PAPER booked settlement proof unavailable' USING ERRCODE='PHO01'; END IF;
        END IF;
        UPDATE trading.account_runtime_operation_receipts SET status='SETTLED',settled_at=clock_timestamp()
          WHERE broker_connection_id=account AND operation_id=order_ref AND owner_instance=worker AND generation=expected_generation
            AND status IN ('RESERVED','DISPATCHING','UNRESOLVED');
        IF NOT FOUND THEN RAISE EXCEPTION 'PAPER settlement transition refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_ownership SET operation_id=NULL,changed_at=clock_timestamp()
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND operation_id=order_ref;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_protection_repairs (
        broker_connection_id uuid NOT NULL,
        operation_id uuid NOT NULL,
        trade_id uuid NOT NULL REFERENCES trading.trades(id),
        provider_account_id text NOT NULL,
        account_mode text NOT NULL CHECK (account_mode IN ('LIVE','DEMO')),
        position_id text NOT NULL CHECK (length(position_id)>0),
        instrument text NOT NULL,
        native_symbol_id bigint NOT NULL CHECK (native_symbol_id>0),
        native_volume bigint NOT NULL CHECK (native_volume>0),
        direction text NOT NULL CHECK (direction IN ('BUY','SELL')),
        lot_size numeric NOT NULL CHECK (lot_size>0),
        open_price numeric NOT NULL CHECK (open_price>0),
        previous_stop numeric NOT NULL CHECK (previous_stop>=0),
        previous_target numeric NOT NULL CHECK (previous_target>=0),
        desired_stop numeric NOT NULL CHECK (desired_stop>0),
        desired_target numeric NOT NULL CHECK (desired_target>0),
        native_before_at timestamptz NOT NULL,
        native_verified_at timestamptz,
        positive_stop_work_id uuid,
        positive_stop_credential_generation integer CHECK(positive_stop_credential_generation>=0),
        CHECK((positive_stop_work_id IS NULL)=(positive_stop_credential_generation IS NULL)),
        PRIMARY KEY (broker_connection_id,operation_id),
        FOREIGN KEY (broker_connection_id,operation_id) REFERENCES trading.account_runtime_operation_receipts(broker_connection_id,operation_id),
        CHECK (native_verified_at IS NULL OR native_verified_at>native_before_at)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.reserve_protection_runtime_repair(
        account uuid, worker uuid, expected_generation bigint, operation uuid, trade_ref uuid,
        desired_stop numeric, desired_target numeric, observation jsonb
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation
            AND phase IN ('ACTIVE','PREPARED') AND lifecycle_work_id IS NULL AND provider_kind='CTRADER' AND operation_id IS NULL FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair ownership refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.trades t JOIN broker.broker_connections b ON b.id=account AND b.user_id=t.user_id AND b.deleted_at IS NULL
          WHERE t.id=trade_ref AND t.broker_connection_id=account AND t.status::text='OPEN'
            AND b.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader')
            AND observation->>'connectionId'=account::text
            AND observation->>'providerAccountId'=b.account_id AND observation->>'accountMode'=b.account_type::text
            AND observation->>'positionId'=t.external_position_id AND regexp_replace(upper(observation->>'instrument'),'[^A-Z0-9]','','g')=regexp_replace(upper(t.instrument),'[^A-Z0-9]','','g')
            AND (observation->>'nativeSymbolId')::bigint>0 AND (observation->>'nativeVolume')::bigint>0
            AND observation->>'direction'=t.direction::text AND (observation->>'lotSize')::numeric=t.lot_size
            AND (observation->>'openPrice')::numeric=t.fill_price
            AND observation->'trailingStop'='false'::jsonb AND observation->'guaranteedStop'='false'::jsonb
            AND (observation->>'observedAt')::timestamptz BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp()
            AND (observation->>'stopLoss')::numeric>=0 AND (observation->>'takeProfit')::numeric>=0
            AND desired_stop=t.stop_loss AND desired_target=t.take_profit AND desired_stop>0 AND desired_target>0
            AND ((observation->>'stopLoss')::numeric=0
                 OR (t.direction::text='BUY' AND desired_stop>=(observation->>'stopLoss')::numeric)
                 OR (t.direction::text='SELL' AND desired_stop<=(observation->>'stopLoss')::numeric))
            AND NOT EXISTS (
              SELECT 1 FROM trading.account_runtime_protection_repairs p
              JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
              WHERE p.broker_connection_id=account AND p.position_id=t.external_position_id AND r.status<>'SETTLED'
            ) FOR SHARE OF t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair native authority refused' USING ERRCODE='PHO01'; END IF;
        PERFORM trading.reserve_account_runtime_operation(account,worker,expected_generation,operation);
        UPDATE trading.account_runtime_operation_receipts SET resource_kind='PROTECTION_REPAIR'
          WHERE broker_connection_id=account AND operation_id=operation AND owner_instance=worker AND generation=expected_generation AND resource_kind='UNBOUND';
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair receipt binding refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_protection_repairs
          (broker_connection_id,operation_id,trade_id,provider_account_id,account_mode,position_id,instrument,native_symbol_id,native_volume,direction,lot_size,open_price,previous_stop,previous_target,desired_stop,desired_target,native_before_at)
        VALUES(account,operation,trade_ref,observation->>'providerAccountId',observation->>'accountMode',observation->>'positionId',
          observation->>'instrument',(observation->>'nativeSymbolId')::bigint,(observation->>'nativeVolume')::bigint,observation->>'direction',(observation->>'lotSize')::numeric,(observation->>'openPrice')::numeric,
          (observation->>'stopLoss')::numeric,(observation->>'takeProfit')::numeric,desired_stop,desired_target,(observation->>'observedAt')::timestamptz);
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_protection_runtime_repair(
        account uuid, worker uuid, expected_generation bigint, operation uuid, position_ref text, stop_value numeric, target_value numeric, observation jsonb
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation
            AND operation_id=operation AND phase IN ('ACTIVE','PREPARED') AND provider_kind='CTRADER' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair dispatch ownership refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_protection_repairs p
          JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
          JOIN trading.trades t ON t.id=p.trade_id AND t.broker_connection_id=account
          JOIN broker.broker_connections b ON b.id=account AND b.user_id=t.user_id AND b.deleted_at IS NULL
          WHERE p.broker_connection_id=account AND p.operation_id=operation
            AND r.owner_instance=worker AND r.generation=expected_generation AND r.resource_kind='PROTECTION_REPAIR' AND r.status='RESERVED'
            AND p.position_id=position_ref AND p.desired_stop=stop_value AND p.desired_target=target_value
            AND p.native_before_at BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp()
            AND observation->>'connectionId'=account::text AND observation->>'providerAccountId'=p.provider_account_id
            AND observation->>'accountMode'=p.account_mode AND observation->>'positionId'=p.position_id
            AND observation->>'instrument'=p.instrument AND observation->>'direction'=p.direction
            AND (observation->>'nativeSymbolId')::bigint=p.native_symbol_id AND (observation->>'nativeVolume')::bigint=p.native_volume
            AND (observation->>'lotSize')::numeric=p.lot_size AND (observation->>'openPrice')::numeric=p.open_price
            AND (observation->>'stopLoss')::numeric=p.previous_stop AND (observation->>'takeProfit')::numeric=p.previous_target
            AND observation->'trailingStop'='false'::jsonb AND observation->'guaranteedStop'='false'::jsonb
            AND (observation->>'observedAt')::timestamptz=p.native_before_at
            AND b.account_id=p.provider_account_id AND b.account_type::text=p.account_mode
            AND t.status::text='OPEN' AND t.external_position_id=p.position_id AND regexp_replace(upper(t.instrument),'[^A-Z0-9]','','g')=regexp_replace(upper(p.instrument),'[^A-Z0-9]','','g')
            AND t.direction::text=p.direction AND t.lot_size=p.lot_size AND t.fill_price=p.open_price
            AND t.stop_loss=p.desired_stop AND t.take_profit=p.desired_target FOR SHARE OF t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair dispatch binding refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts SET status='DISPATCHING',dispatch_claimed_at=clock_timestamp()
          WHERE broker_connection_id=account AND operation_id=operation AND owner_instance=worker AND generation=expected_generation AND status='RESERVED';
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair already claimed' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);

    await q.query(`
      CREATE FUNCTION trading.require_demo_positive_stop_runtime_authority(account uuid,worker uuid,expected_generation bigint,work uuid,ledger uuid,cred integer,observation jsonb)
      RETURNS uuid LANGUAGE plpgsql AS $$
      DECLARE trade_ref uuid;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work
          AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop owner work unavailable' USING ERRCODE='PHO01'; END IF;
        SELECT t.id INTO trade_ref FROM trading.demo_profit_stop_amendment_intents l
          JOIN trading.trades t ON t.id=l.trade_id AND t.user_id=l.user_id AND t.broker_connection_id=l.broker_connection_id
          JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id AND b.deleted_at IS NULL
          JOIN trading.trading_sessions s ON s.id=t.trading_session_id AND s.user_id=t.user_id AND s.broker_connection_id=t.broker_connection_id
          JOIN trading.trade_intents ti ON ti.id=t.trade_intent_id AND ti.user_id=t.user_id
          WHERE l.id=ledger AND l.broker_connection_id=account AND l.state='DISPATCHING' AND l.last_error_code IS NULL
            AND l.broker_id='pepperstone-ctrader' AND l.account_type='DEMO' AND l.account_currency='USD'
            AND l.strategy_route IN ('EARLY_TRANSITION','CONFIRMED_REVERSAL') AND ti.metadata->>'multimodel_plan_b_route'=l.strategy_route
            AND l.broker_quote_at BETWEEN clock_timestamp()-interval '5 seconds' AND clock_timestamp() AND l.expires_at>clock_timestamp()
            AND l.estimated_net_floor_after_reserve>0 AND l.estimated_exit_cost_reserve>0
            AND b.broker_id=l.broker_id AND b.account_type::text=l.account_type AND b.account_currency=l.account_currency
            AND b.status::text='CONNECTED' AND b.credential_status::text IN ('CREATED','VERIFIED','ROTATED') AND b.credential_generation=cred AND cred>=0
            AND s.status::text='ACTIVE' AND t.status::text='OPEN' AND t.account_currency=l.account_currency
            AND t.instrument=l.instrument AND t.direction::text=l.direction AND t.lot_size=l.trade_lots AND t.fill_price=l.entry_price
            AND t.stop_loss=l.original_stop AND t.take_profit=l.original_take_profit AND COALESCE(t.external_position_id,t.external_order_id)=l.broker_position_id
            AND t.logical_account_key IS NOT NULL AND t.logical_account_key=b.logical_account_key
            AND ((l.direction='BUY' AND l.original_stop<l.entry_price AND l.entry_price<l.proposed_positive_stop AND l.proposed_positive_stop<l.original_take_profit AND l.proposed_positive_stop<l.broker_quote_bid)
              OR (l.direction='SELL' AND l.original_take_profit<l.proposed_positive_stop AND l.proposed_positive_stop<l.entry_price AND l.entry_price<l.original_stop AND l.proposed_positive_stop>l.broker_quote_ask))
            AND NOT EXISTS(SELECT 1 FROM trading.orders o WHERE o.trade_id=t.id AND o.status::text IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_emergency_targets e WHERE e.trade_id=t.id AND e.status<>'SETTLED')
            AND observation->>'connectionId'=account::text AND observation->>'providerAccountId'=b.account_id AND observation->>'accountMode'='DEMO'
            AND observation->>'positionId'=l.broker_position_id AND observation->>'instrument'=l.instrument AND observation->>'direction'=l.direction
            AND (observation->>'nativeSymbolId')::bigint>0 AND (observation->>'nativeVolume')::bigint>0
            AND (observation->>'lotSize')::numeric=l.trade_lots AND (observation->>'openPrice')::numeric=l.entry_price
            AND (observation->>'stopLoss')::numeric=l.original_stop AND (observation->>'takeProfit')::numeric=l.original_take_profit
            AND observation->'trailingStop'='false'::jsonb AND observation->'guaranteedStop'='false'::jsonb
            AND (observation->>'observedAt')::timestamptz BETWEEN clock_timestamp()-interval '5 seconds' AND clock_timestamp()
          FOR SHARE OF l,t,b,s,ti;
        IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop native or ledger authority unavailable' USING ERRCODE='PHO01'; END IF;
        RETURN trade_ref;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.reserve_demo_positive_stop_runtime(account uuid,worker uuid,expected_generation bigint,work uuid,ledger uuid,cred integer,observation jsonb)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE trade_ref uuid;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=worker AND o.generation=expected_generation
          AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL AND o.provider_kind='CTRADER' AND o.operation_id IS NULL FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop ownership refused' USING ERRCODE='PHO01'; END IF;
        trade_ref=trading.require_demo_positive_stop_runtime_authority(account,worker,expected_generation,work,ledger,cred,observation);
        IF EXISTS(SELECT 1 FROM trading.account_runtime_protection_repairs p JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
            WHERE p.broker_connection_id=account AND p.position_id=observation->>'positionId' AND r.status<>'SETTLED')
        THEN RAISE EXCEPTION 'Positive stop preceding protection unresolved' USING ERRCODE='PHO01'; END IF;
        PERFORM trading.reserve_account_runtime_operation(account,worker,expected_generation,ledger);
        UPDATE trading.account_runtime_operation_receipts SET resource_kind='DEMO_POSITIVE_STOP'
          WHERE broker_connection_id=account AND operation_id=ledger AND owner_instance=worker AND generation=expected_generation AND resource_kind='UNBOUND';
        IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop receipt binding refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_protection_repairs(broker_connection_id,operation_id,trade_id,provider_account_id,account_mode,position_id,instrument,native_symbol_id,native_volume,direction,lot_size,open_price,previous_stop,previous_target,desired_stop,desired_target,native_before_at,positive_stop_work_id,positive_stop_credential_generation)
          SELECT account,ledger,trade_ref,observation->>'providerAccountId','DEMO',l.broker_position_id,l.instrument,(observation->>'nativeSymbolId')::bigint,
            (observation->>'nativeVolume')::bigint,l.direction,l.trade_lots,l.entry_price,l.original_stop,l.original_take_profit,l.proposed_positive_stop,l.original_take_profit,
            (observation->>'observedAt')::timestamptz,work,cred FROM trading.demo_profit_stop_amendment_intents l WHERE l.id=ledger;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_demo_positive_stop_runtime(account uuid,worker uuid,expected_generation bigint,ledger uuid,position_ref text,stop_value numeric,target_value numeric,observation jsonb)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE p trading.account_runtime_protection_repairs%ROWTYPE;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=worker AND o.generation=expected_generation
          AND o.operation_id=ledger AND o.phase IN ('ACTIVE','PREPARED') AND o.provider_kind='CTRADER' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop dispatch ownership refused' USING ERRCODE='PHO01'; END IF;
        SELECT a.* INTO p FROM trading.account_runtime_protection_repairs a JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
          WHERE a.broker_connection_id=account AND a.operation_id=ledger AND r.owner_instance=worker AND r.generation=expected_generation
            AND r.resource_kind='DEMO_POSITIVE_STOP' AND r.status='RESERVED' AND a.positive_stop_work_id IS NOT NULL
            AND a.position_id=position_ref AND a.desired_stop=stop_value AND a.desired_target=target_value
            AND observation->>'connectionId'=account::text AND observation->>'accountMode'=a.account_mode AND observation->>'providerAccountId'=a.provider_account_id
            AND observation->>'positionId'=a.position_id AND observation->>'instrument'=a.instrument AND observation->>'direction'=a.direction
            AND (observation->>'nativeSymbolId')::bigint=a.native_symbol_id AND (observation->>'nativeVolume')::bigint=a.native_volume
            AND (observation->>'lotSize')::numeric=a.lot_size AND (observation->>'openPrice')::numeric=a.open_price
            AND (observation->>'stopLoss')::numeric=a.previous_stop AND (observation->>'takeProfit')::numeric=a.previous_target
            AND observation->'trailingStop'='false'::jsonb AND observation->'guaranteedStop'='false'::jsonb
            AND (observation->>'observedAt')::timestamptz=a.native_before_at FOR UPDATE OF r;
        IF NOT FOUND OR trading.require_demo_positive_stop_runtime_authority(account,worker,expected_generation,p.positive_stop_work_id,ledger,p.positive_stop_credential_generation,observation) IS DISTINCT FROM p.trade_id
        THEN RAISE EXCEPTION 'Positive stop exact dispatch binding refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.demo_profit_stop_amendment_intents l SET last_error_code='STOP_AMEND_IO_COMMITTED',updated_at=clock_timestamp()
          WHERE l.id=ledger AND l.broker_connection_id=account AND l.trade_id=p.trade_id AND l.state='DISPATCHING' AND l.last_error_code IS NULL AND l.expires_at>clock_timestamp()
            AND l.original_stop=p.previous_stop AND l.original_take_profit=p.previous_target AND l.proposed_positive_stop=p.desired_stop;
        IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop intent dispatch replay refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts SET status='DISPATCHING',dispatch_claimed_at=clock_timestamp()
          WHERE broker_connection_id=account AND operation_id=ledger AND owner_instance=worker AND generation=expected_generation AND status='RESERVED' AND resource_kind='DEMO_POSITIVE_STOP';
        IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop dispatch already claimed' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.defer_protection_runtime_repair(
        account uuid, worker uuid, expected_generation bigint, operation uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND operation_id=operation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair defer ownership refused' USING ERRCODE='PHO01'; END IF;
        -- An unclaimed call cannot have crossed the guarded provider boundary.
        -- A claimed call is ambiguous until native readback, never a retry
        -- authorization. Release only the dispatch slot; the receipt remains.
        IF EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r WHERE r.broker_connection_id=account AND r.operation_id=operation AND r.owner_instance=worker AND r.generation=expected_generation AND r.resource_kind='DEMO_POSITIVE_STOP' AND r.status IN ('RESERVED','DISPATCHING')) THEN
          UPDATE trading.demo_profit_stop_amendment_intents l SET state=CASE WHEN r.status='RESERVED' THEN 'FAILED' ELSE 'NEEDS_MANUAL_RECONCILIATION' END,
            last_error_code=CASE WHEN r.status='RESERVED' THEN 'MANAGED_STOP_NOT_DISPATCHED' ELSE 'PROVIDER_STOP_AMEND_UNCERTAIN' END,updated_at=clock_timestamp()
            FROM trading.account_runtime_operation_receipts r WHERE r.broker_connection_id=account AND r.operation_id=operation AND l.id=operation AND l.broker_connection_id=account
              AND l.state='DISPATCHING' AND ((r.status='RESERVED' AND l.last_error_code IS NULL) OR (r.status='DISPATCHING' AND l.last_error_code='STOP_AMEND_IO_COMMITTED'));
        END IF;
        UPDATE trading.account_runtime_operation_receipts SET
          status=CASE WHEN status='RESERVED' THEN 'SETTLED' ELSE 'UNRESOLVED' END,
          settled_at=CASE WHEN status='RESERVED' THEN clock_timestamp() ELSE NULL END
          WHERE broker_connection_id=account AND operation_id=operation AND owner_instance=worker AND generation=expected_generation
            AND resource_kind IN ('PROTECTION_REPAIR','DEMO_POSITIVE_STOP') AND status IN ('RESERVED','DISPATCHING');
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair defer receipt refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_ownership SET operation_id=NULL,changed_at=clock_timestamp()
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND operation_id=operation;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair defer transition refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.settle_protection_runtime_repair(
        account uuid, worker uuid, expected_generation bigint, operation uuid, observation jsonb
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE current_operation uuid;
      BEGIN
        SELECT operation_id INTO current_operation FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair settlement ownership refused' USING ERRCODE='PHO01'; END IF;
        IF EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r WHERE r.broker_connection_id=account AND r.operation_id=operation AND r.resource_kind='DEMO_POSITIVE_STOP') THEN
          PERFORM 1 FROM trading.account_runtime_protection_repairs p
            JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
            JOIN trading.demo_profit_stop_amendment_intents l ON l.id=p.operation_id AND l.trade_id=p.trade_id AND l.broker_connection_id=p.broker_connection_id
            JOIN trading.trades t ON t.id=l.trade_id AND t.user_id=l.user_id AND t.broker_connection_id=l.broker_connection_id
            JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id AND b.deleted_at IS NULL
            WHERE p.broker_connection_id=account AND p.operation_id=operation AND b.credential_generation=p.positive_stop_credential_generation
              AND b.broker_id='pepperstone-ctrader' AND b.account_type::text='DEMO' AND b.account_currency='USD'
              AND l.state='AUTHORITY_COMMITTED' AND r.dispatch_claimed_at IS NOT NULL
              AND l.broker_ack_at>=date_trunc('milliseconds',r.dispatch_claimed_at)
              AND l.broker_verified_at>=l.broker_ack_at AND l.authority_committed_at>=l.broker_verified_at
              AND l.broker_readback_stop=p.desired_stop AND l.proposed_positive_stop=p.desired_stop AND l.original_take_profit=p.desired_target
              AND t.status::text='OPEN' AND t.stop_loss=p.desired_stop AND t.take_profit=p.desired_target AND COALESCE(t.external_position_id,t.external_order_id)=p.position_id AND t.logical_account_key IS NOT NULL AND t.logical_account_key=b.logical_account_key
              AND t.lot_size=p.lot_size AND t.fill_price=p.open_price AND t.instrument=p.instrument AND t.direction::text=p.direction
              AND (observation->>'observedAt')::timestamptz>=date_trunc('milliseconds',l.authority_committed_at) FOR SHARE OF l,t,b;
          IF NOT FOUND THEN RAISE EXCEPTION 'Positive stop authoritative settlement unavailable' USING ERRCODE='PHO01'; END IF;
        END IF;
        PERFORM 1 FROM trading.account_runtime_protection_repairs p
          JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id)
          JOIN broker.broker_connections b ON b.id=account AND b.deleted_at IS NULL
          WHERE p.broker_connection_id=account AND p.operation_id=operation
            AND r.owner_instance=worker AND r.generation=expected_generation AND r.resource_kind IN ('PROTECTION_REPAIR','DEMO_POSITIVE_STOP')
            AND ((r.status='DISPATCHING' AND current_operation=operation) OR r.status='UNRESOLVED')
            AND r.dispatch_claimed_at IS NOT NULL
            AND (observation->>'observedAt')::timestamptz>r.dispatch_claimed_at
            AND (observation->>'observedAt')::timestamptz BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp()
            AND b.account_id=p.provider_account_id AND b.account_type::text=p.account_mode
            AND observation->>'connectionId'=account::text AND observation->>'providerAccountId'=p.provider_account_id
            AND observation->>'accountMode'=p.account_mode AND observation->>'positionId'=p.position_id
            AND observation->>'instrument'=p.instrument AND observation->>'direction'=p.direction
            AND (observation->>'nativeSymbolId')::bigint=p.native_symbol_id AND (observation->>'nativeVolume')::bigint=p.native_volume
            AND (observation->>'lotSize')::numeric=p.lot_size AND (observation->>'openPrice')::numeric=p.open_price
            AND observation->'trailingStop'='false'::jsonb AND observation->'guaranteedStop'='false'::jsonb
            AND (observation->>'stopLoss')::numeric=p.desired_stop AND (observation->>'takeProfit')::numeric=p.desired_target
            FOR SHARE OF b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair native readback refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_protection_repairs SET native_verified_at=(observation->>'observedAt')::timestamptz
          WHERE broker_connection_id=account AND operation_id=operation;
        UPDATE trading.account_runtime_operation_receipts SET status='SETTLED',settled_at=clock_timestamp()
          WHERE broker_connection_id=account AND operation_id=operation AND owner_instance=worker AND generation=expected_generation AND status IN ('DISPATCHING','UNRESOLVED');
        IF NOT FOUND THEN RAISE EXCEPTION 'Protection repair settlement receipt refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_ownership SET operation_id=NULL,changed_at=clock_timestamp()
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND operation_id=operation;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.defer_order_runtime_settlement(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- A durable ambiguous/terminal dispatch outcome is not settlement.
        -- Release only the local dispatch slot after the caller's operation
        -- has finished; preserve the unresolved receipt as a handover barrier.
        -- Existing risk/reconciliation controls continue to govern other
        -- provider operations; this function never authorizes a new trade.
        PERFORM 1 FROM trading.account_runtime_ownership
          WHERE broker_connection_id=account AND owner_instance=worker
            AND generation=expected_generation AND operation_id=order_ref FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Order runtime defer ownership refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.orders o JOIN trading.trades t ON t.id=o.trade_id
          JOIN broker.broker_connections b ON b.id=o.broker_connection_id AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE o.id=order_ref AND o.broker_connection_id=account AND t.broker_connection_id=account
            AND t.user_id=o.user_id
            AND o.status::text IN ('ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING','FILLED','REJECTED','CANCELLED','EXPIRED')
          FOR SHARE OF o,t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Order runtime durable outcome unavailable' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts SET status='UNRESOLVED'
          WHERE broker_connection_id=account AND operation_id=order_ref AND bound_order_id=order_ref
            AND owner_instance=worker AND generation=expected_generation
            AND resource_kind IN ('ORDER_ENTRY','ORDER_CLOSE','PAPER_ENTRY','PAPER_CLOSE') AND (
              (status='DISPATCHING' AND dispatch_claimed_at IS NOT NULL)
              OR (status='RESERVED' AND dispatch_claimed_at IS NULL AND EXISTS (
                SELECT 1 FROM trading.orders o WHERE o.id=order_ref AND o.broker_connection_id=account
                  AND o.status::text IN ('REJECTED','CANCELLED','EXPIRED') AND o.finalized_at IS NOT NULL
                  AND o.filled_quantity=0 AND o.avg_fill_price IS NULL AND o.provider_order_id IS NULL
                  AND o.provider_position_id IS NULL AND o.provider_deal_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id))));
        IF NOT FOUND THEN RAISE EXCEPTION 'Order runtime defer receipt refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_ownership SET operation_id=NULL, changed_at=clock_timestamp()
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND operation_id=order_ref;
        IF NOT FOUND THEN RAISE EXCEPTION 'Order runtime defer transition refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.settle_order_runtime_operation(
        account uuid, worker uuid, expected_generation bigint, order_ref uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE receipt trading.account_runtime_operation_receipts%ROWTYPE;
      DECLARE current_operation uuid;
      BEGIN
        SELECT operation_id INTO current_operation FROM trading.account_runtime_ownership
          WHERE broker_connection_id = account AND owner_instance = worker
            AND generation = expected_generation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Order runtime settlement ownership refused' USING ERRCODE = 'PHO01'; END IF;
        SELECT * INTO receipt FROM trading.account_runtime_operation_receipts
          WHERE broker_connection_id = account AND operation_id = order_ref
            AND owner_instance = worker AND generation = expected_generation
            AND bound_order_id = order_ref AND resource_kind IN ('ORDER_ENTRY','ORDER_CLOSE')
            AND status IN ('RESERVED','DISPATCHING','UNRESOLVED') FOR UPDATE;
        IF NOT FOUND OR (receipt.status <> 'UNRESOLVED' AND current_operation IS DISTINCT FROM order_ref) THEN RAISE EXCEPTION 'Order runtime receipt unavailable' USING ERRCODE = 'PHO01'; END IF;
        -- Do not release on ACK, order status alone, a legacy aggregate, or
        -- a caller-provided true flag. A real deal-grade filled ledger AND
        -- matching position lifecycle must be durable; otherwise hold.
        PERFORM 1 FROM trading.orders o JOIN trading.trades t ON t.id = o.trade_id
          JOIN broker.broker_connections b ON b.id=o.broker_connection_id AND b.user_id=o.user_id AND b.deleted_at IS NULL
          WHERE o.id = order_ref AND o.broker_connection_id = account AND t.broker_connection_id = account
            AND t.user_id = o.user_id AND o.finalized_at IS NOT NULL AND t.lot_size = o.requested_quantity
            AND ((receipt.dispatch_claimed_at IS NOT NULL AND o.status::text = 'FILLED'
                AND o.filled_quantity = o.requested_quantity AND o.filled_quantity > 0 AND o.avg_fill_price > 0
                AND o.provider_deal_id IS NOT NULL AND btrim(o.provider_deal_id) <> ''
                AND o.provider_order_id IS NOT NULL AND btrim(o.provider_order_id) <> ''
                AND o.provider_position_id IS NOT NULL AND btrim(o.provider_position_id) <> ''
                AND t.external_position_id = o.provider_position_id
                AND ((receipt.resource_kind = 'ORDER_ENTRY' AND t.order_id = o.id AND t.status::text IN ('OPEN','CLOSED')
                      AND t.direction::text = o.direction::text AND t.fill_price = o.avg_fill_price)
                  OR (receipt.resource_kind = 'ORDER_CLOSE' AND t.status::text = 'CLOSED' AND t.exit_price = o.avg_fill_price
                      AND ((o.direction::text = 'BUY' AND t.direction::text = 'SELL') OR (o.direction::text = 'SELL' AND t.direction::text = 'BUY'))))
                AND EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id
                    AND f.broker_connection_id=account AND f.provider_deal_id=o.provider_deal_id)
                AND (SELECT COALESCE(sum(f.quantity),0) FROM trading.order_fill_evidence f WHERE f.order_id=o.id) = o.filled_quantity
                AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id AND (
                    f.broker_connection_id IS DISTINCT FROM account OR f.provider_order_id IS DISTINCT FROM o.provider_order_id
                    OR f.provider_position_id IS DISTINCT FROM o.provider_position_id OR f.provider_deal_id IS NULL
                    OR btrim(f.provider_deal_id) = '' OR f.evidence_class IS DISTINCT FROM 'PROVIDER_DEAL'
                    OR f.quantity <= 0 OR f.price <= 0))
                AND (SELECT count(DISTINCT f.provider_deal_id) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)
                    = (SELECT count(*) FROM trading.order_fill_evidence f WHERE f.order_id=o.id))
              OR (o.status::text IN ('REJECTED','CANCELLED','EXPIRED') AND o.filled_quantity = 0 AND o.avg_fill_price IS NULL
                AND o.provider_order_id IS NULL AND o.provider_position_id IS NULL AND o.provider_deal_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id)
                AND ((receipt.resource_kind = 'ORDER_ENTRY' AND t.status::text IN ('REJECTED','CANCELLED')
                    AND (t.order_id IS NULL OR t.order_id = o.id) AND t.direction::text = o.direction::text
                    AND (receipt.dispatch_claimed_at IS NULL OR (t.order_id = o.id AND t.dispatch_certainty='DEFINITELY_NOT_SENT')))
                  OR (receipt.resource_kind = 'ORDER_CLOSE' AND receipt.dispatch_claimed_at IS NULL AND t.status::text IN ('OPEN','CLOSED')
                    AND ((o.direction::text = 'BUY' AND t.direction::text = 'SELL') OR (o.direction::text = 'SELL' AND t.direction::text = 'BUY'))))))
          FOR SHARE OF o,t,b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Durable order settlement proof unavailable' USING ERRCODE = 'PHO01'; END IF;
        UPDATE trading.account_runtime_operation_receipts SET status = 'SETTLED',settled_at=clock_timestamp()
          WHERE broker_connection_id=account AND operation_id=order_ref;
        UPDATE trading.account_runtime_ownership SET operation_id=NULL,changed_at=clock_timestamp()
          WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND operation_id=order_ref;
        IF NOT FOUND AND receipt.status <> 'UNRESOLVED' THEN RAISE EXCEPTION 'Order runtime settlement transition refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_emergency_targets (
        target_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        risk_revision bigint NOT NULL CHECK (risk_revision>=1),
        broker_connection_id uuid NOT NULL REFERENCES broker.broker_connections(id),
        trade_id uuid NOT NULL REFERENCES trading.trades(id),
        status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','CLAIMED','SETTLED')),
        claimed_by uuid REFERENCES trading.account_runtime_workers(instance_id),
        claimed_generation bigint,
        claimed_work_id uuid,
        attempts bigint NOT NULL DEFAULT 0 CHECK(attempts>=0),
        available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        settled_at timestamptz,
        UNIQUE(user_id,risk_revision,trade_id),
        CHECK((status='CLAIMED')=(claimed_by IS NOT NULL AND claimed_generation IS NOT NULL AND claimed_work_id IS NOT NULL)),
        CHECK((status='SETTLED')=(settled_at IS NOT NULL)),
        FOREIGN KEY(broker_connection_id,claimed_work_id) REFERENCES trading.account_runtime_work_claims(broker_connection_id,work_id)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.capture_runtime_emergency_targets(account_user uuid, expected_risk_revision bigint)
      RETURNS integer LANGUAGE plpgsql AS $$
      DECLARE captured integer;
      BEGIN
        -- Invoke within the existing authenticated kill-switch fact and
        -- authority-invalidation transaction. Neither arbitrary commands nor
        -- a later deactivation can capture unrelated/new trades.
        PERFORM 1 FROM trading.risk_profiles p WHERE p.user_id=account_user AND p.revision=expected_risk_revision
          AND p.kill_switch_active IS TRUE FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target activation authority refused' USING ERRCODE='PHO01'; END IF;
        -- Serialize capture with per-account drain/transfer. A new target
        -- either blocks an uncommitted handover or follows its committed owner.
        PERFORM 1 FROM trading.account_runtime_ownership o
          WHERE EXISTS(SELECT 1 FROM trading.trades t WHERE t.user_id=account_user AND t.broker_connection_id=o.broker_connection_id
            AND t.status::text IN ('OPEN','PENDING','RECONCILIATION_PENDING'))
          ORDER BY o.broker_connection_id FOR UPDATE;
        INSERT INTO trading.account_runtime_emergency_targets(user_id,risk_revision,broker_connection_id,trade_id)
          SELECT t.user_id,expected_risk_revision,t.broker_connection_id,t.id
          FROM trading.trades t JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id
          WHERE t.user_id=account_user AND t.status::text IN ('OPEN','PENDING','RECONCILIATION_PENDING')
          ON CONFLICT(user_id,risk_revision,trade_id) DO NOTHING;
        GET DIAGNOSTICS captured=ROW_COUNT;
        RETURN captured;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.claim_runtime_emergency_target(
        account uuid, worker uuid, expected_generation bigint, target uuid, work uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership WHERE broker_connection_id=account AND owner_instance=worker
          AND generation=expected_generation AND phase IN ('ACTIVE','PREPARED') FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target owner refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work
          AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target work scope refused' USING ERRCODE='PHO01'; END IF;
        -- PENDING or reconciliation-pending trades are not close candidates.
        -- A dispatched/unknown existing close is not authority to resend.
        UPDATE trading.account_runtime_emergency_targets e SET status='CLAIMED',claimed_by=worker,
          claimed_generation=expected_generation,claimed_work_id=work,attempts=attempts+1
          FROM trading.trades t WHERE e.target_id=target AND e.broker_connection_id=account AND e.status='PENDING'
            AND e.available_at<=clock_timestamp() AND t.id=e.trade_id AND t.user_id=e.user_id AND t.broker_connection_id=account
            AND t.status::text='OPEN'
            AND NOT EXISTS(SELECT 1 FROM trading.orders o WHERE o.trade_id=t.id AND o.direction::text<>t.direction::text AND o.status::text IN
              ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r JOIN trading.orders o ON o.id=r.bound_order_id
              WHERE o.trade_id=t.id AND r.resource_kind IN ('ORDER_CLOSE','PAPER_CLOSE') AND r.status<>'SETTLED');
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target not claimable' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.finish_runtime_emergency_target(
        account uuid, worker uuid, expected_generation bigint, target uuid, work uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE terminal boolean;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership WHERE broker_connection_id=account AND owner_instance=worker
          AND generation=expected_generation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target finish owner refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work
          AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target finish work scope refused' USING ERRCODE='PHO01'; END IF;
        SELECT (t.status::text IN ('CLOSED','CANCELLED','REJECTED')
          AND NOT EXISTS(SELECT 1 FROM trading.orders o WHERE o.trade_id=t.id AND o.status::text IN
            ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
          AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r JOIN trading.orders o ON o.id=r.bound_order_id
            WHERE o.trade_id=t.id AND r.status<>'SETTLED'))
        INTO terminal FROM trading.account_runtime_emergency_targets e JOIN trading.trades t ON t.id=e.trade_id
          WHERE e.target_id=target AND e.broker_connection_id=account AND t.user_id=e.user_id AND t.broker_connection_id=account
            AND e.status='CLAIMED' AND e.claimed_by=worker AND e.claimed_generation=expected_generation AND e.claimed_work_id=work
          FOR SHARE OF t;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target finish receipt refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_emergency_targets SET status=CASE WHEN terminal THEN 'SETTLED' ELSE 'PENDING' END,
          settled_at=CASE WHEN terminal THEN clock_timestamp() ELSE NULL END,
          available_at=clock_timestamp()+interval '3 seconds',claimed_by=NULL,claimed_generation=NULL,claimed_work_id=NULL
          WHERE target_id=target AND broker_connection_id=account AND status='CLAIMED' AND claimed_by=worker
            AND claimed_generation=expected_generation AND claimed_work_id=work;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target finish refused' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.settle_terminal_runtime_emergency_target(
        account uuid, worker uuid, expected_generation bigint, target uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership WHERE broker_connection_id=account AND owner_instance=worker
          AND generation=expected_generation AND phase IN ('ACTIVE','PREPARED') FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target native settlement owner refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_emergency_targets e SET status='SETTLED',settled_at=clock_timestamp()
          FROM trading.trades t WHERE e.target_id=target AND e.broker_connection_id=account AND e.status='PENDING'
            AND t.id=e.trade_id AND t.user_id=e.user_id AND t.broker_connection_id=account
            AND t.status::text IN ('CLOSED','CANCELLED','REJECTED')
            AND NOT EXISTS(SELECT 1 FROM trading.orders o WHERE o.trade_id=t.id AND o.status::text IN
              ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r JOIN trading.orders o ON o.id=r.bound_order_id
              WHERE o.trade_id=t.id AND r.status<>'SETTLED');
        IF NOT FOUND THEN RAISE EXCEPTION 'Emergency target terminal ledger not proven' USING ERRCODE='PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.prepare_account_runtime_handover(
        account uuid, predecessor uuid, expected_generation bigint, candidate uuid,
        source_sha text, exposure_proof text, observed_at timestamptz, proof_credential_generation integer
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- The caller is an authenticated operator/runtime coordinator. The
        -- native readback and canonical digest itself are verified outside SQL.
        PERFORM 1 FROM trading.account_runtime_workers WHERE instance_id=candidate AND account_runtime_workers.source_sha=prepare_account_runtime_handover.source_sha
          AND state='READ_READY' AND heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Candidate runtime worker not ready' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=predecessor AND o.generation=expected_generation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Candidate runtime account changed' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM broker.broker_connections b WHERE b.id=account AND b.deleted_at IS NULL AND b.credential_generation=proof_credential_generation AND proof_credential_generation>=0 AND b.credential_refresh_lease_owner IS NULL AND b.credential_refresh_lease_expires_at IS NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Candidate runtime credential generation changed' USING ERRCODE='PHO01'; END IF;
        IF EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.provider_kind='PAPER') THEN
          PERFORM 1 FROM trading.account_runtime_ownership WHERE broker_connection_id=account AND owner_instance=predecessor AND generation=expected_generation FOR UPDATE;
          IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM trading.lock_paper_runtime_proof(account) p WHERE p.digest=exposure_proof) THEN
            RAISE EXCEPTION 'PAPER candidate durable proof refused' USING ERRCODE='PHO01';
          END IF;
        END IF;
        UPDATE trading.account_runtime_ownership
           SET phase = CASE WHEN phase = 'ACTIVE' THEN 'PREPARED' ELSE phase END,
               candidate_instance = candidate, candidate_source_sha = source_sha,
               candidate_proof = exposure_proof, candidate_observed_at = observed_at, candidate_credential_generation=proof_credential_generation,
               changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND lifecycle_work_id IS NULL AND candidate IS NOT NULL AND candidate <> predecessor
            AND source_sha ~ '^[0-9a-f]{40}$' AND exposure_proof ~ '^[0-9a-f]{64}$'
            AND observed_at BETWEEN clock_timestamp() - interval '15 seconds' AND clock_timestamp()
            AND (phase = 'ACTIVE' OR (candidate_instance = candidate AND candidate_source_sha = source_sha))
            AND (candidate_observed_at IS NULL OR observed_at >= candidate_observed_at)
            AND (candidate_credential_generation IS NULL OR candidate_credential_generation=proof_credential_generation);
        IF NOT FOUND THEN RAISE EXCEPTION 'Candidate readiness refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.drain_account_runtime_handover(
        account uuid, predecessor uuid, expected_generation bigint, candidate uuid
      ) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=predecessor AND o.generation=expected_generation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime drain account changed' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM broker.broker_connections b JOIN trading.account_runtime_ownership o ON o.broker_connection_id=b.id
          WHERE b.id=account AND b.deleted_at IS NULL AND b.credential_generation=o.candidate_credential_generation AND b.credential_refresh_lease_owner IS NULL AND b.credential_refresh_lease_expires_at IS NULL FOR SHARE OF b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime drain credential changed' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_ownership
           SET phase = 'DRAINING', drain_started_at = clock_timestamp(), changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND phase = 'PREPARED' AND candidate_instance = candidate
            AND lifecycle_work_id IS NULL AND active_work_count = 0 AND NOT EXISTS (SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.status='OPEN')
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_emergency_targets e WHERE e.broker_connection_id=account AND e.status<>'SETTLED')
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_manual_close_commands c WHERE c.broker_connection_id=account AND c.status='PENDING' AND c.expires_at>=clock_timestamp())
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_owner_commands c WHERE c.broker_connection_id=account AND c.status='PENDING' AND c.expires_at>=clock_timestamp())
            AND candidate_observed_at BETWEEN clock_timestamp() - interval '15 seconds' AND clock_timestamp();
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime drain refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.transfer_account_runtime_handover(
        account uuid, predecessor uuid, expected_generation bigint, candidate uuid,
        predecessor_proof text, predecessor_observed_at timestamptz, proof_credential_generation integer
      ) RETURNS bigint LANGUAGE plpgsql AS $$
      DECLARE new_generation bigint;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=candidate
          AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Candidate runtime worker not ready for transfer' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=predecessor AND o.generation=expected_generation AND o.candidate_credential_generation=proof_credential_generation FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime transfer credential proof mismatch' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM broker.broker_connections b WHERE b.id=account AND b.deleted_at IS NULL AND b.credential_generation=proof_credential_generation AND proof_credential_generation>=0 AND b.credential_refresh_lease_owner IS NULL AND b.credential_refresh_lease_expires_at IS NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime transfer credential changed' USING ERRCODE='PHO01'; END IF;
        IF EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.provider_kind='PAPER') THEN
          PERFORM 1 FROM trading.account_runtime_ownership WHERE broker_connection_id=account AND owner_instance=predecessor AND generation=expected_generation AND phase='DRAINING' AND active_work_count=0 FOR UPDATE;
          IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM trading.lock_paper_runtime_proof(account) p WHERE p.digest=predecessor_proof) THEN
            RAISE EXCEPTION 'PAPER transfer durable proof refused' USING ERRCODE='PHO01';
          END IF;
        END IF;
        UPDATE trading.account_runtime_ownership
           SET owner_instance = candidate_instance, owner_source_sha = candidate_source_sha,
               generation = generation + 1, phase = 'ACTIVE', candidate_instance = NULL,
               candidate_source_sha = NULL, candidate_proof = NULL, candidate_observed_at = NULL, candidate_credential_generation=NULL,
               drain_started_at = NULL, changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND phase = 'DRAINING' AND candidate_instance = candidate
            AND active_work_count=0 AND NOT EXISTS (SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.status='OPEN')
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_emergency_targets e WHERE e.broker_connection_id=account AND e.status<>'SETTLED')
            AND operation_id IS NULL AND NOT EXISTS (SELECT 1 FROM trading.account_runtime_operation_receipts r
                WHERE r.broker_connection_id = account AND r.status <> 'SETTLED')
            AND NOT trading.has_unresolved_runtime_demo_stop(account)
            AND predecessor_proof = candidate_proof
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
               candidate_proof = NULL, candidate_observed_at = NULL, candidate_credential_generation=NULL, drain_started_at = NULL,
               changed_at = clock_timestamp()
         WHERE broker_connection_id = account AND owner_instance = predecessor
            AND generation = expected_generation AND phase IN ('PREPARED','DRAINING') AND candidate_instance = candidate;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime handover abort refused' USING ERRCODE = 'PHO01'; END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_lifecycle_receipts (
        broker_connection_id uuid NOT NULL REFERENCES trading.account_runtime_ownership(broker_connection_id),
        work_id uuid NOT NULL,
        owner_instance uuid NOT NULL,
        generation bigint NOT NULL,
        user_id uuid NOT NULL,
        outer_work_id uuid,
        action text NOT NULL CHECK(action IN ('DISCONNECT_BROKER','DELETE_BROKER')),
        status text NOT NULL DEFAULT 'PREPARING' CHECK(status IN ('PREPARING','DISPATCH_READY','ABORTED','COMPLETED')),
        credential_generation integer NOT NULL CHECK(credential_generation>=0),
        proof_digest text CHECK(proof_digest~'^[0-9a-f]{64}$'),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz,
        PRIMARY KEY(broker_connection_id,work_id),
        FOREIGN KEY(broker_connection_id,work_id) REFERENCES trading.account_runtime_work_claims(broker_connection_id,work_id),
        CHECK((status IN ('COMPLETED','ABORTED'))=(completed_at IS NOT NULL))
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.assert_account_runtime_lifecycle_flat_ledger(account uuid)
      RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        IF trading.has_unresolved_runtime_demo_stop(account) OR EXISTS(SELECT 1 FROM trading.trading_sessions s WHERE s.broker_connection_id=account AND s.status::text<>'ENDED')
          OR EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account AND t.status::text IN ('OPEN','PENDING','RECONCILIATION_PENDING'))
          OR EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account AND o.status::text IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
          OR EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r WHERE r.broker_connection_id=account AND r.status<>'SETTLED')
          OR EXISTS(SELECT 1 FROM trading.account_runtime_emergency_targets e WHERE e.broker_connection_id=account AND e.status<>'SETTLED')
          OR EXISTS(SELECT 1 FROM trading.account_runtime_manual_close_commands c WHERE c.broker_connection_id=account AND (c.status IN ('CLAIMED','UNKNOWN') OR (c.status='PENDING' AND c.expires_at>=clock_timestamp())))
        THEN RAISE EXCEPTION 'Runtime lifecycle requires settled flat ledger' USING ERRCODE='PHO01'; END IF;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.begin_account_runtime_lifecycle(account uuid,account_user uuid,worker uuid,expected_generation bigint,work uuid,outer_work uuid,command_action text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE cred integer;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=worker AND o.generation=expected_generation
          AND o.phase='ACTIVE' AND o.lifecycle_work_id IS NULL AND o.operation_id IS NULL
          AND o.active_work_count=CASE WHEN outer_work IS NULL THEN 1 ELSE 2 END FOR UPDATE;
        IF NOT FOUND OR work IS NULL OR work=outer_work OR command_action NOT IN ('DISCONNECT_BROKER','DELETE_BROKER')
          OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN')
          OR (outer_work IS NOT NULL AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w JOIN trading.account_runtime_owner_commands c ON c.request_id=w.work_id
            WHERE w.broker_connection_id=account AND w.work_id=outer_work AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN'
              AND c.broker_connection_id=account AND c.user_id=account_user AND c.recipient_instance=worker AND c.generation=expected_generation AND c.action=command_action AND c.status='CLAIMED'))
          OR EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.status='OPEN' AND w.work_id<>work AND w.work_id IS DISTINCT FROM outer_work)
          OR EXISTS(SELECT 1 FROM trading.account_runtime_owner_commands c WHERE c.broker_connection_id=account AND c.request_id IS DISTINCT FROM outer_work AND (c.status IN ('CLAIMED','UNKNOWN') OR (c.status='PENDING' AND c.expires_at>=clock_timestamp())))
        THEN RAISE EXCEPTION 'Runtime lifecycle claim refused' USING ERRCODE='PHO01'; END IF;
        SELECT b.credential_generation INTO cred FROM broker.broker_connections b WHERE b.id=account AND b.user_id=account_user AND b.deleted_at IS NULL AND b.status::text IN ('CONNECTED','DISCONNECTED') FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime lifecycle account refused' USING ERRCODE='PHO01'; END IF;
        PERFORM trading.assert_account_runtime_lifecycle_flat_ledger(account);
        INSERT INTO trading.account_runtime_lifecycle_receipts(broker_connection_id,work_id,owner_instance,generation,user_id,outer_work_id,action,credential_generation)
          VALUES(account,work,worker,expected_generation,account_user,outer_work,command_action,cred);
        UPDATE trading.account_runtime_ownership SET lifecycle_work_id=work,changed_at=clock_timestamp() WHERE broker_connection_id=account;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.confirm_account_runtime_lifecycle_flat(account uuid,worker uuid,expected_generation bigint,work uuid,proof text,observed_at timestamptz,position_count integer,proof_credential_generation integer)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE kind text;
      DECLARE r trading.account_runtime_lifecycle_receipts%ROWTYPE;
      DECLARE b broker.broker_connections%ROWTYPE;
      DECLARE canonical_empty text;
      BEGIN
        SELECT o.provider_kind INTO kind FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=worker AND o.generation=expected_generation AND o.phase='ACTIVE' AND o.lifecycle_work_id=work FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime lifecycle fence unavailable' USING ERRCODE='PHO01'; END IF;
        SELECT * INTO r FROM trading.account_runtime_lifecycle_receipts l WHERE l.broker_connection_id=account AND l.work_id=work AND l.status='PREPARING' FOR UPDATE;
        IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work AND w.status='OPEN') THEN RAISE EXCEPTION 'Runtime lifecycle already confirmed' USING ERRCODE='PHO01'; END IF;
        SELECT * INTO b FROM broker.broker_connections c WHERE c.id=account AND c.user_id=r.user_id AND c.deleted_at IS NULL AND c.credential_generation=r.credential_generation AND c.credential_generation=proof_credential_generation FOR UPDATE;
        IF NOT FOUND OR position_count IS DISTINCT FROM 0 OR observed_at IS NULL OR observed_at<r.created_at OR observed_at NOT BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp() OR proof IS NULL THEN
          RAISE EXCEPTION 'Runtime lifecycle native flat proof refused' USING ERRCODE='PHO01'; END IF;
        IF kind='PAPER' THEN
          IF NOT EXISTS(SELECT 1 FROM trading.lock_paper_runtime_proof(account) p WHERE p.digest=proof AND p.position_count=0) THEN
            RAISE EXCEPTION 'Runtime lifecycle PAPER proof refused' USING ERRCODE='PHO01'; END IF;
        ELSIF kind='CTRADER' AND b.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND b.account_id~'^[1-9][0-9]*$' AND b.account_type::text IN ('LIVE','DEMO') AND b.credential_status::text IN ('CREATED','VERIFIED','ROTATED') THEN
          canonical_empty='{"version":1,"connectionId":'||to_json(account::text)::text||',"providerAccountId":'||to_json(b.account_id)::text||',"accountMode":'||to_json(b.account_type::text)::text||',"positions":[],"orders":[]}';
          IF proof IS DISTINCT FROM encode(sha256(convert_to(canonical_empty,'UTF8')),'hex') THEN RAISE EXCEPTION 'Runtime lifecycle native digest refused' USING ERRCODE='PHO01'; END IF;
        ELSE RAISE EXCEPTION 'Runtime lifecycle provider refused' USING ERRCODE='PHO01'; END IF;
        PERFORM trading.assert_account_runtime_lifecycle_flat_ledger(account);
        UPDATE trading.account_runtime_lifecycle_receipts SET status='DISPATCH_READY',proof_digest=proof WHERE broker_connection_id=account AND work_id=work;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.finish_account_runtime_lifecycle(account uuid,worker uuid,expected_generation bigint,work uuid,outcome text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE r trading.account_runtime_lifecycle_receipts%ROWTYPE;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=worker AND o.generation=expected_generation AND o.phase='ACTIVE' AND o.lifecycle_work_id=work FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runtime lifecycle completion fence refused' USING ERRCODE='PHO01'; END IF;
        SELECT * INTO r FROM trading.account_runtime_lifecycle_receipts l WHERE l.broker_connection_id=account AND l.work_id=work FOR UPDATE;
        IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work AND w.status='OPEN') OR outcome IS NULL OR NOT ((outcome='ABORTED' AND r.status='PREPARING') OR (outcome='COMPLETED' AND r.status='DISPATCH_READY'
          AND EXISTS(SELECT 1 FROM broker.broker_connections b WHERE b.id=account AND b.user_id=r.user_id AND b.credential_generation=r.credential_generation
            AND b.status::text='DISCONNECTED' AND ((r.action='DELETE_BROKER')=(b.deleted_at IS NOT NULL))))) THEN
          RAISE EXCEPTION 'Runtime lifecycle completion evidence refused' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_lifecycle_receipts SET status=outcome,completed_at=clock_timestamp() WHERE broker_connection_id=account AND work_id=work;
        -- Keep a successful soft-delete fenced permanently; the final work
        -- completion retires the account without removing durable history.
        IF outcome='ABORTED' OR r.action='DISCONNECT_BROKER' THEN
          UPDATE trading.account_runtime_ownership SET lifecycle_work_id=NULL,changed_at=clock_timestamp() WHERE broker_connection_id=account;
        END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_credential_rotations (
        request_id uuid PRIMARY KEY REFERENCES trading.account_runtime_owner_commands(request_id),
        credential_generation integer NOT NULL CHECK(credential_generation>=0 AND credential_generation<2147483647),
        broker_id text NOT NULL CHECK(broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader')),
        account_id text NOT NULL CHECK(length(account_id)>0),
        account_mode text NOT NULL CHECK(account_mode IN ('LIVE','DEMO')),
        ciphertext text,
        iv text,
        tag text,
        key_id text,
        status text NOT NULL DEFAULT 'SEALED' CHECK(status IN ('SEALED','CONSUMED','COMMITTED','ERASED')),
        inner_work_id uuid,
        consumed_at timestamptz,
        committed_at timestamptz,
        CHECK ((status='SEALED' AND ciphertext IS NOT NULL AND iv IS NOT NULL AND tag IS NOT NULL AND key_id IS NOT NULL)
          OR (status<>'SEALED' AND ciphertext IS NULL AND iv IS NULL AND tag IS NULL AND key_id IS NULL)),
        CHECK(status<>'COMMITTED' OR (inner_work_id IS NOT NULL AND consumed_at IS NOT NULL AND committed_at IS NOT NULL)),
        CHECK(ciphertext IS NULL OR (length(ciphertext) BETWEEN 2 AND 131072 AND length(ciphertext)%2=0 AND ciphertext~'^[a-f0-9]+$')),
        CHECK(iv IS NULL OR iv~'^[a-f0-9]{24}$'),
        CHECK(tag IS NULL OR tag~'^[a-f0-9]{32}$'),
        CHECK(key_id IS NULL OR key_id='env-key-v1')
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.enqueue_runtime_credential_rotation(request uuid,sender uuid,sender_sha text,recipient uuid,recipient_sha text,expected_generation bigint,account_user uuid,account uuid,cred integer,sealed text,sealed_iv text,sealed_tag text,sealed_key text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        IF cred IS NULL OR cred<0 OR cred>=2147483647 OR sealed IS NULL OR length(sealed) NOT BETWEEN 2 AND 131072 OR length(sealed)%2<>0 OR sealed!~'^[a-f0-9]+$'
          OR sealed_iv IS NULL OR sealed_iv!~'^[a-f0-9]{24}$' OR sealed_tag IS NULL OR sealed_tag!~'^[a-f0-9]{32}$' OR sealed_key IS DISTINCT FROM 'env-key-v1'
        THEN RAISE EXCEPTION 'Credential rotation sealed envelope refused' USING ERRCODE='PHO01'; END IF;
        PERFORM trading.enqueue_runtime_owner_command(request,sender,sender_sha,recipient,recipient_sha,expected_generation,account_user,account,'ROTATE_CREDENTIALS',account,NULL);
        PERFORM 1 FROM broker.broker_connections b JOIN trading.account_runtime_ownership o ON o.broker_connection_id=b.id
          WHERE b.id=account AND b.user_id=account_user AND b.deleted_at IS NULL AND b.credential_generation=cred
            AND b.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND o.provider_kind='CTRADER' FOR SHARE OF b,o;
        IF NOT FOUND THEN RAISE EXCEPTION 'Credential rotation current identity refused' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_credential_rotations(request_id,credential_generation,broker_id,account_id,account_mode,ciphertext,iv,tag,key_id)
          SELECT request,cred,b.broker_id,b.account_id,b.account_type::text,sealed,sealed_iv,sealed_tag,sealed_key FROM broker.broker_connections b
          WHERE b.id=account AND b.user_id=account_user AND b.credential_generation=cred;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.consume_runtime_credential_rotation(request uuid,worker uuid,source text,expected_generation bigint,work uuid)
      RETURNS jsonb LANGUAGE plpgsql AS $$
      DECLARE c trading.account_runtime_owner_commands%ROWTYPE;
      DECLARE r trading.account_runtime_credential_rotations%ROWTYPE;
      BEGIN
        SELECT * INTO c FROM trading.account_runtime_owner_commands WHERE request_id=request AND action='ROTATE_CREDENTIALS'
          AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation AND status='CLAIMED' AND expires_at>=clock_timestamp();
        IF NOT FOUND OR work IS NULL OR work=request THEN RAISE EXCEPTION 'Credential rotation claim refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=c.broker_connection_id AND o.owner_instance=worker AND o.owner_source_sha=source
          AND o.generation=expected_generation AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL FOR UPDATE;
        IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=c.broker_connection_id AND w.owner_instance=worker
          AND w.generation=expected_generation AND w.work_id=work AND w.status='OPEN') THEN RAISE EXCEPTION 'Credential rotation inner pin refused' USING ERRCODE='PHO01'; END IF;
        SELECT * INTO r FROM trading.account_runtime_credential_rotations p WHERE p.request_id=request AND p.status='SEALED' FOR UPDATE;
        IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM broker.broker_connections b WHERE b.id=c.broker_connection_id AND b.user_id=c.user_id AND b.deleted_at IS NULL
          AND b.credential_generation=r.credential_generation AND b.broker_id=r.broker_id AND b.account_id=r.account_id AND b.account_type::text=r.account_mode) THEN RAISE EXCEPTION 'Credential rotation envelope expired or changed' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_credential_rotations SET status='CONSUMED',inner_work_id=work,consumed_at=clock_timestamp(),
          ciphertext=NULL,iv=NULL,tag=NULL,key_id=NULL WHERE request_id=request;
        RETURN jsonb_build_object('ciphertext',r.ciphertext,'iv',r.iv,'tag',r.tag,'keyId',r.key_id,'credentialGeneration',r.credential_generation);
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.commit_runtime_credential_rotation(request uuid,worker uuid,source text,expected_generation bigint,work uuid,cred integer,sealed text,sealed_iv text,sealed_tag text,sealed_key text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE c trading.account_runtime_owner_commands%ROWTYPE;
      DECLARE r trading.account_runtime_credential_rotations%ROWTYPE;
      BEGIN
        SELECT * INTO c FROM trading.account_runtime_owner_commands WHERE request_id=request AND action='ROTATE_CREDENTIALS'
          AND recipient_instance=worker AND recipient_source_sha=source AND generation=expected_generation AND status='CLAIMED' AND created_at>=clock_timestamp()-interval '45 seconds';
        IF NOT FOUND OR cred IS NULL OR cred<0 OR cred>=2147483647 OR sealed IS NULL OR length(sealed) NOT BETWEEN 2 AND 131072 OR length(sealed)%2<>0 OR sealed!~'^[a-f0-9]+$'
          OR sealed_iv IS NULL OR sealed_iv!~'^[a-f0-9]{24}$' OR sealed_tag IS NULL OR sealed_tag!~'^[a-f0-9]{32}$' OR sealed_key IS DISTINCT FROM 'env-key-v1'
        THEN RAISE EXCEPTION 'Credential rotation commit envelope refused' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=c.broker_connection_id AND o.owner_instance=worker AND o.owner_source_sha=source
          AND o.generation=expected_generation AND o.provider_kind='CTRADER' AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL AND o.operation_id IS NULL AND o.active_work_count=2 FOR UPDATE;
        IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=c.broker_connection_id AND w.owner_instance=worker AND w.generation=expected_generation AND w.work_id=work AND w.status='OPEN')
          OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=c.broker_connection_id AND w.owner_instance=worker AND w.generation=expected_generation AND w.work_id=request AND w.status='OPEN')
          OR EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=c.broker_connection_id AND w.status='OPEN' AND w.work_id NOT IN (request,work))
          OR EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts op WHERE op.broker_connection_id=c.broker_connection_id AND op.status<>'SETTLED')
        THEN RAISE EXCEPTION 'Credential rotation competing runtime work' USING ERRCODE='PHO01'; END IF;
        SELECT p.* INTO r FROM trading.account_runtime_credential_rotations p WHERE p.request_id=request AND p.inner_work_id=work AND p.credential_generation=cred AND p.status='CONSUMED' FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Credential rotation consumed receipt unavailable' USING ERRCODE='PHO01'; END IF;
        UPDATE broker.broker_connections SET encrypted_credentials=sealed,credential_iv=sealed_iv,credential_tag=sealed_tag,encryption_key_id=sealed_key,credential_status='ROTATED',
          credential_generation=cred+1,credential_refresh_lease_owner=NULL,credential_refresh_lease_expires_at=NULL,updated_at=clock_timestamp()
          WHERE id=c.broker_connection_id AND user_id=c.user_id AND deleted_at IS NULL AND credential_generation=cred
            AND broker_id=r.broker_id AND account_id=r.account_id AND account_type::text=r.account_mode AND credential_refresh_lease_owner IS NULL AND credential_refresh_lease_expires_at IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'Credential rotation concurrent generation or refresh' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_credential_rotations SET status='COMMITTED',committed_at=clock_timestamp() WHERE request_id=request;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.purge_expired_runtime_credential_rotations(worker uuid,source text)
      RETURNS integer LANGUAGE plpgsql AS $$
      DECLARE erased integer;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=worker AND w.source_sha=source AND w.state='READ_READY'
          AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Credential rotation cleanup worker unavailable' USING ERRCODE='PHO01'; END IF;
        UPDATE trading.account_runtime_credential_rotations r SET ciphertext=NULL,iv=NULL,tag=NULL,key_id=NULL,status='ERASED'
          FROM trading.account_runtime_owner_commands c WHERE c.request_id=r.request_id AND r.status='SEALED' AND c.status IN ('PENDING','CLAIMED') AND c.expires_at<clock_timestamp();
        GET DIAGNOSTICS erased=ROW_COUNT;
        RETURN erased;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_unassigned_credential_rotations (
        request_id uuid PRIMARY KEY,
        broker_connection_id uuid NOT NULL REFERENCES trading.account_runtime_new_accounts(broker_connection_id),
        user_id uuid NOT NULL,
        requester uuid NOT NULL,
        requester_source_sha text NOT NULL,
        previous_credential_generation integer NOT NULL CHECK(previous_credential_generation>=0 AND previous_credential_generation<2147483647),
        committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE(broker_connection_id,previous_credential_generation),
        FOREIGN KEY(requester,requester_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.eligible_managed_unassigned_credential_rotation(account uuid,account_user uuid,sender uuid,sender_sha text,cred integer)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        -- Read-only preflight before an isolated new-credential validation.
        -- Current owner routing may be unavailable, but an existing account
        -- may never use this enrollment-only path as a fallback.
        RETURN EXISTS(SELECT 1 FROM trading.account_runtime_workers w WHERE w.instance_id=sender AND w.source_sha=sender_sha AND w.state='READ_READY'
          AND w.heartbeat_at BETWEEN statement_timestamp()-interval '30 seconds' AND statement_timestamp())
          AND EXISTS(SELECT 1 FROM trading.account_runtime_control_plane c JOIN trading.account_runtime_workers w ON w.instance_id=c.owner_instance AND w.source_sha=c.owner_source_sha
            WHERE c.id=1 AND w.state='READ_READY' AND w.heartbeat_at BETWEEN statement_timestamp()-interval '30 seconds' AND statement_timestamp())
          AND EXISTS(SELECT 1 FROM trading.maintenance_admission WHERE id=1 AND operator_token IS NULL)
          AND EXISTS(SELECT 1 FROM trading.account_runtime_new_accounts n JOIN broker.broker_connections b
            ON b.id=n.broker_connection_id AND b.user_id=n.user_id AND b.broker_id=n.broker_id AND b.account_id=n.account_id AND b.account_type::text=n.account_mode
            WHERE n.broker_connection_id=account AND n.user_id=account_user AND n.admitted_at IS NULL AND n.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader')
              AND n.connect_request_state IS DISTINCT FROM 'CLAIMED'
              AND (n.connect_request_state IS DISTINCT FROM 'REQUESTED' OR n.connect_expires_at<statement_timestamp())
              AND b.deleted_at IS NULL AND b.status::text IN ('DISCONNECTED','ERROR','CONNECTED')
              AND b.credential_generation=cred AND cred>=0 AND cred<2147483647
              AND b.credential_refresh_lease_owner IS NULL AND b.credential_refresh_lease_expires_at IS NULL)
          AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account)
          AND NOT EXISTS(SELECT 1 FROM trading.trading_sessions s WHERE s.broker_connection_id=account)
          AND NOT EXISTS(SELECT 1 FROM trading.trades t WHERE t.broker_connection_id=account)
          AND NOT EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account);
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.commit_managed_unassigned_credential_rotation(request uuid,account uuid,account_user uuid,sender uuid,sender_sha text,cred integer,sealed text,sealed_iv text,sealed_tag text,sealed_key text)
      RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        IF request IS NULL OR cred IS NULL OR cred<0 OR cred>=2147483647 OR sealed IS NULL OR length(sealed) NOT BETWEEN 2 AND 131072 OR length(sealed)%2<>0 OR sealed!~'^[a-f0-9]+$'
          OR sealed_iv IS NULL OR sealed_iv!~'^[a-f0-9]{24}$' OR sealed_tag IS NULL OR sealed_tag!~'^[a-f0-9]{32}$' OR sealed_key IS DISTINCT FROM 'env-key-v1'
        THEN RAISE EXCEPTION 'New account credential envelope refused' USING ERRCODE='PHO01'; END IF;
        -- Serialize with global owner transfer, initial connection claim,
        -- native admission and other credential commits. No provider
        -- handshake or ownership/authorization change is performed here.
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=sender AND w.source_sha=sender_sha AND w.state='READ_READY'
          AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account credential sender unavailable' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_control_plane c WHERE c.id=1 FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account global runtime unavailable' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.maintenance_admission WHERE id=1 AND operator_token IS NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account maintenance hold' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM trading.account_runtime_new_accounts n WHERE n.broker_connection_id=account AND n.user_id=account_user AND n.admitted_at IS NULL
          AND n.connect_request_state IS DISTINCT FROM 'CLAIMED'
          AND (n.connect_request_state IS DISTINCT FROM 'REQUESTED' OR n.connect_expires_at<clock_timestamp()) FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account rotation marker unavailable' USING ERRCODE='PHO01'; END IF;
        PERFORM 1 FROM broker.broker_connections b WHERE b.id=account AND b.user_id=account_user AND b.deleted_at IS NULL AND b.credential_generation=cred
          AND b.credential_refresh_lease_owner IS NULL AND b.credential_refresh_lease_expires_at IS NULL FOR UPDATE;
        IF NOT FOUND OR NOT trading.eligible_managed_unassigned_credential_rotation(account,account_user,sender,sender_sha,cred)
        THEN RAISE EXCEPTION 'New account credential rotation scope unavailable' USING ERRCODE='PHO01'; END IF;
        INSERT INTO trading.account_runtime_unassigned_credential_rotations(request_id,broker_connection_id,user_id,requester,requester_source_sha,previous_credential_generation)
          VALUES(request,account,account_user,sender,sender_sha,cred) ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account credential rotation replay refused' USING ERRCODE='PHO01'; END IF;
        UPDATE broker.broker_connections SET encrypted_credentials=sealed,credential_iv=sealed_iv,credential_tag=sealed_tag,encryption_key_id=sealed_key,credential_status='ROTATED',
          credential_generation=cred+1,credential_refresh_lease_owner=NULL,credential_refresh_lease_expires_at=NULL,updated_at=clock_timestamp()
          WHERE id=account AND user_id=account_user AND deleted_at IS NULL AND credential_generation=cred;
        IF NOT FOUND THEN RAISE EXCEPTION 'New account credential generation changed' USING ERRCODE='PHO01'; END IF;
        -- Keep the prior connection request intact as evidence. The old
        -- generation can no longer dispatch; a fresh user connect is needed.
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_demo_stop_resolutions (
        ledger_id uuid PRIMARY KEY REFERENCES trading.demo_profit_stop_amendment_intents(id),
        broker_connection_id uuid NOT NULL REFERENCES broker.broker_connections(id),
        user_id uuid NOT NULL,
        trade_id uuid NOT NULL REFERENCES trading.trades(id),
        resolver_worker uuid NOT NULL,
        resolver_source_sha text NOT NULL,
        owner_generation bigint CHECK(owner_generation>=1),
        maintenance_revision bigint,
        resolution_kind text NOT NULL CHECK(resolution_kind IN ('EXPIRED_NO_DISPATCH','CLOSED_PROVIDER_DEAL')),
        original_state text NOT NULL,
        original_error text,
        close_order_id uuid REFERENCES trading.orders(id),
        resolved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        FOREIGN KEY(resolver_worker,resolver_source_sha) REFERENCES trading.account_runtime_workers(instance_id,source_sha),
        CHECK((owner_generation IS NULL)=(maintenance_revision IS NOT NULL)),
        CHECK((resolution_kind='CLOSED_PROVIDER_DEAL')=(close_order_id IS NOT NULL))
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.reject_runtime_demo_stop_resolution_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Runtime stop resolution evidence is append-only' USING ERRCODE='PHO01'; END $$
    `);
    await q.query(`
      CREATE TRIGGER protect_runtime_demo_stop_resolution BEFORE UPDATE OR DELETE ON trading.account_runtime_demo_stop_resolutions
        FOR EACH ROW EXECUTE FUNCTION trading.reject_runtime_demo_stop_resolution_mutation()
    `);
    await q.query(`
      CREATE FUNCTION trading.has_unresolved_runtime_demo_stop(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
        SELECT EXISTS(SELECT 1 FROM trading.demo_profit_stop_amendment_intents l
          WHERE l.broker_connection_id=account AND l.state IN ('PREPARED','DISPATCHING','ACKNOWLEDGED','BROKER_VERIFIED','NEEDS_MANUAL_RECONCILIATION')
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_demo_stop_resolutions s WHERE s.ledger_id=l.id AND s.broker_connection_id=account))
      $$
    `);

    await q.query(`
      CREATE FUNCTION trading.runtime_demo_stop_obligation_ids(account uuid) RETURNS TABLE(ledger_id uuid) LANGUAGE sql STABLE AS $$
        SELECT l.id FROM trading.demo_profit_stop_amendment_intents l
          LEFT JOIN trading.account_runtime_operation_receipts r ON r.operation_id=l.id AND r.broker_connection_id=l.broker_connection_id AND r.resource_kind='DEMO_POSITIVE_STOP'
          WHERE l.broker_connection_id=account
            AND (l.state IN ('PREPARED','DISPATCHING','ACKNOWLEDGED','BROKER_VERIFIED','NEEDS_MANUAL_RECONCILIATION') OR r.status<>'SETTLED')
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_demo_stop_resolutions s WHERE s.ledger_id=l.id AND s.broker_connection_id=account)
          ORDER BY l.created_at,l.id LIMIT 50
      $$
    `);
    await q.query(`
      CREATE FUNCTION trading.reconcile_runtime_demo_stop_obligation(account uuid,worker uuid,source text,expected_generation bigint,work uuid,ledger uuid,expected_fence_revision bigint,fence_token uuid)
      RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE l trading.demo_profit_stop_amendment_intents%ROWTYPE;
      DECLARE receipt trading.account_runtime_operation_receipts%ROWTYPE;
      DECLARE receipt_exists boolean;
      DECLARE close_order uuid;
      DECLARE kind text;
      BEGIN
        PERFORM 1 FROM trading.account_runtime_workers w WHERE w.instance_id=worker AND w.source_sha=source AND w.state='READ_READY'
          AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp() FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stop resolution worker unavailable' USING ERRCODE='PHO01'; END IF;
        IF expected_generation IS NULL THEN
          -- Initial protected bootstrap only. The supervisor must separately
          -- establish legacy ingress/dispatch drain before using this lane.
          PERFORM 1 FROM trading.maintenance_admission WHERE id=1 AND revision=expected_fence_revision
            AND operator_token=fence_token AND fence_token IS NOT NULL FOR SHARE;
          IF NOT FOUND OR work IS NOT NULL OR EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account)
          THEN RAISE EXCEPTION 'Stop resolution initial maintenance scope refused' USING ERRCODE='PHO01'; END IF;
        ELSE
          PERFORM 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account AND o.owner_instance=worker AND o.owner_source_sha=source
            AND o.generation=expected_generation AND o.phase IN ('ACTIVE','PREPARED') AND o.active_work_count=1 AND o.lifecycle_work_id IS NULL
            AND (o.operation_id IS NULL OR o.operation_id=ledger) FOR UPDATE;
          IF NOT FOUND OR expected_fence_revision IS NOT NULL OR fence_token IS NOT NULL
            OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.work_id=work
              AND w.owner_instance=worker AND w.generation=expected_generation AND w.status='OPEN')
            OR EXISTS(SELECT 1 FROM trading.account_runtime_work_claims w WHERE w.broker_connection_id=account AND w.status='OPEN' AND w.work_id<>work)
          THEN RAISE EXCEPTION 'Stop resolution exact owner work refused' USING ERRCODE='PHO01'; END IF;
        END IF;
        SELECT * INTO l FROM trading.demo_profit_stop_amendment_intents p WHERE p.id=ledger AND p.broker_connection_id=account FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stop resolution exact intent unavailable' USING ERRCODE='PHO01'; END IF;
        IF EXISTS(SELECT 1 FROM trading.account_runtime_demo_stop_resolutions s WHERE s.ledger_id=ledger AND s.broker_connection_id=account) THEN RETURN true; END IF;
        PERFORM 1 FROM broker.broker_connections b WHERE b.id=account AND b.user_id=l.user_id AND b.deleted_at IS NULL
          AND b.broker_id='pepperstone-ctrader' AND b.account_type::text='DEMO' AND b.account_currency='USD'
          AND l.broker_id=b.broker_id AND l.account_type=b.account_type::text AND l.account_currency=b.account_currency FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stop resolution broker identity refused' USING ERRCODE='PHO01'; END IF;
        SELECT * INTO receipt FROM trading.account_runtime_operation_receipts r WHERE r.broker_connection_id=account AND r.operation_id=ledger FOR UPDATE;
        receipt_exists=FOUND;
        IF receipt_exists AND (expected_generation IS NULL OR receipt.resource_kind<>'DEMO_POSITIVE_STOP' OR receipt.owner_instance<>worker OR receipt.generation<>expected_generation
          OR NOT EXISTS(SELECT 1 FROM trading.account_runtime_protection_repairs p WHERE p.broker_connection_id=account AND p.operation_id=ledger AND p.trade_id=l.trade_id AND p.position_id=l.broker_position_id))
        THEN RAISE EXCEPTION 'Stop resolution runtime receipt mismatch' USING ERRCODE='PHO01'; END IF;
        IF l.state IN ('PREPARED','DISPATCHING') AND l.last_error_code IS NULL AND l.broker_ack_at IS NULL AND l.broker_verified_at IS NULL
          AND l.broker_readback_stop IS NULL AND l.authority_committed_at IS NULL AND l.expires_at<=clock_timestamp()
          AND (NOT receipt_exists OR (receipt.status='RESERVED' AND receipt.dispatch_claimed_at IS NULL)) THEN
          kind='EXPIRED_NO_DISPATCH';
        ELSE
          -- Closed is not enough. Require the exact native full-close deal
          -- booked to this trade; no inference from a missing position,
          -- an acknowledgement, a mixed/partial fill or provider response.
          BEGIN
            SELECT o.id INTO STRICT close_order FROM trading.trades t JOIN trading.orders o ON o.trade_id=t.id AND o.user_id=t.user_id AND o.broker_connection_id=t.broker_connection_id
              JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id AND b.deleted_at IS NULL
              WHERE t.id=l.trade_id AND t.user_id=l.user_id AND t.broker_connection_id=account AND t.status::text='CLOSED'
                AND t.closed_at IS NOT NULL AND t.closed_at>=l.created_at AND t.closed_at<=clock_timestamp()
                AND t.closed_at>=COALESCE(l.broker_ack_at,l.created_at)
                AND (NOT receipt_exists OR receipt.dispatch_claimed_at IS NULL OR t.closed_at>=date_trunc('milliseconds',receipt.dispatch_claimed_at))
                AND t.logical_account_key IS NOT NULL AND t.logical_account_key=b.logical_account_key AND t.account_currency='USD'
                AND t.instrument=l.instrument AND t.direction::text=l.direction AND t.fill_price=l.entry_price AND t.lot_size=l.trade_lots
                AND COALESCE(t.external_position_id,t.external_order_id)=l.broker_position_id
                AND o.status::text='FILLED' AND o.requested_quantity=t.lot_size AND o.filled_quantity=o.requested_quantity AND o.filled_quantity>0 AND o.avg_fill_price=t.exit_price AND o.avg_fill_price>0
                AND o.finalized_at IS NOT NULL AND o.finalized_at>=date_trunc('milliseconds',t.closed_at)
                AND o.provider_position_id=l.broker_position_id AND o.provider_order_id IS NOT NULL AND btrim(o.provider_order_id)<>'' AND o.provider_deal_id IS NOT NULL AND btrim(o.provider_deal_id)<>''
                AND ((t.direction::text='BUY' AND o.direction::text='SELL') OR (t.direction::text='SELL' AND o.direction::text='BUY'))
                AND EXISTS(SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id AND f.broker_connection_id=account AND f.provider_deal_id=o.provider_deal_id)
                AND (SELECT COALESCE(sum(f.quantity),0) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)=o.filled_quantity
                AND (SELECT round(sum(f.quantity*f.price)/NULLIF(sum(f.quantity),0),8) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)=round(o.avg_fill_price,8)
                AND NOT EXISTS(SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id AND (f.broker_connection_id IS DISTINCT FROM account OR f.provider_order_id IS DISTINCT FROM o.provider_order_id OR f.provider_position_id IS DISTINCT FROM o.provider_position_id
                  OR f.provider_deal_id IS NULL OR btrim(f.provider_deal_id)='' OR f.evidence_class IS DISTINCT FROM 'PROVIDER_DEAL' OR f.quantity<=0 OR f.price<=0))
                AND (SELECT count(DISTINCT f.provider_deal_id) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)=(SELECT count(*) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)
                AND NOT EXISTS(SELECT 1 FROM trading.orders z WHERE z.trade_id=t.id AND z.status::text IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
                AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r JOIN trading.orders z ON z.id=r.bound_order_id WHERE z.trade_id=t.id AND r.status<>'SETTLED')
              FOR SHARE OF t,o,b;
          EXCEPTION WHEN NO_DATA_FOUND OR TOO_MANY_ROWS THEN
            RAISE EXCEPTION 'Stop resolution exact full provider deal unavailable' USING ERRCODE='PHO01';
          END;
          kind='CLOSED_PROVIDER_DEAL';
        END IF;
        INSERT INTO trading.account_runtime_demo_stop_resolutions(ledger_id,broker_connection_id,user_id,trade_id,resolver_worker,resolver_source_sha,owner_generation,maintenance_revision,resolution_kind,original_state,original_error,close_order_id)
          VALUES(ledger,account,l.user_id,l.trade_id,worker,source,expected_generation,expected_fence_revision,kind,l.state,l.last_error_code,close_order);
        IF kind='EXPIRED_NO_DISPATCH' THEN
          UPDATE trading.demo_profit_stop_amendment_intents SET state='EXPIRED',last_error_code='RUNTIME_EXPIRED_NO_SEND',updated_at=clock_timestamp() WHERE id=ledger;
        END IF;
        -- Preserve ambiguous/acknowledged stop state for audit. The separate
        -- terminal close receipt resolves only the handover obligation.
        IF receipt_exists AND receipt.status<>'SETTLED' THEN
          UPDATE trading.account_runtime_operation_receipts SET status='SETTLED',settled_at=clock_timestamp() WHERE broker_connection_id=account AND operation_id=ledger;
          UPDATE trading.account_runtime_ownership SET operation_id=NULL,changed_at=clock_timestamp()
            WHERE broker_connection_id=account AND owner_instance=worker AND generation=expected_generation AND operation_id=ledger;
        END IF;
        RETURN true;
      END $$
    `);
    await q.query(`
      CREATE FUNCTION trading.authorize_managed_owner_credential_refresh(account uuid,account_user uuid,worker uuid,source text,expected_generation bigint,work uuid,cred integer)
      RETURNS boolean LANGUAGE sql STABLE AS $$
        SELECT EXISTS(SELECT 1 FROM trading.account_runtime_ownership o
          JOIN trading.account_runtime_work_claims w ON w.broker_connection_id=o.broker_connection_id AND w.owner_instance=o.owner_instance AND w.generation=o.generation
          JOIN broker.broker_connections b ON b.id=o.broker_connection_id AND b.user_id=account_user AND b.deleted_at IS NULL
          WHERE o.broker_connection_id=account AND o.owner_instance=worker AND o.owner_source_sha=source AND o.generation=expected_generation
          AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL AND o.provider_kind='CTRADER'
          AND w.work_id=work AND w.status='OPEN' AND b.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND b.credential_generation=cred)
      $$
    `);
    await q.query(`
      CREATE FUNCTION trading.authorize_managed_initial_credential_refresh(account uuid,account_user uuid,worker uuid,source text,global_gen bigint,request uuid,cred integer)
      RETURNS boolean LANGUAGE sql STABLE AS $$
        SELECT EXISTS(SELECT 1 FROM trading.account_runtime_new_accounts n
          JOIN broker.broker_connections b ON b.id=n.broker_connection_id AND b.user_id=n.user_id AND b.broker_id=n.broker_id AND b.account_id=n.account_id AND b.account_type::text=n.account_mode
          JOIN trading.account_runtime_control_plane c ON c.id=1 AND c.owner_instance=worker AND c.owner_source_sha=source AND c.generation=global_gen
          JOIN trading.account_runtime_workers w ON w.instance_id=worker AND w.source_sha=source AND w.state='READ_READY'
          WHERE n.broker_connection_id=account AND n.user_id=account_user AND n.admitted_at IS NULL AND n.connect_request_state='CLAIMED'
            AND n.connect_request_id=request AND n.connect_worker=worker AND n.connect_global_generation=global_gen AND n.connect_dispatched_at IS NOT NULL
            AND n.broker_id IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader') AND b.deleted_at IS NULL AND b.credential_generation=cred AND n.connect_credential_generation=cred
            AND b.status::text IN ('DISCONNECTED','ERROR','CONNECTING') AND b.credential_status::text IN ('CREATED','VERIFIED','ROTATED')
            AND w.heartbeat_at BETWEEN statement_timestamp()-interval '30 seconds' AND statement_timestamp()
            AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.broker_connection_id=account))
      $$
    `);
    await q.query(`
      CREATE TABLE trading.account_runtime_broker_reads (
        id uuid PRIMARY KEY,
        connection_id uuid NOT NULL REFERENCES broker.broker_connections(id),
        user_id uuid NOT NULL,
        generation bigint NOT NULL CHECK(generation>0),
        credential_generation integer NOT NULL CHECK(credential_generation>=0),
        sender_instance uuid NOT NULL,
        sender_source text NOT NULL,
        owner_instance uuid NOT NULL,
        owner_source text NOT NULL,
        request jsonb NOT NULL CHECK(octet_length(request::text)<=4096),
        state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','CLAIMED','DONE','FAILED')),
        result jsonb CHECK(octet_length(result::text)<=524288),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '20 seconds',
        FOREIGN KEY(sender_instance,sender_source) REFERENCES trading.account_runtime_workers(instance_id,source_sha),
        FOREIGN KEY(owner_instance,owner_source) REFERENCES trading.account_runtime_workers(instance_id,source_sha),
        CHECK(sender_instance<>owner_instance)
      );
      CREATE INDEX idx_runtime_broker_reads_pending ON trading.account_runtime_broker_reads(owner_instance,state,created_at);
      CREATE INDEX idx_runtime_broker_reads_expiry ON trading.account_runtime_broker_reads(expires_at);
    `);
  }

  async down(_q: QueryRunner): Promise<void> {
    throw new Error('Runtime ownership state is durable; retain the additive schema for rollback.');
  }
}
