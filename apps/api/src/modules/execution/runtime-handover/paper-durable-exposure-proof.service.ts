import { ExactDecimal } from '../../../common/utils/exact-decimal';
import type { BrokerBoundExposureProof } from './native-exposure-proof';

interface PaperProofDb {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function requireProof(value: unknown): asserts value {
  if (!value) throw new Error('PAPER_DURABLE_EXPOSURE_PROOF_INVALID');
}
function decimal(value: unknown, positive: boolean): boolean {
  if (typeof value !== 'string' || value.length > 100) return false;
  try {
    const n = ExactDecimal.parse(value);
    return positive ? n.gt(ExactDecimal.parse('0')) : n.gte(ExactDecimal.parse('0'));
  } catch {
    return false;
  }
}

/** PAPER's actual exposure authority is the committed simulator snapshot,
 * not an external provider and not mutable adapter "reads". Compare exact
 * JSONB state (including counters, balance, order history and dedupe results)
 * on independent DB sessions, under identity-bound read-only queries. No
 * position mutation, auto settlement, or initialization of missing state.
 * This seam does NOT grant PAPER bootstrap/transfer/entry authority: the
 * supervisor still needs DB-side matching locked proof and order semantics. */
export class PaperDurableExposureProofService {
  constructor(private readonly db: PaperProofDb) {}
  async read(connectionId: string, userId: string): Promise<BrokerBoundExposureProof> {
    requireProof(UUID.test(connectionId) && UUID.test(userId));
    const rows = await this.db.query(
      `SELECT s.state_version,s.state,b.credential_generation,clock_timestamp() AS observed_at,
        encode(sha256(convert_to(jsonb_build_object('kind','PAPER_DURABLE_STATE_V1','connectionId',b.id::text,'providerAccountId',b.account_id,'state',s.state)::text,'UTF8')),'hex') AS digest
       FROM broker.broker_connections b JOIN broker.paper_broker_states s ON s.connection_id=b.id
       WHERE b.id=$1 AND b.user_id=$2 AND b.deleted_at IS NULL AND b.broker_id='paper-broker'
         AND b.account_id='paper-account-001' AND b.account_type::text='DEMO'`,
      [connectionId, userId],
    );
    requireProof(Array.isArray(rows));
    if (rows.length === 0) {
      const initial = await this.db.query(
        `SELECT b.credential_generation,clock_timestamp() AS observed_at,
          encode(sha256(convert_to(jsonb_build_object('kind','PAPER_NEW_UNINITIALIZED_V1','connectionId',b.id::text,'providerAccountId',b.account_id,'userId',b.user_id::text)::text,'UTF8')),'hex') AS digest
          FROM broker.broker_connections b WHERE b.id=$1 AND b.user_id=$2 AND b.deleted_at IS NULL AND b.broker_id='paper-broker'
            AND b.account_id='paper-account-001' AND b.account_type::text='DEMO' AND b.status::text='DISCONNECTED'
            AND trading.is_uninitialized_new_paper_account(b.id)`,
        [connectionId, userId],
      );
      requireProof(
        Array.isArray(initial) &&
          initial.length === 1 &&
          Number.isSafeInteger(initial[0].credential_generation) &&
          initial[0].credential_generation >= 0 &&
          typeof initial[0].digest === 'string' &&
          /^[a-f0-9]{64}$/.test(initial[0].digest) &&
          initial[0].observed_at instanceof Date &&
          Number.isFinite(initial[0].observed_at.getTime()),
      );
      return {
        digest: initial[0].digest,
        credentialGeneration: initial[0].credential_generation,
        positionCount: 0,
        observedAt: initial[0].observed_at,
      };
    }
    requireProof(rows.length === 1);
    const row = rows[0],
      state = row?.state;
    requireProof(
      row.state_version === 1 &&
        Number.isSafeInteger(row.credential_generation) &&
        row.credential_generation >= 0 &&
        state &&
        state.version === 1 &&
        Number.isSafeInteger(state.orderCounter) &&
        state.orderCounter >= 0 &&
        Number.isSafeInteger(state.marketTickCounter) &&
        state.marketTickCounter >= 0 &&
        typeof state.balance === 'string' &&
        /^[+-]?[0-9]+(?:\.[0-9]+)?$/.test(state.balance) &&
        [
          state.positions,
          state.working,
          state.closedTrades,
          state.orderStates,
          state.resultsByDedupeKey,
        ].every(Array.isArray) &&
        state.working.length === 0 &&
        typeof row.digest === 'string' &&
        /^[a-f0-9]{64}$/.test(row.digest) &&
        row.observed_at instanceof Date &&
        Number.isFinite(row.observed_at.getTime()),
    );
    const ids = new Set<string>();
    for (const p of state.positions) {
      requireProof(
        p &&
          typeof p.positionId === 'string' &&
          p.positionId.length > 0 &&
          !ids.has(p.positionId) &&
          typeof p.instrument === 'string' &&
          p.instrument.length > 0 &&
          (p.direction === 'BUY' || p.direction === 'SELL') &&
          typeof p.units === 'string' &&
          /^[1-9][0-9]*$/.test(p.units) &&
          decimal(p.lotSize, true) &&
          decimal(p.entryPrice, true) &&
          decimal(p.stopLoss, true) &&
          decimal(p.takeProfit, false) &&
          typeof p.openedAt === 'string' &&
          Number.isFinite(Date.parse(p.openedAt)) &&
          Date.parse(p.openedAt) <= row.observed_at.getTime(),
      );
      ids.add(p.positionId);
    }
    return {
      digest: row.digest,
      credentialGeneration: row.credential_generation,
      positionCount: state.positions.length,
      observedAt: new Date(row.observed_at),
    };
  }
}
