import { ApgStatusController } from './apg-status.controller';
import { ApgDecisionEvidenceService, ApgModelRegistryService } from './decision-evidence.service';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';
import type { Repository } from 'typeorm';
import type { ApgDecisionEvidenceEntity } from './decision-evidence.entity';

describe('APG status owner scope', () => {
  it('counts only the authenticated owner and selected connection', async () => {
    const count = jest.fn().mockResolvedValue(3);
    const evidence = new ApgDecisionEvidenceService({
      count,
    } as unknown as Repository<ApgDecisionEvidenceEntity>);
    const registry = {
      listActive: jest.fn().mockResolvedValue([]),
    } as unknown as ApgModelRegistryService;
    const controller = new ApgStatusController(evidence, registry);
    const principal = { userId: 'owner-1' } as AuthenticatedPrincipal;
    await controller.status(principal, 'conn-1');
    expect(count).toHaveBeenCalledTimes(2);
    for (const mode of ['SHADOW', 'DEMO_ACTIVE']) {
      expect(count).toHaveBeenCalledWith({
        where: {
          operatingMode: mode,
          userId: 'owner-1',
          accountKey: expect.objectContaining({ value: 'owner-1:conn-1:%' }),
        },
      });
    }
    count.mockClear();
    await controller.status({ userId: 'owner-2' } as AuthenticatedPrincipal);
    expect(count).toHaveBeenCalledWith({ where: { operatingMode: 'SHADOW', userId: 'owner-2' } });
    await expect(evidence.countByMode('SHADOW', '')).resolves.toBe(0);
  });
});
