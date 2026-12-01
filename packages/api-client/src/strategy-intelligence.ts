import type {
  StrategyIntelligenceSnapshot,
  StrategyIntelligenceView,
} from '@irexpro/types/strategy-intelligence';
import type { ApiClient } from './index';

export interface StrategyIntelligenceApi {
  getSnapshot(options?: {
    brokerConnectionId?: string;
    instruments?: string[];
  }): Promise<StrategyIntelligenceSnapshot>;
}

/**
 * Read-only Strategy Intelligence client (directive 2026-12-02). The
 * evaluators and the arbitration engine have no execution authority; no
 * order, sizing or broker-mutation method is exposed from this subpath.
 */
export function createStrategyIntelligenceApi(
  client: Pick<ApiClient, 'request'>,
): StrategyIntelligenceApi {
  return {
    getSnapshot: (options) => {
      const params = new URLSearchParams();
      if (options?.brokerConnectionId) {
        params.set('brokerConnectionId', options.brokerConnectionId);
      }
      if (options?.instruments?.length) {
        params.set('instruments', options.instruments.join(','));
      }
      const query = params.toString();
      return client.request<StrategyIntelligenceSnapshot>(
        `/ai/strategy-intelligence${query ? `?${query}` : ''}`,
      );
    },
  };
}
