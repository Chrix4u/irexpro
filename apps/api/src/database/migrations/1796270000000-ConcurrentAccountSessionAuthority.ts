import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Concurrent DEMO/LIVE trading authority (2026-12-03 directive).
 *
 * BEFORE: at most one ACTIVE trading session per USER
 * (`uq_trading_sessions_one_active_per_user`), so a user could not run a DEMO
 * and a LIVE account at the same time.
 *
 * AFTER: at most one NON-ENDED session per LOGICAL BROKER ACCOUNT. The session
 * carries the server-derived `logical_account_key` of the connection it was
 * opened from, and two partial unique indexes enforce the invariant:
 *
 *   1. (user_id, logical_account_key) WHERE status <> 'ENDED'
 *      AND logical_account_key IS NOT NULL
 *      — one open session per logical account, even when the same account is
 *      reachable through several connection rows.
 *   2. (user_id, broker_connection_id) WHERE status <> 'ENDED'
 *      — one open session per connection, including legacy rows whose logical
 *      account key is unknown (NULL).
 *
 * "Non-ended" deliberately includes PAUSED and both SUSPENDED states: a
 * suspended session still owns its account, so Stop/Start cannot manufacture a
 * fresh session and reset the account's risk limits. Resuming the suspended
 * session is the only way back.
 *
 * The migration fails closed if the existing data already violates the new
 * invariant; it never silently ends or merges a session.
 */
export class ConcurrentAccountSessionAuthority1796270000000 implements MigrationInterface {
  name = 'ConcurrentAccountSessionAuthority1796270000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE trading.trading_sessions
        ADD COLUMN IF NOT EXISTS logical_account_key varchar(255)
    `);

    // Backfill from the connection the session was opened from. The foreign
    // key guarantees the connection row exists; a NULL key stays NULL and is
    // covered by the per-connection index.
    await q.query(`
      UPDATE trading.trading_sessions s
      SET logical_account_key = b.logical_account_key
      FROM broker.broker_connections b
      WHERE b.id = s.broker_connection_id
        AND s.logical_account_key IS NULL
        AND b.logical_account_key IS NOT NULL
    `);

    // Fail closed on data that already violates the new invariant.
    const [duplicateLogical, duplicateConnection] = await q
      .query(
        `
      SELECT
        (SELECT count(*)::int FROM (
          SELECT user_id, logical_account_key
          FROM trading.trading_sessions
          WHERE status <> 'ENDED' AND logical_account_key IS NOT NULL
          GROUP BY user_id, logical_account_key
          HAVING count(*) > 1
        ) l) AS logical,
        (SELECT count(*)::int FROM (
          SELECT user_id, broker_connection_id
          FROM trading.trading_sessions
          WHERE status <> 'ENDED'
          GROUP BY user_id, broker_connection_id
          HAVING count(*) > 1
        ) c) AS connection
    `,
      )
      .then((rows: unknown) => {
        const row = Array.isArray(rows)
          ? (rows[0] as Record<string, number>)
          : (rows as Record<string, number>);
        return [Number(row?.logical ?? 0), Number(row?.connection ?? 0)];
      });

    if (duplicateLogical > 0 || duplicateConnection > 0) {
      throw new Error(
        `Concurrent session authority migration refused: ${duplicateLogical} logical-account and ` +
          `${duplicateConnection} connection duplicate(s) already exist among non-ended sessions. ` +
          'Resolve them explicitly before relaxing the per-user constraint.',
      );
    }

    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_trading_sessions_one_open_per_logical_account
      ON trading.trading_sessions (user_id, logical_account_key)
      WHERE status <> 'ENDED' AND logical_account_key IS NOT NULL
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_trading_sessions_one_open_per_connection
      ON trading.trading_sessions (user_id, broker_connection_id)
      WHERE status <> 'ENDED'
    `);

    // The per-user index is replaced by the two indexes above.
    await q.query(`DROP INDEX IF EXISTS trading.uq_trading_sessions_one_active_per_user`);
  }

  async down(q: QueryRunner): Promise<void> {
    // Restoring the per-user index is only safe when no user holds more than
    // one non-ended session (and at most one ACTIVE). Refuse otherwise: a
    // rollback must never silently end a live DEMO or LIVE session.
    const rows = (await q.query(`
      SELECT count(*)::int AS users
      FROM (
        SELECT user_id
        FROM trading.trading_sessions
        WHERE status <> 'ENDED'
        GROUP BY user_id
        HAVING count(*) > 1
      ) d
    `)) as Array<{ users: number }>;
    const duplicateUsers = Number(rows?.[0]?.users ?? 0);
    if (duplicateUsers > 0) {
      throw new Error(
        `Concurrent session authority rollback refused: ${duplicateUsers} user(s) hold more than one ` +
          'non-ended session. End the extra sessions explicitly before rolling back.',
      );
    }
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_trading_sessions_one_active_per_user
      ON trading.trading_sessions (user_id)
      WHERE status = 'ACTIVE'
    `);
    await q.query(`DROP INDEX IF EXISTS trading.uq_trading_sessions_one_open_per_connection`);
    await q.query(`DROP INDEX IF EXISTS trading.uq_trading_sessions_one_open_per_logical_account`);
    await q.query(`ALTER TABLE trading.trading_sessions DROP COLUMN IF EXISTS logical_account_key`);
  }
}
