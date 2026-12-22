const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { registerHooks } = require('node:module');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/(?:exact-decimal|live-reset-budget|account-allocation-lock)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { PGlite } = require('@electric-sql/pglite');
const { CreateReviewedLiveResetLedger1796280001000: Migration } =
  require('../../apps/api/src/database/migrations/1796280001000-CreateReviewedLiveResetLedger.ts');

const owner = '11111111-1111-4111-8111-111111111111';
const reviewer = '22222222-2222-4222-8222-222222222222';
const connection = '33333333-3333-4333-8333-333333333333';
const revision = 'a'.repeat(40);
const policy = 'b'.repeat(64);
let db;
const runner = () => ({query: sql => db.exec(sql)});

before(async () => {
  db = new PGlite();
  await db.exec('CREATE SCHEMA trading;');
  await new Migration().up(runner());
});
after(async () => { if (db) await db.close(); });

async function approve(account, options = {}) {
  const { rows } = await db.query(`
    INSERT INTO trading.reviewed_live_reset_approvals (
      owner_user_id, reviewer_user_id, logical_account_key, risk_period_date,
      period_start, period_end, expires_at, release_sha, policy_fingerprint,
      approved_whole_day_limit_usd
    ) VALUES ($1,$2,$3,current_date,date_trunc('day', now()),date_trunc('day', now()) + interval '1 day',
      date_trunc('day', now()) + interval '1 day',$4,$5,$6) RETURNING id`,
    [owner, options.reviewer ?? reviewer, account, revision, policy,
      Object.hasOwn(options, 'cap') ? options.cap : '100']);
  return rows[0].id;
}
async function receipt(id, request, overridePolicy = policy, broker = connection, resetAt = null) {
  return db.query(`
    INSERT INTO trading.reviewed_live_reset_receipts
      (approval_id, broker_connection_id, request_id, release_sha, policy_fingerprint, reset_at)
    VALUES ($1,$2,$3,$4,$5,COALESCE($6::timestamptz, now())) RETURNING reset_at`,
    [id, broker, request, revision, overridePolicy, resetAt]);
}
test('approval is separate, and an explicit whole-day cap is mandatory', async () => {
  await assert.rejects(approve('self', { reviewer: owner }), /check constraint/);
  await assert.rejects(approve('no-cap', { cap: null }), /not-null/);
  await assert.rejects(approve('zero-cap', { cap: '0' }), /check constraint/);
  await assert.rejects(approve('nonfinite-cap', { cap: 'NaN' }), /check constraint/);
});
test('a current approved account-period can record exactly one reset across connection aliases', async () => {
  const id = await approve('one-reset');
  await assert.rejects(approve('one-reset'), /unique constraint/);
  await assert.rejects(receipt(id, 'bad-policy', 'c'.repeat(64)), /current independently reviewed/);
  const {rows} = await receipt(id, 'first', policy, connection, '2000-01-01T00:00:00Z');
  assert.equal(rows.length, 1);
  assert.ok(Date.parse(rows[0].reset_at) > Date.parse('2020-01-01T00:00:00Z'));
  await assert.rejects(receipt(id, 'second', policy, '44444444-4444-4444-8444-444444444444'), /unique constraint/);
});
test('revocation fails closed and history is append-only, including truncate', async () => {
  const id = await approve('revoked');
  await assert.rejects(db.query('INSERT INTO trading.reviewed_live_reset_revocations (approval_id, actor_user_id) VALUES ($1,$2)', [id, connection]), /outside the approved scope/);
  await db.query('INSERT INTO trading.reviewed_live_reset_revocations (approval_id, actor_user_id) VALUES ($1,$2)', [id, reviewer]);
  await assert.rejects(receipt(id, 'refused'), /current independently reviewed/);
  await assert.rejects(db.query('UPDATE trading.reviewed_live_reset_approvals SET approved_whole_day_limit_usd=999 WHERE id=$1', [id]), /append-only/);
  await assert.rejects(db.query('DELETE FROM trading.reviewed_live_reset_revocations WHERE approval_id=$1', [id]), /append-only/);
  await assert.rejects(db.exec('TRUNCATE trading.reviewed_live_reset_receipts'), /append-only/);
  await assert.rejects(new Migration().down(runner()), /must be retained/);
});

