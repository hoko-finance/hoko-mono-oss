import { createHmac, randomBytes } from 'node:crypto';
import {
  type ApiKeyCheckResult,
  type Balance,
  type Fill,
  type InstrumentRef,
  isOptionListed,
  type MarketType,
  type Order,
  type Position,
  reasonDetail,
} from '@hoko/schemas';
import type {
  AccountTransfer,
  OptionSettlementRecord,
  PrivateTradingClient,
} from '../../core/clients';
import { hideSecretFields } from '../../core/credential-hygiene';
import {
  AuthError,
  ExchangeUnavailableError,
  fetchErrorCause,
  InvalidOrderError,
  NetworkError,
  OrderGoneError,
  RateLimitError,
} from '../../core/errors';
import {
  buildDeribitOrderParams,
  type DeribitInstMeta,
  type DeribitOrderRaw,
  type DeribitPositionRaw,
  type DeribitRawError,
  type DeribitSettlementRaw,
  type DeribitTradeRaw,
  dec,
  deribitCurrencyForSymbol,
  deribitErrorRaw,
  deribitIndexName,
  deribitTradeRejectError,
  mapDeribitOrder,
  mapDeribitPosition,
  mapDeribitSettlement,
  mapDeribitTrade,
  mapDeribitTransfer,
  roundToDeribitTick,
  symbolToDeribitOptionName,
  validateDeribitAmount,
} from './map';

export { dec } from './map';

import {
  assertPreWriteOpen,
  type PreWriteReads,
  preWriteReadSignal,
  preWriteReads,
  preWriteTimeoutError,
} from '../../core/pre-write';
import type {
  AdapterConfig,
  ExchangeCredentials,
  Logger,
} from '../../core/registry';
import type {
  AmendOrderRequest,
  ConditionalOrder,
  PlaceConditionalOrderRequest,
  PlaceOrderRequest,
} from '../../core/requests';
import type { ConnectionStatus, Subscription } from '../../core/subscription';

const DEFAULT_REST = 'https://www.deribit.com';
/**
 * Deribit Test (demo) environment: separate domain, account system isolated
 * from live
 */
const TEST_REST = 'https://test.deribit.com';

/**
 * Audit L25: fetch exceptions are normalized to NetworkError; cancellation
 * via AbortSignal (caller timeout / explicit cancel) and real network
 * failures differ only in the message, to help debugging.
 */
/**
 * `client_signature` for `public/auth`:
 * `hex(HMAC-SHA256(secret, timestamp + "\n" + nonce + "\n" + data))`; both
 * newlines must be kept even when data is empty
 * (`.claude/skills/deribit-api/references/articles/authentication.md`,
 * "Client Signature" section; tests pin the docs' sample values).
 */
