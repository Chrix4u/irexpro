import {
  SharedControlPlaneBootstrap,
  computeProviderCatalogFingerprint,
} from './shared-control-plane.bootstrap';
import { SharedControlRevisionService } from './shared-control-revision.service';
import { EligibilityService } from '../users/eligibility.service';
import type { OrderRuntimeOperationService } from '../execution/runtime-handover/order-runtime-operation.service';

const policy = { fingerprint: 'a'.repeat(64), version: 'fixture' };
function fixture(managed: boolean) {
  const query = jest.fn();
  const store = Object.create(
    SharedControlRevisionService.prototype,
  ) as SharedControlRevisionService;
  Object.defineProperty(store, 'policyStateRepo', { value: { query } });
  const syncPolicy = jest.spyOn(store, 'syncTradingPolicy').mockResolvedValue(1);
  const syncCatalog = jest.spyOn(store, 'syncProviderVerificationCatalog').mockResolvedValue(1);
  const seedControl = jest
    .spyOn(store, 'ensureExecutionControlRevisionInitialized')
    .mockResolvedValue(1);
  const eligibility = { getActivePolicyFingerprint: () => policy } as unknown as EligibilityService;
  const bootstrap = new SharedControlPlaneBootstrap(
    store,
    eligibility,
    managed ? ({} as OrderRuntimeOperationService) : undefined,
  );
  return { bootstrap, query, syncPolicy, syncCatalog, seedControl };
}
const matching = () => ({
  policy_fingerprint: policy.fingerprint,
  catalog_fingerprint: computeProviderCatalogFingerprint(),
  policy_revision: 10,
  catalog_revision: 12,
  control_revision: 5,
});
describe('shared control plane bootstrap during rolling handover', () => {
  it('managed boot verifies same fingerprints and initialized revisions in a single read, never seeds or advances', async () => {
    const f = fixture(true);
    f.query.mockResolvedValue([matching()]);
    await f.bootstrap.onModuleInit();
    expect(f.query).toHaveBeenCalledTimes(1);
    expect(f.query.mock.calls[0][0]).toContain('SELECT');
    expect(f.syncPolicy).not.toHaveBeenCalled();
    expect(f.syncCatalog).not.toHaveBeenCalled();
    expect(f.seedControl).not.toHaveBeenCalled();
  });
  it.each([
    { rows: [] },
    { rows: [{ ...matching(), catalog_fingerprint: 'b'.repeat(64) }] },
    { rows: [{ ...matching(), control_revision: 0 }] },
  ])(
    'refuses missing, mismatched or invalid revision without shared writes (%j)',
    async ({ rows }) => {
      const f = fixture(true);
      f.query.mockResolvedValue(rows);
      await expect(f.bootstrap.onModuleInit()).rejects.toThrow();
      expect(f.syncPolicy).not.toHaveBeenCalled();
      expect(f.syncCatalog).not.toHaveBeenCalled();
      expect(f.seedControl).not.toHaveBeenCalled();
    },
  );
  it('missing database access never falls back to legacy revision sync', async () => {
    const f = fixture(true);
    f.query.mockRejectedValue(new Error('fixture outage'));
    await expect(f.bootstrap.onModuleInit()).rejects.toThrow();
    expect(f.syncPolicy).not.toHaveBeenCalled();
  });
  it('keeps the legacy single-worker bootstrap exactly unchanged', async () => {
    const f = fixture(false);
    await f.bootstrap.onModuleInit();
    expect(f.syncPolicy).toHaveBeenCalledWith(policy.fingerprint, expect.any(String));
    expect(f.syncCatalog).toHaveBeenCalledWith(
      computeProviderCatalogFingerprint(),
      expect.any(String),
    );
    expect(f.seedControl).toHaveBeenCalledTimes(1);
    expect(f.query).not.toHaveBeenCalled();
  });
});
