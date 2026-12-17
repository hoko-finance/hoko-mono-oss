import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { devFallbacksEnabled, env } from './env';
import type { PrivateTradeExchange } from './option-order';

/** A dev-hosted platform credential (root .env `*_API_*`) */
export interface PlatformEnvCredential {
  credentials: Extract<ExchangeCredentials, { apiKey: string }>;
  simulated: boolean;
}

/**
 * Per-exchange dev-hosted credentials: when the user has no bound account,
 * dev fallback places orders with these instead (see resolveTradeAccount in
 * option-order). null when not configured.
 *
 * **The warning and hosting share this one table** (#219): the startup
 * warning for "live credentials + dev fallback" used to check OKX / Deribit
 * again by variable name in env.ts, a second copy of this — add hosting for
 * Bitget one day and forget that place, and a guardrail is gone. Now the
 * warning iterates this table, so whichever exchange is hosted is covered.
 * Keys are the full set of `PrivateTradeExchange`: adding a tradable exchange
 * forces a decision here at compile time.
 */
export function platformEnvCredentials(): Record<
  PrivateTradeExchange,
  PlatformEnvCredential | null
> {
  return {
    okx:
      env.OKX_API_KEY && env.OKX_API_SECRET && env.OKX_API_PASSPHRASE
        ? {
            credentials: {
              exchange: 'okx',
              apiKey: env.OKX_API_KEY,
              apiSecret: env.OKX_API_SECRET,
              passphrase: env.OKX_API_PASSPHRASE,
              simulated: env.OKX_SIMULATED,
            },
            simulated: env.OKX_SIMULATED,
          }
        : null,
    deribit:
      env.DERIBIT_API_KEY && env.DERIBIT_API_SECRET
        ? {
            credentials: {
              exchange: 'deribit',
              apiKey: env.DERIBIT_API_KEY,
              apiSecret: env.DERIBIT_API_SECRET,
              simulated: env.DERIBIT_SIMULATED,
            },
            simulated: env.DERIBIT_SIMULATED,
          }
        : null,
    // No env hosting: api's env schema has no BITGET_API_* at all (the key in
    // root .env is read directly by the conformance smoke scripts only). To add
    // hosting, fill it in here and the warning follows automatically
    bitget: null,
  };
}

export function envCredentialsFor(
  exchange: PrivateTradeExchange,
): PlatformEnvCredential | null {
  // The paper deployment never hosts platform keys (#1899): hosting would
  // encrypt the root .env's real OKX / Deribit key into the paper database —
  // live credentials mixed into paper data, the one thing that deployment
  // must not hold (and its adapters refuse to build a client from them
  // anyway). A user without a paper account gets `no_exchange_account`
  if (env.HOKO_PAPER) return null;
  return platformEnvCredentials()[exchange];
}

/** Exchanges hosting **live** credentials. Exported for unit tests */
export function liveEnvCredentialExchanges(
  table: Record<string, PlatformEnvCredential | null>,
): string[] {
  return Object.entries(table)
    .filter(([, c]) => c !== null && !c.simulated)
    .map(([ex]) => ex);
}

/**
 * Warn loudly when live platform trading credentials and dev fallback coexist:
 * any request that gets past the auth bypass can then trade with real platform
 * funds (loopback binding narrows the exposure, but other users of this host
 * can still reach it). Called by index.ts after error reporting is set up,
 * rather than run as a side effect of import.
 */
export function warnLivePlatformCredentials(): void {
  if (!devFallbacksEnabled) return;
  const live = liveEnvCredentialExchanges(platformEnvCredentials());
  if (live.length === 0) return;
  console.error(
    `[env] ⚠️ ALLOW_DEV_FALLBACKS=1 且 .env 配置了平台「实盘」交易凭证（${live.join(', ')}）：` +
      '经 dev 鉴权旁路的请求可用平台真实资金下单。模拟盘 Key 请设对应的 *_SIMULATED=1，' +
      '实盘 Key 请移除或关闭 dev 降级。',
  );
}
