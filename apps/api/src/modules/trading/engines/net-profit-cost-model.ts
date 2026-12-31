/**
 * Net-profit cost model (§6.3) — shared by every profit-harvesting decision
 * (RSE harvest, ESE harvest, APG policies, recovery harvesting).
 *
 * ALL arithmetic is ExactDecimal (Rule 12) — binary floats never touch
 * money comparisons. Spread cost is embedded in the EXECUTABLE price
 * (bid for BUY exits, ask for SELL exits) and therefore counted exactly
 * once; commissions, slippage and financing are added as explicit
 * estimates. The model also produces the reconciliation record used to
 * compare PROJECTED net profit against REALIZED net profit after the
 * broker confirms execution (§6.3 "Reconcile projected vs actual").
 */
import { ExactDecimal } from '../../../common/utils/exact-decimal';

export type TradeDirectionLiteral = 'BUY' | 'SELL';

export interface NetProfitCostInput {
  direction: TradeDirectionLiteral;
  /** Actual entry fill price (decimal string). */
  entryPrice: string;
  /** Position size in units (lots × contract size, decimal string). */
  units: string;
  /** Live executable quotes (decimal strings). */
  currentBid: string;
  currentAsk: string;
  /** Commission already charged at open, account currency (decimal string). */
  commissionOpen: string;
  /** Estimated commission at close, account currency (decimal string). */
  commissionCloseEstimate: string;
  /** Estimated close slippage, account currency (decimal string). */
  slippageEstimate: string;
  /** Estimated financing/swap for the holding period, account currency (decimal string). */
  financingEstimate: string;
  /** Quote→account currency conversion rate (decimal string, default 1). */
  accountConversionRate?: string;
}

export interface NetProfitBasis {
  /** Executable exit price used (bid for BUY, ask for SELL). */
  executableExitPrice: string;
  /** Gross price P&L in quote currency × conversion, before costs. */
  grossPnl: string;
  /** Total explicit costs (commissions open+close, slippage, financing). */
  totalCosts: string;
  /** Net projected P&L, account currency. Conservative: slippage always subtracted. */
  netPnl: string;
  /** true when netPnl >= 0 — the executable-price/conservative-cost test. */
  netProfitable: boolean;
  components: {
    commissionOpen: string;
    commissionCloseEstimate: string;
    slippageEstimate: string;
    financingEstimate: string;
    accountConversionRate: string;
  };
}

const ZERO = '0';

/**
 * Project the net account-currency P&L of closing NOW at the executable
 * price. Slippage is ALWAYS subtracted (conservative for a harvest gate:
 * an estimate must never inflate the projected net).
 */
export function projectNetProfit(input: NetProfitCostInput): NetProfitBasis {
  const entry = ExactDecimal.parse(input.entryPrice);
  const units = ExactDecimal.parse(input.units);
  const bid = ExactDecimal.parse(input.currentBid);
  const ask = ExactDecimal.parse(input.currentAsk);
  const conv = ExactDecimal.parse(input.accountConversionRate ?? '1');
  const commissionOpen = ExactDecimal.parse(input.commissionOpen ?? ZERO);
  const commissionClose = ExactDecimal.parse(input.commissionCloseEstimate ?? ZERO);
  const slippage = ExactDecimal.parse(input.slippageEstimate ?? ZERO);
  const financing = ExactDecimal.parse(input.financingEstimate ?? ZERO);

  const executableExit = input.direction === 'BUY' ? bid : ask;
  // BUY closes at bid (sell to exit); SELL closes at ask (buy to exit).
  const priceDelta =
    input.direction === 'BUY' ? executableExit.sub(entry) : entry.sub(executableExit);
  const gross = priceDelta.mul(units).mul(conv);
  const costs = commissionOpen.add(commissionClose).add(slippage).add(financing);
  const net = gross.sub(costs);

  const basis: NetProfitBasis = {
    executableExitPrice: executableExit.toString(),
    grossPnl: gross.toString(),
    totalCosts: costs.toString(),
    netPnl: net.toString(),
    netProfitable: net.gte(ExactDecimal.parse(ZERO)),
    components: {
      commissionOpen: commissionOpen.toString(),
      commissionCloseEstimate: commissionClose.toString(),
      slippageEstimate: slippage.toString(),
      financingEstimate: financing.toString(),
      accountConversionRate: conv.toString(),
    },
  };
  return basis;
}

/**
 * §6.3 reconciliation: compare the pre-close projection with the realized
 * net the broker reported (realized = fill-based gross − actual
 * commissions − actual swap). Returns signed variance and a flag for
 * materially adverse variance (projection overstated by more than the
 * slippage estimate — i.e. costs worse than modeled).
 */
export function reconcileProjectedVsRealized(
  projectedNetPnl: string,
  realizedNetPnl: string,
  slippageEstimate: string,
): {
  variance: string;
  projectionOverstated: boolean;
  overstatedBeyondSlippageEstimate: boolean;
} {
  const projected = ExactDecimal.parse(projectedNetPnl);
  const realized = ExactDecimal.parse(realizedNetPnl);
  const variance = projected.sub(realized);
  const slippage = ExactDecimal.parse(slippageEstimate);
  return {
    variance: variance.toString(),
    projectionOverstated: variance.gt(ExactDecimal.parse(ZERO)),
    overstatedBeyondSlippageEstimate: variance.gt(slippage),
  };
}
