import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * COMPATIBILITY PLACEHOLDER — restores source-level compatibility with a
 * production ledger record whose original source was never committed.
 *
 * Background (deployment integration review, 2026-12-04):
 *   The production migration ledger contains an applied record for
 *   `BackfillBrokerCloseBarrierReasons1793495100000` (the one-off backfill of
 *   broker-close barrier reasons on the historical closed-trade cohort).
 *   That migration was executed from an operator-side source during the
 *   2026-12-01 historical market-close repair and its file was never pushed
 *   to this repository: it is absent from every branch, tag and historical
 *   revision (verified by full git history and repository code search).
 *   The production ledger record is the only execution evidence and remains
 *   the authoritative proof that the backfill ran; it must never be deleted
 *   or rewritten.
 *
 * Why this placeholder is a legitimate compatibility solution:
 *   - The compiled migration inventory must contain an entry for every
 *     applied production ledger record so the ledger is an exact prefix of
 *     the candidate inventory (migration-ledger-contract.planUpgrade) and
 *     the six reviewed pending migrations can be planned and verified.
 *   - Production never re-executes it: the ledger record already exists, so
 *     TypeORM classifies this file as applied.
 *   - Fresh databases lose nothing: the original backfill targeted
 *     historical production rows that do not exist in any fresh seed.
 *   - Re-fabricating the original SQL would be dishonest (the exact
 *     statement is unrecoverable) and could fabricate attribution, so this
 *   placeholder performs NO data mutation in either direction.
 *
 * The production ledger is never modified by this file's presence.
 */
export class BackfillBrokerCloseBarrierReasons1793495100000 implements MigrationInterface {
  name = 'BackfillBrokerCloseBarrierReasons1793495100000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // Intentional no-op (see class documentation). Nothing is backfilled,
    // updated or deleted; the production ledger record for this timestamp
    // is the execution proof of the original operator-side backfill.
    await queryRunner.query('SELECT 1');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Intentional no-op: the original backfill is not reversible here and
    // reverting would touch historical production data.
    await queryRunner.query('SELECT 1');
  }
}
