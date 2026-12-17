import type { ExchangeId } from '@hoko/schemas';
import type { ExchangeCapabilities } from './capabilities';
import type { PrivateTradingClient, PublicMarketClient } from './clients';

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface AdapterConfig {
  // Broker Code; the adapter injects it per each exchange's mechanism
  broker?: { code: string };
  // testnet / custom gateway overrides
  endpoints?: { rest?: string; ws?: string };
  /**
   * Request header overrides (OKX demo public market data:
   * x-simulated-trading: 1; see core/market-env)
   */
  headers?: Record<string, string>;
  logger?: Logger;
  /**
   * Audit L25: abort signal, passed through by the adapter to the underlying
   * fetch. The caller (api's timeout fallback) aborts on timeout and the
   * request is cut off immediately instead of finishing in the background;
   * aborted requests are normalized to NetworkError.
   */
  signal?: AbortSignal;
  /**
   * Public REST per-request timeout override (ms); default
   * PUBLIC_REST_TIMEOUT_MS (see core/public-rest.ts). Only public clients
   * read it; private clients have no default timeout, for reasons also given
   * in that file (read-only pre-reads before writes are the exception; see
   * the next field). Production code needn't pass it; it lets tests shorten
   * the 8 seconds.
   */
  publicRestTimeoutMs?: number;
  /**
   * Shared timeout override (ms) for a private client's **read-only
   * pre-reads before a write**; default PRE_WRITE_READ_TIMEOUT_MS (see
   * core/pre-write.ts, #555). Covers pre-reads only, not the POST.
   * Production code needn't pass it; it lets tests shorten the 6 seconds.
   */
  preWriteReadTimeoutMs?: number;
}

/**
 * Credentials are a per-exchange union (Hyperliquid uses wallet signing
 * rather than an API key).
 * Plaintext secrets exist only in api/engine memory (passed in after KMS
 * decryption); the adapter never writes them to disk or logs them.
 */
export type ExchangeCredentials =
  | {
      exchange: 'okx' | 'bitget';
      apiKey: string;
      apiSecret: string;
      passphrase: string;
      /**
       * Demo trading key (OKX Demo Trading: requests must carry
       * x-simulated-trading: 1)
       */
      simulated?: boolean;
    }
  | {
      exchange: 'binance' | 'bybit' | 'deribit';
      apiKey: string;
      apiSecret: string;
      /**
       * Demo trading key (Deribit Test: requests go to test.deribit.com;
       * likewise for Binance/Bybit testnet)
       */
      simulated?: boolean;
    }
  | { exchange: 'hyperliquid'; walletAddress: string; privateKey: string };

export interface ExchangeAdapterFactory {
  readonly id: ExchangeId;
  readonly capabilities: ExchangeCapabilities;
  createPublicClient(config?: AdapterConfig): PublicMarketClient;
  createPrivateClient(
    credentials: ExchangeCredentials,
    config?: AdapterConfig,
  ): PrivateTradingClient;
}

const registry = new Map<ExchangeId, ExchangeAdapterFactory>();

export function registerAdapter(factory: ExchangeAdapterFactory): void {
  registry.set(factory.id, factory);
}

export function getAdapter(id: ExchangeId): ExchangeAdapterFactory {
  const factory = registry.get(id);
  if (!factory) throw new Error(`exchange adapter not registered: ${id}`);
  return factory;
}

export function listAdapters(): ExchangeAdapterFactory[] {
  return [...registry.values()];
}