export function deribitClientSignature(
  secret: string,
  timestamp: number,
  nonce: string,
  data: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}\n${nonce}\n${data}`)
    .digest('hex');
}

function deribitRequestError(method: string, cause: unknown): NetworkError {
  const aborted = cause instanceof Error && cause.name === 'AbortError';
  return new NetworkError(
    'deribit',
    `deribit request ${aborted ? 'aborted (timeout/cancelled)' : 'failed'}: ${method}`,
    undefined,
    { cause: fetchErrorCause(cause) },
  );
}

/** JSON-RPC over HTTP envelope (Deribit v2) */
interface DeribitEnvelope<T> {
  result?: T;
  error?: DeribitRawError;
}

interface DeribitAuthResult {
  access_token: string;
  scope: string;
}

/**
 * Fields of interest from GET /api/v2/private/get_account_summaries
 * (extended=true)
 */
export interface DeribitAccountSummaries {
  id: number;
  /** "main" | "subaccount" */
  type?: string;
  summaries: DeribitCurrencySummary[];
}

export interface DeribitCurrencySummary {
  currency: string;
  equity: number;
  available_funds: number;
  initial_margin?: number;
}

/**
 * 13004 invalid_credentials, 13009 unauthorized, 10000
 * authorization_required; HTTP 401 is also treated as an auth failure.
 * 13009 is a shared code: token expired, insufficient scope, IP not
 * allowlisted (`data.reason = bad_ip`) all return it; distinguished via
 * raw.reason (see isIpRejection in @hoko/schemas)
 */
const AUTH_ERROR_CODES = new Set([13004, 13009, 10000]);

/**
 * Codes meaning "no such instrument" on `public/get_instrument` (see skill
 * gotchas): 10020 invalid_or_unsupported_instrument, 13020 not_found, plus
 * the JSON-RPC-level -32602 Invalid params for an invalid instrument name.
 * Other codes (server overload / timeout / settlement in progress) are
 * transient failures and must not be folded into a deterministic
 * INSTRUMENT_NOT_FOUND.
 */
const INSTRUMENT_NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  '10020',
  '13020',
  '-32602',
]);
/** 10028 too_many_requests */
const RATE_LIMIT_CODES = new Set([10028]);

/**
 * Audit L9: capability allowlist of Deribit scopes (token's business prefix
 * before ':').
 * account / trade / wallet map directly to permissions; block_trade (block
 * trades), block_rfq (block RFQ), trading (order switch trading:read_write)
 * are known capabilities, not additionally blocked but must be registered
 * explicitly, otherwise they'd be treated as unknown codes.
 */
const DERIBIT_KNOWN_SCOPES = new Set([
  'account',
  'trade',
  'wallet',
  'block_trade',
  'block_rfq',
  'trading',
]);

/**
 * Audit L9: **non-capability** modifier tokens in the scope string must be
 * explicitly exempted — they describe the key's connection mode / lifetime
 * / bindings, not business capabilities; Deribit attaches several of them to
 * almost every key, and missing any one would misjudge normal keys as
 * "unknown permission code" and block binding 100%:
 *   connection   session-level scope (temporary token, not persisted)
 *   session:NAME named session
 *   expires:SEC  token lifetime
 *   ip:ADDR      bound IP allowlist
 *   mainaccount  auto-attached by the server for main account keys
 *   name:LABEL   the key's name in the Deribit console (almost always set
 *                when creating a key → missing it means nobody can bind)
 */
const DERIBIT_NON_CAPABILITY_TOKENS = new Set([
  'connection',
  'session',
  'expires',
  'ip',
  'mainaccount',
  'name',
]);

/**
 * OAuth scope → unified credential check result (exported for unit tests).
 * The scope looks like
 * "connection mainaccount account:read_write trade:read_write wallet:read":
 * read = account readable; trade = trade:read_write; withdraw =
 * wallet:read_write (full withdrawal/transfer permission).
 * mainaccount is auto-attached by the server for main account keys →
 * present means master, absent means a sub-account.
 * ip:ADDR present means the key is bound to an IP allowlist; absent doesn't
 * mean unbound → unknown.
 */
export function mapScopeToCheck(scope: string): ApiKeyCheckResult {
  const tokens = scope.split(/\s+/).filter(Boolean);
  const level = (prefix: string): 'read_write' | 'read' | 'none' =>
    tokens.includes(`${prefix}:read_write`)
      ? 'read_write'
      : tokens.includes(`${prefix}:read`)
        ? 'read'
        : 'none';
  // Audit L9: unknown capability scopes are counted in unknownScopes and
  // blocked fail-closed (same basis as Bitget), rather than silently ignored.
  // Judged by the ':' prefix: anything neither in the capability allowlist
  // nor in the non-capability modifier exemption table means Deribit added a
  // business type with unknown capability bounds.
  const unknownScopes = tokens.filter((t) => {
    const head = t.split(':')[0] ?? '';
    return (
      !DERIBIT_KNOWN_SCOPES.has(head) &&
      !DERIBIT_NON_CAPABILITY_TOKENS.has(head)
    );
  });
  const ipTokens = tokens
    .filter((t) => t.startsWith('ip:'))
    .map((t) => t.slice(3).trim())
    .filter(Boolean);
  return {
    valid: true,
    ...(unknownScopes.length ? { unknownScopes } : {}),
    permissions: {
      read: level('account') !== 'none',
      trade: level('trade') === 'read_write',
      withdraw: level('wallet') === 'read_write',
    },
    ipWhitelisted: ipTokens.length > 0 ? true : 'unknown',
    // complete=false: the scope only proves these IPs are allowlisted, not
    // that it lists every bound IP (no ip: doesn't mean unbound either; see
    // above). So this list is only for display and "hit confirmation", never
    // for inferring "which one is missing" — that would permanently lock out
    // users whose config is already correct
    ...(ipTokens.length
      ? { ipWhitelist: { entries: ipTokens, complete: false } }
      : {}),
    accountKind: tokens.includes('mainaccount') ? 'master' : 'sub',
    // TODO: attribution detection pending broker (affiliate) qualification
    brokerAffiliation: 'unknown',
  };
}

// In the credentials union, deribit shares one member with binance/bybit
// (exchange is a three-way union); extract by the whole member
type DeribitCredentials = Extract<
  ExchangeCredentials,
  { exchange: 'binance' | 'bybit' | 'deribit' }
>;

/**
 * Contract metadata cache (tick / minimum size, for place-time validation):
 * instruments are public data (user-independent), while private clients are
 * created per request and thrown away, so it's module-level, bucketed by
 * environment (live / Test).
 */
const instMetaCache = new Map<string, { exp: number; meta: DeribitInstMeta }>();
const INST_META_TTL_MS = 5 * 60_000;

/**
 * Contract contract_size cache (for converting positions to contracts; see
 * mapDeribitPosition). A contract's multiplier never changes over its
 * lifetime, so no TTL; only cleared by a size backstop (contracts expire and
 * names aren't reused).
 */
const contractSizeCache = new Map<string, number>();
const CONTRACT_SIZE_CACHE_MAX = 2_000;
/**
 * Concurrency cap for per-contract `public/get_contract_size` lookups on a
 * cold cache. The cache is module-level and empty after every process
 * restart; api and engine each look up all of the account's contracts at
 * once on their first position fetch. Without a cap that's N requests in
 * parallel for N positions (plus other accounts engine syncs on the same
 * tick), and Deribit's non-matching endpoints are credit-rate-limited —
 * blowing through returns 10028 too_many_requests. A single failure only
 * leaves that row without contracts, filled in next tick, no harm done, but
 * there's no need to hit it on every restart.
 */
const CONTRACT_SIZE_CONCURRENCY = 4;

/** Records into the contract_size cache; cleared by a size backstop */
function rememberContractSize(key: string, size: number): void {
  if (!(size > 0)) return;
  if (contractSizeCache.size >= CONTRACT_SIZE_CACHE_MAX) {
    contractSizeCache.clear();
  }
  contractSizeCache.set(key, size);
}

/**
 * Private option queries are bucketed by currency: coin-margined under
 * BTC/ETH, USD-margined all under USDC
 */
const OPTION_CURRENCIES = ['BTC', 'ETH', 'USDC'] as const;

/**
 * Which Deribit private methods are **writes**: defined by negation of
 * "read-only" — everything under `private/` except `get_*` counts as a write
 * (currently buy / sell / edit / cancel / cancel_by_label). New write
 * methods fall on this side by default and don't reuse connections;
 * enumerating write method names would silently fall back to the resend
 * path when one is missed (#563).
 */
export function isDeribitWriteMethod(method: string): boolean {
  return method.startsWith('private/') && !method.startsWith('private/get_');
}

/**
 * Definite terminal order_states: a cancel without an order id that finds
 * one of these on lookup doesn't send the cancel (#667). An allowlist: the
 * request is saved only when it's certainly closed; open / untriggered /
 * new states outside the docs are all still canceled.
 */
const DERIBIT_TERMINAL_ORDER_STATES: ReadonlySet<string> = new Set([
  'filled',
  'cancelled',
  'rejected',
]);

/**
 * The platform's offered underlyings and margin currencies follow schemas'
 * OPTION_SETTLES_BY_EXCHANGE: underlyings in the USDC bucket not offered
 * (AVAX/TRX…) are filtered by base, using the same table as the public
 * chain's filter.
 */
function isSupportedUnderlying(symbol: string): boolean {
  const head = symbol.split('-')[0] ?? '';
  const [base = '', linear] = head.split('_');
  return isOptionListed('deribit', base, linear ? 'usd' : 'coin');
}

/**
 * Deribit private client (REST, JSON-RPC over HTTP). Implements credential
 * validation (binding flow P0), balance fetching (workbench total assets
 * card) and option trading (place/cancel/amend/query/resting
 * orders/positions); private WS and fill details come in later milestones.
 * Plaintext secrets live only in memory, never written to disk or logged.
 */
export class DeribitPrivateTradingClient implements PrivateTradingClient {
  readonly exchange = 'deribit' as const;
  private readonly baseUrl: string;
  private accessToken?: string;
  /** Audit L25: the caller's cancellation signal, passed to every fetch */
  private readonly signal?: AbortSignal;
  /**
   * Structured logging (same basis as the OKX side): "no error but incomplete
   * data" cases like paging truncation must be spoken out
   */
  private readonly logger?: Logger;
  /**
   * Pre-write read deadline (#555 / #581); defaults to
   * PRE_WRITE_READ_TIMEOUT_MS, tests can lower it
   */
  private readonly preWriteReadTimeoutMs?: number;

  constructor(
    private readonly credentials: DeribitCredentials,
    config?: AdapterConfig,
  ) {
    // Credentials and the exchanged token are both non-enumerable (#682; see
    // core/credential-hygiene). The token isn't revoked after use:
    // `private/logout` only works over WebSocket and errors over HTTP; and a
    // token obtained via REST lives only 900 seconds by default (measured on
    // Deribit Test 2026-09-29: expires_in=899, each exchange a new
    // session:rest-…), so the server expires it on its own
    hideSecretFields(this, 'credentials', 'accessToken');
    this.baseUrl =
      config?.endpoints?.rest ??
      (credentials.simulated ? TEST_REST : DEFAULT_REST);
    this.signal = config?.signal;
    this.logger = config?.logger;
    this.preWriteReadTimeoutMs = config?.preWriteReadTimeoutMs;
  }

  /**
   * Pre-read deadline for one write (#581; same basis as OKX / Bitget's
   * #555): created at the write method's entry and passed to every read
   * before the write request — contract metadata cold cache, cold token
   * exchange, order id lookup by label.
   *
   * These reads used to carry only `this.signal`, and api / engine create
   * clients without a signal: a stuck read had no time limit at all; the
   * caller's 10s / 8s race expired into ack_unknown and released
   * `lock:close`, and only after the read came back did the write go out — an
   * order / amend / cancel born outside the lock, after the caller gave up
   * (`apps/api/scripts/probe-581-deribit-late-write.ts` reproduced all three
   * paths).
   */
  private preWrite(): PreWriteReads {
    return preWriteReads(this.preWriteReadTimeoutMs);
  }

  private async call<T>(
    method: string,
    params: Record<string, string>,
    token?: string,
    /**
     * This write's pre-read deadline (#581). Read requests: merged into the
     * signal, throwing PreWriteTimeoutError when cut off (certainly not
     * written); write requests: checked only once **before going out**, not
     * sent if already timed out — it **doesn't go into** the write request's
     * signal; once a write is out, the result can only be queried back
     * (accepted ≠ filled; see core/pre-write.ts).
     */
    pre?: PreWriteReads,
  ): Promise<T> {
    const write = isDeribitWriteMethod(method);
    if (write) assertPreWriteOpen('deribit', pre, method);
    const qs = new URLSearchParams(params).toString();
    const url = `${this.baseUrl}/api/v2/${method}${qs ? `?${qs}` : ''}`;
    let res: Response;
    try {
      res = await fetch(url, {
        // Audit L25: the cancellation signal is passed through, so a caller
        // timeout aborts the underlying request; write requests don't carry
        // the pre-read deadline
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        signal: write ? this.signal : preWriteReadSignal(this.signal, pre),
        /**
         * Writes don't use the keep-alive connection pool (#563). A reused
         * connection Bun's fetch takes from the pool, if closed by the peer
         * before a full response, is **transparently resent as is** (N idle
         * connections in the pool means N+1 attempts out the door), and the
         * caller only sees the last one. Deribit's private writes are all
         * **GET**, idempotent per the RFC, and Bun 1.4.2 still resends —
         * upgrading the runtime won't fix it, and private/buy doesn't validate
         * label uniqueness, so a resend = a duplicate order.
         * `keepalive: false` takes effect before the connection is taken,
         * opening a new connection each time. Read-only public/* and
         * private/get_* keep reusing connections.
         */
        keepalive: !isDeribitWriteMethod(method),
      });
    } catch (cause) {
      if (!write && pre?.signal.aborted) {
        throw preWriteTimeoutError('deribit', pre, method, cause);
      }
      throw deribitRequestError(method, cause);
    }
    // Body cut off mid-read by the pre-read deadline: that's a timeout, not
    // "empty envelope"
    const body = (await res.json().catch((cause: unknown) => {
      if (!write && pre?.signal.aborted) {
        throw preWriteTimeoutError('deribit', pre, method, cause);
      }
      return null;
    })) as DeribitEnvelope<T> | null;
    if (
      res.status === 429 ||
      (body?.error && RATE_LIMIT_CODES.has(body.error.code))
    ) {
      throw new RateLimitError('deribit', `deribit rate limited: ${method}`);
    }
    // The real cause is in error.data; message is often just a generic text
    // like "Invalid params"
    const raw = body?.error ? deribitErrorRaw(body.error) : undefined;
    const detail = raw
      ? `${raw.code} ${raw.message}${raw.reason ? ` — ${raw.reason}` : ''}`
      : `http ${res.status}`;
    if (
      res.status === 401 ||
      (body?.error && AUTH_ERROR_CODES.has(body.error.code))
    ) {
      throw new AuthError('deribit', `deribit auth failed: ${detail}`, raw);
    }
    if (!res.ok || !body || body.error || body.result === undefined) {
      throw new ExchangeUnavailableError(
        'deribit',
        `deribit api error: ${detail}`,
        raw,
      );
    }
    return body.result;
  }

  /**
   * Token-carrying call: **when the cached token is rejected, re-authenticate
   * once and retry**.
   *
   * The token used to be "fetched once, used until the client closes", on
   * the grounds that "lifetime within a route is short". That holds for api
   * routes (closed after use), but once the premise fails it's a hard
   * failure: Deribit's access_token has an expiry, and a client outliving it
   * starts getting `13009 unauthorized` on **every single request** at some
   * point, while the caller sees "auth failed" — as if the key were broken
   * or lacked permissions, when only the token expired. That's exactly how
   * it was hit: a batch job running ten minutes, fine at first, then the
   * whole second half failed.
   *
   * Retries only when both hold: **this call used a cached token** (a freshly
   * exchanged one being rejected means it's not an expiry problem), and the
   * rejection isn't `13004 invalid_credentials` (the credentials themselves
   * are invalid; retrying would only be rejected again, wasting an auth
   * call). So at most one retry, never a loop.
   */
  private async withAuth<T>(
    fn: (token: string) => Promise<T>,
    /**
     * The write's pre-read deadline: exchanging a token is also a read before
     * the write (#581)
     */
    pre?: PreWriteReads,
  ): Promise<T> {
    const cached = this.accessToken;
    const token = cached ?? (await this.auth(pre)).token;
    try {
      return await fn(token);
    } catch (err) {
      if (!cached || !(err instanceof AuthError) || err.raw?.code === '13004') {
        throw err;
      }
      this.accessToken = undefined;
      // Cached token rejected = this request certainly didn't take effect;
      // re-exchanging the token is bound by the deadline too, and on timeout
      // the gate at call's entry stops the resend (this write is never sent
      // after the caller has given up)
      return await fn((await this.auth(pre)).token);
    }
  }

  /**
   * Exchanges for an access_token (re-fetched by withAuth after expiry).
   *
   * Uses `client_signature` rather than `client_credentials` (Issue #676):
   * the latter sends `client_secret` verbatim as a parameter, and `call()`
   * uses GET with parameters in the query string — so the secret appears in
   * the URL: it ends up in the access logs of Deribit / CDNs / any egress
   * proxy, and on Bun fetch network failures it also hangs on the error
   * object's `path` and gets printed wholesale to stdout.
   * With the signature method the secret is only used in-process as the HMAC
   * key, and what's sent is a one-time signature (nonce single-use,
   * timestamp expires in 60s).
   */
  private async auth(
    pre?: PreWriteReads,
  ): Promise<{ token: string; scope: string }> {
    const timestamp = Date.now();
    const nonce = randomBytes(8).toString('hex');
    const result = await this.call<DeribitAuthResult>(
      'public/auth',
      {
        grant_type: 'client_signature',
        client_id: this.credentials.apiKey,
        timestamp: String(timestamp),
        nonce,
        data: '',
        signature: deribitClientSignature(
          this.credentials.apiSecret,
          timestamp,
          nonce,
          '',
        ),
      },
      undefined,
      pre,
    );
    this.accessToken = result.access_token;
    return { token: result.access_token, scope: result.scope };
  }

  private async accountSummaries(
    token: string,
  ): Promise<DeribitAccountSummaries> {
    return this.call<DeribitAccountSummaries>(
      'private/get_account_summaries',
      { extended: 'true' },
      token,
    );
  }

  // ---------- Credential validation (binding flow P0) ----------

  async verifyCredentials(): Promise<ApiKeyCheckResult> {
    try {
      const { token, scope } = await this.auth();
      const check = mapScopeToCheck(scope);
      if (!check.permissions.read) return check;
      // account readable → take id/type from get_account_summaries (scope
      // inference is only a fallback)
      try {
        const acc = await this.accountSummaries(token);
        return {
          ...check,
          accountId: String(acc.id),
          ...(acc.type
            ? { accountKind: acc.type === 'main' ? 'master' : 'sub' }
            : {}),
        };
      } catch {
        return check; // account info fetch failure doesn't affect the verdict
      }
    } catch (err) {
      // Invalid key / wrong secret / IP not allowlisted → a normal business
      // result, not an exception
      if (err instanceof AuthError) {
        const detail = reasonDetail(err.raw?.reason);
        return {
          valid: false,
          // detail must be included: 13009 is a shared code, and "IP not
          // allowlisted" (bad_ip) lives only in it; without it the upper
          // layer can only report an IP rejection as an invalid key (Issue
          // #407)
          reason: {
            code: err.raw?.code,
            message: err.raw?.message,
            ...(detail ? { detail } : {}),
          },
          permissions: { read: false, trade: false, withdraw: false },
          ipWhitelisted: 'unknown',
        };
      }
      throw err;
    }
  }

  // ---------- Account ----------

  async getBalances(): Promise<Balance[]> {
    const acc = await this.withAuth((token) => this.accountSummaries(token));
    return Promise.all(
      acc.summaries.map(async (s) => {
        const balance: Balance = {
          currency: s.currency,
          total: dec(s.equity),
          available: dec(s.available_funds),
          // Initial margin in use is treated as frozen
          frozen: dec(s.initial_margin ?? 0),
        };
        // Deribit returns no per-currency USD conversion → convert at the
        // index price; absent if it can't be converted
        if (s.equity === 0) return { ...balance, usdValue: '0' };
        const rate = await this.usdRate(s.currency);
        if (rate === undefined) return balance;
        return { ...balance, usdValue: (s.equity * rate).toFixed(2) };
      }),
    );
  }

  /**
   * Currency → USD rate. Returns undefined if it can't be converted (callers
   * omit the field; don't stuff a 0 in).
   *
   * **Only BTC and ETH have the `<ccy>_usd` index.** They're the only two
   * `index_name` enum values ending in `_usd` (see
   * references/market-data.md#public-get-index-price); everything else is
   * `<ccy>_usdc`. This used to always build `<ccy>_usd`, so **USDC balances
   * could never be converted to USD** — and USDC is exactly the settlement
   * currency of USD-margined options, so USD-margined accounts' total assets
   * card was always missing a value.
   *
   * USDC/USDT count as 1 directly: they are the unit of account themselves,
   * and a detour through `usdc_usdt` would price one stablecoin by another.
   * EURR can't count as 1 (euro-pegged); it goes via `eurr_usdc`.
   */
  private async usdRate(currency: string): Promise<number | undefined> {
    const ccy = currency.toLowerCase();
    if (ccy === 'usdc' || ccy === 'usdt') return 1;
    const indexName = deribitIndexName(ccy);
    try {
      const { index_price } = await this.call<{ index_price: number }>(
        'public/get_index_price',
        { index_name: indexName },
      );
      return index_price > 0 ? index_price : undefined;
    } catch {
      // No index for this currency (ETHW / MATIC etc. aren't in the enum) →
      // no conversion; not an error
      return undefined;
    }
  }

  async getPositions(type?: MarketType): Promise<Position[]> {
    if (type && type !== 'option') return [];
    // The positions response has no timestamp; use the fetch time
    const ts = Date.now();
    // `currency` is **optional** on this endpoint, and the enum includes
    // `any` (see references/account.md#private-get-positions), so one request
    // gets all margin currencies; no need to fan out three for BTC/ETH/USDC.
    const rows = await this.tradeCall<DeribitPositionRaw[]>(
      'private/get_positions',
      { currency: 'any', kind: 'option' },
    );
    const sizes = await this.contractSizes(
      rows
        .filter(
          (r) => r.size !== 0 && r.instrument_name.split('-').length === 4,
        )
        .map((r) => r.instrument_name),
    );
    return rows
      .flatMap(
        (raw) =>
          mapDeribitPosition(raw, ts, sizes.get(raw.instrument_name)) ?? [],
      )
      .filter((p) => isSupportedUnderlying(p.ref.symbol));
  }

  /**
   * contract_size per contract (`public/get_contract_size`, module-level
   * cache).
   * A single failure only leaves that row without contracts (the frontend
   * shows base quantity), without dragging down the whole position list —
   * positions are the panel's primary data and mustn't fail wholesale over
   * one unavailable conversion factor.
   *
   * Cache misses go out in batches of {@link CONTRACT_SIZE_CONCURRENCY}, not
   * all at once; contracts looked up on the place/amend path (instMeta)
   * record their multiplier along the way, saving the request.
   */
  private async contractSizes(names: string[]): Promise<Map<string, number>> {
    const env = this.credentials.simulated ? 'test' : 'live';
    const out = new Map<string, number>();
    const pending: string[] = [];
    for (const name of new Set(names)) {
      const hit = contractSizeCache.get(`${env}:${name}`);
      if (hit !== undefined) out.set(name, hit);
      else pending.push(name);
    }
    const lookup = async (name: string) => {
      try {
        const { contract_size } = await this.call<{ contract_size: number }>(
          'public/get_contract_size',
          { instrument_name: name },
        );
        if (!(contract_size > 0)) return;
        rememberContractSize(`${env}:${name}`, contract_size);
        out.set(name, contract_size);
      } catch (e) {
        this.logger?.warn('deribit contract size lookup failed', {
          instrument: name,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    };
    // A fixed number of workers take names from the queue in turn: in-flight
    // requests at any moment ≤ the concurrency cap
    let next = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(CONTRACT_SIZE_CONCURRENCY, pending.length) },
        async () => {
          while (next < pending.length) {
            const name = pending[next++];
            if (name !== undefined) await lookup(name);
          }
        },
      ),
    );
    return out;
  }
  setLeverage(): Promise<void> {
    throw new Error('TODO: Deribit setLeverage');
  }

  // ---------- Orders ----------

  /**
   * Trading calls: business rejections (insufficient balance / price out of
   * range / order not live, etc.) are translated to unified errors;
   * unrecognized codes keep ExchangeUnavailable and are thrown as is.
   *
   * `opts.placement` is only passed by **the place exit** (private/buy|sell,
   * and future conditional order placement): an error envelope with a
   * business code on that request = the exchange explicitly rejected this
   * order, and unmapped codes must also be settled as deterministic
   * rejections (see the deribitTradeRejectError comment). The other 7 call
   * sites — positions / order query / cancel / fetch fills etc. — **never
   * pass it**: their unknown errors aren't "order rejected".
   */
  private async tradeCall<T>(
    method: string,
    params: Record<string, string>,
    opts?: { placement?: boolean; pre?: PreWriteReads },
  ): Promise<T> {
    try {
      return await this.withAuth(
        (token) => this.call<T>(method, params, token, opts?.pre),
        opts?.pre,
      );
    } catch (err) {
      if (err instanceof ExchangeUnavailableError && err.raw) {
        const translated = deribitTradeRejectError(err.raw, opts);
        if (translated) throw translated;
      }
      throw err;
    }
  }

  /** Options only are wired up: unified symbol → Deribit instrument_name */
  private optionInstrumentName(ref: InstrumentRef): string {
    if (ref.marketType !== 'option') {
      throw new ExchangeUnavailableError(
        'deribit',
        `${ref.marketType} trading: TODO`,
      );
    }
    return symbolToDeribitOptionName(ref.symbol);
  }

  /**
   * Single-contract metadata (tick / minimum size, for place and amend
   * validation); not found = not tradable
   */
  private async instMeta(
    instrumentName: string,
    pre?: PreWriteReads,
  ): Promise<DeribitInstMeta> {
    const key = `${this.credentials.simulated ? 'test' : 'live'}:${instrumentName}`;
    const hit = instMetaCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.meta;
    let raw: {
      tick_size: number;
      tick_size_steps?: { above_price: number; tick_size: number }[];
      min_trade_amount: number;
      qty_tick_size?: number;
      is_active?: boolean;
      state?: string;
      /**
       * How much base 1 contract is; recorded into the contract_size cache
       * along the way (for converting positions to contracts)
       */
      contract_size?: number;
    };
    try {
      raw = await this.call(
        'public/get_instrument',
        { instrument_name: instrumentName },
        undefined,
        pre,
      );
    } catch (err) {
      // Only the "no such instrument" codes map to INSTRUMENT_NOT_FOUND; other
      // failures with a code are thrown as is. It used to be "any business
      // code means not found", which reported **transient** failures like
      // 11094 internal_server_error, 10040 retry, 13888 timed_out, 10041
      // settlement_in_progress as a deterministic "this environment has no
      // such contract" (422, on which callers stop retrying)
      if (
        err instanceof ExchangeUnavailableError &&
        err.raw?.code !== undefined &&
        INSTRUMENT_NOT_FOUND_CODES.has(String(err.raw.code))
      ) {
        throw new InvalidOrderError(
          'deribit',
          'INSTRUMENT_NOT_FOUND',
          `deribit instrument not found: ${instrumentName}`,
          err.raw,
        );
      }
      throw err;
    }
    /**
     * **Expired / delisted contracts must be stopped right here** (audit
     * 2026-09-09 M-D5).
     *
     * Deribit's `public/get_instrument` still returns full data for
     * **expired** contracts (`state='archivized'`, `is_active=false`; see
     * gotchas), so instMeta let them through all the way, and the rejection
     * landed on the place request with `-32602 Invalid params` — normalized
     * to `UNKNOWN`, the user saw "下单被拒绝（未知原因）" (order rejected
     * (unknown reason)). The docs define `is_active` as exactly "Indicates if
     * the instrument can currently be traded", so it's used directly.
     */
    if (raw.is_active === false || (raw.state && raw.state !== 'open')) {
      throw new InvalidOrderError(
        'deribit',
        'INSTRUMENT_SUSPENDED',
        `deribit instrument not tradable: ${instrumentName} (state=${raw.state ?? '-'}, is_active=${raw.is_active ?? '-'})`,
        { code: 'instrument_not_active', message: raw.state ?? '' },
      );
    }
    const meta: DeribitInstMeta = {
      tickSize: raw.tick_size,
      tickSizeSteps: raw.tick_size_steps ?? [],
      minTradeAmount: raw.min_trade_amount,
    };
    instMetaCache.set(key, { exp: Date.now() + INST_META_TTL_MS, meta });
    // Same key shape (env:instrument): contracts that have been ordered don't
    // need another multiplier lookup when fetching positions
    if (raw.contract_size !== undefined) {
      rememberContractSize(key, raw.contract_size);
    }
    return meta;
  }

  /**
   * Raw order row read-back: direct get_order_state by ordId; with only a
   * label, via a by_label lookup (the label is our generated business
   * clientOrderId; collisions only accept this contract — see the by_label
   * part below).
   *
   * ## A miss must check history first before saying "the order is gone"
   * (audit 2026-09-09 H1)
   *
   * `private/get_order_state` / `get_order_state_by_label` both **only
   * return orders closed within 30 minutes** (`references/trading.md`: "This
   * method does not support the `historical` flag and only returns an order
   * that closed within the last 30 minutes … For orders older than that,
   * use `private/get_order_history_by_instrument` with `historical=true`").
   *
   * Yet the caller (`apps/api/src/lib/option-activity.ts`) settles
   * `OrderGoneError` as "write the local row back as canceled" — a basis
   * built on OKX / Bitget's day-scale retention windows. On Deribit it's
   * wrong: api down / sync interrupted / rate-limited for over 30 minutes,
   * the order **fills** in between, and after recovery it's not in
   * open_orders and per-order lookup returns `10004 order_not_found`, so a
   * real fill gets written as canceled — no notification, a leg missing
   * from the lot ledger, wrong reviews, while the position really is there.
   *
   * So after "not found" another round of history must be checked, and
   * `OrderGoneError` is thrown only if it really isn't there. The history
   * index lags, and not finding it doesn't prove nonexistence, but that tier
   * is all we can do.
   *
   * ## Measurement weakened the premise above (2026-09-09 round 2, Test)
   * `get_order_state` keeps **filled** old orders queryable for a long time:
   * an order filled 88 days ago still returns `filled` on direct lookup
   * (`probe-deribit-docking-round2.ts` section H1). The docs' "30 minutes"
   * was measured to constrain the non-historical mode of
   * `get_order_history_by_*` (only the last 30 minutes' orders).
   * I.e. the "filled but settled as canceled" failure can't be hit at least
   * on Test; this fallback layer stays because it costs nothing and there
   * are no measured samples of live's retention policy.
   * Canceled, unfilled orders really do return `10004` after 30 minutes, and
   * the history fallback (without include_unfilled) can't fetch them either
   * — exactly the kind that should settle as canceled, so the result is
   * right.
   *
   * ## Lookup by label has no such grace (measured 2026-09-26, #541)
   * `get_order_state_by_label` strictly follows the docs, returning only
   * orders closed within 30 minutes: **filled** old orders 7–30 days and
   * 30+ days old all come back empty (`probe-deribit-order-retention.ts`
   * R1). Rows without a local order id (place outcome unknown / order id
   * write-back lost) can only be looked up by label, so **the history step
   * is the only evidence**.
   *
   * ## History query failure ≠ no such order (#541)
   * So when the history request **fails**, its error is thrown to the caller
   * as is (network / rate limit / upstream failure / auth), no longer folded
   * into `OrderGoneError`. Callers treat any non-gone error as "not answered
   * this round; the row stays live; try next round"; gone mostly means
   * writing a terminal state (api settles as canceled, engine judges
   * clientOrderId rows "never accepted", reconcile judges not_placed and
   * re-places with a new generation) — reporting "not answered" as gone
   * makes them conclude without knowing. Only when the history query
   * **succeeds and really finds nothing** is `OrderGoneError` thrown.
   */
  private async fetchOrderRaw(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
    /**
     * Passed in for the pre-amend lookup (#581); pure read paths like
     * getOrder don't pass it
     */
    pre?: PreWriteReads,
  ): Promise<DeribitOrderRaw> {
    if (id.orderId) {
      try {
        return await this.tradeCall<DeribitOrderRaw>(
          'private/get_order_state',
          { order_id: id.orderId },
          { pre },
        );
      } catch (err) {
        if (!(err instanceof OrderGoneError)) throw err;
        // A failure of the history query itself is thrown from here (no longer
        // swallowed into the gone above, #541)
        const row = await this.findOrderInHistory(
          ref,
          {
            orderId: id.orderId,
            ...(id.clientOrderId ? { label: id.clientOrderId } : {}),
          },
          pre,
        );
        if (row) return row;
        throw err;
      }
    }
    if (!id.clientOrderId) {
      throw new InvalidOrderError(
        'deribit',
        'UNKNOWN',
        'getOrder requires orderId or clientOrderId',
      );
    }
    const name = symbolToDeribitOptionName(ref.symbol);
    let rows: DeribitOrderRaw[] = [];
    try {
      rows = await this.tradeCall<DeribitOrderRaw[]>(
        'private/get_order_state_by_label',
        {
          currency: deribitCurrencyForSymbol(ref.symbol),
          label: id.clientOrderId,
        },
        { pre },
      );
    } catch (err) {
      // by_label may also throw a gone code directly on a miss; likewise check
      // history before concluding
      if (!(err instanceof OrderGoneError)) throw err;
    }
    /**
     * Only rows of this contract count, **with no `?? rows[0]` fallback**
     * (Logic Audit L14, #223). by_label filters by (currency, label) and
     * returns rows across contracts (the docs say it's meant for "a group of
     * orders sharing one label"), while the contract name used at placement
     * and `name` here come from the same mapping. So when nothing on this
     * contract matches, `rows[0]` is by construction **an order on another
     * contract**: getOrder would write its state/fills onto this order's
     * local row; worse, amendOrder without an orderId would take its order_id
     * to `private/edit` and amend someone else's order with this contract's
     * tick / minimum size. Platform labels don't actually collide (15-char
     * deterministic/random id + orders unique constraint), but labels aren't
     * unique on Deribit's side (manual orders by the user, another platform
     * sharing the account can all collide); better to fall through to this
     * contract's history query below and then judge OrderGone than claim the
     * wrong order.
     */
    const row = rows.find((r) => r.instrument_name === name);
    if (row) return row;
    const historical = await this.findOrderInHistory(
      ref,
      { label: id.clientOrderId },
      pre,
    );
    if (historical) return historical;
    throw new OrderGoneError(
      'deribit',
      `deribit order not found by label: ${id.clientOrderId}`,
    );
  }

  /**
   * Fallback read-back beyond the 30-minute retention window:
   * `private/get_order_history_by_instrument` with `historical=true`.
   * Matches by order_id or label; returns undefined if not found.
   *
   * Its own failures (network / rate limit / permission) are **thrown
   * upward** (#541). It used to swallow them and return undefined, on the
   * grounds that "throwing would replace the caller's otherwise definite
   * OrderGoneError with a vague upstream failure" — but by this point the
   * primary query's gone isn't definite anyway (it only looks at 30
   * minutes), and history wasn't answered either, so the honest conclusion
   * is "unknown". Swallowing costs real fills being settled as canceled /
   * never accepted (measured: looking up a 30-day-old filled order by label,
   * a history failure threw OrderGoneError).
   */
  private async findOrderInHistory(
    ref: InstrumentRef,
    id: { orderId?: string; label?: string },
    pre?: PreWriteReads,
  ): Promise<DeribitOrderRaw | undefined> {
    try {
      const rows = await this.tradeCall<DeribitOrderRaw[]>(
        'private/get_order_history_by_instrument',
        {
          instrument_name: symbolToDeribitOptionName(ref.symbol),
          /**
           * Take the documented max of 1000 (default 20). When the target
           * order is pushed off this page by newer orders on the same
           * contract, the result is likewise "not found → OrderGoneError",
           * the same misjudgment as swallowing errors. Measured on Test, a
           * single contract had at most 48 orders and 100 was never hit; 1000
           * only costs payload size, no extra rate-limit cost (Deribit charges
           * credits per request, not per row).
           */
          count: '1000',
          include_old: 'true',
          /**
           * **`include_unfilled` and `historical` can't both be true**
           * (measured on Test 2026-09-09, all four combinations tried: with
           * both it returns `-32602 both 'include_unfilled' and 'historical'
           * cannot be set as 'true'`). The docs' parameter table doesn't
           * mention this constraint, and building parameters per the table
           * would make this fallback **fail every time** — and the failure
           * was swallowed (see the catch below), turning the whole H1 fix into
           * a silent dud.
           *
           * Without it, only "completely unfilled and closed" old orders
           * can't be fetched, and those should settle as canceled anyway —
           * this fallback exists to rescue orders **filled but written as
           * canceled**, which aren't unfilled and still appear in the
           * results.
           */
          historical: 'true',
        },
        { pre },
      );
      return rows.find(
        (r) =>
          (id.orderId !== undefined && r.order_id === id.orderId) ||
          (id.label !== undefined && r.label === id.label),
      );
    } catch (err) {
      this.logger?.warn('deribit order history lookup failed', {
        symbol: ref.symbol,
        orderId: id.orderId ?? null,
        label: id.label ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async placeOrder(req: PlaceOrderRequest): Promise<Order> {
    const name = this.optionInstrumentName(req.ref);
    const pre = this.preWrite();
    const meta = await this.instMeta(name, pre);
    const params = buildDeribitOrderParams(req, name, meta);
    const { order } = await this.tradeCall<{ order: DeribitOrderRaw }>(
      req.side === 'buy' ? 'private/buy' : 'private/sell',
      params,
      // Place exit: unmapped business codes also become deterministic
      // rejections instead of falling into ack_unknown
      { placement: true, pre },
    );
    const mapped = mapDeribitOrder(order);
    if (!mapped) {
      throw new ExchangeUnavailableError(
        'deribit',
        `deribit order response unmappable: ${order.instrument_name} ${order.order_state}`,
      );
    }
    return mapped;
  }

  async amendOrder(req: AmendOrderRequest): Promise<void> {
    if (!req.orderId && !req.clientOrderId) {
      throw new InvalidOrderError(
        'deribit',
        'UNKNOWN',
        'amendOrder requires orderId or clientOrderId',
      );
    }
    if (req.newPrice === undefined && req.newQuantity === undefined) {
      throw new InvalidOrderError(
        'deribit',
        'UNKNOWN',
        'amendOrder requires newPrice or newQuantity',
      );
    }
    const name = this.optionInstrumentName(req.ref);
    const pre = this.preWrite();
    const meta = await this.instMeta(name, pre);
    /**
     * `private/edit`'s only required field is `amount` (or `contracts`);
     * **`price` is genuinely optional** — omitted, the original order price
     * is kept. Measured 2026-09-09 (`probe-deribit-edit.ts`, six
     * combinations): `{order_id, price}` without quantity →
     * `-32000 Missing params {params:["amount","contracts"]}`;
     * `{order_id, amount}` without price → success, price unchanged. See
     * `gotchas.md`.
     *
     * So the current order is read back only in **two cases**: no orderId
     * (it must be found via the label lookup), or no new quantity given
     * (amount is required and must be filled from the original). **When only
     * the quantity changes, don't make an extra read-back just to fill in
     * price** — that was the old implementation's needless round trip.
     *
     * ## `reduce_only` is likewise preserved when omitted (measured on Test
     * 2026-09-09)
     * The docs give `reduce_only` a default of false, based on which a change
     * to "always send it back, at the cost of an extra read-back per amend"
     * was proposed — the worry being "a close order becomes a regular order
     * that can open the opposite way after one price amend". Measurement
     * ruled it out: on Test, take liquidity to open, place a
     * `reduce_only=true` close order, `private/edit` with only
     * `{order_id, amount, price}`, and `reduce_only` reads back still `true`
     * (`scripts/probe-deribit-docking-2026-09-09.ts`). `post_only` reached
     * the same conclusion earlier. edit's semantics are "omitted means
     * unchanged"; don't pay for an extra read-back over a documented default.
     */
    const needCurrent = !req.orderId || req.newQuantity === undefined;
    const current = needCurrent
      ? await this.fetchOrderRaw(
          req.ref,
          { orderId: req.orderId, clientOrderId: req.clientOrderId },
          pre,
        )
      : undefined;
    const orderId = req.orderId ?? (current as DeribitOrderRaw).order_id;
    const amount =
      req.newQuantity !== undefined
        ? validateDeribitAmount(req.newQuantity, meta)
        : dec((current as DeribitOrderRaw).amount);
    await this.tradeCall(
      'private/edit',
      {
        order_id: orderId,
        amount,
        ...(req.newPrice !== undefined
          ? { price: roundToDeribitTick(req.newPrice, meta, req.priceRounding) }
          : {}),
      },
      { pre },
    );
  }

  async cancelOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<void> {
    // Reads before the cancel (cold token exchange, label lookup without an
    // order id) are bound by the deadline too (#581)
    const pre = this.preWrite();
    if (id.orderId) {
      await this.tradeCall('private/cancel', { order_id: id.orderId }, { pre });
      return;
    }
    if (!id.clientOrderId) {
      throw new InvalidOrderError(
        'deribit',
        'UNKNOWN',
        'cancelOrder requires orderId or clientOrderId',
      );
    }
    /**
     * No order id: first look up **this contract's** order_id by label, then
     * cancel by order id (#667).
     *
     * Not `private/cancel_by_label`: it cancels **all** resting orders by
     * (currency, label) (trigger orders included), regardless of contract.
     * Deribit doesn't validate label uniqueness on placing, and the same
     * label resting on two contracts is a shape measured on Test (#223,
     * `probe-deribit-label-collision-223.ts`) — canceling X would also cancel
     * Y; as long as Y is still resting, `count > 0` would report "this order
     * never existed on X" as a successful cancel.
     *
     * Multiple orders with the same label on the same contract don't need
     * cancel_by_label's batch semantics: both platform-side sources are
     * already closed off — silent transport resends (#563, write exits use
     * keepalive:false) and engine retries reusing clientOrderId
     * (recoverAttempt first reconciles against the local row, and only
     * re-places with a new generation whose label carries rN).
     *
     * The lookup goes through fetchOrderRaw: only this contract counts
     * (#223), and a miss checks history before judging OrderGone (#541).
     * If it finds a definite terminal state, no cancel is sent and it settles
     * as gone directly — same basis as `private/cancel` returning 10010 /
     * 11044 on closed orders, saving a write; open / untriggered / unknown
     * states are all still canceled, for the exchange to decide.
     */
    const current = await this.fetchOrderRaw(
      ref,
      { clientOrderId: id.clientOrderId },
      pre,
    );
    if (DERIBIT_TERMINAL_ORDER_STATES.has(current.order_state)) {
      throw new OrderGoneError(
        'deribit',
        `deribit order already ${current.order_state} for label: ${id.clientOrderId}`,
      );
    }
    await this.tradeCall(
      'private/cancel',
      { order_id: current.order_id },
      { pre },
    );
  }

  async getOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<Order> {
    const raw = await this.fetchOrderRaw(ref, id);
    const order = mapDeribitOrder(raw);
    if (!order) {
      throw new ExchangeUnavailableError(
        'deribit',
        `deribit order not mappable: ${raw.instrument_name} ${raw.order_state}`,
      );
    }
    return order;
  }

  async getOpenOrders(type?: MarketType): Promise<Order[]> {
    if (type && type !== 'option') return [];
    // `private/get_open_orders` is itself **cross-currency** ("across many
    // currencies"); filtering by kind is enough, no need for the by_currency
    // variant fanning out three requests for BTC/ETH/USDC.
    // See references/trading.md#private-get-open-orders.
    const rows = await this.tradeCall<DeribitOrderRaw[]>(
      'private/get_open_orders',
      { kind: 'option' },
    );
    return rows
      .flatMap((raw) => mapDeribitOrder(raw) ?? [])
      .filter((o) => isSupportedUnderlying(o.ref.symbol));
  }

  /**
   * Fill details (private/get_user_trades_by_currency_and_time).
   *
   * This is a prerequisite of the lot ledger: without it, Deribit accounts'
   * lots could only be derived from local opening orders, and not a single
   * close would be visible — the review page was entirely blank for these
   * accounts (the API side's `OPTION_FILLS_EXCHANGES` allowlist skipped
   * Deribit entirely because of it).
   *
   * ✅ Verified on Deribit Test with real fills (place → fill → fetch →
   * field-by-field comparison with the upstream original,
   * `apps/api/scripts/smoke-deribit-fills.ts`; end-to-end sync fills 0→2,
   * ledger closes 0→1).
   *
   * ## Paging
   * Upstream returns by time window with `has_more` flagging older data, but
   * **gives no continuation cursor**: paging can only continue by pulling
   * `end_timestamp` in to the oldest fill of this page. It's pulled to
   * `oldest` (closed interval) rather than `oldest - 1`: multiple fills in
   * the same millisecond would be skipped by -1, while boundary duplicates
   * are caught by `trade_id` dedupe, costing only a few re-fetched rows per
   * page.
   *
   * Both stop conditions are required: `has_more` false is normal
   * convergence, and **a page bringing no new trade_id** guards against an
   * infinite loop — when a whole page is in the same millisecond the window
   * can't shrink, and only the "no progress" check can stop it. The hard
   * page cap is the last backstop, warning when hit (no silent truncation).
   *
   * ## `historical`: omitted means only the last 24 hours
   * Upstream's default for this parameter is `false`, meaning "**only recent
   * records: orders 30 minutes, trades 24 hours**"; only `true` fetches the
   * older archive, and **explicitly excludes recent data** (see
   * references/trading.md#private-get-user-trades-by-currency-and-time).
   *
   * This parameter used to be omitted, so whenever `since` was more than 24
   * hours back, not a single earlier fill came back, while `has_more`
   * returned false normally — the loop judged "done" and exited normally.
   * Ledger backfill silently lost data whenever it crossed a day, exactly
   * the worst case this function's comment feared, "read as 'only this many
   * fills in this period'", only caused not by the page cap but by a
   * missing parameter.
   *
   * The two modes are mutually exclusive, so across the window **each must
   * be paged through** and then deduped by `trade_id` (`seen` is shared by
   * the whole function, naturally covering the overlap of both rounds).
   * Incremental sync within the window only runs the recent round, without
   * an extra request for this.
   */
  async getFills(params: {
    since: number;
    type?: MarketType;
  }): Promise<Fill[]> {
    if (params.type && params.type !== 'option') return [];
    // Same backstop idea as getOptionSettlements / OKX getPaged
    const MAX_PAGES = 10;
    // Upstream count caps at **1000** (measured 2026-09-09: 1001 returns
    // `-32602 {"reason":"value is too high","param":"count"}`); take a safe
    // value
    const PAGE = 500;
    /**
     * Upstream's "recent" fill window; leave half as margin rather than
     * betting the 24h boundary won't shrink
     */
    const RECENT_WINDOW_MS = 24 * 60 * 60_000;
    const HISTORICAL_THRESHOLD_MS = RECENT_WINDOW_MS / 2;
    const seen = new Set<string>();
    const out: Fill[] = [];

    /**
     * Pages through one (currency, historical) combination; returns whether
     * the page cap was hit
     */
    const drain = async (
      currency: string,
      historical: boolean,
    ): Promise<boolean> => {
      let endTs = Date.now();
      let truncated = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await this.tradeCall<{
          trades: DeribitTradeRaw[];
          has_more?: boolean;
        }>('private/get_user_trades_by_currency_and_time', {
          currency,
          kind: 'option',
          start_timestamp: String(Math.max(0, Math.floor(params.since))),
          end_timestamp: String(endTs),
          count: String(PAGE),
          sorting: 'desc',
          historical: String(historical),
        });
        const rows = res.trades ?? [];
        let oldest = endTs;
        for (const raw of rows) {
          if (Number.isFinite(raw.timestamp) && raw.timestamp < oldest) {
            oldest = raw.timestamp;
          }
          // The dedupe key **must include the currency**: the docs state
          // `trade_id` is a "Unique (per currency) trade identifier", and
          // deduping by trade_id alone would let a same-numbered fill in the
          // ETH bucket be blocked by a BTC bucket record (the DB unique key is
          // account+symbol+fillId, which can hold both), so the lot ledger
          // loses a fill out of nowhere (audit 2026-09-09 M-D4)
          const dedupeKey = `${currency}:${raw.trade_id}`;
          if (!raw.trade_id || seen.has(dedupeKey)) continue;
          const fill = mapDeribitTrade(raw);
          // Non-option / missing fields: skip the single row, never sink the
          // whole batch
          if (!fill) continue;
          // SOL etc. in the USDC bucket
          if (!isSupportedUnderlying(fill.ref.symbol)) continue;
          seen.add(dedupeKey);
          out.push(fill);
        }
        // Nothing older / empty page → this round is done.
        // The third guards against an infinite loop: `end_timestamp` is pulled
        // to the closed-interval `oldest`, and when a whole page is in the
        // same millisecond the window can't shrink. The check is **whether
        // the window narrowed**, not "did this page bring a new trade_id" —
        // `seen` is shared across the recent and archive rounds, and the
        // archive round's first page may well be entirely records the recent
        // round already collected; that doesn't mean there's no older data,
        // and exiting on it would swallow the whole archive round.
        if (!res.has_more || rows.length === 0 || oldest >= endTs) break;
        endTs = oldest;
        truncated = page === MAX_PAGES - 1;
      }
      return truncated;
    };

    // When since falls within the recent window only the recent round runs;
    // only crossing it adds the archive round
    const needHistorical = params.since < Date.now() - HISTORICAL_THRESHOLD_MS;
    for (const currency of OPTION_CURRENCIES) {
      let truncated = await drain(currency, false);
      if (needHistorical) {
        truncated = (await drain(currency, true)) || truncated;
      }
      if (truncated) {
        // A silent truncation would be read as "only this many fills in this
        // period", which is exactly where the ledger stops reconciling (same
        // basis as the Bitget fills page cap warning)
        this.logger?.warn('deribit user trades truncated at page cap', {
          currency,
          since: params.since,
          returned: out.length,
        });
      }
    }
    return out;
  }

  /**
   * **Per-account** bookings of option expiry delivery
   * (private/get_transaction_log).
   *
   * ## Why not get_settlement_history_by_currency
   * That endpoint looks like a better fit, but measurement shows it fails on
   * both ends (2026-09-09 Deribit Test,
   * `apps/api/scripts/probe-deribit-settlement.ts`; criteria in
   * `gotchas.md`): option expiry there has `type` **`exercise`** rather than
   * the docs' enum value `delivery` (and `exercise` can't be passed as a
   * filter, `11043 bad_argument`), so fetching with `type=delivery` always
   * returns 0 rows; and its `profit_loss` is a **platform-wide aggregate**,
   * not this account's PnL (evidence: that row's
   * `session_profit_loss=634 BTC`, while account equity was only 100).
   *
   * ## Fetching
   * The `query` keywords `expiry` and `delivery` were both measured to find
   * that option expiry record, but nothing in the docs guarantees they're
   * equivalent — **page through each keyword and dedupe by entry `id`**, so
   * we don't bet on the wrong word again and silently lose data again. The
   * window is cut server-side by `start_timestamp`/`end_timestamp`, rather
   * than fetching everything and dropping locally as the old implementation
   * did.
   *
   * `continuation` on this endpoint is an **integer** (not a string like
   * the settlement endpoint's); null means done. A hard page cap guards
   * against infinite loops from a bad cursor; a single row failing to parse
   * is only skipped, never sinking the whole batch.
   */
  async getOptionSettlements(params: {
    since: number;
  }): Promise<OptionSettlementRecord[]> {
    // Same backstop idea as OKX getPaged: guards against infinite loops from a
    // bad cursor
    const MAX_PAGES = 10;
    const PAGE = 250; // upstream count caps at exactly 250
    const out: OptionSettlementRecord[] = [];
    // Entry ids: dedupe across both query keywords
    const seen = new Set<number>();
    const start = String(Math.max(0, Math.floor(params.since)));

    for (const currency of OPTION_CURRENCIES) {
      for (const query of ['expiry', 'delivery'] as const) {
        let continuation: number | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const res = await this.tradeCall<{
            logs: DeribitSettlementRaw[];
            continuation?: number | null;
          }>('private/get_transaction_log', {
            currency,
            query,
            start_timestamp: start,
            end_timestamp: String(Date.now()),
            count: String(PAGE),
            ...(continuation !== undefined
              ? { continuation: String(continuation) }
              : {}),
          });
          const rows = res.logs ?? [];
          for (const raw of rows) {
            if (raw.id !== undefined && seen.has(raw.id)) continue;
            const rec = mapDeribitSettlement(raw);
            // Non-option / not a delivery category / missing fields
            if (!rec) continue;
            // SOL etc. in the USDC bucket
            if (!isSupportedUnderlying(rec.symbol)) continue;
            if (raw.id !== undefined) seen.add(raw.id);
            /**
             * One expiry may land as **two** entries (`expiry` and
             * `delivery`), while the record key is `instrument:timestamp`
             * (the option_settlements table's existing convention; changing
             * the format would make already-synced rows unrecognizable and
             * turn them into duplicate inserts). When two collide on the same
             * key, `onConflictDoNothing` keeps whichever arrived first — and
             * that may well be the `change=0` one, losing the real PnL (audit
             * 2026-09-09 M-D6). With the same key **take the one with an
             * amount**; resolved within the batch, without touching the key
             * format.
             */
            const dup = out.findIndex(
              (r) => r.exchangeRecordId === rec.exchangeRecordId,
            );
            if (dup >= 0) {
              const prev = out[dup] as OptionSettlementRecord;
              if (Number(prev.pnl) === 0 && Number(rec.pnl) !== 0) {
                out[dup] = rec;
              }
              continue;
            }
            out.push(rec);
          }
          if (rows.length === 0 || res.continuation == null) break;
          continuation = res.continuation;
          if (page === MAX_PAGES - 1) {
            // A silent truncation would be read as "only this many deliveries
            // in this period"; same basis as getFills
            this.logger?.warn('deribit transaction log truncated at page cap', {
              currency,
              query,
              since: params.since,
              returned: out.length,
            });
          }
        }
      }
    }
    return out;
  }

  /**
   * Deposits / withdrawals / sub-account transfers (#230). Deribit has no
   * separate funding account; deposits go straight into the trading
   * account's cash balance — the same basis as the equity getBalances reads.
   *
   * ## Currency scope
   * `get_transaction_log` requires `currency`, one per call, and is
   * **sustained rate-limited at 1/second** (docs verbatim). Summaries list
   * every currency (14 on testnet), so a full scan is a dozen-plus requests;
   * hence only "currently has a balance" ∪ the caller's "had a balance at the
   * day boundary" are queried: a currency first deposited today has a
   * balance now; a currency fully withdrawn today had one at the day
   * boundary — both ends covered. Currencies outside the docs' enum (BUIDL /
   * MATIC) were measured to be queryable too.
   *
   * ## Fetching
   * No `query`; filtered locally by exact `type` (reason in
   * DERIBIT_TRANSFER_TYPES); the day's trading entries come back along with
   * it, backstopped at 10 pages × 250 per currency, throwing when full — the
   * result here feeds directly into a subtraction, and an incomplete one
   * can't pass as complete (contract in the interface comment).
   * Currencies are requested sequentially, not concurrently: the rate limit
   * is account-level.
   */
  async getAccountTransfers(params: {
    since: number;
    currencies?: readonly string[];
  }): Promise<AccountTransfer[]> {
    const MAX_PAGES = 10;
    const PAGE = 250; // upstream count cap
    const summaries = await this.withAuth((token) =>
      this.accountSummaries(token),
    );
    const currencies = new Set(
      summaries.summaries
        .filter((s) => Number.isFinite(s.equity) && s.equity !== 0)
        .map((s) => s.currency.toUpperCase()),
    );
    for (const c of params.currencies ?? []) currencies.add(c.toUpperCase());

    const start = String(Math.max(0, Math.floor(params.since)));
    const end = String(Date.now());
    const out: AccountTransfer[] = [];
    for (const currency of currencies) {
      let continuation: number | undefined;
      for (let page = 0; ; page++) {
        if (page === MAX_PAGES) {
          throw new ExchangeUnavailableError(
            'deribit',
            `deribit transfers truncated at ${MAX_PAGES} pages: ${currency}`,
            { code: 'transfers_truncated' },
          );
        }
        const res = await this.tradeCall<{
          logs: DeribitSettlementRaw[];
          continuation?: number | null;
        }>('private/get_transaction_log', {
          currency,
          start_timestamp: start,
          end_timestamp: end,
          count: String(PAGE),
          ...(continuation !== undefined
            ? { continuation: String(continuation) }
            : {}),
        });
        const rows = res.logs ?? [];
        for (const raw of rows) {
          const rec = mapDeribitTransfer(raw);
          if (rec) out.push(rec);
        }
        if (rows.length === 0 || res.continuation == null) break;
        continuation = res.continuation;
      }
    }
    return out;
  }

  // ---------- Conditional orders (TODO) ----------

  /**
   * TODO: Deribit conditional orders. When wiring them up, **the place
   * tradeCall must carry `{ placement: true }`** (same basis as placeOrder),
   * otherwise unmapped business rejection codes fall back into ack_unknown;
   * also add the trigger price family (10034/10035/10044/11036) to
   * DERIBIT_ORDER_REJECT_REASONS → TRIGGER_PRICE_INVALID, and add frontend
   * copy for that reason on the option side (only the perp side has it now).
   */
  placeConditionalOrder(
    _req: PlaceConditionalOrderRequest,
  ): Promise<ConditionalOrder> {
    throw new Error('TODO: Deribit placeConditionalOrder');
  }
  cancelConditionalOrder(): Promise<void> {
    throw new Error('TODO: Deribit cancelConditionalOrder');
  }
  getOpenConditionalOrders(_type?: MarketType): Promise<ConditionalOrder[]> {
    throw new Error('TODO: Deribit getOpenConditionalOrders');
  }

  // ---------- Private streams (TODO: ws-private.ts) ----------

  watchOrders(): Subscription<Order> {
    throw new Error('TODO: Deribit private WS watchOrders');
  }
  watchFills(): Subscription<Fill> {
    throw new Error('TODO: Deribit private WS watchFills');
  }
  watchPositions(): Subscription<Position> {
    throw new Error('TODO: Deribit private WS watchPositions');
  }
  watchBalances(): Subscription<Balance> {
    throw new Error('TODO: Deribit private WS watchBalances');
  }
  watchStatus(): Subscription<ConnectionStatus> {
    throw new Error('TODO: Deribit private WS watchStatus');
  }

  async close(): Promise<void> {
    // REST-only: no connections to reclaim
  }
}
