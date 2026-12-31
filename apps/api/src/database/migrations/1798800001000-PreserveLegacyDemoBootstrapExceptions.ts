import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The pre-December 2026 DEMO close-request accounting exceptions were
 * deliberately retained by the certified historical maintenance baseline.
 * They are not native orders: linked same-owner closed trades, zero fill,
 * no provider identity or evidence, and no managed operation receipt.
 * The exception is limited to initial commissioning with the existing
 * protected fence and a fresh independent exact native flat proof.
 * No order, trade, execution receipt, or risk policy is changed, and no
 * new order can age into this fixed historical cohort.
 */
export class PreserveLegacyDemoBootstrapExceptions1798800001000 implements MigrationInterface {
  name = 'PreserveLegacyDemoBootstrapExceptions1798800001000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE OR REPLACE FUNCTION trading.bootstrap_flat_account_runtime(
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
          OR EXISTS(SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=account
            AND o.status::text IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')
            AND NOT EXISTS (
              SELECT 1 FROM trading.trades t
              WHERE o.status::text='RECONCILIATION_PENDING'
                AND native_mode='DEMO'
                AND broker_kind IN ('ctrader','pepperstone-ctrader','icmarkets-ctrader')
                AND t.id=o.trade_id AND t.user_id=o.user_id AND t.broker_connection_id=o.broker_connection_id
                AND EXISTS(SELECT 1 FROM broker.broker_connections b WHERE b.id=account AND b.user_id=o.user_id AND b.deleted_at IS NULL)
                AND t.status::text='CLOSED' AND t.closed_at < TIMESTAMPTZ '2026-12-01T00:00:00Z'
                AND o.created_at < TIMESTAMPTZ '2026-12-01T00:00:00Z'
                AND o.direction::text<>t.direction::text
                AND o.filled_quantity=0 AND o.avg_fill_price IS NULL
                AND o.provider_order_id IS NULL AND o.provider_position_id IS NULL AND o.provider_deal_id IS NULL
                AND NOT EXISTS(SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id)
                AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r WHERE r.bound_order_id=o.id)
            )) THEN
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
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE OR REPLACE FUNCTION trading.bootstrap_flat_account_runtime(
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
  }
}
