import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AccountRuntimeWorkerDirectory } from './account-runtime-worker-directory';
import { BrokerService } from '../../broker/broker.service';
import type { BrokerBoundExposureProof } from './native-exposure-proof';

type Claim = {
  connection_id: string;
  account_user_id: string;
  kind: 'PAPER' | 'CTRADER';
  credential_gen: number;
  initial_connect_request?: string | null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Only the explicit global job runs this. The database marks rows on their
 * original insertion after managed activation; never discover or adopt an
 * arbitrary legacy connection. Read evidence is independently authenticated;
 * nonflat, unsupported, concurrent or unavailable accounts remain held. */
@Injectable()
export class ManagedNewAccountAdmissionService {
  private readonly logger = new Logger(ManagedNewAccountAdmissionService.name);
  constructor(
    private readonly db: DataSource,
    private readonly directory: AccountRuntimeWorkerDirectory,
    private readonly broker: BrokerService,
  ) {}
  async run(
    globalGeneration: number,
  ): Promise<{ claimed: number; admitted: number; held: number }> {
    if (!Number.isSafeInteger(globalGeneration) || globalGeneration < 1)
      throw Error('New account generation refused');
    const { instanceId, sourceSha } = this.directory.identity;
    const rows = (await this.db.query(
      'SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)',
      [instanceId, sourceSha, globalGeneration],
    )) as Claim[];
    if (
      !Array.isArray(rows) ||
      rows.length > 4 ||
      rows.some(
        (r) =>
          !UUID.test(r.connection_id) ||
          !UUID.test(r.account_user_id) ||
          !['PAPER', 'CTRADER'].includes(r.kind) ||
          !Number.isSafeInteger(r.credential_gen) ||
          r.credential_gen < 0 ||
          (r.initial_connect_request != null &&
            (r.kind !== 'CTRADER' || !UUID.test(r.initial_connect_request))),
      )
    )
      throw Error('New account claim unavailable');
    let admitted = 0;
    for (const row of rows) {
      try {
        let proof: BrokerBoundExposureProof | undefined;
        if (row.initial_connect_request) {
          let outcome: 'CONNECTED' | 'UNKNOWN' = 'UNKNOWN';
          try {
            const connected = await this.broker.connectInitialManagedBroker(
              row.connection_id,
              row.account_user_id,
              row.initial_connect_request,
              globalGeneration,
            );
            if (
              connected.id === row.connection_id &&
              connected.userId === row.account_user_id &&
              connected.status === 'CONNECTED'
            )
              outcome = 'CONNECTED';
          } catch {
            this.logger.debug('Initial native connect outcome not confirmed');
          }
          const completed = await this.db.query(
            'SELECT trading.finish_managed_new_account_connect($1,$2,$3,$4,$5,$6,$7) AS result',
            [
              row.connection_id,
              row.account_user_id,
              instanceId,
              sourceSha,
              globalGeneration,
              row.initial_connect_request,
              outcome,
            ],
          );
          if (
            !Array.isArray(completed) ||
            completed.length !== 1 ||
            completed[0]?.result !== true ||
            outcome !== 'CONNECTED'
          )
            continue;
          // The stored token can rotate during the authorized handshake. Obtain
          // fresh proof and use its independently verified current generation.
        }
        if (row.kind === 'CTRADER') {
          proof = await this.broker.readRuntimeHandoverProof(
            row.connection_id,
            row.account_user_id,
          );
          const age = Date.now() - proof?.observedAt?.getTime();
          if (
            !proof ||
            proof.positionCount !== 0 ||
            (!row.initial_connect_request && proof.credentialGeneration !== row.credential_gen) ||
            !Number.isFinite(age) ||
            age < 0 ||
            age > 15000 ||
            !/^[a-f0-9]{64}$/.test(proof.digest)
          )
            continue;
        }
        const result = await this.db.query(
          'SELECT trading.admit_managed_new_account($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result',
          [
            row.connection_id,
            row.account_user_id,
            instanceId,
            sourceSha,
            globalGeneration,
            proof?.credentialGeneration ?? row.credential_gen,
            proof?.digest ?? null,
            proof?.observedAt ?? null,
            0,
          ],
        );
        if (Array.isArray(result) && result.length === 1 && result[0]?.result === true) admitted++;
      } catch {
        // Never leak account identity, provider response or credentials in logs.
        // DB claim has bounded retry; no implicit ownership on uncertain result.
        this.logger.debug('Managed new account proof deferred');
      }
    }
    return { claimed: rows.length, admitted, held: rows.length - admitted };
  }
}
