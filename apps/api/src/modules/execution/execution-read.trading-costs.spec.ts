import { Repository } from 'typeorm';
import { ExecutionReadService } from './execution-read.service';
import { Trade } from './entities/trade.entity';

describe('ExecutionReadService trading-cost accounting', () => {
  const USER_ID = '11111111-1111-4111-8111-111111111111';

  it('separates gross realised P&L from commission/swap and reports true net after explicit costs', async () => {
    const pageQuery = {
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 2]),
    };
    const summaryQuery = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([
        {
          accountCurrency: 'USD',
          totalTrades: '2',
          pnlTradeCount: '2',
          wins: '1',
          losses: '1',
          flats: '0',
          grossProfit: '500.25',
          grossLoss: '200.10',
          grossRealisedPnl: '300.15',
          totalCommission: '22.50',
          totalSwap: '-3.25',
          netRealisedPnl: '274.40',
          totalExplicitCosts: '25.75',
          averageWin: '500.25',
          averageLoss: '200.10',
          expectancyPerTrade: '137.20',
          largestWin: '500.25',
          largestLoss: '-200.10',
          averageHoldMinutes: '42.5',
        },
      ]),
    };
    const reasonQuery = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      addGroupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([
        {
          accountCurrency: 'USD',
          closeReason: 'TAKE_PROFIT_HIT',
          totalTrades: '2',
          pnlTradeCount: '2',
          wins: '1',
          losses: '1',
          flats: '0',
          grossRealisedPnl: '300.15',
          netRealisedPnl: '274.40',
          totalExplicitCosts: '25.75',
        },
      ]),
    };
    const baseQuery = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      clone: jest
        .fn()
        .mockReturnValueOnce(pageQuery)
        .mockReturnValueOnce(summaryQuery)
        .mockReturnValueOnce(reasonQuery),
    };
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(baseQuery),
    } as unknown as Repository<Trade>;
    const service = new ExecutionReadService(repo);

    const report = await service.listClosedTradeReport(USER_ID, { includeReasonBreakdown: true });
    const summary = report.summary as typeof report.summary & {
      grossRealisedPnl?: string | null;
      totalExplicitCosts?: string | null;
    };

    expect(summaryQuery.addSelect).toHaveBeenCalledWith(
      expect.stringContaining('SUM("trade"."realised_pnl")'),
      'grossRealisedPnl',
    );
    expect(summaryQuery.addSelect).toHaveBeenCalledWith(
      expect.stringMatching(/SUM\(ABS\("trade"\."commission"\)\)/),
      'totalCommission',
    );
    expect(summaryQuery.addSelect).toHaveBeenCalledWith(
      expect.stringMatching(
        /SUM\("trade"\."realised_pnl"\).*SUM\(ABS\("trade"\."commission"\)\).*SUM\("trade"\."swap"\)/,
      ),
      'netRealisedPnl',
    );
    expect(summaryQuery.addSelect).toHaveBeenCalledWith(
      expect.stringMatching(/SUM\(ABS\("trade"\."commission"\)\).*SUM\("trade"\."swap"\)/),
      'totalExplicitCosts',
    );

    // Every economic metric and its denominator must use the same cohort.
    // Otherwise a NULL commission or swap is silently treated as zero.
    for (const [expression, alias] of summaryQuery.addSelect.mock.calls) {
      if (alias === 'totalTrades') continue;
      for (const field of [
        'realised_pnl',
        'commission',
        'swap',
        'exit_price',
        'account_currency',
      ]) {
        expect(expression).toContain(`"trade"."${field}" IS NOT NULL`);
      }
    }
    expect(summaryQuery.addSelect).toHaveBeenCalledWith(
      expect.stringContaining('COUNT(*) FILTER (WHERE'),
      'pnlTradeCount',
    );

    expect(summary.grossProfit).toBe('500.25');
    expect(summary.grossLoss).toBe('200.10');
    expect(summary.grossRealisedPnl).toBe('300.15');
    expect(summary.totalCommission).toBe('22.50');
    expect(summary.totalSwap).toBe('-3.25');
    expect(summary.totalExplicitCosts).toBe('25.75');
    expect(summary.netRealisedPnl).toBe('274.40');
    expect(summary.expectancyPerTrade).toBe('137.20');
    expect(summary.reasonBreakdown).toEqual([
      expect.objectContaining({
        accountCurrency: 'USD',
        closeReason: 'TAKE_PROFIT_HIT',
        netRealisedPnl: '274.40',
        totalExplicitCosts: '25.75',
      }),
    ]);
  });

  it.each(['WIN', 'LOSS', 'FLAT', 'ALL'])(
    'applies the complete-settlement predicate consistently for %s',
    async (outcome) => {
      const pageQuery = {
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      };
      const summaryQuery = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      };
      const baseQuery = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        clone: jest.fn().mockReturnValueOnce(pageQuery).mockReturnValueOnce(summaryQuery),
      };
      const repo = {
        createQueryBuilder: jest.fn().mockReturnValue(baseQuery),
      } as unknown as Repository<Trade>;
      await new ExecutionReadService(repo).listClosedTradeReport(USER_ID, { outcome });
      const predicate = summaryQuery.addSelect.mock.calls.find(
        ([, alias]) => alias === 'pnlTradeCount',
      )?.[0];
      expect(predicate).toEqual(expect.stringContaining('COUNT(*) FILTER (WHERE '));
      const complete = predicate.slice('COUNT(*) FILTER (WHERE '.length, -1);
      if (outcome === 'ALL') {
        expect(baseQuery.andWhere).not.toHaveBeenCalledWith(complete);
      } else {
        expect(baseQuery.andWhere).toHaveBeenCalledWith(complete);
      }
    },
  );

  it('reports unknown financial totals if every closed record is incomplete', async () => {
    const pageQuery = {
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 2]),
    };
    const summaryQuery = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([
        {
          accountCurrency: 'USD',
          totalTrades: '2',
          pnlTradeCount: '0',
          wins: '0',
          losses: '0',
          flats: '0',
          grossProfit: '0',
          grossLoss: '0',
          grossRealisedPnl: '0',
          netRealisedPnl: '0',
          totalCommission: '0',
          totalSwap: '0',
          totalExplicitCosts: '0',
        },
      ]),
    };
    const baseQuery = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      clone: jest.fn().mockReturnValueOnce(pageQuery).mockReturnValueOnce(summaryQuery),
    };
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(baseQuery),
    } as unknown as Repository<Trade>;

    const { summary } = await new ExecutionReadService(repo).listClosedTradeReport(USER_ID);
    expect(summary).toMatchObject({
      totalTrades: 2,
      pnlTradeCount: 0,
      unresolvedPnlCount: 2,
      accountCurrency: 'USD',
      grossRealisedPnl: null,
      netRealisedPnl: null,
      totalCommission: null,
      totalSwap: null,
      totalExplicitCosts: null,
      winRate: null,
    });
  });
});
