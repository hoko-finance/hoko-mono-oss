import type { PrivateTradingClient } from '../../core/clients';
import type { AdapterConfig, ExchangeCredentials } from '../../core/registry';
import { OkxPrivateTradingClient } from './rest-private';

/**
 * **Seam file**: the live private client. `private-client.paper.ts` replaces
 * it in the paper-only edition (`oss:export --edition paper`), which ships
 * without any live exchange trading code — paper deployments install their
 * own private clients (`@hoko/paper-venue`) over the adapter registry.
 */
export function createOkxPrivateClient(
  credentials: Extract<ExchangeCredentials, { passphrase: string }>,
  config?: AdapterConfig,
): PrivateTradingClient {
  return new OkxPrivateTradingClient(credentials, config);
}