test('a receipt cannot be created for another risk period', async () => {
  const { rows } = await db.query(`
    INSERT INTO trading.reviewed_live_reset_approvals (
      owner_user_id, reviewer_user_id, logical_account_key, risk_period_date,
      period_start, period_end, expires_at, release_sha, policy_fingerprint,
      approved_whole_day_limit_usd
    ) VALUES ($1,$2,'yesterday',current_date-1,date_trunc('day', now()) - interval '1 day',
      date_trunc('day', now()),date_trunc('day', now()),$3,$4,100) RETURNING id`,
    [owner, reviewer, revision, policy]);
  await assert.rejects(receipt(rows[0].id, 'stale'), /current independently reviewed/);
});

test('status reads only the authenticated account and never grants trading authority', async () => {
  const { readReviewedLiveResetLedgerStatus: status } =
    require('../../apps/api/src/modules/trading/reviewed-live-reset-ledger-status.ts');
  const day = (await db.query('SELECT current_date::text AS day')).rows[0].day;
  const query = async (sql, params) => (await db.query(sql, params)).rows;
  const scope = { ownerUserId: owner, logicalAccountKey: 'status-account', currency: 'USD', day };
  assert.equal(await status(query, scope), 'NO_RECORD');
  const id = await approve('status-account');
  assert.equal(await status(query, scope), 'REVIEW_RECORDED');
  assert.equal(await status(query, {...scope, ownerUserId: reviewer}), 'NO_RECORD');
  assert.equal(await status(query, {...scope, day: '2000-01-01'}), 'NO_RECORD');
  assert.equal(await status(query, {...scope, currency: 'EUR'}), 'UNVERIFIED');
  await receipt(id, 'status-reset');
  assert.equal(await status(query, scope), 'RECEIPT_RECORDED');
  await db.query('INSERT INTO trading.reviewed_live_reset_revocations (approval_id, actor_user_id) VALUES ($1,$2)', [id, reviewer]);
  assert.equal(await status(query, scope), 'REVOKED');
  assert.equal(await status(async () => { throw new Error('no database'); }, scope), 'UNVERIFIED');
});

test('the transactional write and budget check agree without granting a session or a trade', async () => {
  const { recordReviewedLiveReset, checkReviewedLiveReset } =
    require('../../apps/api/src/modules/execution/services/reviewed-live-reset-transaction.ts');
  const date = (await db.query('SELECT current_date::text AS day')).rows[0].day;
  const scope = {
    ownerUserId: owner, logicalAccountKey: 'wire-test', currency: 'USD', day: date,
    brokerConnectionId: connection, releaseSha: revision, policyFingerprint: policy,
  };
  const tx = fn => db.transaction(t => fn(async (sql, params) => (await t.query(sql, params)).rows));
  const approvalId = await approve('wire-test');
  const goodEvidence = async () => 'ACTIVE_AND_CLEAR';
  const loss = async () => ({
    fullDayGrossLoss: '60', postResetGrossLoss: '0', projectedCostInclusiveRisk: '3',
    postResetLossLimit: '10',
  });
  assert.equal(await tx(query => checkReviewedLiveReset(query, scope, loss)), 'NO_VALID_RESET');
  assert.deepEqual(await tx(query => recordReviewedLiveReset(query, scope, 'one', async () => 'UNVERIFIED')),
    { status: 'RESET_REFUSED' });
  const recorded = await tx(query => recordReviewedLiveReset(query, scope, 'one', goodEvidence));
  assert.equal(recorded.status, 'RESET_RECORDED');
  assert.deepEqual(await tx(query => recordReviewedLiveReset(query, scope, 'one', goodEvidence)), recorded);
  assert.deepEqual(await tx(query => recordReviewedLiveReset(query, scope, 'two', goodEvidence)),
    { status: 'RESET_REFUSED' });
  assert.equal(await tx(query => checkReviewedLiveReset(query, scope, loss)), 'WITHIN_BOTH_LIMITS');
  assert.equal(await tx(query => checkReviewedLiveReset(query, scope, async () => ({
    ...(await loss()), fullDayGrossLoss: '97',
  }))), 'FULL_DAY_STOP');
  assert.equal(await tx(query => checkReviewedLiveReset(query, {...scope, policyFingerprint:'c'.repeat(64)}, loss)),
    'NO_VALID_RESET');
  assert.equal(await tx(query => checkReviewedLiveReset(query, {...scope, brokerConnectionId: reviewer}, loss)),
    'NO_VALID_RESET');
  await db.query('INSERT INTO trading.reviewed_live_reset_revocations (approval_id, actor_user_id) VALUES ($1,$2)', [approvalId, reviewer]);
  assert.equal(await tx(query => checkReviewedLiveReset(query, scope, async () => {
    assert.fail('must not consult loss-window data after revocation');
  })), 'NO_VALID_RESET');
});
