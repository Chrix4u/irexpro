import type { QueryRunner } from 'typeorm';
import { ORDER_STATUSES } from '../../modules/execution/orders/order.enums';
import { RestoreOrderStatusConstraint1796270005000 } from './1796270005000-RestoreOrderStatusConstraint';

describe('order status schema integrity repair', () => {
  it('replaces the status check atomically with the exact domain vocabulary', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new RestoreOrderStatusConstraint1796270005000().up({ query } as unknown as QueryRunner);
    expect(query).toHaveBeenCalledTimes(1);
    const statement = query.mock.calls[0][0] as string;
    expect(statement).toContain('DROP CONSTRAINT chk_orders_status,');
    const values = Array.from(statement.matchAll(/'([A-Z_]+)'/g), (match) => match[1]);
    expect(values.sort()).toEqual([...ORDER_STATUSES].sort());
    expect(statement).not.toMatch(/DISABLE TRIGGER|UPDATE |DELETE |INSERT |DROP TABLE/i);
    expect(statement).not.toContain('chk_orders_disposition_no_fill');
  });

  it('refuses rollback to the broken schema without modifying anything', async () => {
    const query = jest.fn();
    await expect(
      new RestoreOrderStatusConstraint1796270005000().down({ query } as unknown as QueryRunner),
    ).rejects.toThrow(/forward-only/);
    expect(query).not.toHaveBeenCalled();
  });
});
