import type {
  PrivateTradingClient,
  PublicMarketClient,
} from '../../core/clients';
import type {
  AdapterConfig,
  ExchangeAdapterFactory,
  ExchangeCredentials,
} from '../../core/registry';
import { okxCapabilities } from './capabilities';
import { createOkxPrivateClient } from './private-client';
import { OkxPublicMarketClient } from './rest';

/**
 * OKX adapter (one of the main option exchanges; native implementation, not
 * CCXT).
 * Implemented: public REST (rest.ts + map.ts), private REST credential
 * validation (rest-private.ts).
 * TODO: ws-public.ts / ws-private.ts / private trading
 */
export const okxAdapter: ExchangeAdapterFactory = {
  id: 'okx',
  capabilities: okxCapabilities,

  createPublicClient(config?: AdapterConfig): PublicMarketClient {
    return new OkxPublicMarketClient(config);
  },

  createPrivateClient(
    credentials: ExchangeCredentials,
    config?: AdapterConfig,
  ): PrivateTradingClient {
    if (credentials.exchange !== 'okx') {
      throw new Error(
        `okx adapter received credentials for ${credentials.exchange}`,
      );
    }
    return createOkxPrivateClient(credentials, config);
  },
};
