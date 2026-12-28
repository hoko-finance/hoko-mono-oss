import { createHmac } from 'node:crypto';
import type {
  ApiKeyCheckResult,
  Balance,
  ExecKind,
  Fill,
  InstrumentRef,
  MarketType,
  NormalizedRejectReason,
  Order,
  Position,
  PositionTpsl,
  PositionTpslLeg,
} from '@hoko/schemas';
import { formatDecimal, subtractDecimalStrings } from '@hoko/schemas';
import type {
  AccountTransfer,
  ConditionalOrderState,
  FundingPayment,
  PerpLeverageSetting,
  PerpMaxOpenQuery,
  PerpMaxOpenSize,
  PerpPositionMode,
  PositionChange,
  PositionHistoryRecord,
  PrivateTradingClient,
  TradingEligibility,
} from '../../core/clients';
import {
  credentialCacheId,
  hideSecretFields,
  setBounded,
} from '../../core/credential-hygiene';
import {
  AuthError,
  ExchangeUnavailableError,
  fetchErrorCause,
  InvalidOrderError,
  NetworkError,
  OrderGoneError,
  PermissionError,
  PreWriteTimeoutError,
  RateLimitError,
} from '../../core/errors';
import {
  assertPreWriteOpen,
  type PreWriteReads,
  preWriteRateLimitError,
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
  AmendAttachedTpslRequest,
  AmendConditionalOrderRequest,
  AmendOrderRequest,
  AmendPositionTpslLeg,
  AmendPositionTpslRequest,
  AttachedTpSl,
  ConditionalOrder,
  PlaceConditionalOrderRequest,
  PlaceOrderRequest,
} from '../../core/requests';
import {
  attachedLimitPrice,
  isRemovalOnlyAttachedTpsl,
} from '../../core/requests';
import type { ConnectionStatus, Subscription } from '../../core/subscription';
import { isBitgetAuthCode } from './auth-codes';
import {
  bitgetPerpRef,
  normalizeBitgetCategory,
  perpSymbolToBitget,
  perpSymbolToBitgetCategory,
} from './map';
import { BitgetPositionStream } from './ws-private';

const DEFAULT_REST = 'https://api.bitget.com';

/**
 * Audit L25: fetch exceptions are uniformly normalized to NetworkError;
 * cancellation by AbortSignal (caller timeout / deliberate cancel) and real
 * network failures differ only in the message, for troubleshooting.
 */
export function bitgetRequestError(path: string, cause: unknown): NetworkError {
  const aborted = cause instanceof Error && cause.name === 'AbortError';
  return new NetworkError(
    'bitget',
    `bitget request ${aborted ? 'aborted (timeout/cancelled)' : 'failed'}: ${path}`,
    undefined,
    { cause: fetchErrorCause(cause) },
  );
}

/** Unified account (UTA) / classic account — decides /api/v3 vs /api/v2 */
type AccountMode = NonNullable<ApiKeyCheckResult['accountMode']>;

export interface BitgetEnvelope<T> {
  code: string; // "00000" = success
  msg: string;
  data: T;
}

/**
 * Fields of interest from GET /api/v2/spot/account/info.
 * On demo trading (paptrading) several fields return null instead of the
 * documented empty string, so all are treated as nullable.
 */
export interface BitgetAccountInfo {
  userId?: string | number | null;
  /**
   * Bound IP allowlist, comma-separated; empty string when unbound, null on
   * demo trading
   */
  ips?: string | null;
  /**
   * Key permissions, e.g. ["readonly", "trade", "withdraw", "transfer"]. The
   * v2 field name
   */
  authorities?: string[] | null;
  /** Same as above; v3 (/api/v3/account/info) uses this field name instead */
  permissions?: string[] | null;
  /**
   * v3-only permission type flag (demo trading keys return "unknown" in
   * testing); for diagnostics only
   */
  permType?: string | null;
  /**
   * A sub-account's master account uid; for a master account it's empty / 0 /
   * equal to its own uid
   */
  parentId?: string | number | null;
  /**
   * Channel invite code: the partner/node the account was attached to at
   * registration. Set = already belongs to another channel, so broker fee
   * share drops a tier; with no channel Bitget returns null (null means empty,
   * like ips/inviterId). Both v2 (/api/v2/spot/account/info) and v3 have this
   * field, so both paths can share it.
   */
  channelCode?: string | null;
}

/**
 * One element of GET /api/v2/account/all-account-balance
 * (spot/futures/funding/earn/…). This endpoint exists on live only
 */
export interface BitgetAccountBalance {
  accountType: string;
  usdtBalance?: string | null;
}

/**
 * One element of GET /api/v2/mix/account/accounts (one row per margin coin;
 * usdtEquity is that coin's equity in USDT terms)
 */
export interface BitgetMixAccount {
  marginCoin: string;
  usdtEquity?: string | null;
  /**
   * The balance of this margin coin actually usable (position margin and
   * order freezes already deducted)
   */
  available?: string | null;
  /**
   * Max available in cross mode (unrealized PnL converted in); closer to the
   * openable size than available
   */
  crossedMaxAvailable?: string | null;
}

/**
 * GET /api/v3/account/assets (UTA total assets, a single object rather than
 * an array)
 */
export interface BitgetUtaAssets {
  /**
   * Whole-account total equity in USDT (unrealized PnL included) — the
   * "total assets" basis, **not available margin**
   */
  usdtEquity?: string | null;
  /**
   * Effective equity: the part of each currency's equity, after haircut
   * rates, usable as margin
   */
  effEquity?: string | null;
  /** Initial margin already in use (initial margin requirement) */
  imr?: string | null;
  /** Per-currency details */
  assets?: BitgetUtaAsset[] | null;
}

/**
 * One element of `/api/v3/account/assets`' `assets[]`.
 *
 * The official fields are coin / equity / usdValue / balance / debt /
 * available / locked / bonus — **no `frozen`**. A `frozen` was once declared
 * here and never read (the `frozen` in the balance output is computed by us
 * as total−available); a phantom field written from memory, now deleted.
 */
export interface BitgetUtaAsset {
  coin?: string | null;
  equity?: string | null;
  /**
   * This currency's value in USD (unit USD). Transfer records are converted
   * by its ratio to equity (#800)
   */
  usdValue?: string | null;
  /**
   * The balance of this currency actually usable (position margin, order
   * freezes and debt already deducted)
   */
  available?: string | null;
  /**
   * Held by orders. Officially noted as **only populated for spot orders**;
   * unreadable for futures accounts, so don't use it as the frozen amount
   */
  locked?: string | null;
}

/**
 * Futures productType on demo trading (S prefix = simulated); Bitget demo
 * trading has futures only, no spot
 */
const DEMO_PRODUCT_TYPE = 'SUSDT-FUTURES';

/**
 * GET /api/v3/account/settings (UTA account settings; only account mode
 * matters here)
 */
export interface BitgetAccountSettings {
  /**
   * The official enum is `unified` / `hybrid` / `upgrading` / `switching` —
   * **no `classic`**. So the `accountMode === 'classic'` check below most
   * likely never holds, and what actually stops classic accounts is the
   * 40084 fallback (classic accounts can't even call this endpoint). The
   * check stays because it's fail-open: an extra explicit branch can't
   * misfire, while one fewer would mean guessing from error codes.
   * `upgrading` / `switching` (upgrading / switching in progress) are let
   * through as UTA, and still land on 40084 if calls really fail — rather
   * than guessing here how an in-between state should count, let the
   * exchange say so itself.
   */
  accountMode?: string | null;
  /** `one_way_mode` (net) / `hedge_mode` */
  holdMode?: string | null;
  /** The whole account's instrument settings, one row per pair and mode */
  symbolConfigList?: BitgetSymbolConfig[] | null;
}

/**
 * Instrument pair settings row in account/settings (symbolConfigList).
 *
 * Three leverage fields coexist; in testing (demo trading hedge_mode cross
 * row) they come as `leverage: "10"` + `longLeverage: null` +
 * `shortLeverage: null`: the two per-side fields correspond to the pair
 * setLeverage writes under "isolated + hedge mode", and in such rows
 * leverage may conversely be empty. All three must be read; see
 * pickBitgetLeverage. (The official docs mark leverage as an Array; it's
 * actually a string — both are accepted.)
 */
export interface BitgetSymbolConfig {
  category?: string | null;
  symbol?: string | null;
  /** crossed (cross) / isolated (isolated) */
  marginMode?: string | null;
  leverage?: unknown;
  longLeverage?: unknown;
  shortLeverage?: unknown;
}

/**
 * Futures-related fields of POST /api/v3/account/max-open-available (in
 * base)
 */
interface BitgetMaxOpenAvailable {
  available?: string | null;
  maxBuyOpen?: string | null;
  maxSellOpen?: string | null;
}

/**
 * Account mode probe endpoint: unified account (UTA) and classic account
 * APIs aren't interchangeable, and one key can call only one set.
 * This endpoint carries an accountMode field that is read directly, rather
 * than guessing from error codes; classic accounts can't even call it
 * (40084), and that path is likewise judged classic.
 */
const ACCOUNT_SETTINGS_PATH = '/api/v3/account/settings';

/**
 * Page cap for resting orders (100 per page). What happens on hitting it
 * depends on the read path: full-snapshot reads (open orders / plan orders
 * / position protection legs) throw `<what>_truncated`, incremental history
 * reads (fills) warn and return half; see the comments on getOpenOrders and
 * getPositionTpsl.
 */
const BITGET_OPEN_ORDERS_MAX_PAGES = 20;
/**
 * history-position keeps 90 days; one minute of margin so a full-retention
 * request isn't rejected for reaching a millisecond past the limit
 */
const BITGET_POSITION_HISTORY_RETENTION_MS = 90 * 86_400_000 - 60_000;
/** startTime / endTime may be at most 30 days apart */
const BITGET_POSITION_HISTORY_SLICE_MS = 30 * 86_400_000;
/**
 * Pages per 30-day slice (100 rows each): 10,000 lifecycles a month is far
 * past any account; hitting it throws (see getPositionHistory)
 */
const BITGET_POSITION_HISTORY_MAX_PAGES = 100;
/**
 * Two hard constraints of v3 history records (fills / order history),
 * worded identically on both endpoints in the docs: "query within 90 days"
 * + "each query supports only 30 days of data within 90 days".
 * Exceeding the span doesn't return fewer rows; the whole request is
 * rejected — and that looks like "no fills in this period".
 */
const BITGET_HISTORY_MAX_WINDOW_MS = 90 * 86_400_000;
const BITGET_HISTORY_QUERY_SPAN_MS = 30 * 86_400_000;
/**
 * Safety margin at the 90-day boundary (hit in demo trading testing on
 * 2026-09-12).
 *
 * Taking the start exactly at `now - 90 days`, by the time the request
 * arrives the exchange's "90 days ago" has moved forward by tens of ms, so
 * the whole shot is rejected:
 * `40934 startTime is not allowed to be earlier than 90 days ago`.
 * And that doesn't return fewer rows — **the whole request fails**, and the
 * caller sees "order history can't be fetched".
 *
 * Backing off an hour comfortably covers clock skew + network latency +
 * time elapsed while paging multiple slices, at the cost only of the oldest
 * hour being unqueryable (that stretch of data means nothing to claims or
 * the ledger).
 */
const BITGET_HISTORY_EDGE_MARGIN_MS = 60 * 60_000;
/**
 * **Account-level** concurrency cap of resting strategy orders (plan orders
 * + protection legs).
 *
 * Demo trading test 2026-09-09 (scripts/probe-bitget-doc-gaps.ts): at the
 * 200th order the exchange returns `25623 The plan can only run a maximum of
 * 200 concurrently`; alternating BTCUSDT and ETHUSDT orders were rejected
 * together at a total of 200 too, so this is an **account-level cap across
 * instruments**, not per instrument. Note `25623` isn't in the official
 * error code table.
 */
const BITGET_MAX_CONCURRENT_STRATEGY_ORDERS = 200;
/** "You are in Classic Account mode, and the Unified Account API is not supported at this time" */
const CLASSIC_ACCOUNT_CODE = '40084';

/**
 * Sum USDT-denominated equity: data may be null and numeric fields empty
 * strings / null, all counted as 0. Exported for unit tests
 */
/**
 * UTA assets → available margin (USDT).
 *
 * **Available margin can't be substituted with total equity**: usdtEquity
 * is total equity including unrealized PnL, and with positions, order
 * freezes or debt it is clearly higher than what can really open new
 * positions — while the order panel uses exactly this number as the
 * denominator of "max openable size". Report it high, and the user taps
 * "max" only to get INSUFFICIENT_BALANCE back.
 *
 * Priority:
 *   1. effEquity - imr        — **account-level** effective equity minus
 *                               initial margin already in use
 *   2. assets[USDT].available — single-currency available balance
 *   3. effEquity              — at least haircut-adjusted
 * Only when all three are missing (renamed fields / old versions) does it
 * fall back to total equity, matching the old implementation — better to
 * fall back to known old behavior than to report 0 for lack of fields and
 * lock up the whole order panel.
 *
 * Why account-level effEquity−imr ranks above the currency balance: UTA is
 * **multi-currency unified margin**, with collateral like BTC / ETH counted
 * toward margin capacity at haircut rates. Looking only at USDT available,
 * an account full of BTC with 0 USDT balance would compute as "available
 * margin 0" and the order panel would lock up entirely — that's not
 * conservative, it's judging positions that can clearly be opened as
 * impossible. effEquity−imr is such accounts' real opening capacity, and it
 * likewise deducts margin held by positions and orders, so it isn't
 * inflated like total equity. Exported for unit tests.
 */
export function bitgetUtaAvailable(
  raw: BitgetUtaAssets | null | undefined,
  equity: number,
): number {
  const eff = Number(raw?.effEquity);
  const hasEff = Number.isFinite(eff) && raw?.effEquity != null;
  const imr = Number(raw?.imr);
  const hasImr = Number.isFinite(imr) && raw?.imr != null;
  if (hasEff && hasImr) return Math.max(0, eff - imr);

  const usdt = (raw?.assets ?? []).find(
    (a) => a?.coin?.toUpperCase() === 'USDT',
  );
  const byCoin = Number(usdt?.available);
  if (Number.isFinite(byCoin) && usdt?.available != null) {
    return Math.max(0, byCoin);
  }
  if (hasEff) return Math.max(0, eff);
  return equity;
}

export function sumUsdt<T>(
  rows: T[] | null | undefined,
  pick: (row: T) => string | null | undefined,
): number {
  return (rows ?? []).reduce((sum, row) => sum + Number(pick(row) || 0), 0);
}

/**
 * All UTA permission codes (/api/v3/account/info.permissions):
 *   uta_trade              unified account trading
 *   uta_mgt                unified account management — includes account
 *                          asset transfers and repayment, and also "query
 *                          account assets"
 *   withdraw               withdraw — the only permission that moves assets
 *                          off the exchange; blocks binding
 *   copy_futures_position  futures lead-trading positions
 *   copy_futures_order     futures lead-trading orders
 * The full set is recognized, not just the safe ones: a code not in this
 * table means Bitget added a business type with an unknown capability
 * boundary → counted into unknownScopes and blocked fail-closed, rather than
 * silently allowed.
 */
const UTA_KNOWN_SCOPES = new Set([
  'uta_trade',
  'uta_mgt',
  'withdraw',
  'copy_futures_position',
  'copy_futures_order',
]);
/**
 * "Management": includes asset transfers and repayment. Doesn't block
 * binding, but is recorded honestly in permissions.transfer
 */
const UTA_TRANSFER_SCOPE = 'uta_mgt';
/**
 * **The other meaning** of the same "management" code: write permission
 * for account settings. `POST /api/v3/account/set-leverage` is officially
 * marked "UTA mgt. (read & write)" — setting leverage goes through it, not
 * uta_trade. Deliberately named separately from UTA_TRANSFER_SCOPE: the two
 * uses (transfer risk disclosure / leverage capability) differ in meaning,
 * and if Bitget ever splits it into two codes, changing this suffices.
 */
const UTA_MANAGE_SCOPE = 'uta_mgt';
/** "Trade": UTA's only order-type business */
const UTA_TRADE_SCOPE = 'uta_trade';
/** UTA's withdraw code is the literal "withdraw" */
const UTA_WITHDRAW_SCOPE = 'withdraw';
/**
 * **Read-only** values of `permType`. Both spellings are accepted (audit
 * 2026-09-09 M-B1): the official docs (`account-settings.md#get-account-info`)
 * use the hyphenated `read-only` / `read-and-write`, and the sample payload
 * is `"permType": "read-and-write"` too; the code originally only recognized
 * the underscore versions `readonly` / `read_and_write`, which can't be
 * sourced anywhere in the SKILL testing section / gotchas / docs (testing
 * only recorded demo trading keys returning `"unknown"`).
 *
 * Landing on the wrong side costs both ways: a read-write key not recognized
 * → judged an old pre-upgrade key → falls back to v2 →
 * `accountMode=classic` → binding rejected; a read-only key not recognized
 * → `writable=true` → a read-only key reported as tradable. Accepting both,
 * whichever is right can't go wrong.
 * Actual values are written to the `bitget account probed` log, to converge
 * once a live key is probed.
 */
const READ_ONLY_PERM_TYPES = new Set(['read-only', 'readonly']);
const READ_WRITE_PERM_TYPES = new Set(['read-and-write', 'read_and_write']);
/**
 * permType values for which v3 can report permissions. Old keys created
 * before the UTA upgrade return "unknown" with empty permissions — those are
 * classic-semantics keys, with permissions only in v2's authorities.
 */
const UTA_PERM_TYPES = new Set([
  ...READ_ONLY_PERM_TYPES,
  ...READ_WRITE_PERM_TYPES,
]);

const UTA_INFO_PATH = '/api/v3/account/info';
const CLASSIC_INFO_PATH = '/api/v2/spot/account/info';

/**
 * Is this key an old one created before the account upgraded to UTA? — v3
 * can't report its permType, meaning it has classic semantics only, with
 * its real permissions in v2's authorities. Exported for unit tests.
 */
export function isLegacyClassicKey(info: BitgetAccountInfo): boolean {
  return !UTA_PERM_TYPES.has(info.permType ?? '');
}

/**
 * All classic-account permission codes
 * (/api/v2/spot/account/info.authorities).
 * Naming pattern: 4-letter business prefix + r (read-only) / w (read-write),
 * e.g. stor = spot read-only, stow = spot read-write.
 * The full set is recognized as with UTA: codes not in the table →
 * unknownScopes → fail-closed block.
 */
const CLASSIC_KNOWN_SCOPES = new Set([
  // Read-only: futures orders/positions, spot, margin, copy trading, transfer
  // records, tax, sub-accounts, P2P, staking loans
  'coor',
  'cpor',
  'stor',
  'smor',
  'ttor',
  'wtor',
  'taxr',
  'chor',
  'p2pr',
  'pllr',
  // Read-write: each of the above + withdraw
  'coow',
  'cpow',
  'stow',
  'smow',
  'ttow',
  'wtow',
  'wwow',
  'chow',
  'p2pw',
  'pllw',
  'taxw',
]);
/**
 * Order/cancel write permissions → permissions.trade (futures orders /
 * futures positions / spot / margin / copy trading)
 */
const CLASSIC_TRADE_SCOPES = new Set(['coow', 'cpow', 'stow', 'smow', 'ttow']);
/**
 * Withdraw: the only permission that can move assets off the exchange;
 * blocks binding
 */
const CLASSIC_WITHDRAW_SCOPE = 'wwow';
/**
 * Transfer (write). wtor can only query transfer records and grants no
 * capability
 */
const CLASSIC_TRANSFER_SCOPE = 'wtow';

/**
 * account/info → unified credential verification result (exported for unit
 * tests).
 * Classic accounts read /api/v2/spot/account/info (authorities), UTA reads
 * /api/v3/account/info (permissions).
 */
export function mapAccountInfoToCheck(
  info: BitgetAccountInfo,
  accountMode: AccountMode,
): ApiKeyCheckResult {
  // v2 calls it authorities, v3 permissions; use whichever is present
  const auths = info.authorities ?? info.permissions ?? [];
  const userId = info.userId == null ? '' : String(info.userId);
  const parentId = info.parentId == null ? '' : String(info.parentId);
  const isMaster = parentId === '' || parentId === '0' || parentId === userId;
  const masterAccountId = isMaster ? userId : parentId;
  // Bitget returns null with no channel; empty / blank treated the same
  const channelCode = (info.channelCode ?? '').trim();
  const uta = accountMode === 'uta';

  // UTA: a read-only key has no write capability at all; even with the
  // "manage" business type ticked it can't move assets. A missing or
  // unrecognized permType is treated as writable (fail-closed).
  // Classic accounts have no permType; read vs write is encoded directly in
  // the permission code suffix (r/w), so they're always treated as writable.
  const writable = !uta || !READ_ONLY_PERM_TYPES.has(info.permType ?? '');
  // Unrecognized permission codes are only risky when writable; whatever a
  // read-only key has ticked, it can't move assets
  const unknownScopes = writable
    ? auths.filter(
        (a) => !(uta ? UTA_KNOWN_SCOPES : CLASSIC_KNOWN_SCOPES).has(a),
      )
    : [];

  // account/info's ips is the complete IP list bound to this key → complete,
  // so missing entries can be judged from it; on demo trading the field is
  // null, so we don't even know whether one is configured, let alone compare
  const ips =
    info.ips == null
      ? null
      : info.ips
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);

  return {
    valid: true,
    permissions: {
      /**
       * The criterion for "read (assets/positions/orders)" is `uta_mgt`,
       * not "account/info succeeded" (audit 2026-09-09 M-B6).
       * `GET /api/v3/account/info` is officially marked as **requiring no
       * permission**, so asserting read permission from its success always
       * returns true; while balances
       * (`account-assets-balance.md#get-account-assets`), positions
       * (`trade-positions.md#get-position-info`) and financial records are all
       * marked "requires unified account management read-only/read-write
       * permission". A key with only "trade" ticked used to be reported as
       * "read ✓", while it couldn't even fetch balances.
       * Classic accounts have no such code, with permissions encoded directly
       * in the r/w suffix, so the original basis is kept (able to read
       * authorities means read capability).
       */
      read: uta ? auths.includes(UTA_MANAGE_SCOPE) : true,
      // UTA has a single order-type business, "trade"; classic accounts split
      // it by business line into futures / spot / margin / copy trading codes
      trade:
        writable &&
        (uta
          ? auths.includes(UTA_TRADE_SCOPE)
          : auths.some((a) => CLASSIC_TRADE_SCOPES.has(a))),
      // Withdraw code: the literal "withdraw" on UTA, "wwow" on classic
      withdraw: auths.includes(
        uta ? UTA_WITHDRAW_SCOPE : CLASSIC_WITHDRAW_SCOPE,
      ),
      // Transfer: under the "manage" business type on UTA, a separate wtow on
      // classic accounts
      transfer:
        writable &&
        auths.includes(uta ? UTA_TRANSFER_SCOPE : CLASSIC_TRANSFER_SCOPE),
      // Account settings write permission (set leverage). Judged only for
      // UTA — the perp path requires UTA anyway (see ensureUta), and classic
      // accounts' futures settings go through the v2 mix API we haven't
      // wired; if it can't be judged, don't misreport — leave it omitted so
      // the UI doesn't render that row.
      ...(uta
        ? { manageAccount: writable && auths.includes(UTA_MANAGE_SCOPE) }
        : {}),
    },
    ...(unknownScopes.length ? { unknownScopes } : {}),
    // Empty string = confirmed no allowlist; field missing (demo trading) =
    // can't tell, honestly reported as unknown rather than falsely "not
    // configured"
    ipWhitelisted: ips == null ? 'unknown' : ips.length > 0,
    ...(ips?.length ? { ipWhitelist: { entries: ips, complete: true } } : {}),
    ...(userId ? { accountId: userId } : {}),
    // parentId missing / 0 / equal to itself → master account; otherwise a
    // sub-account
    accountKind: isMaster ? 'master' : 'sub',
    // A master account's own parentId is empty / 0, so fall back to userId;
    // with neither, draw no conclusion
    ...(masterAccountId ? { masterAccountId } : {}),
    // A channel invite code being set = the account already belongs to a
    // partner/node → broker fee share drops a tier.
    // The adapter doesn't know whose channel it is: the broker code used to
    // tag orders and the channel invite code used at registration are
    // different encodings, so there's nothing here to compare against —
    // report other, and pass the code itself out (channelCode below) for
    // the deployment that knows its own channel codes to upgrade (#1373)
    brokerAffiliation: channelCode ? 'other' : 'none',
    ...(channelCode ? { channelCode } : {}),
    accountMode,
  };
}

export type BitgetCredentials = Extract<
  ExchangeCredentials,
  { passphrase: string }
>;

/**
 * Bitget v2 auth headers: ACCESS-SIGN = Base64(HMAC-SHA256(timestamp + METHOD
 * + path(+?query) + body)), timestamp in ms. Exported for unit tests (ts
 * injectable).
 * Demo trading keys (Demo Trading) use the same domain as live,
 * distinguished by paptrading: 1; without this header the response is
 * 40099.
 */
export function bitgetAuthHeaders(
  credentials: BitgetCredentials,
  method: string,
  pathWithQuery: string,
  body = '',
  ts = Date.now().toString(),
  brokerCode?: string,
): Record<string, string> {
  const sign = createHmac('sha256', credentials.apiSecret)
    .update(ts + method.toUpperCase() + pathWithQuery + body)
    .digest('base64');
  return {
    'ACCESS-KEY': credentials.apiKey,
    'ACCESS-SIGN': sign,
    'ACCESS-TIMESTAMP': ts,
    'ACCESS-PASSPHRASE': credentials.passphrase,
    'Content-Type': 'application/json',
    locale: 'en-US',
    ...(credentials.simulated ? { paptrading: '1' } : {}),
    // Broker attribution: Bitget's official mechanism is the **request
    // header** X-CHANNEL-API-CODE, not a clientOid prefix (that's OKX's way).
    // The signature covers only ts+method+path+body, so adding a header
    // doesn't affect auth.
    ...(brokerCode ? { 'X-CHANNEL-API-CODE': brokerCode } : {}),
  };
}

// The check moved to auth-codes.ts (shared with private WS login, #420);
// re-exported here so old imports needn't change
export { isBitgetAuthCode };

/**
 * HTTP status + envelope → the error to throw (null for a normal response).
 * Bitget business failures always return HTTP 400 (including auth errors
 * like 40037), with the real cause in the envelope's code/msg, so code must
 * be checked before the bare status, or every failure degrades to "http
 * 400". Exported for unit tests.
 */
export function bitgetResponseError(
  status: number,
  body: BitgetEnvelope<unknown> | null,
  path: string,
): Error | null {
  if (body && body.code !== '00000') {
    return status === 401 || isBitgetAuthCode(body.code)
      ? new AuthError('bitget', `bitget auth failed: ${body.msg}`, {
          code: body.code,
          message: body.msg,
        })
      : new ExchangeUnavailableError(
          'bitget',
          `bitget api error ${body.code}: ${body.msg}`,
          {
            code: body.code,
            message: body.msg,
          },
        );
  }
  if (status === 401)
    return new AuthError('bitget', `bitget auth failed: ${status}`);
  // Envelope missing (gateway 5xx / non-JSON) or abnormal status: only the
  // status is left to report
  if (!body || status < 200 || status >= 300) {
    return new ExchangeUnavailableError(
      'bitget',
      `bitget http ${status}: ${path}`,
    );
  }
  return null;
}

/**
 * Bitget private client (REST). Currently implements credential
 * verification (binding flow P0) and total asset fetching (the dashboard's
 * total assets card); trading and private WS are filled in by later
 * milestones.
 * Plaintext secrets live only in memory, never written to disk or logged.
 */
export class BitgetPrivateTradingClient implements PrivateTradingClient {
  readonly exchange = 'bitget' as const;
  private readonly baseUrl: string;
  private readonly logger?: Logger;
  private readonly broker?: string;
  /** Audit L25: the caller's abort signal, passed through to every fetch */
  private readonly signal?: AbortSignal;
  /**
   * Shared pre-read timeout override before writes (tests only; see
   * core/pre-write.ts)
   */
  private readonly preWriteReadTimeoutMs?: number;

  /**
   * Used as the key of module-level per-key caches instead of the plaintext
   * apiKey (#682)
   */
  private readonly credentialCacheId: string;

  constructor(
    private readonly credentials: BitgetCredentials,
    config?: AdapterConfig,
  ) {
    // Credential fields non-enumerable + cache keys without the plaintext
    // apiKey (#682; see core/credential-hygiene)
    hideSecretFields(this, 'credentials');
    this.credentialCacheId = credentialCacheId(credentials.apiKey);
    this.baseUrl = config?.endpoints?.rest ?? DEFAULT_REST;
    this.logger = config?.logger;
    this.broker = config?.broker?.code || undefined;
    this.signal = config?.signal;
    this.preWriteReadTimeoutMs = config?.preWriteReadTimeoutMs;
  }

  /**
   * Pre-read deadline of one write (#555): create one at the write method's
   * entry and pass it to every read before the POST
   */
  private preWrite(): PreWriteReads {
    return preWriteReads(this.preWriteReadTimeoutMs);
  }

  /**
   * Signed GET. `pre` is passed only by a write's pre-reads (#555): with it,
   * this read is bound by that write's shared deadline, and being cut off by
   * it throws PreWriteTimeoutError (both waiting for headers and reading the
   * body count). Without it, behavior is as before — pure read paths' timeouts
   * are still decided by the caller via signal.
   *
   * `base` replaces the client's own signal: only for a read shared between
   * clients (readSettings), which no single caller may cut off.
   */
  private async get<T>(
    path: string,
    params?: Record<string, string>,
    pre?: PreWriteReads,
    base: AbortSignal | undefined = this.signal,
  ): Promise<T> {
    const qs = params ? `?${new URLSearchParams(params)}` : '';
    const pathWithQuery = `${path}${qs}`;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${pathWithQuery}`, {
        headers: bitgetAuthHeaders(
          this.credentials,
          'GET',
          pathWithQuery,
          '',
          undefined,
          this.broker,
        ),
        signal: preWriteReadSignal(base, pre), // Audit L25 / #555
        // Signed headers don't follow redirects (#677; reason in OKX get)
        redirect: 'error',
      });
    } catch (cause) {
      if (pre?.signal.aborted) {
        throw preWriteTimeoutError('bitget', pre, path, cause);
      }
      throw bitgetRequestError(path, cause);
    }
    if (res.status === 429) {
      if (pre) throw preWriteRateLimitError('bitget', pre, path);
      throw new RateLimitError('bitget', `bitget rate limited: ${path}`);
    }

    // On failure HTTP is mostly 400/401, with the body still a standard
    // envelope (code/msg).
    // A body cut off midway by the pre-read deadline is a timeout, not "empty
    // envelope"
    const body = (await res.json().catch((cause: unknown) => {
      if (pre?.signal.aborted) {
        throw preWriteTimeoutError('bitget', pre, path, cause);
      }
      return null;
    })) as BitgetEnvelope<T> | null;
    const failure = bitgetResponseError(res.status, body, path);
    if (failure) throw this.noteFailure(failure);
    return (body as BitgetEnvelope<T>).data; // No failure ⇒ body is non-null
  }

  /**
   * Signed POST. Error handling on the same basis as get: envelope code
   * first, then the bare status.
   *
   * `pre` is this write's pre-read deadline (#555): used only to check once
   * **before sending** "have the pre-reads already timed out", and if so,
   * not send. It does **not** go into the signal of the fetch below — once
   * the POST is out, the result can only be looked up, not cut off by us
   * underneath (accepted ≠ filled; see core/pre-write.ts).
   */
  private async post<T>(
    path: string,
    payload: unknown,
    pre?: PreWriteReads,
  ): Promise<T> {
    assertPreWriteOpen('bitget', pre, path);
    const bodyText = JSON.stringify(payload);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: bitgetAuthHeaders(
          this.credentials,
          'POST',
          path,
          bodyText,
          undefined,
          this.broker,
        ),
        body: bodyText,
        // Audit L25; writes don't carry the pre-read deadline (#555)
        signal: this.signal,
        // Signed headers don't follow redirects (#677; reason in OKX get)
        redirect: 'error',
        // Writes don't use the connection pool: Bun silently resends when a
        // reused connection drops (#563; details in OKX postRaw)
        keepalive: false,
      });
    } catch (cause) {
      throw bitgetRequestError(path, cause);
    }
    if (res.status === 429)
      throw new RateLimitError('bitget', `bitget rate limited: ${path}`);
    const body = (await res
      .json()
      .catch(() => null)) as BitgetEnvelope<T> | null;
    const failure = bitgetResponseError(res.status, body, path);
    if (failure) throw this.noteFailure(failure);
    return (body as BitgetEnvelope<T>).data;
  }

  /** Bucket of the module-level caches: endpoint, environment and key */
  private get accountCacheKey(): string {
    const env = this.credentials.simulated ? 'demo' : 'live';
    return `${this.baseUrl}|${env}:${this.credentialCacheId}`;
  }

  /**
   * 40084 = the account is classic now, whatever utaCache still says: forget
   * it so the next call probes
   */
  private noteFailure<E extends Error>(failure: E): E {
    if (
      failure instanceof ExchangeUnavailableError &&
      failure.raw?.code === CLASSIC_ACCOUNT_CODE
    )
      utaCache.delete(this.accountCacheKey);
    return failure;
  }

  /**
   * `account/settings`, one request for everyone asking at the same moment
   * (#2598).
   *
   * The endpoint allows 20 requests / s per account, and one answer holds the
   * account mode, the position mode and every contract's leverage. Each
   * private call used to send its own (a client is created per request, and
   * each first probes the mode; reading one contract's leverage took three),
   * so a few chart windows opening together used up the quota, and the
   * position / TP/SL sync, which probes too, failed with them.
   *
   * No result is kept here: leverage must read "what it is now". A read is
   * joined only while in flight and young (SETTINGS_JOIN_MS), so one stuck
   * request can't hold up later callers, and `setLeverage` drops it so nobody
   * joins a read from before the change. The two modes it carries are kept
   * for the callers that accept a few minutes' delay.
   *
   * The shared request obeys no single caller's signal; each caller stops
   * waiting by its own (client signal / pre-write deadline).
   */
  private async readSettings(
    pre?: PreWriteReads,
  ): Promise<BitgetAccountSettings | null> {
    const key = this.accountCacheKey;
    const now = Date.now();
    let entry = settingsInflight.get(key);
    if (!entry || now - entry.at >= SETTINGS_JOIN_MS) {
      const read = this.get<BitgetAccountSettings | null>(
        ACCOUNT_SETTINGS_PATH,
        undefined,
        undefined,
        AbortSignal.timeout(SHARED_READ_TIMEOUT_MS),
      ).then((settings) => {
        const exp = Date.now() + ACCOUNT_MODE_TTL_MS;
        if (settings?.accountMode !== 'classic')
          setBounded(utaCache, key, { exp });
        if (settings?.holdMode)
          setBounded(holdModeCache, key, { exp, mode: settings.holdMode });
        return settings;
      });
      const created = { at: now, read };
      entry = created;
      settingsInflight.set(key, created);
      const done = () => {
        if (settingsInflight.get(key) === created) settingsInflight.delete(key);
      };
      // Also keeps a failure nobody is left waiting for from being unhandled
      read.then(done, done);
    }
    try {
      return await this.until(entry.read, ACCOUNT_SETTINGS_PATH, pre);
    } catch (err) {
      if (pre && err instanceof RateLimitError)
        throw preWriteRateLimitError('bitget', pre, ACCOUNT_SETTINGS_PATH);
      throw err;
    }
  }

  /** Waits for a shared read, but no longer than this caller's own signals */
  private until<T>(
    read: Promise<T>,
    path: string,
    pre: PreWriteReads | undefined,
  ): Promise<T> {
    const signal = preWriteReadSignal(this.signal, pre);
    if (!signal) return read;
    return new Promise<T>((resolve, reject) => {
      const stop = () =>
        reject(
          pre?.signal.aborted
            ? preWriteTimeoutError('bitget', pre, path, signal.reason)
            : bitgetRequestError(path, signal.reason),
        );
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      const off = () => signal.removeEventListener('abort', stop);
      read.then(resolve, reject).then(off, off);
    });
  }

  /**
   * Account mode probe, memoized per client instance: verifyCredentials and
   * getBalances are called concurrently in the same poll and share this one
   * in-flight Promise, so each client makes only one extra request.
   *
   * Process-wide only "it is UTA" is kept, for ACCOUNT_MODE_TTL_MS (#2598):
   * every private call probes first, and that alone took most of the
   * endpoint's quota. "Classic" and failures aren't, so an account upgraded to
   * UTA still corrects itself on the next round; one switched back to classic
   * is told so by the exchange (40084), which drops the entry (noteFailure).
   */
  private modeProbe?: Promise<AccountMode>;
  /**
   * The exchange's self-reported raw mode string (classic / hybrid /
   * unified), for diagnostic logs only
   */
  private rawMode?: string;

  private accountMode(pre?: PreWriteReads): Promise<AccountMode> {
    if (!this.modeProbe) {
      const known = utaCache.get(this.accountCacheKey);
      if (known && known.exp > Date.now())
        this.modeProbe = Promise.resolve('uta');
    }
    return this.modeProbe ?? this.probeMode(this.readSettings(pre));
  }

  /** The account mode by this read of settings, memoized on the instance */
  private probeMode(
    read: Promise<BitgetAccountSettings | null>,
  ): Promise<AccountMode> {
    const probe: Promise<AccountMode> = read.then(
      // If it succeeds, the exchange's self-reported accountMode wins; a
      // missing field is treated as UTA — "a classic account succeeding on
      // this endpoint without reporting classic" doesn't exist (it would be
      // 40084)
      (settings) => {
        this.rawMode = settings?.accountMode ?? undefined;
        return settings?.accountMode === 'classic' ? 'classic' : 'uta';
      },
      (err: unknown) => {
        if (
          err instanceof ExchangeUnavailableError &&
          err.raw?.code === CLASSIC_ACCOUNT_CODE
        ) {
          this.rawMode = `40084`;
          return 'classic' as const;
        }
        // Being cut off by a write's pre-read deadline (#555) isn't a
        // conclusion of "mode can't be probed"; don't memoize this failure on
        // the instance, and let the next caller probe again
        if (err instanceof PreWriteTimeoutError && this.modeProbe === probe)
          this.modeProbe = undefined;
        // Auth failure / network problem: let the caller classify it as is;
        // don't misjudge it as a classic account
        throw err;
      },
    );
    this.modeProbe = probe;
    return probe;
  }

  // ---------- Credential verification (binding flow P0) ----------

  async verifyCredentials(): Promise<ApiKeyCheckResult> {
    try {
      // accountMode in settings is an **account-level** attribute that
      // doesn't distinguish keys: after the account upgrades to UTA, old keys
      // created before the upgrade are judged uta too. A key's own nature
      // depends on whether v3 can report its permissions.
      // Asked anew, not from utaCache: binding must see the account as it is
      let mode = await this.probeMode(this.readSettings());
      let path = mode === 'uta' ? UTA_INFO_PATH : CLASSIC_INFO_PATH;
      let info = await this.get<BitgetAccountInfo>(path);

      // permType unrecognizable (old keys return "unknown", permissions empty
      // too) ⇒ this key has classic semantics: its real permissions are only
      // in v2's authorities. Mapping from v3's empty permissions here would
      // assert "no withdraw permission" out of thin air — the permissions
      // were never read. So re-judge as classic and go back to v2 for the
      // real permissions; the upper layer then decides by accountMode
      // whether to allow it.
      // modeProbe is deliberately not rewritten: balances depend on the
      // **account's** capabilities, the account really is UTA, and v3 assets
      // works for this old key too; switching to v2 would hit endpoints that
      // don't exist on demo trading.
      if (mode === 'uta' && isLegacyClassicKey(info)) {
        mode = 'classic';
        path = CLASSIC_INFO_PATH;
        info = await this.get<BitgetAccountInfo>(path);
      }

      const check = mapAccountInfoToCheck(info, mode);
      // Diagnostic log: Bitget's account modes and permission codes differ
      // widely across v2/v3 and live/demo, so this records the shape actually
      // received. Outputs account metadata only, no key material at all.
      // The logger is injected by callers as needed (injected on the binding
      // path, not on the polling path, to avoid flooding every round).
      this.logger?.info('bitget account probed', {
        accountMode: mode,
        rawAccountMode: this.rawMode,
        infoPath: path,
        simulated: this.credentials.simulated ?? false,
        // v2 and v3 name the permission field differently; both are carried
        // as is for comparison against the code table
        authorities: info.authorities ?? null,
        permissions: info.permissions ?? null,
        permType: info.permType ?? null,
        ips: info.ips === null ? null : info.ips === '' ? '(empty)' : '(set)',
        channelCode: info.channelCode ?? null,
        mappedPermissions: check.permissions,
        brokerAffiliation: check.brokerAffiliation,
      });
      return check;
    } catch (err) {
      // Invalid key / signature error / wrong passphrase / IP not in
      // allowlist → a normal business result, not an exception
      if (err instanceof AuthError) {
        return {
          valid: false,
          reason: { code: err.raw?.code, message: err.raw?.message },
          permissions: { read: false, trade: false, withdraw: false },
          ipWhitelisted: 'unknown',
        };
      }
      throw err;
    }
  }

  // ---------- Account ----------

  async getBalances(): Promise<Balance[]> {
    // Three mutually exclusive fetch paths, depending on account mode and
    // live/demo:
    //   UTA          → /api/v3/account/assets (single object, already the
    //                  whole account's USDT-denominated equity)
    //   classic·live → asset overview, summed per account type
    //                  (spot/futures/funding/earn/…)
    //   classic·demo → the asset overview doesn't exist on demo (returns
    //                  40404), and demo has futures only, so query the
    //                  USDT-margined demo futures instead; coin-margined demo
    //                  (SCOIN-FUTURES) isn't counted — demo equity is only for
    //                  flow verification, not worth an extra request per
    //                  round.
    // data may be null in every case (no accounts at all); treated as an
    // empty account rather than thrown.
    // Summed into a single row (USDT≈USD approximation, same basis as the
    // total assets card); per-currency details await the trading features
    let total: number;
    // Available margin and total equity are two numbers and must be fetched
    // separately (see the bitgetUtaAvailable header comment)
    let available: number;
    // The USDT coin's own wallet balance (walletBalance): under UTA
    // total/available are both account-level numbers (multi-currency
    // converted total equity and effEquity-imr respectively), a different
    // thing from how much USDT actually sits in the user's account — the
    // panel's "可用" (available) row must show the latter, and can't
    // substitute the former.
    let walletBalance: number | undefined;
    if ((await this.accountMode()) === 'uta') {
      const raw = await this.get<BitgetUtaAssets | null>(
        '/api/v3/account/assets',
      );
      total = Number(raw?.usdtEquity || 0);
      available = bitgetUtaAvailable(raw, total);
      const usdtAsset = (raw?.assets ?? []).find(
        (a) => a?.coin?.toUpperCase() === 'USDT',
      );
      const equity = Number(usdtAsset?.equity);
      if (Number.isFinite(equity) && usdtAsset?.equity != null) {
        walletBalance = Math.max(0, equity);
      }
    } else if (this.credentials.simulated) {
      const rows = await this.get<BitgetMixAccount[] | null>(
        '/api/v2/mix/account/accounts',
        { productType: DEMO_PRODUCT_TYPE },
      );
      total = sumUsdt(rows, (r) => r.usdtEquity);
      // When no row has an available field, fall back to equity (as the old
      // implementation did); with even one, sum by available
      available = (rows ?? []).some(
        (r) => r.crossedMaxAvailable != null || r.available != null,
      )
        ? sumUsdt(rows, (r) => r.crossedMaxAvailable ?? r.available)
        : total;
      // Demo trading does only USDT-margined futures with no multi-currency
      // conversion, so total equity is the wallet balance itself
      walletBalance = total;
    } else {
      // The classic account overview gives only USDT-denominated balances per
      // account type, with no available basis to take
      total = sumUsdt(
        await this.get<BitgetAccountBalance[] | null>(
          '/api/v2/account/all-account-balance',
        ),
        (r) => r.usdtBalance,
      );
      available = total;
      walletBalance = total;
    }
    const trim = (n: number) =>
      n
        .toFixed(8)
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '');
    const avail = Math.min(Math.max(available, 0), total);
    return [
      {
        currency: 'USDT',
        total: trim(total),
        available: trim(avail),
        frozen: trim(Math.max(total - avail, 0)),
        usdValue: total.toFixed(2),
        ...(walletBalance !== undefined
          ? { walletBalance: trim(walletBalance) }
          : {}),
      },
    ];
  }

  // ---------- Pre-trade (UTA gate / position mode / instrument rules) -------

  /**
   * UTA gate on the trading path: v3 trading endpoints are open only to
   * unified accounts, and a classic account's key gets nothing but a vague
   * 40084. Probe first here (result memoized per client instance; see
   * accountMode) and convert to a user-readable reject code — fail-closed:
   * when the mode can't be probed (network/auth failure), throw the original
   * error rather than allowing by default.
   */
  private async ensureUta(pre?: PreWriteReads): Promise<void> {
    if ((await this.accountMode(pre)) !== 'uta') {
      throw utaRequired();
    }
  }

  /**
   * Perp taker fee rate (Issue #697): `GET /api/v3/account/all-fee-rate`,
   * the category's whole table (USDT-FUTURES / USDC-FUTURES, the same
   * mapping as orders), taking the row for the symbol; one symbol is asked
   * for only when the table lacks it.
   *
   * **Not the per-pair `/api/v3/account/fee-rate`**: it's more direct in the
   * docs, but on demo trading it returns 40404 "Request URL NOT FOUND" in
   * testing (2026-09-29, with the paptrading header in place, while
   * all-fee-rate on the same account works). Both are documented endpoints;
   * this picks the one that works in testing.
   *
   * `takerFeeRate` is a decimal, **positive = charged** (docs: 0.0002 means
   * 2 bps), the opposite sign convention from OKX. Returns undefined when not
   * a finite number, never 0; fee kickbacks (negative) count as 0.
   */
  async getTakerFeeRate(ref: InstrumentRef): Promise<number | undefined> {
    if (ref.marketType !== 'perp') return undefined;
    const symbol = perpSymbolToBitget(ref.symbol);
    const category = perpSymbolToBitgetCategory(ref.symbol);
    const raw =
      (await this.takerFeeTable(category)).get(symbol) ??
      // Not in the table (listed since, or a table the exchange cut short)
      (await this.takerFeeRows({ category, symbol })).get(symbol);
    // An empty string is "unreadable" too: `Number('')` is 0 and would read
    // as a zero rate
    if (typeof raw !== 'string' || raw.trim() === '') return undefined;
    const rate = Number(raw);
    if (!Number.isFinite(rate)) return undefined;
    return Math.max(0, rate);
  }

  /**
   * Every rate of a category in one request: the endpoint allows 3 / s, and
   * asking per contract ran out of it at the fourth chart (#2598). Requests
   * at the same moment share it; a failure isn't kept
   */
  private async takerFeeTable(category: string): Promise<Map<string, string>> {
    const key = `${this.accountCacheKey}|${category}`;
    const hit = takerFeeTables.get(key);
    if (hit && hit.exp > Date.now()) return hit.rates;
    const rates = this.takerFeeRows({ category });
    const entry = { exp: Date.now() + TAKER_FEE_TABLE_TTL_MS, rates };
    setBounded(takerFeeTables, key, entry);
    rates.catch(() => {
      if (takerFeeTables.get(key) === entry) takerFeeTables.delete(key);
    });
    return rates;
  }

  private async takerFeeRows(
    query: Record<string, string>,
  ): Promise<Map<string, string>> {
    const rows = await this.get<
      { symbol?: string | null; takerFeeRate?: string | null }[] | null
    >(
      '/api/v3/account/all-fee-rate',
      query,
      undefined,
      AbortSignal.timeout(SHARED_READ_TIMEOUT_MS),
    );
    const out = new Map<string, string>();
    for (const r of rows ?? [])
      if (r.symbol && typeof r.takerFeeRate === 'string')
        out.set(r.symbol, r.takerFeeRate);
    return out;
  }

  /**
   * Perp trading eligibility (#217): moves {@link ensureUta}'s at-order
   * rejection **forward** onto the panel.
   *
   * The criterion is the same {@link accountMode} probe as ensureUta — the
   * gate appears exactly when ordering would be rejected, never blocking an
   * account that can order, nor missing one that would be rejected.
   *
   * When this is reached: classic accounts are already rejected at binding
   * (`classic_account_unsupported`), so these are accounts "bound as UTA,
   * then switched back to classic on Bitget" — v3 has `POST
   * /api/v3/account/switch` ("only for switching to classic account mode",
   * effective in about 1 minute). Users used to learn this from the reject
   * reason only after filling in a whole order.
   *
   * `switchable` is always false: Bitget exposes no "upgrade to UTA" API
   * (that endpoint only switches toward classic), so we can only guide the
   * user to upgrade in the app themselves.
   *
   * Probe failures are thrown as is: api's perpEligibility treats a failed
   * read as "don't show the gate" (fail-open), consistent with OKX. If
   * getBalances already probed the mode in the same request, the result is
   * shared with no extra request.
   */
  async getTradingEligibility(type: MarketType): Promise<TradingEligibility> {
    if (type !== 'perp') return { eligible: true };
    if ((await this.accountMode()) === 'uta') return { eligible: true };
    return { eligible: false, mode: '经典账户', switchable: false };
  }

  /**
   * Position mode (one_way_mode / hedge_mode). Hedge-mode orders must carry
   * posSide, and the reduceOnly parameter is only legal in net mode —
   * getting the direction wrong gets rejected either way.
   * Module-level cache bucketed by key + environment: private clients are
   * created and discarded per request, so caching on the instance would be
   * no cache at all.
   *
   * For the trading paths (ordering / resolvePosSide): the mode staying put
   * for a few minutes doesn't matter, and the risk traded for saving a
   * request is small. The leverage panel can't tolerate those minutes and
   * reads the mode off its own fresh settings (getLeverage).
   */
  private async holdMode(opts?: {
    /**
     * Pre-read deadline of a write (#555); unreadable still fails open,
     * closed out by the gate before the POST
     */
    pre?: PreWriteReads | undefined;
  }): Promise<string | undefined> {
    const hit = holdModeCache.get(this.accountCacheKey);
    if (hit && hit.exp > Date.now()) return hit.mode;
    try {
      const settings = await this.readSettings(opts?.pre);
      return settings?.holdMode ?? undefined;
    } catch (err) {
      // A failed fetch doesn't block ordering: omit posSide and let the
      // exchange decide (correct in net mode; hedge mode rejects, with the
      // error passed through as is)
      this.logger?.warn('bitget account settings unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * posSide derivation in hedge mode: opening buy→long, sell→short;
   * reduce-only is the reverse (a buy closes a short position). The same
   * derivation as the OKX adapter (which derives its posSide field).
   */
  private async resolvePosSide(
    req: {
      side: 'buy' | 'sell';
      reduceOnly?: boolean;
      positionSide?: 'long' | 'short';
    },
    pre?: PreWriteReads,
  ): Promise<{ posSide?: 'long' | 'short'; hedge: boolean }> {
    const hedge = (await this.holdMode({ pre })) === 'hedge_mode';
    if (!hedge) return { hedge };
    if (req.positionSide) return { posSide: req.positionSide, hedge };
    const opening = !req.reduceOnly;
    return {
      hedge,
      posSide:
        req.side === 'buy'
          ? opening
            ? 'long'
            : 'short'
          : opening
            ? 'short'
            : 'long',
    };
  }

  /**
   * Instrument rules (step / min size), module-level cache; not found means
   * not tradable
   */
  private async instrumentMeta(
    ref: InstrumentRef,
    pre?: PreWriteReads,
  ): Promise<BitgetInstMeta> {
    const category = assertBitgetWritableCategory(ref.symbol);
    const key = `${this.credentials.simulated ? 'demo' : 'live'}:${category}`;
    let values: Map<string, BitgetInstMeta>;
    const hit = bitgetInstMetaCache.get(key);
    if (hit && hit.exp > Date.now()) {
      values = hit.values;
    } else {
      const raw = await this.get<unknown>(
        '/api/v3/market/instruments',
        { category },
        pre,
      );
      values = new Map(
        rowsOf<{
          symbol: string;
          priceMultiplier?: string | null;
          pricePrecision?: string | null;
          quantityMultiplier?: string | null;
          quantityPrecision?: string | null;
          minOrderQty?: string | null;
          maxOrderQty?: string | null;
          maxMarketOrderQty?: string | null;
          minOrderAmount?: string | null;
        }>(raw).map((r) => [
          r.symbol,
          {
            tickSz: gridStep(r.priceMultiplier, r.pricePrecision),
            lotSz: gridStep(r.quantityMultiplier, r.quantityPrecision),
            minSz: r.minOrderQty ?? '0',
            maxSz: r.maxOrderQty ?? '0',
            maxMarketSz: r.maxMarketOrderQty ?? '0',
            minAmount: r.minOrderAmount ?? '0',
          },
        ]),
      );
      bitgetInstMetaCache.set(key, {
        exp: Date.now() + BITGET_INST_META_TTL_MS,
        values,
      });
    }
    const meta = values.get(perpSymbolToBitget(ref.symbol));
    if (!meta) {
      throw new InvalidOrderError(
        'bitget',
        'INSTRUMENT_NOT_FOUND',
        `bitget instrument not found: ${ref.symbol}`,
      );
    }
    return meta;
  }

  // ---------- Account (positions / leverage) ----------

  async getPositions(type?: MarketType): Promise<Position[]> {
    // Spot has no positions; options not integrated
    if (type && type !== 'perp') return [];
    await this.ensureUta();
    const raw = await this.get<unknown>('/api/v3/position/current-position', {
      category: 'USDT-FUTURES',
    });
    return rowsOf<BitgetPositionRaw>(raw).flatMap(
      (r) => mapBitgetPosition(r) ?? [],
    );
  }

  async setLeverage(
    ref: InstrumentRef,
    leverage: number,
    marginMode: 'cross' | 'isolated',
    posSide?: 'long' | 'short',
  ): Promise<void> {
    if (!Number.isFinite(leverage) || leverage <= 0) {
      throw new InvalidOrderError(
        'bitget',
        'LEVERAGE_EXCEEDED',
        `invalid leverage: ${leverage}`,
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    // Isolated + hedge mode requires a multiplier per side
    // (longLeverage/shortLeverage)
    const perSide = await this.leverageIsPerSide(marginMode, { pre });
    const body: Record<string, string> = {
      // Write-path guard (audit M-B4): the read side all hard-codes
      // USDT-FUTURES, so non-USDT-margined writes would go in but never
      // reconcile; reject outright
      category: assertBitgetWritableCategory(ref.symbol),
      symbol: perpSymbolToBitget(ref.symbol),
      marginMode: marginMode === 'isolated' ? 'isolated' : 'crossed',
    };
    if (perSide) {
      /*
       * When changing only one side, **the other must be sent along
       * unchanged too**: this endpoint takes "how much on each side", and
       * omitting a field lets the exchange decide what that side becomes. So
       * read back the current setting first and fill in the side not being
       * changed (if unreadable, fall back to the value being written — that
       * means the instrument was never set individually, so neither side had
       * its own value anyway).
       */
      const current = posSide
        ? await this.leverageRow(ref, marginMode, pre).then(
            (row) => (row ? pickBitgetLeverageSides(row) : {}),
            (err: unknown): { long?: number; short?: number } => {
              // Rate limited / out of time isn't "never set": filling the
              // other side with this side's multiplier would change it
              if (err instanceof PreWriteTimeoutError) throw err;
              return {};
            },
          )
        : {};
      body.longLeverage = String(
        posSide === 'short' ? (current.long ?? leverage) : leverage,
      );
      body.shortLeverage = String(
        posSide === 'long' ? (current.short ?? leverage) : leverage,
      );
    } else {
      // Cross / net mode: the exchange stores a single multiplier; posSide is
      // meaningless here and dropped
      body.leverage = String(leverage);
    }
    try {
      await this.post<unknown>('/api/v3/account/set-leverage', body, pre);
    } catch (err) {
      throw refineBitgetTradeError(err);
    } finally {
      // A settings read sent before this write must not answer a later reader
      settingsInflight.delete(this.accountCacheKey);
    }
  }

  /**
   * Adjust isolated position margin (POST /api/v3/account/set-margin,
   * account-settings.md #set-margin).
   *
   * `posSide` here is **always long/short**: unlike placing orders (sending
   * posSide in net mode gets rejected; see placeOrder), set-margin's posSide
   * is required and accepts only long/short, while current-position's
   * position rows are still labeled long/short in net mode (the posSide field
   * of trade-positions.md #get-current-position) — callers just pass the
   * position side they got as is. `remove` is the docs' name for the reduce
   * action (not reduce).
   *
   * Reject reasons are normalized via refineBitgetTradeError: 40801 (exceeds
   * the max transferable) / 40802 (position is zero) / 40875 (cross not
   * supported) each have a match in matchBitgetRejectReason.
   */
  async adjustPositionMargin(
    ref: InstrumentRef,
    params: {
      positionSide: 'long' | 'short';
      type: 'add' | 'reduce';
      amount: string;
    },
  ): Promise<void> {
    const amt = Number(params.amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        `invalid margin amount: ${params.amount}`,
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    const body = {
      category: assertBitgetWritableCategory(ref.symbol),
      symbol: perpSymbolToBitget(ref.symbol),
      posSide: params.positionSide,
      operation: params.type === 'add' ? 'add' : 'remove',
      amount: params.amount,
    };
    try {
      await this.post<unknown>('/api/v3/account/set-margin', body, pre);
    } catch (err) {
      throw refineBitgetTradeError(err);
    }
  }

  /**
   * Perp position mode (holdMode of account/settings, the same cache used to
   * derive posSide before ordering). `one_way_mode` = net, `hedge_mode` =
   * hedge; unreadable or unseen values both return undefined — unlike
   * resolvePosSide, which treats "not hedge" as net across the board: a wrong
   * guess there gets the order rejected by the exchange, while a wrong guess
   * here gets reported nowhere (see the interface comment).
   */
  async getPerpPositionMode(): Promise<PerpPositionMode | undefined> {
    const mode = await this.holdMode();
    if (mode === 'one_way_mode') return 'one_way';
    if (mode === 'hedge_mode') return 'hedge';
    return undefined;
  }

  /**
   * Read back instrument-level leverage (symbolConfigList of GET
   * /api/v3/account/settings).
   * Always a live read, by design not the holdMode cache: leverage is
   * something the user may have just changed in the app, and this reads "what
   * it is now". perSide likewise — it decides whether the panel shows "one
   * leverage input" or "one each for long and short", and switching hedge
   * mode to net in the exchange's own app/website and immediately coming back
   * to open this panel is a real sequence of actions. The order path
   * (resolvePosSide/setLeverage) uses the cache, where tolerating a few
   * minutes' stale value to save a request is worth it.
   *
   * The account mode gate, the row and the position mode all come from **one**
   * response (#2598): three requests per contract was what used up the
   * endpoint's quota, and one response can't contradict itself.
   *
   * What comes back is the whole account's instrument settings table (one row
   * per pair), with no symbol filter parameter, so the whole table must be
   * pulled and searched locally.
   *
   * Two cases return undefined (= not given; callers fall back to defaults):
   * - the pair isn't in the table: the instrument was never set individually
   *   and uses the exchange's default tier, which we can't know, and another
   *   pair's value must not be substituted;
   * - the pair is there but **in a different margin mode from the one
   *   asked**: the leverage in that row belongs to its own mode, and using
   *   cross's multiplier as isolated's default is wrong.
   */
  async getLeverage(
    ref: InstrumentRef,
    marginMode: 'cross' | 'isolated',
  ): Promise<PerpLeverageSetting> {
    const read = this.readSettings();
    if ((await this.probeMode(read)) !== 'uta') throw utaRequired();
    const settings = await read;
    const row = bitgetLeverageRow(settings, ref, marginMode);
    const hold = settings?.holdMode ?? undefined;
    const perSide = marginMode === 'isolated' && hold === 'hedge_mode';
    /*
     * Reduce-only: only meaningful in net mode, same criterion as the order
     * path (in resolvePosSide hedge = holdMode === 'hedge_mode', everything
     * else goes as net). Left empty only when unreadable; "not hedge" can't
     * be taken as "definitely net".
     *
     * Unlike OKX, Bitget **has no** second account-mode gate: non-UTA
     * accounts are already stopped at ensureUta, so everything reaching here
     * is a unified account.
     */
    const reduceOnlySupported =
      hold === undefined ? undefined : hold !== 'hedge_mode';
    // Even when the pair isn't in the table (never set individually), perSide
    // is still returned: whether per-side setting is possible depends on the
    // account's position mode, not on whether this instrument was set
    return {
      perSide,
      ...(reduceOnlySupported !== undefined ? { reduceOnlySupported } : {}),
      ...(row ? pickBitgetLeverageSides(row) : {}),
    };
  }

  /**
   * A perp's max openable size (`POST /api/v3/account/max-open-available`; see
   * PerpMaxOpenSize).
   *
   * This endpoint **accepts neither leverage nor margin mode**, and computes
   * only with the **cross** row's leverage and account-level available
   * (effEquity) — demo trading test 2026-09-25: with ETHUSDT at cross 3x /
   * isolated 20x, the returned maxBuyOpen works out to 2.9x; with BTCUSDT
   * isolated short 4x, maxSellOpen nearly equals the long 3x side. Yet
   * isolated opens can actually only use the USDT wallet balance (same
   * account with effEquity 16,846 and USDT 10,856: an isolated 3x limit buy of
   * 0.42 BTC@76000 accepted, 0.43 returned 25202 Insufficient balance, cross
   * 0.52 accepted). So:
   *
   * - isolated → always undefined (the number it returns is too large for
   *   isolated; callers estimate locally from the USDT balance);
   * - cross → adopted only for the side whose requested multiplier equals the
   *   cross row's setting; otherwise that side is omitted (when the
   *   multiplier was changed on the panel but no order placed yet, a size
   *   computed by the exchange at the old multiplier means nothing).
   *
   * One call returns both maxBuyOpen / maxSellOpen (in base); side=buy
   * suffices.
   *
   * In net mode maxSellOpen **includes the part that closes the existing
   * long** (#472, demo trading SOLUSDT cross 10x test): no position buy=1648
   * / sell=1648.3; after opening long 1.7, buy=1646.6 / sell=1648 — both sides
   * drift with the market, but Δsell − Δbuy = +1.1 (≈ 0.65 X): the sell side
   * really counts the existing long (just not a whole extra X as on OKX); a
   * limit sell of 1631.5 at sell × 0.99, +0.3% from market, was accepted.
   * Passed through as is, without subtracting the opposite position (reasons
   * in PerpMaxOpenSize).
   */
  async getPerpMaxOpen(
    ref: InstrumentRef,
    query: PerpMaxOpenQuery,
  ): Promise<PerpMaxOpenSize | undefined> {
    if (query.marginMode !== 'cross') return undefined;
    const row = await this.leverageRow(ref, 'cross');
    // Never set: we don't know what multiplier it computes with
    if (!row) return undefined;
    const sides = pickBitgetLeverageSides(row);
    const longOk = sides.long === query.leverage.long;
    const shortOk = sides.short === query.leverage.short;
    if (!longOk && !shortOk) return undefined;
    let data: BitgetMaxOpenAvailable | null;
    try {
      data = await this.post<BitgetMaxOpenAvailable | null>(
        '/api/v3/account/max-open-available',
        {
          category: perpSymbolToBitgetCategory(ref.symbol),
          symbol: perpSymbolToBitget(ref.symbol),
          orderType: query.orderType,
          side: 'buy',
          ...(query.orderType === 'limit' && query.price
            ? { price: query.price }
            : {}),
        },
      );
    } catch (err) {
      if (err instanceof ExchangeUnavailableError && err.raw?.code) {
        this.logger?.warn('bitget max-open-available unavailable', {
          symbol: ref.symbol,
          code: err.raw.code,
        });
        return undefined;
      }
      throw err;
    }
    const pick = (v: string | null | undefined) =>
      v != null && v !== '' && Number(v) >= 0 ? v : undefined;
    const buy = longOk ? pick(data?.maxBuyOpen) : undefined;
    const sell = shortOk ? pick(data?.maxSellOpen) : undefined;
    if (buy === undefined && sell === undefined) return undefined;
    return {
      ...(buy !== undefined ? { buy } : {}),
      ...(sell !== undefined ? { sell } : {}),
    };
  }

  /**
   * Whether long and short are two independent settings: only under
   * "isolated + hedge mode"
   */
  private async leverageIsPerSide(
    marginMode: 'cross' | 'isolated',
    opts?: { pre?: PreWriteReads },
  ): Promise<boolean> {
    return (
      marginMode === 'isolated' && (await this.holdMode(opts)) === 'hedge_mode'
    );
  }

  /**
   * The settings row for this instrument × this margin mode; absent means
   * never set
   */
  private async leverageRow(
    ref: InstrumentRef,
    marginMode: 'cross' | 'isolated',
    pre?: PreWriteReads,
  ): Promise<BitgetSymbolConfig | undefined> {
    await this.ensureUta(pre);
    return bitgetLeverageRow(await this.readSettings(pre), ref, marginMode);
  }

  // ---------- Orders ----------

  async placeOrder(req: PlaceOrderRequest): Promise<Order> {
    if (req.ref.marketType !== 'perp') {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        `bitget placeOrder: ${req.ref.marketType} 未接入（当前仅永续）`,
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    const meta = await this.instrumentMeta(req.ref, pre);
    const qty = validateBitgetQty(req.quantity, meta, {
      orderType: req.type,
      ...(req.price ? { price: req.price } : {}),
    });
    const { posSide, hedge } = await this.resolvePosSide(req, pre);
    const clientOid = this.validClientOid(req.clientOrderId);

    const body: Record<string, unknown> = {
      category: assertBitgetWritableCategory(req.ref.symbol),
      symbol: perpSymbolToBitget(req.ref.symbol),
      side: req.side,
      orderType: req.type,
      qty,
      ...(req.type === 'limit'
        ? {
            price: roundBitgetPriceToStep(
              req.price ?? '0',
              meta.tickSz,
              req.priceRounding,
            ),
            ...(req.timeInForce
              ? { timeInForce: BITGET_TIF[req.timeInForce] }
              : {}),
          }
        : req.timeInForce === 'ioc' || req.timeInForce === 'fok'
          ? { timeInForce: req.timeInForce }
          : {}),
      clientOid,
      marginMode:
        (req.marginMode ?? 'cross') === 'isolated' ? 'isolated' : 'crossed',
      // The reduceOnly parameter is only legal in net mode; hedge mode
      // expresses open/close via posSide × side
      ...(hedge ? { posSide } : req.reduceOnly ? { reduceOnly: 'yes' } : {}),
      ...buildBitgetPresetTpsl(req.attached, meta.tickSz, {
        side: req.side,
        ...(req.reduceOnly ? { reduceOnly: true } : {}),
        ...(hedge && (posSide === 'long' || posSide === 'short')
          ? { positionSide: posSide }
          : {}),
      }),
    };

    let placed: { orderId?: string; clientOid?: string };
    try {
      placed = await this.post<{ orderId?: string; clientOid?: string }>(
        '/api/v3/trade/place-order',
        body,
        pre,
      );
    } catch (err) {
      /**
       * For the three "outcome unknown" codes the docs name, there's an
       * official deterministic way to close out (audit M-B7): "if the
       * following errors occur when operating on orders, query the order
       * details by `clientOid` to confirm the final result" —
       * `40010 Request timed out` / `40725 service return an error` /
       * `45001 Unknown error` (body text of `trade-orders.md#place-order`).
       *
       * Without this step there'd still be no duplicate order (the api layer
       * records non-rejection failures as pending + ack_unknown for
       * reconciliation), but that waits for the next sync round; one lookup
       * here settles it on the spot. If the lookup itself fails / finds
       * nothing, fall back to the original ack_unknown path — never treat
       * "not found" as "not placed", which is exactly what the idempotency
       * ledger guards against.
       */
      if (bitgetNeedsOutcomeLookup(err)) {
        try {
          const confirmed = await this.getOrder(req.ref, {
            clientOrderId: req.clientOrderId,
          });
          this.logger?.warn('bitget place-order outcome recovered', {
            clientOrderId: req.clientOrderId,
            orderId: confirmed.orderId,
            code: (err as { raw?: { code?: string } }).raw?.code ?? null,
          });
          return confirmed;
        } catch {
          // Not found / lookup failed: keep the original error for the upper
          // layer's ack_unknown + reconciliation
        }
      }
      throw refineBitgetTradeError(err);
    }
    /**
     * "Success without an orderId" isn't a failure.
     *
     * Bitget states explicitly: when an order **replaces an existing
     * reduce-only order**, the orderId in the success response may be null.
     * Throwing a 502 outright would report a close that was really accepted
     * as "outcome unknown", and the user would most likely click again —
     * by which time the position may already be gone.
     *
     * Our clientOid is self-generated, carries the Broker prefix and is
     * globally unique, so looking it up gets that order's real orderId. Only
     * if the lookup fails too is the outcome really unknown.
     */
    let orderId = placed?.orderId;
    if (!orderId) {
      try {
        orderId = (
          await this.getOrder(req.ref, { clientOrderId: req.clientOrderId })
        ).orderId;
      } catch (err) {
        throw new ExchangeUnavailableError(
          'bitget',
          `bitget place-order returned no orderId and lookup by clientOid failed: ${
            err instanceof Error ? err.message : err
          }`,
        );
      }
    }
    if (!orderId) {
      throw new ExchangeUnavailableError(
        'bitget',
        'bitget place-order returned no orderId',
      );
    }
    const now = Date.now();
    return {
      ref: req.ref,
      orderId,
      clientOrderId: req.clientOrderId,
      side: req.side,
      type: req.type,
      // The price as sent (tick-snapped by priceRounding), not as requested:
      // callers persist it, and the requested one can sit off the tick grid
      price: typeof body.price === 'string' ? body.price : req.price,
      quantity: req.quantity,
      // Fill progress is synced via order queries; the place response only
      // confirms acceptance
      filledQuantity: '0',
      status: 'open',
      reduceOnly: req.reduceOnly ?? false,
      createdTs: now,
      updatedTs: now,
    };
  }

  async amendOrder(req: AmendOrderRequest): Promise<void> {
    if (!req.orderId && !req.clientOrderId) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'amendOrder requires orderId or clientOrderId',
      );
    }
    if (req.newPrice === undefined && req.newQuantity === undefined) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'amendOrder requires newPrice or newQuantity',
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    const meta = await this.instrumentMeta(req.ref, pre);
    try {
      await this.post<unknown>(
        '/api/v3/trade/modify-order',
        {
          category: assertBitgetWritableCategory(req.ref.symbol),
          symbol: perpSymbolToBitget(req.ref.symbol),
          ...(req.orderId
            ? { orderId: req.orderId }
            : { clientOid: this.validClientOid(req.clientOrderId ?? '') }),
          ...(req.newPrice !== undefined
            ? {
                price: roundBitgetPriceToStep(
                  req.newPrice,
                  meta.tickSz,
                  req.priceRounding,
                ),
              }
            : {}),
          ...(req.newQuantity !== undefined
            ? {
                qty: validateBitgetQty(req.newQuantity, meta, {
                  orderType: 'limit',
                  ...(req.newPrice !== undefined
                    ? { price: req.newPrice }
                    : {}),
                }),
              }
            : {}),
        },
        pre,
      );
    } catch (err) {
      throw refineBitgetTradeError(err, { goneAware: true });
    }
  }

  async cancelOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<void> {
    if (!id.orderId && !id.clientOrderId) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'cancelOrder requires orderId or clientOrderId',
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    try {
      await this.post<unknown>(
        '/api/v3/trade/cancel-order',
        {
          category: perpSymbolToBitgetCategory(ref.symbol),
          ...(id.orderId
            ? { orderId: id.orderId }
            : { clientOid: this.validClientOid(id.clientOrderId ?? '') }),
        },
        pre,
      );
    } catch (err) {
      throw refineBitgetTradeError(err, { goneAware: true });
    }
  }

  async getOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<Order> {
    if (!id.orderId && !id.clientOrderId) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'getOrder requires orderId or clientOrderId',
      );
    }
    await this.ensureUta();
    let raw: unknown;
    try {
      raw = await this.get<unknown>('/api/v3/trade/order-info', {
        category: perpSymbolToBitgetCategory(ref.symbol),
        ...(id.orderId
          ? { orderId: id.orderId }
          : { clientOid: this.validClientOid(id.clientOrderId ?? '') }),
      });
    } catch (err) {
      throw refineBitgetTradeError(err, { goneAware: true });
    }
    const row = firstRowOf<BitgetOrderRaw>(raw);
    if (!row) {
      throw new OrderGoneError(
        'bitget',
        `bitget order not found: ${id.orderId ?? id.clientOrderId}`,
      );
    }
    const order = mapBitgetOrder(row);
    if (!order) {
      throw new ExchangeUnavailableError(
        'bitget',
        `bitget order category not supported: ${row.category} ${row.symbol}`,
      );
    }
    return order;
  }

  async getOpenOrders(type?: MarketType): Promise<Order[]> {
    if (type && type !== 'perp') return [];
    await this.ensureUta();
    const orders: Order[] = [];
    let cursor: string | undefined;
    /**
     * Cursor pagination. The cap went from 3 pages to 20 (2000 orders): 3
     * pages was a "good enough for the panel" judgment, but grid / market
     * making accounts easily exceed 300 orders, and truncation is **silent**
     * — orders missing from the list go unnoticed by the user, and can't be
     * cancelled either. A cap is still needed (against runaway paging).
     *
     * Hitting the cap **must throw** rather than warn and return half: this
     * list has full-set semantics upstream — reconciliation closes out
     * orders "resting locally but absent from the list" as gone, and orders
     * missing from half a list look exactly like "no longer resting".
     * Throwing fails the whole sync round and keeps the previous snapshot,
     * far safer than wrongly closing out a batch of resting orders into
     * terminal states from half a list. Same convention as getPositionTpsl
     * (raw.code=`open_orders_truncated`, same name on the OKX side).
     */
    for (let page = 0; ; page++) {
      if (page >= BITGET_OPEN_ORDERS_MAX_PAGES) {
        throw new ExchangeUnavailableError(
          'bitget',
          `bitget open orders truncated at ${BITGET_OPEN_ORDERS_MAX_PAGES} pages (${orders.length} read)`,
          { code: 'open_orders_truncated' },
        );
      }
      const raw = await this.get<unknown>('/api/v3/trade/unfilled-orders', {
        category: 'USDT-FUTURES',
        limit: '100',
        ...(cursor ? { cursor } : {}),
      });
      const rows = rowsOf<BitgetOrderRaw>(raw);
      for (const r of rows) {
        const order = mapBitgetOrder(r);
        if (order) orders.push(order);
      }
      cursor = (raw as { cursor?: string } | null)?.cursor || undefined;
      if (!cursor || rows.length < 100) break;
    }
    return orders;
  }

  /**
   * History reads with cursor paging + **30-day slicing** (shared by fills
   * and order history).
   *
   * Both Bitget v3 history endpoints say "query within 90 days" and "each
   * query supports only 30 days of data within 90 days" — `startTime` and
   * `endTime` more than 30 days apart are rejected outright. Covering 90
   * days on the first lookback round therefore requires slicing ourselves; a
   * single shot gets no data at all (and the failure looks like "no fills in
   * this period", the hardest kind of gap to notice).
   *
   * Slices go **backward from the most recent**: what a sync round really
   * cares about is new data, so if truncated by the page cap midway, what's
   * lost should be the oldest stretch.
   */
  private async pagedHistory<T>(
    path: string,
    since: number,
    what: string,
  ): Promise<T[]> {
    const now = Date.now();
    const from = Math.max(
      Math.floor(since),
      now - BITGET_HISTORY_MAX_WINDOW_MS + BITGET_HISTORY_EDGE_MARGIN_MS,
    );
    const out: T[] = [];
    let truncated = false;
    let sliceEnd = now;
    while (sliceEnd > from) {
      const sliceStart = Math.max(
        from,
        sliceEnd - BITGET_HISTORY_QUERY_SPAN_MS,
      );
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= BITGET_OPEN_ORDERS_MAX_PAGES) {
          truncated = true;
          break;
        }
        const raw = await this.get<unknown>(path, {
          category: 'USDT-FUTURES',
          limit: '100',
          startTime: String(sliceStart),
          endTime: String(sliceEnd),
          ...(cursor ? { cursor } : {}),
        });
        const rows = rowsOf<T>(raw);
        out.push(...rows);
        cursor = (raw as { cursor?: string } | null)?.cursor || undefined;
        if (!cursor || rows.length < 100) break;
      }
      // Slices are closed intervals; step back 1ms so the row on the boundary
      // isn't collected by both slices (the idempotency key would dedupe it,
      // but it's a wasted insert and skews the "rows fetched this round" log)
      sliceEnd = sliceStart - 1;
    }
    if (truncated) {
      console.warn(
        `[bitget] ${what} truncated at ${BITGET_OPEN_ORDERS_MAX_PAGES} pages/slice (${out.length} returned); some rows are not listed`,
      );
    }
    return out;
  }

  /**
   * Recent fills (GET /api/v3/trade/fills, **90-day** retention, 30-day span
   * per query).
   *
   * No deep/shallow tiers (the `deep` parameter is ignored): v3 has just this
   * one endpoint, and how far back it can backfill is declared honestly in
   * `capabilities.history.fillsWindowMs`. Callers used to cut off at OKX's 3
   * days across the board, needlessly wasting 87 days of Bitget's
   * retrievable history.
   */
  async getFills(params: {
    since: number;
    type?: MarketType;
    deep?: boolean;
  }): Promise<Fill[]> {
    if (params.type && params.type !== 'perp') return [];
    await this.ensureUta();
    const rows = await this.pagedHistory<BitgetFillRaw>(
      '/api/v3/trade/fills',
      params.since,
      'fills',
    );
    return rows.flatMap((r) => mapBitgetFill(r) ?? []);
  }

  /**
   * Order history (GET /api/v3/trade/history-orders, 90 days / 30 days per
   * query).
   *
   * There's only one use: claiming **child orders the exchange placed on our
   * behalf** (execution orders triggered by plan orders / TP/SL), and
   * recording the "liquidation / delivery / trigger" from `delegateType` /
   * `execType` faithfully on local rows. The panel list still reads the
   * local table, not this.
   *
   * The claim key on the Bitget side is `clientOid` — **whether it can be
   * claimed back depends on whether the exchange returns it** (tested: plan
   * orders' clientOid only takes effect for the tpsl type, the trigger type
   * returns empty; see `bitget-plan-clientoid-tpsl-only`). The part that
   * comes back empty can't be claimed and honestly degrades to
   * filled-elsewhere, but `kind` can still be labeled — the user at least
   * sees "this was a stop-loss trigger".
   */
  async getOrderHistory(params: {
    since: number;
    type?: MarketType;
  }): Promise<Order[]> {
    if (params.type && params.type !== 'perp') return [];
    await this.ensureUta();
    const rows = await this.pagedHistory<BitgetOrderRaw>(
      '/api/v3/trade/history-orders',
      params.since,
      'order history',
    );
    return rows.flatMap((r) => mapBitgetOrder(r) ?? []);
  }

  /**
   * Funding fee records that have occurred (v3 financial records,
   * /account/financial-records).
   *
   * Endpoint and field names verified by testing with a real key (see
   * BitgetFinancialRecordRaw): the previously used `/api/v3/account/bills`
   * **doesn't exist** and returns 40404 outright.
   *
   * Financial records are a **mixed ledger** (opens/closes, fill bookings and
   * funding all in one table), with funding only a part of it, filtered out
   * by type enum in `mapBitgetFundingBill` — so the paging check "does this
   * page have 100 rows" looks at **raw row count**, not the filtered count;
   * otherwise a page with fewer than 100 funding rows would be taken as the
   * last page, and everything after it missed.
   *
   * UTA (v3) only: classic accounts' records are in v2 with a different field
   * basis, and `ensureUta` rejects them first — consistent with this
   * adapter's other v3 endpoints, without a separate degraded path for it.
   */
  async getFundingHistory(params: {
    since: number;
    type?: MarketType;
    strict?: boolean;
  }): Promise<FundingPayment[]> {
    if (params.type && params.type !== 'perp') return [];
    await this.ensureUta();
    const out: FundingPayment[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < BITGET_OPEN_ORDERS_MAX_PAGES; page++) {
      const raw = await this.get<unknown>('/api/v3/account/financial-records', {
        category: 'USDT-FUTURES',
        limit: '100',
        ...(params.since > 0
          ? { startTime: String(Math.floor(params.since)) }
          : {}),
        ...(cursor ? { cursor } : {}),
      });
      const rows = rowsOf<BitgetFinancialRecordRaw>(raw);
      for (const r of rows) {
        const mapped = mapBitgetFundingBill(r);
        if (mapped) {
          out.push(mapped);
        } else if (isBitgetFundingType(r.type)) {
          // A funding row the mapper refused (missing / zero mode-field, bad
          // ts — see bitgetFundingAmount). The request is USDT-FUTURES only,
          // so the category filter can't be the cause. A strict caller
          // records "complete" coverage from this read; a bill dropped here
          // would then read as "paid none" at that settlement
          if (params.strict) {
            throw new ExchangeUnavailableError(
              'bitget',
              `bitget funding row unmappable: id=${r.id} symbol=${r.symbol}`,
              { code: 'funding_unmappable' },
            );
          }
          this.logger?.warn('bitget funding row unmappable, skipped', {
            id: r.id,
            symbol: r.symbol,
            type: r.type,
          });
        }
      }
      cursor = (raw as { cursor?: string } | null)?.cursor || undefined;
      if (!cursor || rows.length < 100) return out;
    }
    // Page cap with more to read: strict callers record coverage and must
    // hear about it (see the interface); others keep the old short read
    if (params.strict) {
      throw new ExchangeUnavailableError(
        'bitget',
        `bitget funding truncated at ${BITGET_OPEN_ORDERS_MAX_PAGES} pages`,
        { code: 'funding_truncated' },
      );
    }
    return out;
  }

  /**
   * Ended perp position lifecycles updated since `since` (#1283).
   *
   * The endpoint rejects `startTime` without `endTime` (25200, measured
   * 2026-10-28) and caps the pair at 30 days apart, so the window is walked
   * in ≤30-day slices, each paged by `cursor`. Both bounds filter on
   * **updatedTime** (measured: a record created before the slice but closed
   * inside it is returned), which is what lets a short recent window catch
   * long-lived positions. Same single category as getFundingHistory.
   */
  async getPositionHistory(params: {
    since: number;
    signal?: AbortSignal;
  }): Promise<PositionHistoryRecord[]> {
    await this.ensureUta();
    const now = Date.now();
    let start = Math.max(
      Math.floor(params.since),
      now - BITGET_POSITION_HISTORY_RETENTION_MS,
    );
    // positionId is unique per lifecycle; a Map absorbs a record sitting
    // exactly on a slice boundary
    const out = new Map<string, PositionHistoryRecord>();
    while (start < now) {
      const end = Math.min(start + BITGET_POSITION_HISTORY_SLICE_MS, now);
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        // The caller gave up (timeout): stop spending requests
        params.signal?.throwIfAborted();
        // Throw, don't warn: a short read would be taken as complete by the
        // caller's one full pull and the rest never asked for again
        if (page === BITGET_POSITION_HISTORY_MAX_PAGES) {
          throw new ExchangeUnavailableError(
            'bitget',
            `bitget position history truncated at ${BITGET_POSITION_HISTORY_MAX_PAGES} pages: ${start}-${end}`,
            { code: 'position_history_truncated' },
          );
        }
        const raw = await this.get<unknown>(
          '/api/v3/position/history-position',
          {
            category: 'USDT-FUTURES',
            startTime: String(start),
            endTime: String(end),
            limit: '100',
            ...(cursor ? { cursor } : {}),
          },
        );
        const rows = rowsOf<BitgetPositionHistoryRaw>(raw);
        for (const r of rows) {
          const rec = mapBitgetPositionHistory(r);
          if (rec) out.set(rec.recordKey, rec);
          else {
            this.logger?.warn('bitget position history unmappable, skipped', {
              positionId: r.positionId,
              symbol: r.symbol,
            });
          }
        }
        cursor = (raw as { cursor?: string } | null)?.cursor || undefined;
        if (!cursor || rows.length < 100) break;
      }
      start = end;
    }
    return [...out.values()];
  }

  /**
   * Transfers in and out of the unified account (#800).
   * `/account/financial-records` records the unified account — the same
   * account `/account/assets` read by getBalances covers, so the bases
   * align naturally.
   *
   * ## Why query all six categories
   * `category` is required, and which category real `TRANSFER_IN/OUT` land
   * under can't be produced on demo trading, so can't be tested (see
   * BITGET_TRANSFER_TYPES); the only observed case is claimed demo funds
   * landing in `OTHER`. Betting on one category and losing means silently
   * deducting one less transfer, with today's PnL counting it as profit — so
   * query them all and filter by type locally. A few extra requests per round
   * are no problem under the 20/second/UID rate limit.
   *
   * Nor **can** we filter by `type` server-side: it only accepts documented
   * enums, and `PAPTRADING_USER_IN` returns `40020 Parameter type error`
   * (tested 2026-10-06).
   *
   * The result feeds directly into a subtraction (contract in the interface
   * comment): any category failing throws as usual, hitting the page cap
   * throws too, and no partial results are returned. Paging is judged by
   * **raw row count** (same reason as getFundingHistory).
   */
  async getAccountTransfers(params: {
    since: number;
  }): Promise<AccountTransfer[]> {
    await this.ensureUta();
    const out: AccountTransfer[] = [];
    const startTime = String(Math.max(0, Math.floor(params.since)));
    for (const category of BITGET_FINANCIAL_CATEGORIES) {
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page === BITGET_OPEN_ORDERS_MAX_PAGES) {
          throw new ExchangeUnavailableError(
            'bitget',
            `bitget transfers truncated at ${BITGET_OPEN_ORDERS_MAX_PAGES} pages: ${category}`,
            { code: 'transfers_truncated' },
          );
        }
        const raw = await this.get<unknown>(
          '/api/v3/account/financial-records',
          {
            category,
            startTime,
            limit: '100',
            ...(cursor ? { cursor } : {}),
          },
        );
        const rows = rowsOf<BitgetFinancialRecordRaw>(raw);
        for (const r of rows) {
          const rec = mapBitgetTransferRecord(r);
          if (rec) out.push(rec);
        }
        cursor = (raw as { cursor?: string } | null)?.cursor || undefined;
        if (!cursor || rows.length < 100) break;
      }
    }
    if (out.length === 0) return out;
    /**
     * Convert to USD on the spot: getBalances aggregates the unified account
     * into one USDT row, so the caller can't price BTC/ETH (smoke test
     * 2026-10-06: claimed BTC/ETH/SOL all landed as unpriced). Here each
     * transfer is converted by `assets[]` (`usdValue / equity`) at the same
     * moment; currencies no longer in the account (moved out entirely) get
     * no usdValue, left to the caller's fallback (stablecoins at 1, others
     * judged unknown).
     */
    const assets = await this.get<BitgetUtaAssets | null>(
      '/api/v3/account/assets',
    );
    const rates = bitgetUsdRates(assets);
    /**
     * Then divide by USDT's own USD rate to convert into **USDT terms**:
     * getBalances' equity uses `usdtEquity` (in USDT), and converting
     * transfers at USD differs by a USDT/USD rate — in testing, claiming 388k
     * with no trades at all produced a phantom +127 in today's PnL (USDT
     * valued at ≈0.99967). The field is named usdValue, but its unit follows
     * this exchange's equity; only at the same price do the two cancel out.
     */
    const usdt = rates.get('USDT') ?? 1;
    return out.map((t) => {
      const rate = rates.get(t.currency.toUpperCase());
      return rate === undefined
        ? t
        : { ...t, usdValue: String((Number(t.amount) * rate) / usdt) };
    });
  }

  // ---------- Conditional orders (plan orders: v3 strategy order,
  // type=trigger) ----------

  /**
   * Amend the preset TP/SL of a resting order: `modify-order` sends only the
   * `takeProfit`/`stopLoss` group.
   *
   * Demo trading test 2026-09-10 (see memory
   * perp-tpsl-template-exchange-probe): sending only preset fields without
   * price/qty gives 00000 and readback shows the change; the earlier 25571
   * came from echoing an unchanged price/qty — so price and size are **not
   * echoed** here. Removal sends `"0"` per the docs.
   * All three trigger types are available (including the undocumented
   * `index`): the same day's probe
   * `scripts/probe-bitget-tpsl-trigger-source.ts` tested modify-order's
   * `tpTriggerBy`/`slTriggerBy` — accepted and read back as is, illegal
   * values return 40020; criteria and enum in `bitgetTriggerBy`'s comment
   * (the capability table declares three sources on this basis).
   */
  async amendAttachedTpsl(req: AmendAttachedTpslRequest): Promise<void> {
    if (req.ref.marketType !== 'perp') {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'bitget 附带止盈止损仅支持永续',
      );
    }
    if (req.takeProfit === undefined && req.stopLoss === undefined) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'amendAttachedTpsl requires takeProfit or stopLoss',
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    const meta = await this.instrumentMeta(req.ref, pre);
    try {
      /**
       * **symbol is not sent** (demo trading test 2026-09-11, scripts/tmp
       * probe group D): the same request with only preset fields returns
       * 25571 "price and qty is the same" with symbol, and 00000 without —
       * once symbol is present it judges changes by the "amend price and
       * size" rules. Likewise callers must not echo presets equal to the
       * current values (groups F/G/H); the API layer filters them first.
       */
      await this.post<unknown>(
        '/api/v3/trade/modify-order',
        {
          category: assertBitgetWritableCategory(req.ref.symbol),
          orderId: req.orderId,
          ...buildBitgetModifyPresetTpsl(req, meta.tickSz),
        },
        pre,
      );
    } catch (err) {
      const refined = refineBitgetTradeError(err, { goneAware: true });
      /**
       * **Removal only** and Bitget returns "no change" (25571): this order
       * never had the preset, so clearing it changes nothing — exactly this
       * request's intended terminal state, so treat it as success and let the
       * caller clear the local leg as usual (same as the two gates on the OKX
       * side, for word-for-word the same reasons).
       *
       * Demo trading test 2026-09-12: deleting a leg that exists locally but
       * not on the exchange (left with `registered` omitted after a readback
       * timeout at placement, or a leg silently dropped) returns exactly
       * 25571; without closing it out, that phantom leg could never be deleted
       * from the panel.
       *
       * If any leg in the request is a **set**, 25571 really means "didn't
       * change", and it's thrown as usual.
       */
      if (
        isRemovalOnlyAttachedTpsl(req) &&
        refined instanceof InvalidOrderError &&
        refined.reason === 'AMEND_NO_CHANGE'
      ) {
        return;
      }
      throw refined;
    }
  }

  async placeConditionalOrder(
    req: PlaceConditionalOrderRequest,
  ): Promise<ConditionalOrder> {
    if (req.ref.marketType !== 'perp') {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'bitget 条件单仅支持永续',
      );
    }
    if (req.trailingOffset !== undefined) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'bitget v3 trigger 不支持跟踪止损（trailingOffset）',
      );
    }
    // capability: conditional.attachedTpSl=false — the API layer should have
    // rejected already; this is the fallback
    if (req.attached?.takeProfit || req.attached?.stopLoss) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'bitget 计划委托暂不支持附带止盈止损',
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    const meta = await this.instrumentMeta(req.ref, pre);
    // A plan order's notional uses "the price that will be used after
    // trigger": limit execution has an order price, market execution can
    // only approximate with the trigger price (the exchange too only knows
    // the real fill price at trigger time)
    const qty = validateBitgetQty(req.quantity, meta, {
      orderType: req.execution.type,
      price: req.execution.price ?? req.trigger.price,
    });
    const { posSide, hedge } = await this.resolvePosSide(req, pre);
    const clientOid = this.validClientOid(req.clientOrderId);

    try {
      const placed = await this.post<{ orderId?: string }>(
        '/api/v3/trade/place-strategy-order',
        {
          category: assertBitgetWritableCategory(req.ref.symbol),
          symbol: perpSymbolToBitget(req.ref.symbol),
          type: 'trigger',
          side: req.side,
          qty,
          // clientOid is still sent but **callers must not rely on it**: the
          // docs state "Only valid when type=tpsl; not supported for other
          // strategy types", and ours is the trigger type, so the exchange
          // most likely ignores it silently and the resting list reads it back
          // empty. Kept because sending it is harmless (not rejected; see the
          // P6 smoke test) and it takes effect automatically if Bitget ever
          // supports it; attribution has the exchange-side orderId as a
          // fallback key (see the perp-plan ledger).
          clientOid,
          // Margin mode **must be sent** (demo trading test 2026-09-08:
          // readback echoes marginMode as is, illegal values return 40020).
          // This used to say per the docs "this endpoint has no such
          // parameter" and reject isolated entirely, which was wrong.
          marginMode:
            (req.marginMode ?? 'cross') === 'isolated' ? 'isolated' : 'crossed',
          triggerBy: bitgetTriggerBy(req.trigger.source),
          triggerPrice: roundBitgetTriggerToStep(
            req.trigger.price,
            meta.tickSz,
            req.trigger.direction === 'risesTo',
          ),
          triggerOrderType: req.execution.type,
          ...(req.execution.type === 'limit'
            ? {
                triggerOrderPrice: roundToBitgetStep(
                  req.execution.price ?? req.trigger.price,
                  meta.tickSz,
                ),
              }
            : {}),
          ...(hedge
            ? { posSide }
            : req.reduceOnly
              ? { reduceOnly: 'yes' }
              : {}),
        },
        pre,
      );
      if (!placed?.orderId) {
        throw new ExchangeUnavailableError(
          'bitget',
          'bitget place-strategy-order returned no orderId',
        );
      }
      return {
        ref: req.ref,
        conditionalOrderId: placed.orderId,
        clientOrderId: req.clientOrderId,
        status: 'active',
        request: req,
        createdTs: Date.now(),
      };
    } catch (err) {
      throw refineBitgetTradeError(err);
    }
  }

  /**
   * Attached TP/SL readback (see PrivateTradingClient.getAttachedTpslState).
   *
   * **Conclusions only when certain**. Whether Bitget v3's order-info echoes
   * the preset TP/SL fields, and under what names, we have no tested sample
   * for (placement sends takeProfit/stopLoss, see buildBitgetPresetTpsl; the
   * readback side can only infer the same names). Hence three cases:
   * - the echo **has** the leg's price → registered;
   * - the leg's key is **present but empty** in the echo → not registered
   *   (a real conclusion);
   * - **neither key is present** → our field-name inference doesn't hold;
   *   report **unknown** (omitted), never claiming protection is missing on
   *   that basis.
   *
   * The last is the key one: a wrong field-name guess shows up exactly as
   * "no order has this leg"; treating that as "not registered" would flag
   * every order with a stop-loss in red on the panel, users would re-attach
   * accordingly, and the same position would end up with two stop-losses. A
   * wrong inference is our problem; let it degrade quietly to unknown.
   */
  async getAttachedTpslState(
    ref: InstrumentRef,
    orderId: string,
  ): Promise<{ takeProfit?: boolean; stopLoss?: boolean }> {
    await this.ensureUta();
    let raw: unknown;
    try {
      raw = await this.get<unknown>('/api/v3/trade/order-info', {
        category: perpSymbolToBitgetCategory(ref.symbol),
        orderId,
      });
    } catch (err) {
      throw refineBitgetTradeError(err, { goneAware: true });
    }
    const row = firstRowOf<Record<string, unknown>>(raw);
    if (!row) {
      throw new OrderGoneError('bitget', `bitget order not found: ${orderId}`);
    }
    return readBitgetPresetTpslEcho(row);
  }

  async cancelConditionalOrder(
    _ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<void> {
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    try {
      await this.post<unknown>(
        '/api/v3/trade/cancel-strategy-order',
        {
          orderId: conditionalOrderId,
        },
        pre,
      );
    } catch (err) {
      throw refineBitgetTradeError(err, { goneAware: true });
    }
  }

  /**
   * Amend a resting plan order (trigger type).
   * `/api/v3/trade/modify-strategy-order`.
   *
   * `qty` is marked required in the docs and is echoed back by the caller
   * from the local snapshot (the adapter doesn't fetch the order just for one
   * amend).
   *
   * ## Omitted fields **are preserved** (demo trading test 2026-09-09)
   * This request table also has `triggerBy` / `triggerOrderType` /
   * `triggerOrderPrice`, and it **lacks** the regular amend's line "not
   * passing means unchanged", so the SKILL's testing section said "what the
   * other fields become when only the new trigger price is sent has no
   * tested sample to vouch for it", which once led to a proposed change to
   * "always echo the trigger source". Now there's a sample
   * (`scripts/probe-bitget-modify-strategy-fields.ts`): place a plan order
   * with `triggerBy=mark` + limit execution, amend once sending only
   * `{orderId, qty, triggerPrice}`, and readback shows `triggerBy=mark`,
   * `triggerOrderType=limit` and `triggerOrderPrice` all preserved. Likewise
   * for the protection-leg half (see amendPositionTpsl).
   *
   * So this endpoint is "not passing means unchanged", not "rewrite with the
   * fields sent". Echoing current values is merely redundant; not echoing
   * them loses nothing.
   */
  async amendConditionalOrder(
    req: AmendConditionalOrderRequest,
  ): Promise<void> {
    if (req.ref.marketType !== 'perp') {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'bitget 条件单仅支持永续',
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    /**
     * Execution type has its own field on Bitget (`triggerOrderType`), with
     * the order price separately in `triggerOrderPrice`, and the docs state
     * the latter **can only be changed when `triggerOrderType=limit`** — so
     * when switching back to market that price must not be sent, rather than
     * relying on "it'll be ignored anyway".
     *
     * Switching to limit without a price is rejected locally (same as OKX):
     * a market order has no order price to inherit.
     */
    const execNext = req.newExecution ?? req.execution;
    if (
      execNext === 'limit' &&
      req.newExecution !== undefined &&
      req.newPrice === undefined
    ) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'amendConditionalOrder: switching to limit requires newPrice',
      );
    }
    const meta = await this.instrumentMeta(req.ref, pre);
    const qty = validateBitgetQty(req.newQuantity ?? req.quantity, meta, {
      orderType: execNext,
      ...((req.newPrice ?? req.newTriggerPrice)
        ? { price: (req.newPrice ?? req.newTriggerPrice) as string }
        : {}),
    });
    try {
      await this.post<unknown>(
        '/api/v3/trade/modify-strategy-order',
        {
          orderId: req.conditionalOrderId,
          qty,
          ...(req.newTriggerPrice !== undefined
            ? {
                triggerPrice: roundBitgetTriggerToStep(
                  req.newTriggerPrice,
                  meta.tickSz,
                  req.triggerDirection === 'risesTo',
                ),
              }
            : {}),
          triggerOrderType: execNext,
          ...(execNext === 'limit' && req.newPrice !== undefined
            ? {
                triggerOrderPrice: roundToBitgetStep(req.newPrice, meta.tickSz),
              }
            : {}),
          // Sent only when really changing the source: this endpoint preserves
          // fields not sent (tested 2026-09-08: one amend sending only
          // {orderId, qty, triggerPrice}, and triggerBy still read back mark)
          ...(req.newTriggerSource !== undefined
            ? { triggerBy: bitgetTriggerBy(req.newTriggerSource) }
            : {}),
        },
        pre,
      );
    } catch (err) {
      throw refineBitgetTradeError(err, { goneAware: true });
    }
  }

  /**
   * Amend a set of resting protection legs (tpsl type). Same endpoint, with
   * the takeProfit/stopLoss field group instead.
   *
   * ## "Does amending only TP wipe the SL?" — no (demo trading test
   * 2026-09-09)
   * This was once the most worrying failure on this path, and long had no
   * sample. It's tested now (`scripts/probe-bitget-modify-strategy-fields.ts`:
   * open a minimal position, place a two-leg tpsl with mark trigger + limit
   * execution, amend once sending only `{orderId, qty, takeProfit}`): TP
   * changed, while `stopLoss` / `slLimitPrice` / the four type fields
   * (tpTriggerBy / slTriggerBy / tpOrderType / slOrderType) were all
   * preserved.
   *
   * **Both legs are still sent** — the caller has the current values anyway,
   * so echoing costs nothing; it's just no longer treated as a hard rule of
   * "don't, and a leg is lost".
   *
   * `qty`: the docs say "yes" (required), which **doesn't hold in testing**
   * (demo trading 2026-09-09, `probe-bitget-docking-round2.ts` section T-B7):
   * a `tpslMode=full` protection leg sent only `{orderId, takeProfit}` without
   * qty → accepted and really amended, with readback qty still the position
   * size; only `qty="0"` gives `40020 Parameter qty error`. Combined with the
   * "not passing means unchanged" semantics above, when the quantity can't be
   * read back (PositionTpslLeg.quantity may be omitted) just **omit** it and
   * the exchange keeps the original size. This used to reject locally — a
   * failure path conjured out of the docs' "required", blocking exactly the
   * costliest outcome, "protection legs can't be amended". When readable, it
   * is echoed and step-validated as usual.
   *
   * **`qty` must not exceed the current position size** (#566, tested
   * 2026-09-27): partial-position legs (attached TP/SL are such) don't shrink
   * after a manual partial close, and once the leg size exceeds the position,
   * every amend returns 40725 — even without sending qty. This just sends the
   * quantity the caller gives; clamping to the position size is done by api's
   * `amendQuantityFor` (it has the live position and the side this leg
   * protects; the adapter doesn't).
   */
  async amendPositionTpsl(req: AmendPositionTpslRequest): Promise<void> {
    if (req.ref.marketType !== 'perp') {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        'bitget 条件单仅支持永续',
      );
    }
    // Read-only pre-reads before the POST share one deadline (#555; see
    // core/pre-write.ts)
    const pre = this.preWrite();
    await this.ensureUta(pre);
    const meta = await this.instrumentMeta(req.ref, pre);
    /**
     * price/orderType are **deliberately not passed** here: what's amended
     * is a protection leg the exchange already accepted, with the quantity
     * taken from that order itself. An extra local notional/max check would
     * only shut out a legitimate reprice (that order got placed, so it passed
     * the exchange's gates), and the cost of blocking is a protection leg that
     * can't be amended. Step and min size are validated as usual.
     */
    const qty =
      req.quantity === undefined
        ? undefined
        : validateBitgetQty(req.quantity, meta);
    const px = (v: string) => roundToBitgetStep(v, meta.tickSz);
    /**
     * Execution type and order price are two fields, and the docs state
     * `tpLimitPrice` / `slLimitPrice` **can only be changed when
     * `tpOrderType`/`slOrderType` = limit**. So:
     * - target is market → send only `xxOrderType: 'market'`, with **no**
     *   price at all;
     * - target is limit → send type and price together; without a price,
     *   reject locally (a market leg has no price to inherit).
     *
     * When the execution type isn't changing, the old basis applies: send the
     * price if given, otherwise don't (sending less means unchanged, tested
     * 2026-09-09; see this method's header comment).
     */
    const legFields = (
      leg: AmendPositionTpslLeg | undefined,
      keys: { trigger: string; type: string; limit: string; by: string },
    ): Record<string, string> => {
      if (!leg) return {};
      if (leg.execution === 'limit' && leg.price === undefined) {
        throw new InvalidOrderError(
          'bitget',
          'UNKNOWN',
          `amendPositionTpsl: ${keys.trigger} switching to limit requires price`,
        );
      }
      const wantsLimit = (leg.execution ?? 'limit') === 'limit';
      return {
        ...(leg.triggerPrice !== undefined
          ? { [keys.trigger]: px(leg.triggerPrice) }
          : {}),
        ...(leg.execution !== undefined ? { [keys.type]: leg.execution } : {}),
        ...(wantsLimit && leg.price !== undefined
          ? { [keys.limit]: px(leg.price) }
          : {}),
        // The trigger source is independent of price and execution type:
        // changing the source needn't change them along with it (all three
        // sources tested as supported; see bitgetTriggerBy's comment — the
        // docs listing only market/mark means the docs are incomplete)
        ...(leg.triggerSource !== undefined
          ? { [keys.by]: bitgetTriggerBy(leg.triggerSource) }
          : {}),
      };
    };
    try {
      await this.post<unknown>(
        '/api/v3/trade/modify-strategy-order',
        {
          orderId: req.orderId,
          ...(qty !== undefined ? { qty } : {}),
          ...legFields(req.takeProfit, {
            trigger: 'takeProfit',
            type: 'tpOrderType',
            limit: 'tpLimitPrice',
            by: 'tpTriggerBy',
          }),
          ...legFields(req.stopLoss, {
            trigger: 'stopLoss',
            type: 'slOrderType',
            limit: 'slLimitPrice',
            by: 'slTriggerBy',
          }),
        },
        pre,
      );
    } catch (err) {
      throw refineBitgetTradeError(err, { goneAware: true });
    }
  }

  /**
   * The single read primitive for resting strategy orders
   * (`GET /api/v3/trade/unfilled-strategy-orders`).
   *
   * **This endpoint doesn't paginate; it returns everything at once.** Demo
   * trading test 2026-09-09: with 200 resting, all four reads — no params /
   * `limit=100` / `limit=500` / `limit=10` — **return 200 rows** as a bare
   * array with no `cursor` — `limit` is ignored entirely. The docs
   * (`trade-strategy.md`) indeed list only the `category` and `type` queries,
   * with no pagination parameters.
   *
   * This used to page by `limit` + `cursor`, with a guard that "throws
   * plan_orders_truncated on hitting the page cap" — that guard was **dead
   * code**: `cursor` was always undefined, the loop always broke on the first
   * page, and the guard never fired once. Deleting it isn't loosening
   * protection, because resting strategy orders have an account-level hard
   * cap of 200 (see BITGET_MAX_CONCURRENT_STRATEGY_ORDERS), so a single
   * request holds them all anyway.
   *
   * The only remaining criterion is **the cap itself**: more than 200 rows
   * coming back means the exchange raised the cap, and "cap raised" is
   * precisely the precondition for "this endpoint may start paginating" —
   * at that point someone must come back and retest, or orders will be
   * silently missed again (one protection leg fewer listed = the panel shows
   * "this position has no stop-loss", the user places another, and the same
   * position ends up with two).
   */
  private async readStrategyOrders<T>(type: 'trigger' | 'tpsl'): Promise<T[]> {
    const raw = await this.get<unknown>(
      '/api/v3/trade/unfilled-strategy-orders',
      { category: 'USDT-FUTURES', type },
    );
    const rows = rowsOf<T>(raw);
    if (rows.length > BITGET_MAX_CONCURRENT_STRATEGY_ORDERS) {
      console.warn(
        `[bitget] unfilled-strategy-orders(${type}) 回了 ${rows.length} 行，` +
          `超过实测的账户级上限 ${BITGET_MAX_CONCURRENT_STRATEGY_ORDERS} —— ` +
          '上游上限可能已放开，需重新确认这个端点是否仍然一次全回（见 probe-bitget-doc-gaps.ts）',
      );
    }
    return rows;
  }

  /**
   * Resting plan orders (trigger orders). Read semantics: see
   * readStrategyOrders.
   */
  async getOpenConditionalOrders(
    type?: MarketType,
  ): Promise<ConditionalOrder[]> {
    if (type && type !== 'perp') return [];
    await this.ensureUta();
    const rows =
      await this.readStrategyOrders<BitgetStrategyOrderRaw>('trigger');
    return rows.flatMap((r) => mapBitgetStrategyOrder(r) ?? []);
  }

  /**
   * Plan order terminal state: `GET /api/v3/trade/history-strategy-orders`
   * (type=trigger). Demo trading testing shows this endpoint **doesn't filter
   * by orderId** (the whole table comes back even when passed), so we can
   * only pull the latest page and search it ourselves; row `status` values
   * seen include `cancelled` / `failed`. The reaper only asks about legs that
   * just left (within the 60s grace period), so the latest 100 suffice;
   * not found lands on unknown.
   */
  async getConditionalOrderState(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<ConditionalOrderState> {
    await this.ensureUta();
    const raw = await this.get<unknown>(
      '/api/v3/trade/history-strategy-orders',
      {
        category: perpSymbolToBitgetCategory(ref.symbol),
        type: 'trigger',
        limit: '100',
      },
    );
    const row = rowsOf<{ orderId?: string; status?: string }>(raw).find(
      (r) => r.orderId === conditionalOrderId,
    );
    if (!row) {
      // Not in history: may still be resting (the caller already judged it
      // not resting this round, so it's outside the window / page)
      return 'unknown';
    }
    return mapBitgetStrategyStatus(row.status);
  }

  /**
   * Position-level TP/SL (resting protection legs). Same endpoint with
   * `type=tpsl` — the one above queries trigger orders used for entry, and on
   * Bitget the two kinds are separated by exactly this parameter. The basis
   * for "everything at once, no pagination" is the same as
   * readStrategyOrders.
   *
   * Unreadable still throws (`position_tpsl_unparseable`, in
   * groupBitgetTpslOrders): that protection targets **field renames**,
   * unrelated to pagination; don't delete it along with that.
   */
  async getPositionTpsl(type?: MarketType): Promise<PositionTpsl[]> {
    if (type && type !== 'perp') return [];
    await this.ensureUta();
    /**
     * Per order / whole position (PositionTpslLeg.scope, #1016) can only be
     * determined by comparing qty against the position size, so positions are
     * read **around** the strategy orders: read positions, then strategy
     * orders, then positions again if there are per-order candidates; a
     * position whose two reads differ isn't trusted (reported unknown). With
     * a single read, a fill happening right between reading strategy orders
     * and positions would make a whole-position order's qty (which moves with
     * the position, tested 2026-10-16) mismatch the position size read, and
     * be misreported as per order — the one direction the gate must never get
     * wrong. The second read is sent only when there are candidates: on the
     * sync path there almost never are.
     *
     * A failed position read doesn't drag down the protection legs: scope
     * all lands on unknown (the gate still blocks), and legs are returned as
     * usual — "is there protection" on the panel matters far more than "which
     * kind".
     */
    const readTotals = () =>
      this.readPositionTotals().catch(() => new Map<string, string>());
    const before = await readTotals();
    const rows = await this.readStrategyOrders<BitgetTpslOrderRaw>('tpsl');
    let totals = before;
    if (rows.some((r) => bitgetTpslScope(r, before) === 'order')) {
      const after = await readTotals();
      totals = new Map(
        [...before].filter(([key, total]) => after.get(key) === total),
      );
    }
    return groupBitgetTpslOrders(rows, totals);
  }

  /**
   * Position sizes (base, frozen included) indexed by bitgetPositionKey —
   * only for scope determination
   */
  private async readPositionTotals(): Promise<Map<string, string>> {
    const raw = await this.get<unknown>('/api/v3/position/current-position', {
      category: 'USDT-FUTURES',
    });
    const out = new Map<string, string>();
    for (const r of rowsOf<BitgetPositionRaw>(raw)) {
      if (r.total && Number(r.total) > 0)
        out.set(bitgetPositionKey(r), r.total);
    }
    return out;
  }

  /**
   * clientOid format validation. **No Broker prefix injection**: Bitget's
   * attribution mechanism is the X-CHANNEL-API-CODE request header (see
   * bitgetAuthHeaders); stuffing a prefix into clientOid gets no
   * attribution, and would make "prefix stripping" on readback mangle normal
   * business ids starting with that string.
   */
  private validClientOid(clientOid: string): string {
    if (!BITGET_CLIENT_OID_RE.test(clientOid)) {
      throw new InvalidOrderError(
        'bitget',
        'UNKNOWN',
        `invalid clientOid (must match ${BITGET_CLIENT_OID_RE}): ${clientOid}`,
      );
    }
    return clientOid;
  }

  // ---------- Private streams (TODO: ws-private.ts) ----------

  watchOrders(): Subscription<Order> {
    throw new Error('TODO: Bitget private WS watchOrders');
  }
  watchFills(): Subscription<Fill> {
    throw new Error('TODO: Bitget private WS watchFills');
  }
  watchPositions(): Subscription<Position> {
    throw new Error('TODO: Bitget private WS watchPositions');
  }
  watchBalances(): Subscription<Balance> {
    throw new Error('TODO: Bitget private WS watchBalances');
  }
  watchStatus(): Subscription<ConnectionStatus> {
    throw new Error('TODO: Bitget private WS watchStatus');
  }

  /** Open private position streams: shut down together on close() */
  private readonly positionStreams = new Set<BitgetPositionStream>();

  /**
   * Position change notifications (Issue #353); the credentials' simulated
   * flag decides the host
   */
  watchPositionChanges(): Subscription<PositionChange> {
    const stream = new BitgetPositionStream(this.credentials, {
      label: `bitget-private:${this.credentials.simulated ? 'demo' : 'live'}`,
    });
    this.positionStreams.add(stream);
    const end = stream.subscription.onUnsubscribe;
    stream.subscription.onUnsubscribe = () => {
      this.positionStreams.delete(stream);
      end?.();
    };
    return stream.subscription;
  }

  async close(): Promise<void> {
    for (const stream of this.positionStreams) stream.close();
    this.positionStreams.clear();
  }
}

// ---------- v3 trading helpers (module-level: private clients are discarded
// per request, so caches must be hoisted) ----------

/**
 * One symbolConfigList row → multiplier. The three leverage fields
 * (leverage / longLeverage / shortLeverage) are considered together, taking
 * the **smaller**: this value becomes the order panel's default multiplier
 * and may only be lower than the exchange side, never higher (same basis as
 * the OKX adapter taking the smaller of long/short). Values may be strings
 * (tested), numbers or arrays (per the docs); all three forms are accepted.
 * Exported for unit tests.
 */
export function pickBitgetLeverage(
  row: BitgetSymbolConfig,
): number | undefined {
  const levers = [row.leverage, row.longLeverage, row.shortLeverage]
    .flatMap(parseBitgetLevers)
    .filter((n) => n > 0);
  return levers.length > 0 ? Math.min(...levers) : undefined;
}

/**
 * One leverage field → numbers (string / number / array / {leverage}, all
 * four forms accepted)
 */
function parseBitgetLevers(raw: unknown): number[] {
  return (Array.isArray(raw) ? raw : [raw])
    .map((v) =>
      Number(
        v !== null && typeof v === 'object'
          ? (v as { leverage?: unknown }).leverage
          : v,
      ),
    )
    .filter((n) => Number.isFinite(n) && n > 0);
}

/**
 * One symbolConfigList row → per-side multipliers for long and short.
 *
 * Per-side fields first, falling back to the shared `leverage` when missing:
 * in demo trading testing, the cross row under hedge_mode is
 * `leverage:"10"` with both per-side fields null, while setLeverage under
 * "isolated + hedge" writes exactly that per-side pair — all three fields
 * must be considered; reading just one would read such rows as "never set".
 * Exported for unit tests.
 */
export function pickBitgetLeverageSides(row: BitgetSymbolConfig): {
  long?: number;
  short?: number;
} {
  const shared = parseBitgetLevers(row.leverage).at(0);
  const long = parseBitgetLevers(row.longLeverage).at(0) ?? shared;
  const short = parseBitgetLevers(row.shortLeverage).at(0) ?? shared;
  return {
    ...(long !== undefined ? { long } : {}),
    ...(short !== undefined ? { short } : {}),
  };
}

function utaRequired(): InvalidOrderError {
  return new InvalidOrderError(
    'bitget',
    'ACCOUNT_MODE_UNSUPPORTED',
    'bitget classic account: v3 trading requires UTA (unified account)',
  );
}

function bitgetLeverageRow(
  settings: BitgetAccountSettings | null,
  ref: InstrumentRef,
  marginMode: 'cross' | 'isolated',
): BitgetSymbolConfig | undefined {
  // The same mapping as the write side (setLeverage): read with whatever
  // category/symbol it writes with, or it becomes "goes in, can't be read
  // back"
  const category = perpSymbolToBitgetCategory(ref.symbol).toUpperCase();
  const symbol = perpSymbolToBitget(ref.symbol).toUpperCase();
  const want = marginMode === 'isolated' ? 'isolated' : 'crossed';
  return (settings?.symbolConfigList ?? []).find(
    (c) =>
      (c.symbol ?? '').toUpperCase() === symbol &&
      (c.category ?? '').toUpperCase() === category &&
      (c.marginMode ?? '').toLowerCase() === want,
  );
}

/**
 * Account and position mode, by key + environment; accounts rarely switch
 * either, and a short TTL covers the switching window. Refilled by every
 * settings read (readSettings). `utaCache` holds only accounts known to be UTA
 */
const ACCOUNT_MODE_TTL_MS = 5 * 60_000;
const utaCache = new Map<string, { exp: number }>();
const holdModeCache = new Map<string, { exp: number; mode: string }>();

/** Settings reads under way, by the same key (readSettings) */
const settingsInflight = new Map<
  string,
  { at: number; read: Promise<BitgetAccountSettings | null> }
>();
/** A read older than this is no longer joined: a new one is sent */
const SETTINGS_JOIN_MS = 1_000;
/** Limit of a read shared between clients: no caller's signal ends it */
const SHARED_READ_TIMEOUT_MS = 8_000;

/** Test hook: forget what earlier clients learned about their accounts */
export function resetBitgetAccountCaches(): void {
  utaCache.clear();
  holdModeCache.clear();
  settingsInflight.clear();
  takerFeeTables.clear();
}

/**
 * Taker rates of one account and category, `symbol → takerFeeRate` (#2598).
 * Callers keep a rate for an hour; this only has to outlive a page load
 */
const takerFeeTables = new Map<
  string,
  { exp: number; rates: Promise<Map<string, string>> }
>();
const TAKER_FEE_TABLE_TTL_MS = 10 * 60_000;

/** Instrument rule (step / min size) cache */
interface BitgetInstMeta {
  tickSz: string;
  lotSz: string;
  minSz: string;
  /** Max size per limit order (in base); `0` / empty = no limit */
  maxSz: string;
  /**
   * Max size per market order (in base); `0` / empty = no limit. Returned for
   * futures only
   */
  maxMarketSz: string;
  /**
   * Minimum order amount (in quote). **A separate gate** from minSz; see
   * validateBitgetQty
   */
  minAmount: string;
}
const bitgetInstMetaCache = new Map<
  string,
  { exp: number; values: Map<string, BitgetInstMeta> }
>();
const BITGET_INST_META_TTL_MS = 5 * 60_000;

/**
 * **Local** constraint on clientOid — a conservative choice, not copied from
 * any one doc.
 *
 * The official docs give two mutually contradictory regexes: regular orders
 * (REST place/modify and all WS trading ops) say
 * `^[0-9A-Za-z_:#\-+\s]{1,32}$` (accepting `#` `+` space, not `.` `/`),
 * strategy orders say `^[\.A-Z\:/a-z0-9_-]{1,32}$` (accepting `.` `/`, not
 * `#` `+` space).
 *
 * The demo trading probe on 2026-09-09 (scripts/probe-bitget-doc-gaps.ts)
 * fired one shot for each of eight characters: `.` `/` `#` `+` space `:`
 * `_` `-` were **all accepted on both endpoints**, and stored verbatim in
 * order-info readback. That is, what the exchange actually accepts is **even
 * wider than the union** of the two regexes; neither doc is accurate.
 *
 * Since upstream is wider than the docs, there's no reason to "loosen per
 * the docs" here; keeping this stricter local gate is enough — it guards
 * against us mis-building IDs, not validating on the exchange's behalf. Our
 * generated business IDs are `hk` + base36 + hex (pure alphanumeric), valid
 * under either basis.
 */
const BITGET_CLIENT_OID_RE = /^[.A-Za-z0-9:/_-]{1,32}$/;

/** Unified TIF → Bitget timeInForce value */
/**
 * Category guard on write paths (audit 2026-09-09 M-B4).
 *
 * `perpSymbolToBitgetCategory` builds the category from the symbol's quote
 * segment, so BTC-USDC-PERP yields `USDC-FUTURES` — the write paths (place /
 * plan orders / instruments / set leverage) send it on as is, while **the
 * read paths all hard-code `USDT-FUTURES`** (getPositions / getOpenOrders /
 * getFills / financial-records / unfilled-strategy-orders /
 * mapBitgetPosition). The result is "goes in, never reconciles": orders can
 * be placed, positions opened, protection legs placed, but reconciliation
 * sees none of them → closed out as `gone`, the panel shows "this position
 * has no protection", and the user places another.
 *
 * The public `getInstruments` currently feeds only USDT-margined, so product
 * paths are unlikely to reach this, but the asymmetry between the two sides
 * is a time bomb in itself. Same treatment as COIN-FUTURES: reject outright
 * on the write side, rather than failing indirectly through an invalid
 * category. To enable USDC, first make those six read-side places fetch per
 * product type.
 */
export function assertBitgetWritableCategory(symbol: string): string {
  const category = perpSymbolToBitgetCategory(symbol);
  if (category !== 'USDT-FUTURES') {
    throw new InvalidOrderError(
      'bitget',
      'UNKNOWN',
      `bitget ${category} 未接入（当前仅 USDT 本位永续；读路径尚未按品类分流）`,
    );
  }
  return category;
}

const BITGET_TIF: Record<'gtc' | 'ioc' | 'fok' | 'postOnly', string> = {
  gtc: 'gtc',
  ioc: 'ioc',
  fok: 'fok',
  postOnly: 'post_only',
};

/**
 * Unified trigger price type → Bitget trigger source: market (last price) /
 * mark (mark price) / index (index price). **All four carriers share one
 * enum**, handled by one function end to end: plan orders' `triggerBy`, the
 * order presets' and modify-order's `tpTriggerBy`/`slTriggerBy`, and
 * position-level protection legs' (place/modify-strategy-order)
 * `tpTriggerBy`/`slTriggerBy`.
 *
 * Support for all three sources was found by testing; the docs list only
 * market/mark on **every table**:
 * - plan orders' `triggerBy`: demo trading 2026-09-08 (this used to reject
 *   index fail-closed per the docs);
 * - the other three: demo trading 2026-09-10,
 *   `api/scripts/probe-bitget-tpsl-trigger-source.ts` — sending `index` was
 *   accepted everywhere and read back as is, while the illegal value
 *   `bogus_src` always returned `40020 Parameter tpTriggerBy=bogus_src error`
 *   (the field really is parsed, not accepted and dropped).
 *
 * A `bitgetPresetTriggerBy` that accepted only two sources and threw on
 * index once coexisted with this function, justified as "the two attached
 * fields share a name with the plan order's but use a different enum" —
 * that was paraphrasing the docs, and it was deleted once testing disproved
 * it. Before splitting into two mappings again, first produce a probe sample
 * showing "some place really doesn't accept index".
 */
export function bitgetTriggerBy(source: 'last' | 'mark' | 'index'): string {
  if (source === 'index') return 'index';
  return source === 'mark' ? 'mark' : 'market';
}

/**
 * Unified row extraction for v3 GETs' two data shapes ({list:[...]} or a
 * bare array)
 */
function rowsOf<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  const list = (data as { list?: T[] } | null)?.list;
  return Array.isArray(list) ? list : [];
}

/**
 * Single-row read: accepts array / {list} / bare object (the docs don't
 * pin down order-info's shape)
 */
function firstRowOf<T>(data: unknown): T | undefined {
  const rows = rowsOf<T>(data);
  if (rows.length > 0) return rows[0];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    // A bare object without a list field → it is the row itself; with list
    // (an empty array) there really is none
    if (!('list' in (data as Record<string, unknown>))) return data as T;
  }
  return undefined;
}

/** Decimal places → step (2 → 0.01); invalid input returns '0' (unchecked) */
function bitgetPrecisionStep(precision: string | null | undefined): string {
  const p = Number(precision);
  if (!Number.isInteger(p) || p < 0 || p > 12) return '0';
  return p === 0 ? '1' : `0.${'0'.repeat(p - 1)}1`;
}

function gridStep(
  multiplier: string | null | undefined,
  precision: string | null | undefined,
): string {
  return multiplier && Number(multiplier) > 0
    ? multiplier
    : bitgetPrecisionStep(precision);
}

/**
 * Snap a value to the step (round to nearest); returns as is when the step
 * is 0 / invalid
 */
/**
 * Rounded result → fixed-length decimal string. Formatted **by the step's
 * decimal places**, not toFixed(12) then trimming zeros:
 * `1200001 * 0.1 = 120000.10000000001`, toFixed(12) gives
 * "120000.100000000006", whose last digit isn't 0, so the zero-trimming
 * regex can't eat a single character — that string would be sent to the
 * exchange verbatim as the order/trigger price, getting back a "price not on
 * step" rejection.
 *
 * When the step has no decimal places, **don't trim zeros**: running
 * `/\.?0+$/` on an integer string would cut "120000" down to "120".
 */
function formatToBitgetStep(rounded: number, step: string): string {
  const dot = step.indexOf('.');
  const dp = dot < 0 ? 0 : Math.min(step.length - dot - 1, 12);
  const s = rounded.toFixed(dp);
  return dp > 0 ? s.replace(/\.?0+$/, '') || '0' : s;
}

export function roundToBitgetStep(value: string, step: string): string {
  const v = Number(value);
  const s = Number(step);
  if (!(s > 0) || !Number.isFinite(v)) return value;
  return formatToBitgetStep(Math.round(v / s) * s, step);
}

/**
 * Order price snapping (audit R4-11): semantics identical to OKX's
 * roundPriceToStep; **change one, check the other two** (OKX / Bitget /
 * Deribit each keep a copy).
 */
export function roundBitgetPriceToStep(
  value: string,
  step: string,
  mode: 'nearest' | 'down' | 'up' = 'nearest',
): string {
  if (mode === 'nearest') return roundToBitgetStep(value, step);
  return roundBitgetTriggerToStep(value, step, mode === 'up');
}

/**
 * Directional snapping **for trigger prices only**: rising triggers always
 * ceil, falling ones always floor. Same basis as OKX's roundTriggerToStep
 * (each exchange keeps a copy; **change one, check the other**).
 *
 * Round-to-nearest is unsafe for trigger prices: a trigger price close to
 * the anchor (entry price / current price) gets pushed back onto the anchor,
 * or even to its other side, reversing the trigger direction — a long's
 * stop-loss ends up above the entry price and fires as soon as it's placed.
 * Order prices (price/tpLimitPrice/…) aren't bound by this and still use
 * roundToBitgetStep.
 *
 * Authoritative snapping is done on the api side (only it knows the anchor;
 * see lib/perp-tpsl.ts and lib/perp-plan.ts); this only guarantees rounding
 * never reverses the direction. Exported for unit tests.
 */
export function roundBitgetTriggerToStep(
  value: string,
  step: string,
  up: boolean,
): string {
  const v = Number(value);
  const s = Number(step);
  if (!(s > 0) || !Number.isFinite(v)) return value;
  // Float glitches (0.3/0.1 = 2.9999999999999996) would make ceil push an
  // extra step for nothing
  const eps = 1e-9;
  const steps = v / s;
  const r = (up ? Math.ceil(steps - eps) : Math.floor(steps + eps)) * s;
  return formatToBitgetStep(r, step);
}

/**
 * Trigger direction of attached TP/SL legs: for longs TP rises and SL falls,
 * the reverse for shorts. Same basis as api's lib/perp-tpsl.ts signFor and
 * OKX's attachedLegUp.
 */
export function bitgetAttachedLegUp(
  leg: 'tp' | 'sl',
  dir: {
    side: 'buy' | 'sell';
    reduceOnly?: boolean;
    positionSide?: 'long' | 'short';
  },
): boolean {
  const long = dir.positionSide
    ? dir.positionSide === 'long'
    : dir.reduceOnly
      ? dir.side === 'sell'
      : dir.side === 'buy';
  return leg === 'tp' ? long : !long;
}

/**
 * Quantity validation (in base): on the lotSz grid and not below minSz;
 * obviously invalid values are stopped locally, rather than hitting the
 * exchange for a bare error code (same basis as OKX's baseQtyToContracts,
 * except Bitget quantities are in base already, no contract conversion
 * needed). Exported for unit tests.
 */
export function validateBitgetQty(
  quantity: string,
  meta: BitgetInstMeta,
  /**
   * The notional and max-size gates need price and order type; when those
   * aren't available only these two are skipped, while step / min size are
   * validated as usual (the caller not giving a price ≠ letting an obviously
   * invalid quantity through).
   */
  opts?: { price?: string; orderType?: 'limit' | 'market' },
): string {
  const qty = Number(quantity);
  const lot = Number(meta.lotSz);
  if (!(qty > 0)) {
    throw new InvalidOrderError(
      'bitget',
      'QTY_NOT_REPRESENTABLE',
      `invalid quantity: ${quantity}`,
    );
  }
  if (lot > 0) {
    const onGrid = Math.abs(qty / lot - Math.round(qty / lot)) < 1e-6;
    if (!onGrid) {
      throw new InvalidOrderError(
        'bitget',
        'QTY_NOT_REPRESENTABLE',
        `quantity ${quantity} not on lot grid ${meta.lotSz}`,
      );
    }
  }
  if (Number(meta.minSz) > 0 && qty < Number(meta.minSz)) {
    throw new InvalidOrderError(
      'bitget',
      'MIN_SIZE_NOT_MET',
      `quantity ${quantity} below min size ${meta.minSz}`,
    );
  }
  /**
   * Minimum order amount (in quote). **A separate gate from minOrderQty**:
   * passing the size floor may still be rejected for insufficient notional —
   * probe test 2026-09-09: BTCUSDT has minOrderQty=0.0001 and
   * minOrderAmount=5; at a price of 39449, 0.0001 is only 3.94 USDT, and all
   * eight shots were bounced with `45110 less than the minimum amount 5 USDT`
   * (`25613 Minimum order value not met` for strategy orders). This used to
   * validate only lotSz/minSz, so such orders always had to hit the exchange
   * to learn they'd be rejected.
   */
  const px = Number(opts?.price);
  const minAmount = Number(meta.minAmount);
  if (px > 0 && minAmount > 0 && qty * px < minAmount) {
    throw new InvalidOrderError(
      'bitget',
      'MIN_SIZE_NOT_MET',
      `notional ${(qty * px).toFixed(8)} below min order amount ${meta.minAmount} (qty ${quantity} × price ${opts?.price})`,
    );
  }
  // Per-order max: separate for limit and market; `0` / empty means no limit
  const maxRaw =
    opts?.orderType === 'market' ? meta.maxMarketSz : opts ? meta.maxSz : '0';
  const max = Number(maxRaw);
  if (max > 0 && qty > max) {
    throw new InvalidOrderError(
      'bitget',
      'MAX_SIZE_EXCEEDED',
      `quantity ${quantity} above max ${opts?.orderType ?? 'limit'} order size ${maxRaw}`,
    );
  }
  return lot > 0 ? roundToBitgetStep(quantity, meta.lotSz) : quantity;
}

/**
 * Attached TP/SL → v3 place-order preset fields. Trigger price type: mark →
 * mark, last → market (in Bitget's semantics market is the last trade
 * price), index → index (all three sources tested as supported; see
 * bitgetTriggerBy).
 */
export function buildBitgetPresetTpsl(
  attached: { takeProfit?: AttachedTpSl; stopLoss?: AttachedTpSl } | undefined,
  tickSz: string,
  /**
   * Criteria for the position side (used for directional trigger rounding;
   * see bitgetAttachedLegUp)
   */
  dir: {
    side: 'buy' | 'sell';
    reduceOnly?: boolean;
    positionSide?: 'long' | 'short';
  },
): Record<string, string> {
  if (!attached) return {};
  const out: Record<string, string> = {};
  if (attached.takeProfit) {
    const tp = attached.takeProfit;
    out.takeProfit = roundBitgetTriggerToStep(
      tp.triggerPrice,
      tickSz,
      bitgetAttachedLegUp('tp', dir),
    );
    out.tpTriggerBy = bitgetTriggerBy(tp.source);
    out.tpOrderType = tp.execution;
    if (tp.execution === 'limit') {
      out.tpLimitPrice = roundToBitgetStep(
        attachedLimitPrice('bitget', 'tp', tp),
        tickSz,
      );
    }
  }
  if (attached.stopLoss) {
    const sl = attached.stopLoss;
    out.stopLoss = roundBitgetTriggerToStep(
      sl.triggerPrice,
      tickSz,
      bitgetAttachedLegUp('sl', dir),
    );
    out.slTriggerBy = bitgetTriggerBy(sl.source);
    out.slOrderType = sl.execution;
    if (sl.execution === 'limit') {
      out.slLimitPrice = roundToBitgetStep(
        attachedLimitPrice('bitget', 'sl', sl),
        tickSz,
      );
    }
  }
  return out;
}

/**
 * Amend body for the preset TP/SL of a resting order (`modify-order`'s
 * takeProfit/stopLoss group); pure function, exported for unit tests. Field
 * names are the same as the placement presets (buildBitgetPresetTpsl);
 * removal sends `"0"` per the docs; price/qty aren't sent (see
 * amendAttachedTpsl's comment).
 */
export function buildBitgetModifyPresetTpsl(
  req: AmendAttachedTpslRequest,
  tickSz: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const dir = {
    side: req.side,
    ...(req.reduceOnly !== undefined ? { reduceOnly: req.reduceOnly } : {}),
    ...(req.positionSide ? { positionSide: req.positionSide } : {}),
  };
  if (req.takeProfit === 'remove') out.takeProfit = '0';
  else if (req.takeProfit) {
    const tp = req.takeProfit;
    out.takeProfit = roundBitgetTriggerToStep(
      tp.triggerPrice,
      tickSz,
      bitgetAttachedLegUp('tp', dir),
    );
    out.tpTriggerBy = bitgetTriggerBy(tp.source);
    out.tpOrderType = tp.execution;
    if (tp.execution === 'limit') {
      out.tpLimitPrice = roundToBitgetStep(
        attachedLimitPrice('bitget', 'tp', tp),
        tickSz,
      );
    }
  }
  if (req.stopLoss === 'remove') out.stopLoss = '0';
  else if (req.stopLoss) {
    const sl = req.stopLoss;
    out.stopLoss = roundBitgetTriggerToStep(
      sl.triggerPrice,
      tickSz,
      bitgetAttachedLegUp('sl', dir),
    );
    out.slTriggerBy = bitgetTriggerBy(sl.source);
    out.slOrderType = sl.execution;
    if (sl.execution === 'limit') {
      out.slLimitPrice = roundToBitgetStep(
        attachedLimitPrice('bitget', 'sl', sl),
        tickSz,
      );
    }
  }
  return out;
}

/**
 * "This key lacks permission" rather than "this key is invalid".
 *
 * On Bitget both fall in isBitgetAuthCode's code range and both become
 * AuthError, which externally reads "API Key 已失效，请重新绑定" (API key
 * invalid, please rebind) — yet when permissions are lacking, rebinding a
 * key with the same permissions is useless; what the user needs to do is
 * tick trading permission for this key on Bitget.
 *
 * Both code and wording are recognized: 40014 is the permission code, but
 * the same code's msg isn't uniform across v2/v3 and live/demo, so wording
 * backs it up lest it be missed in another environment.
 */
const BITGET_PERMISSION_CODES = new Set(['40014']);

export function isBitgetPermissionError(raw?: {
  code?: string;
  message?: string;
}): boolean {
  if (raw?.code && BITGET_PERMISSION_CODES.has(raw.code)) return true;
  return /permission/i.test(raw?.message ?? '');
}

/**
 * Trade-error refinement. Bitget v3's business error code table isn't fully
 * public, so payloads are classified into unified reject reasons by keyword
 * — when nothing matches, the original error is kept
 * (ExchangeUnavailableError, payload passed through verbatim to the upper
 * layer for a 502), never swallowed. Exported for unit tests.
 *
 * This refinement is done **only at trading call sites**, not pushed down
 * into bitgetResponseError: binding verification (verifyCredentials) relies
 * on `err instanceof AuthError` to turn an invalid key into a normal
 * valid=false business result, and swapping AuthError for PermissionError on
 * that path would degrade binding to a 502.
 */
export function refineBitgetTradeError(
  err: unknown,
  opts?: { goneAware?: boolean },
): unknown {
  if (err instanceof AuthError && isBitgetPermissionError(err.raw)) {
    return new PermissionError('bitget', err.message, err.raw);
  }
  if (!(err instanceof ExchangeUnavailableError)) return err;
  const msg = `${err.raw?.code ?? ''} ${err.raw?.message ?? err.message}`;
  const reason = matchBitgetRejectReason(
    String(err.raw?.code ?? ''),
    err.raw?.message ?? err.message,
  );
  if (opts?.goneAware && bitgetOrderGone(msg)) {
    return new OrderGoneError('bitget', err.message, err.raw);
  }
  if (reason) {
    return new InvalidOrderError('bitget', reason, err.message, err.raw);
  }
  return err;
}

/**
 * On these three codes for place/cancel/amend, the docs require looking up
 * the final result by `clientOid` (body text of `trade-orders.md#place-order`
 * / `#cancel-order`).
 */
const BITGET_OUTCOME_UNKNOWN_CODES = new Set(['40010', '40725', '45001']);

function bitgetNeedsOutcomeLookup(err: unknown): boolean {
  return (
    err instanceof ExchangeUnavailableError &&
    !!err.raw?.code &&
    BITGET_OUTCOME_UNKNOWN_CODES.has(err.raw.code)
  );
}

/**
 * Determining "this order is no longer live" (used only at goneAware call
 * sites: cancel / amend / order lookup).
 *
 * Two approaches combined, because Bitget's wording isn't uniform:
 * - **explicit codes**. 25575 is the plan-order-cancel-specific "strategy id
 *   not found" — it shares not a word with the regular-order "does not
 *   exist" wording, so keywords alone miss it entirely: cancelling an
 *   already triggered/cancelled plan order is treated as an upstream fault,
 *   returning 502 "交易所暂时不可达" (exchange temporarily unreachable),
 *   while the correct semantics is order_gone (the frontend refreshes the
 *   list on it, the server closes out the local snapshot on it).
 * - **wording**. "not found"-type words must **immediately follow the
 *   order/strategy subject**, rather than a bare `not found` match — the
 *   latter would also judge real faults like "instrument doesn't exist" or
 *   "account doesn't exist" as "order gone", which is fail-open: upper layers
 *   would mark an order actually still resting as canceled locally, dropping
 *   it from the reconciliation set for good, never to be corrected.
 */
/**
 * Explicit codes for "this order is no longer live"
 * (`references/error-codes-rest.md`). Wording matching is unreliable
 * (Bitget's text varies across endpoints), so checking codes first is the
 * right way.
 *
 * - `25204` order doesn't exist
 * - `25575` / `25577` failed to stop the strategy because the matching
 *   strategy id couldn't be found
 * - `25578` no strategy to stop; failed to stop the strategy
 * - `25596` the order is triggered or in error; the strategy can't be
 *   modified
 * - `25597` the strategy doesn't exist or has already stopped
 *
 * **`25598` (the strategy's current state doesn't support modification) is
 * deliberately excluded**: it doesn't say the order is gone; it may just be a
 * transitional state like `submitting`. Judging it gone is fail-open — upper
 * layers would mark an order actually still resting as canceled locally,
 * dropping it from the reconciliation set for good (audit 2026-09-09 L-B2).
 */
const BITGET_GONE_CODES = new Set([
  '25204',
  '25575',
  '25577',
  '25578',
  '25596',
  '25597',
]);

function bitgetOrderGone(msg: string): boolean {
  if ([...BITGET_GONE_CODES].some((c) => new RegExp(`\\b${c}\\b`).test(msg))) {
    return true;
  }
  if (
    /not exist|no order|order.*(finish|filled|cancell?ed)|已成交|已撤销|不存在/i.test(
      msg,
    )
  ) {
    return true;
  }
  // The subject must be the order/strategy itself (see above: a bare not
  // found would hit instrument/account-doesn't-exist too)
  return /(order|strategy|委托|策略)[^.]{0,60}(could not be found|cannot be found|not found|未找到|找不到)/i.test(
    msg,
  );
}

/**
 * Code and payload are **recognized separately**: codes are compared by
 * equality, and only wording goes through regexes. This used to concatenate
 * `"${code} ${message}"` and scan with regexes like `\b25100\b`, so the same
 * digit string happening to appear in the payload (price, size, order id
 * fragment) got recognized as that code — 25100 would report an unrelated
 * rejection as "交易对不存在" (trading pair doesn't exist).
 */
function matchBitgetRejectReason(
  code: string,
  msg: string,
): NormalizedRejectReason | null {
  const is = (...codes: string[]) => codes.includes(code);
  // 25571: amended price and size are both the same as the original order.
  // Placed first — this payload contains the word price and would be caught
  // by the price rules below
  if (
    is('25571') ||
    /same as the original|与原.*相同|未做?任何?(修改|变化)/i.test(msg)
  ) {
    return 'AMEND_NO_CHANGE';
  }
  // The three isolated-margin adjustment codes go **before** the balance
  // rules: 40801's payload also contains the word "margin", and falling into
  // the balance/leverage rules below would misclassify it as "insufficient
  // balance" — when reducing margin no amount of balance helps; the user
  // should lower the amount
  if (
    is('40801') ||
    /maximum.*(transfer|withdraw).*margin|最大可转出保证金/i.test(msg)
  ) {
    return 'MARGIN_ADJUST_EXCEEDED';
  }
  if (
    is('40802', '40838') ||
    /position is (zero|empty)|no position|仓位为零|暂无持仓/i.test(msg)
  ) {
    return 'POSITION_NOT_FOUND';
  }
  // 25205 / 25206 "{0}交易价格不能低于/高于{1}%" (the price may not be
  // below / above {1}% of the reference price; `error-codes-rest.md`) are
  // recognized by code, ahead of the wording rules: their text matches none
  // of the price-band keywords below, so dragging a chart line far past the
  // market (2026-10-21, release #1184 sim run) fell through to
  // ExchangeUnavailable — amend showed a 502 "exchange temporarily
  // unavailable, retry later" and place an ack_unknown, though the exchange
  // rejected the price outright and no retry can pass (#1225)
  if (is('25205', '25206')) return 'PRICE_OUT_OF_RANGE';
  if (/insufficient|not enough|余额不足|保证金不足/i.test(msg)) {
    return 'INSUFFICIENT_BALANCE';
  }
  if (/minimum|min.*(qty|amount|size)|小于最小/i.test(msg)) {
    return 'MIN_SIZE_NOT_MET';
  }
  if (/precision|multiple|step|数量精度/i.test(msg)) {
    return 'QTY_NOT_REPRESENTABLE';
  }
  if (/price.*(limit|range|band)|超出.*价格|价格不能(高|低)于/i.test(msg)) {
    return 'PRICE_OUT_OF_RANGE';
  }
  if (/leverage|杠杆/i.test(msg)) return 'LEVERAGE_EXCEEDED';
  if (/reduce.?only|只减仓/i.test(msg)) return 'REDUCE_ONLY_CONFLICT';
  // 25212 "重复的clientOid" (duplicate clientOid) is recognized by code
  // (`error-codes-rest.md`), with wording only as a fallback: payloads vary
  // across endpoints / languages, and relying on "duplicat|重复" alone would
  // slip into ExchangeUnavailable when the text changes (#568)
  if (is('25212') || /duplicat|clientoid.*(exist|repeat)|重复/i.test(msg)) {
    return 'DUPLICATE_CLIENT_ORDER_ID';
  }
  // 25100 "交易对不存在" (trading pair doesn't exist) is recognized by code
  // (error-codes-rest.md), #221
  if (is('25100') || /交易对不存在/.test(msg)) return 'INSTRUMENT_NOT_FOUND';
  if (/suspend|maintenance|暂停交易/i.test(msg)) return 'INSTRUMENT_SUSPENDED';
  return null;
}

// ---------- v3 response rows → unified model (exported for tests) ----------

/** Fields of interest from GET /api/v3/position/current-position */
export interface BitgetPositionRaw {
  symbol: string;
  posSide?: string | null;
  /** Position size (in base, frozen included) */
  total?: string | null;
  avgPrice?: string | null;
  markPrice?: string | null;
  unrealisedPnl?: string | null;
  leverage?: string | null;
  marginMode?: string | null;
  liquidationPrice?: string | null;
  /**
   * Position breakeven price (breakEvenPrice in the current-position response
   * table); may be an empty string
   */
  breakEvenPrice?: string | null;
  /** Margin used (in the margin coin; USDT for USDT-margined) */
  positionBalance?: string | null;
  /**
   * ROE as a decimal (0.2392 = +23.92%). Basis = unrealisedPnl /
   * positionBalance, i.e. **divided by margin**, not by notional — the same
   * meaning as OKX's uplRatio, i.e. the "收益率" (ROE) in the app. The
   * official example proves it: 1124573.04 / 4701531.85 = 0.2391929.
   */
  profitRate?: string | null;
  /**
   * **Closing PnL** (in the margin coin), **excluding fees and funding** (see
   * the current-position response table in skills/bitget-api). Note it is
   * **not** the "已实现盈亏" (realized PnL) on the app's positions page — that
   * one is computed from the three fields below together; see the synthesis
   * in mapBitgetPosition. Resets to zero once the position is fully closed.
   */
  curRealisedPnl?: string | null;
  /**
   * Accumulated funding over the position's life; **an empty initial value**
   * means no funding received yet (i.e. 0)
   */
  totalFunding?: string | null;
  /** Fees deducted on open (negative) */
  openFeeTotal?: string | null;
  /** Fees deducted on close (negative) */
  closeFeeTotal?: string | null;
  /**
   * Position **creation** time (verbatim per the current-position response
   * table). A different number from updatedTime: adding, partially closing
   * and receiving funding all push the latter, while this column stays put
   * from open on; the panel's "开仓时间" (open time) reads it.
   */
  createdTime?: string | null;
  updatedTime?: string | null;
}

export function mapBitgetPosition(raw: BitgetPositionRaw): Position | null {
  const qty = Number(raw.total);
  if (!Number.isFinite(qty) || qty === 0) return null;
  const side =
    raw.posSide === 'short' || (raw.posSide !== 'long' && qty < 0)
      ? 'short'
      : 'long';
  const leverage = Number(raw.leverage);
  const mark = Number(raw.markPrice);
  const notional = Math.abs(qty) * mark;
  // ROE is upstream's profitRate passed through as is; **never compute PnL
  // divided by notional ourselves**: that basis is a leverage factor smaller
  // than the app's number, and users comparing them would think the platform
  // miscalculated. Empty / non-numeric is never given (better missing than
  // wrong; the UI has a dedicated branch for omitted).
  const profitRate = (raw.profitRate ?? '').trim();
  const profitRateOk = profitRate !== '' && Number.isFinite(Number(profitRate));
  /**
   * Realized PnL = **closing PnL + funding + fees**, the exact same basis as
   * the number on the Bitget app's positions page (the app's popover prints
   * this very formula).
   *
   * Passing through `curRealisedPnl` alone won't do: it is **closing PnL**,
   * always `"0"` on a position never closed from, so the whole column shows
   * 0.00 while the user sees the opening fee already deducted in the app. The
   * difference from OKX disappears here too: OKX's `realizedPnl` already
   * includes fees and funding (see mapPosition), so both exchanges now share
   * the basis.
   *
   * Only all four fields **missing** counts as "not read" (returns undefined,
   * the panel shows "—" for the cell); a single empty item counts as 0 — the
   * official meaning of an empty `totalFunding` is "no funding received yet".
   */
  const num = (v: string | null | undefined) => {
    const n = Number((v ?? '').trim());
    return (v ?? '').trim() !== '' && Number.isFinite(n) ? n : undefined;
  };
  const closing = num(raw.curRealisedPnl);
  const funding = num(raw.totalFunding);
  const openFee = num(raw.openFeeTotal);
  const closeFee = num(raw.closeFeeTotal);
  const realizedOk = [closing, funding, openFee, closeFee].some(
    (v) => v !== undefined,
  );
  const fee = (openFee ?? 0) + (closeFee ?? 0);
  // Float addition drags in tails like -3.2852358000000004; 8 places covers
  // the precision of USDT-denominated fees (upstream's finest is 8), and
  // after trimming trailing zeros it's still a clean decimal string
  const dec = (n: number) => n.toFixed(8).replace(/\.?0+$/, '') || '0';
  const realized = realizedOk ? dec((closing ?? 0) + (funding ?? 0) + fee) : '';
  return {
    ref: bitgetPerpRef(raw.symbol, 'USDT-FUTURES'),
    side,
    quantity: formatDecimal(Math.abs(qty)),
    ...(Number.isFinite(notional) && notional > 0
      ? { notionalUsd: notional.toFixed(2) }
      : {}),
    entryPrice: raw.avgPrice || '0',
    markPrice: raw.markPrice || '0',
    unrealizedPnl: raw.unrealisedPnl || '0',
    // USDT-margined: PnL in USDT ≈ USD
    ...(raw.unrealisedPnl ? { unrealizedPnlUsd: raw.unrealisedPnl } : {}),
    ...(profitRateOk ? { unrealizedPnlRatio: profitRate } : {}),
    // USDT-margined: realized PnL in USDT ≈ USD (same as unrealizedPnlUsd)
    ...(realizedOk
      ? {
          realizedPnl: realized,
          realizedPnlUsd: realized,
          realizedPnlParts: {
            closingPnl: dec(closing ?? 0),
            funding: dec(funding ?? 0),
            fee: dec(fee),
          },
        }
      : {}),
    ...(Number.isFinite(leverage) && leverage > 0 ? { leverage } : {}),
    ...(raw.marginMode === 'isolated'
      ? { marginMode: 'isolated' as const }
      : raw.marginMode === 'crossed'
        ? { marginMode: 'cross' as const }
        : {}),
    ...(raw.liquidationPrice && Number(raw.liquidationPrice) > 0
      ? { liquidationPrice: raw.liquidationPrice }
      : {}),
    ...(raw.breakEvenPrice && Number(raw.breakEvenPrice) > 0
      ? { breakEvenPrice: raw.breakEvenPrice }
      : {}),
    ...(raw.positionBalance ? { marginUsed: raw.positionBalance } : {}),
    // 0 / empty string is never given: omitted means "open time not read", and
    // writing 0 would render as 1970
    ...(Number(raw.createdTime) > 0
      ? { openedTs: Number(raw.createdTime) }
      : {}),
    ts: Number(raw.updatedTime) || 0,
  };
}

/** Fields shared by GET /api/v3/trade/unfilled-orders / order-info */
export interface BitgetOrderRaw {
  orderId: string;
  clientOid?: string | null;
  symbol: string;
  category?: string | null;
  price?: string | null;
  qty?: string | null;
  cumExecQty?: string | null;
  avgPrice?: string | null;
  orderType?: string | null;
  side?: string | null;
  posSide?: string | null;
  /**
   * Open/close flag. **In testing it returns long directional forms like
   * `open_long` / `close_long`**, not the two values `open` / `close` written
   * on the docs' endpoint page (the 30-odd values on the official enum page
   * are the full set). And `/api/v3/trade/unfilled-orders` (the open orders
   * list) **doesn't return this field at all** — the list path can only judge
   * open/close by posSide × side; see bitgetIsReduceOnly.
   */
  tradeSide?: string | null;
  /**
   * one_way_mode | hedge_mode — in hedge mode reduceOnly is always NO, so
   * open/close needs a different criterion
   */
  holdMode?: string | null;
  /** live | new | partially_filled | filled | cancelled | rejected */
  orderStatus?: string | null;
  reduceOnly?: string | null;
  /**
   * `crossed` | `isolated` (futures only; order-info / unfilled-orders /
   * history-orders all return it per the docs). The one source of margin mode
   * for child orders the exchange places for a position TP/SL: they have no
   * parent order to inherit it from (see claimedChildOrderRow).
   */
  marginMode?: string | null;
  createdTime?: string | null;
  updatedTime?: string | null;
  /**
   * Execution type (coarse): `normal` / `offset` netting / `reduce` forced
   * reduction / `liquidation` / `delivery`. Only returned by the order
   * history endpoint.
   */
  execType?: string | null;
  /**
   * Delegate type (fine, nearly a hundred enums): `normal`,
   * `stop_loss_market`, `position_stop_profit_limit`, `plan_market`,
   * `move_stop_market`, `delivery_close_long`, `liquidation`… see
   * bitgetOrderKind. **Only returned by the order history endpoint**; the
   * open orders list doesn't carry it.
   */
  delegateType?: string | null;
}

/** The family of `tradeSide` values meaning "close / reduce" */
const BITGET_CLOSE_TRADE_SIDE = /(^|_)close(_|$)/i;

/**
 * Can this row be seen to be hedge mode? holdMode first; when missing,
 * posSide being present is the criterion
 */
function bitgetIsHedgeRow(raw: {
  holdMode?: string | null;
  posSide?: string | null;
}): boolean {
  if (raw.holdMode) return /^hedge_mode$/i.test(raw.holdMode);
  return raw.posSide === 'long' || raw.posSide === 'short';
}

/**
 * "Is this order a close / reduce-only order?" Three sources; any one holding
 * means yes.
 *
 * Demo trading test 2026-09-09 (hedge_mode, scripts/probe-bitget-doc-gaps.ts):
 * ```
 * open order                     tradeSide="open_long"  reduceOnly="NO"
 * resting close order            tradeSide="close_long" reduceOnly="NO"
 * filled close order             tradeSide="close_long" reduceOnly="NO"
 * resting close order (in list)  tradeSide=undefined    reduceOnly="NO"
 * ```
 *
 * 1. `reduceOnly='yes'` — positive evidence; in any mode it can only be a
 *    close. **But in hedge mode it is always NO**, so relying on it alone is
 *    bound to miss.
 * 2. `tradeSide` contains `close` — this used to match **the single value**
 *    `close` exactly, while testing returns `close_long`: so every close
 *    order of hedge-mode users was judged an open order — the very bug the
 *    previous version's comment claimed to have fixed. The official enum has
 *    30-odd close forms (`close_long` / `reduce_close_short` /
 *    `burst_close_long` / `delivery_close_*` / `dte_sys_adl_close_*` /
 *    `dte_migrate_position_close_*` / `dte_rebase_close_*`), sharing the word
 *    `close`, hence matching by word rather than enumerating each.
 * 3. In hedge mode infer from `posSide` × `side` — **the only criterion for
 *    the open orders list**: `/api/v3/trade/unfilled-orders` returns no
 *    `tradeSide` (not in the official response table, and indeed undefined in
 *    testing); only the single-order `order-info` query has it. The mapping
 *    copies the open/close logic hard-coded in the official place-order
 *    text:
 *      open long   `side=buy` & `posSide=long`
 *      close long  `side=sell` & `posSide=long`
 *      open short  `side=sell` & `posSide=short`
 *      close short `side=buy` & `posSide=short`
 *    This **only holds in hedge mode**: in net mode `side=sell` may be
 *    either opening short or closing long, which relies on reduceOnly (item
 *    1). So holdMode gates it first, and when holdMode is missing (the
 *    strategy-order endpoint doesn't return it) it falls back to "posSide
 *    present means hedge".
 *
 * Exported for unit tests.
 */
export function bitgetIsReduceOnly(raw: {
  reduceOnly?: string | null;
  tradeSide?: string | null;
  posSide?: string | null;
  side?: string | null;
  holdMode?: string | null;
}): boolean {
  if (/^yes$/i.test(raw.reduceOnly ?? '')) return true;
  if (BITGET_CLOSE_TRADE_SIDE.test(raw.tradeSide ?? '')) return true;
  if (!bitgetIsHedgeRow(raw)) return false;
  if (raw.posSide === 'long') return raw.side === 'sell';
  if (raw.posSide === 'short') return raw.side === 'buy';
  return false;
}

/**
 * "Was the reduce-only attribute **really** determined?" — the "knownness"
 * version of bitgetIsReduceOnly's rules. Field present ≠ trustworthy: in
 * hedge mode reduceOnly is always NO, and treating it as authoritative would
 * judge every close order an open. Exported for unit tests.
 */
export function bitgetReduceOnlyKnown(raw: {
  reduceOnly?: string | null;
  tradeSide?: string | null;
  posSide?: string | null;
  side?: string | null;
  holdMode?: string | null;
}): boolean {
  if (raw.tradeSide != null) return true;
  if (/^yes$/i.test(raw.reduceOnly ?? '')) return true;
  // Hedge mode: with both posSide × side present it can be determined (see
  // item 3 of bitgetIsReduceOnly)
  if (bitgetIsHedgeRow(raw)) {
    return (
      (raw.posSide === 'long' || raw.posSide === 'short') &&
      (raw.side === 'buy' || raw.side === 'sell')
    );
  }
  // Net mode: reduceOnly is the authority
  return raw.reduceOnly != null;
}

/**
 * The **nature** of a Bitget order: `execType` (coarse, 5 values) first,
 * `delegateType` (fine, nearly a hundred values) as the fallback.
 *
 * Why both fields: `execType` already separates liquidation / delivery /
 * forced reduction clearly and is preferred; but **conditional-order
 * triggering** can only be told by `delegateType` (`stop_loss_market`,
 * `position_stop_profit_limit`, `plan_market`, `move_stop_market`…), and
 * that's exactly the class we most need to label — when a stop-loss the
 * user placed in Hoko gets hit, the panel must be able to say "this was a
 * stop-loss trigger", not show a close row with no explanation.
 *
 * The fine tier matches by **semantic substring** rather than enumerating
 * those nearly hundred values: the enum table keeps growing as the exchange
 * adds features, so enumeration is bound to miss.
 */
/**
 * Whether this `delegateType` was "triggered by a conditional order /
 * strategy".
 *
 * ⚠️ The criterion is neither the documented enum nor a list of observed
 * values, but **whether the literal carries TP/SL semantics**. Two rounds of
 * lessons forced this:
 *
 * 1. Docs and testing disagree: the docs say `position_stop_loss_market`
 *    (position stop-loss), while `/api/v3/trade/history-orders` actually
 *    returns **`pos_loss_market`** (demo trading test 2026-09-15, the child
 *    order triggered by a stop-loss preset on an order). Recognizing only
 *    the documented one = silent misses.
 * 2. "Symmetrically inferring" the other side from observed values misses
 *    too: after the stop-loss was observed as `pos_loss_market`, the
 *    take-profit side's `pos_profit*` was **inferred**, never confirmed; and
 *    checking against the full docs table (2026-09-21) found a full 21 with
 *    TP/SL semantics that the prefix table judged "not a trigger order" —
 *    `bbo_*_profit`/`dummy_bbo_profit` (best-price TP), `trader_stop_*`
 *    (lead trading), `strategy_oco_trigger`, `strategy_tpsl_*`,
 *    `tg_signal_tp_market`…
 *
 * **The cost of a miss isn't "one badge fewer"**: it's the first criterion
 * of the claim path, and when it can't tell, the order row, fill
 * attribution and notification **all silently vanish together** (Issue
 * #344's user case: a live take-profit closed the position, and nothing
 * showed up in the app). So the criterion is deliberately loosened to
 * semantic substrings — misjudging as trigger costs only an extra badge on
 * the panel, while a miss means a whole close doesn't exist in the app.
 *
 * Families without profit/loss in the name that really are trigger orders
 * are still listed explicitly (plan orders, tracking, trailing TP/SL, OCO
 * trigger legs).
 */
function isBitgetTriggerDelegate(d: string): boolean {
  if (!d) return false;
  if (
    d.startsWith('move_stop_') ||
    d.startsWith('plan_') ||
    d.startsWith('tracking_plan_') ||
    d.startsWith('strategy_trace_') ||
    d === 'strategy_oco_trigger'
  ) {
    return true;
  }
  /**
   * Semantic substrings. `_tp_` / `_sl_` are for abbreviations like
   * `tg_signal_tp_market`, anchored by underscores (or word end) on both
   * sides: the `tpsl` in `strategy_tpsl_market` shouldn't be caught by them;
   * that family is matched by `tpsl` itself.
   */
  return /profit|loss|tpsl|(^|_)(tp|sl)(_|$)/.test(d);
}

/**
 * **Which leg** triggered this child order: take-profit or stop-loss.
 *
 * Only `delegateType` can tell, and it tells **for certain** — far more
 * reliable than comparing the fill price against the locally frozen
 * trigger price. Used in notification text: "止损已触发" (stop-loss
 * triggered) and "止盈已触发" (take-profit triggered) are entirely different
 * things to the user; blurring them into "条件单已触发" (conditional order
 * triggered) says nothing.
 *
 * Anything unrecognized is left empty (an honest "don't know"); callers
 * decide whether to degrade to inferring by price.
 */
export function bitgetTriggerLeg(raw: {
  delegateType?: string | null;
}): 'tp' | 'sl' | undefined {
  const d = raw.delegateType ?? '';
  if (!isBitgetTriggerDelegate(d)) return undefined;
  // Check loss first: `mmr_stop_loss` / `pos_loss` / `stop_loss` all land on
  // this side
  if (/loss|(^|_)sl(_|$)/.test(d)) return 'sl';
  if (/profit|(^|_)tp(_|$)/.test(d)) return 'tp';
  // plan_/tracking_plan_/move_stop_/strategy_trace_/strategy_tpsl_*: trigger
  // orders, but the leg is unknown (the `tpsl` family literally covers both
  // legs; guessing either is wrong)
  return undefined;
}

export function bitgetOrderKind(raw: {
  execType?: string | null;
  delegateType?: string | null;
}): ExecKind | undefined {
  switch (raw.execType) {
    case 'liquidation':
      return 'liquidation';
    case 'reduce':
      // "强制减仓单" (forced reduction order) = ADL triggered by a
      // counterparty's bankruptcy
      return 'adl';
    case 'delivery':
      return 'delivery';
    default:
      break; // Other execTypes fall through to the delegateType check below
  }
  const d = raw.delegateType ?? '';
  if (!d) return undefined;
  if (d === 'liquidation' || d.startsWith('liquidation_take_over')) {
    return 'liquidation';
  }
  if (d.startsWith('delivery_close')) return 'delivery';
  if (isBitgetTriggerDelegate(d)) return 'trigger';
  if (d === 'normal' || d === 'market' || d === 'modify_limit_order') {
    return 'normal';
  }
  // Grid / copy trading / DCA / iceberg…: none of our five values; leave it
  // empty honestly
  return undefined;
}

const BITGET_ORDER_STATUS: Record<string, Order['status']> = {
  live: 'open',
  new: 'open',
  partially_filled: 'partiallyFilled',
  filled: 'filled',
  cancelled: 'canceled',
  canceled: 'canceled',
  rejected: 'rejected',
};

export function mapBitgetOrder(raw: BitgetOrderRaw): Order | null {
  const category = normalizeBitgetCategory(raw.category);
  if (!category.endsWith('-FUTURES') || category === 'COIN-FUTURES') {
    return null; // Spot / margin / coin-margined not integrated
  }
  const clientOid = raw.clientOid ?? '';
  return {
    ref: bitgetPerpRef(raw.symbol, category),
    orderId: raw.orderId,
    // clientOid read back as is: attribution goes in a header; we never
    // rewrite business IDs
    clientOrderId: clientOid,
    side: raw.side === 'sell' ? 'sell' : 'buy',
    type: raw.orderType === 'market' ? 'market' : 'limit',
    ...(raw.price && Number(raw.price) > 0 ? { price: raw.price } : {}),
    quantity: raw.qty || '0',
    filledQuantity: raw.cumExecQty || '0',
    ...(raw.avgPrice && Number(raw.avgPrice) > 0
      ? { avgFillPrice: raw.avgPrice }
      : {}),
    status: BITGET_ORDER_STATUS[raw.orderStatus ?? ''] ?? 'open',
    reduceOnly: bitgetIsReduceOnly(raw),
    // Unknown values are left out, not defaulted to cross: a guessed mode
    // would pass the lot ledger's "fill mode = lot mode" check
    ...(raw.marginMode === 'isolated'
      ? { marginMode: 'isolated' as const }
      : raw.marginMode === 'crossed'
        ? { marginMode: 'cross' as const }
        : {}),
    createdTs: Number(raw.createdTime) || 0,
    updatedTs: Number(raw.updatedTime) || 0,
    ...(bitgetOrderKind(raw) ? { kind: bitgetOrderKind(raw) } : {}),
    ...(bitgetTriggerLeg(raw) ? { triggerLeg: bitgetTriggerLeg(raw) } : {}),
  };
}

/** Fields of interest from GET /api/v3/trade/fills */
export interface BitgetFillRaw {
  execId: string;
  orderId: string;
  clientOid?: string | null;
  symbol: string;
  category?: string | null;
  side?: string | null;
  execPrice?: string | null;
  /**
   * Fill size, in base (Bitget v3 has no contract-count basis; no conversion
   * needed)
   */
  execQty?: string | null;
  /** taker | maker */
  tradeScope?: string | null;
  /**
   * Fee details. **Bitget v3's sign is the opposite of OKX's**: in v3 a cost
   * is positive (tested on three real fills: taker 0.87949839 / 0.30263539,
   * maker 1.610212, all positive), while OKX's `fee` is negative for costs.
   * It used to be written per the docs as "negative is a cost, same as OKX"
   * and negated, which was wrong — see mapBitgetFill's comment below.
   */
  feeDetail?: { feeCoin?: string | null; fee?: string | null }[] | null;
  createdTime?: string | null;
  /**
   * Trade side (open / close). The exchange's own statement of open/close
   * semantics — lands in the unified model as `Fill.effect`. Used only for
   * display and consistency checks; **doesn't drive the lot ledger's FIFO**
   * (see PositionEffect).
   */
  tradeSide?: string | null;
  /**
   * This fill's PnL (meaningful only for closing fills); a different basis
   * from our lot cost price, reference only
   */
  execPnl?: string | null;
}

/**
 * fills row → unified Fill.
 *
 * The unified model's basis is **costs positive, fee kickbacks negative**.
 * Bitget v3's feeDetail.fee already has that sign, so it's **passed through
 * as is, not negated** — unlike OKX's mapOkxFill, which must negate; the two
 * upstreams' sign conventions simply differ.
 *
 * This used to negate along with OKX (written from the docs, never checked
 * against real responses; see the ⚠️ entry in the internal TODO record). The
 * result was every Bitget fill's fee stored as negative, which under the
 * "costs positive" basis means **booking fees as kickbacks** — the
 * fill-history tab showed them reversed, and Broker fee-share reconciliation
 * and any PnL summed by fee would be wrong along with it.
 *
 * feeDetail is an array (multi-currency deductions); only the first item is
 * taken — the unified model's fee is a single value; extend the fields when
 * the full multi-currency split is needed, rather than summing them here
 * into a unitless number.
 */
export function mapBitgetFill(raw: BitgetFillRaw): Fill | null {
  const category = normalizeBitgetCategory(raw.category);
  if (!category.endsWith('-FUTURES') || category === 'COIN-FUTURES') {
    // Spot / margin / coin-margined not integrated (same basis as
    // mapBitgetOrder)
    return null;
  }
  const feeRow = raw.feeDetail?.[0];
  const fee = Number(feeRow?.fee ?? '0');
  /**
   * Both forms of `tradeSide` must be recognized: the docs' fills page says
   * `open` / `close`, while the orders page returns long directional forms
   * like `open_long` / `close_short` in testing (see the tested comment on
   * BitgetOrderRaw.tradeSide). Matching by substring handles both.
   *
   * **Fill rows themselves don't carry "liquidation/delivery or not"** —
   * that's on the order's `delegateType` / `execType` (see bitgetOrderKind),
   * and the reconciliation layer carries the order's kind down to the fill.
   * Never hard-fill `normal` here: that would make a liquidation fill read as
   * "you closed it yourself" on the panel.
   */
  const effect = BITGET_CLOSE_TRADE_SIDE.test(raw.tradeSide ?? '')
    ? ('close' as const)
    : /(^|_)open(_|$)/i.test(raw.tradeSide ?? '')
      ? ('open' as const)
      : undefined;
  return {
    ref: bitgetPerpRef(raw.symbol, category),
    fillId: raw.execId,
    orderId: raw.orderId,
    ...(raw.clientOid ? { clientOrderId: raw.clientOid } : {}),
    side: raw.side === 'sell' ? 'sell' : 'buy',
    price: raw.execPrice || '0',
    quantity: raw.execQty || '0',
    fee: Number.isFinite(fee) ? formatDecimal(fee) : '0',
    feeCurrency: feeRow?.feeCoin || '',
    liquidity: raw.tradeScope === 'maker' ? 'maker' : 'taker',
    ...(effect ? { effect } : {}),
    ...(raw.execPnl &&
    Number(raw.execPnl) !== 0 &&
    Number.isFinite(Number(raw.execPnl))
      ? {
          realizedPnl: raw.execPnl,
          // Bitget v3 fill PnL is in the margin coin; USDT for USDT-margined
          realizedPnlCurrency: feeRow?.feeCoin || 'USDT',
        }
      : {}),
    ts: Number(raw.createdTime) || 0,
  };
}

/**
 * One row of GET /api/v3/account/financial-records (only the fields used for
 * funding records).
 *
 * ✅ Field names and values verified by **testing with a real key** (Bitget
 * demo UTA, 58 rows over a 29-day window). This used to be written against a
 * nonexistent `/api/v3/account/bills`, with guessed field names too (billId
 * / cTime / businessType) — the endpoint returned 40404 outright, and the
 * whole path was dead code.
 *
 * Observed samples — **cross and isolated put the money in different
 * fields** (#1280):
 * - cross: `{"category":"USDT-FUTURES","id":"1478229103440412677",
 *   "symbol":"BTCUSDT","coin":"USDT","type":"CONTRACT_MAIN_SETTLE_FEE_USER_OUT",
 *   "positionType":"crossed","amount":"-1.417194905","fee":"0",
 *   "balance":"14503.05972","ts":"1788163203105"}`
 * - isolated: `{"category":"USDT-FUTURES","id":"1495986099077926917",
 *   "symbol":"BTCUSDT","coin":"USDT","type":"MARGIN_SETTLE_FEE_USER_IN",
 *   "positionType":"isolated","amount":"0","fee":"0",
 *   "positionAmount":"0.00248083","positionBalance":"8.28541531",
 *   "balance":"15391.8344076077527825","ts":"1792396800774"}`
 *
 * Isolated funding is booked against the position's own margin, not the
 * account balance, so `amount` (account balance change) is `"0"` and the fee
 * is in `positionAmount` (position margin change). See bitgetFundingAmount.
 */
export interface BitgetFinancialRecordRaw {
  /** Record id (unique in testing, 58/58): dedupe key for idempotent sync */
  id?: string | null;
  symbol?: string | null;
  category?: string | null;
  /** Business type enum (see isBitgetFundingType) */
  type?: string | null;
  /**
   * Signed account balance change (tested: _OUT negative, _IN positive).
   * Always `"0"` on isolated funding rows
   */
  amount?: string | null;
  /** `crossed` / `isolated` */
  positionType?: string | null;
  /**
   * Signed position margin change: where isolated funding lands (same sign
   * convention as amount); `"0"` on cross funding rows
   */
  positionAmount?: string | null;
  coin?: string | null;
  /** ms timestamp (string) */
  ts?: string | null;
}

/**
 * Funding fee business types.
 *
 * ⚠️ None of these four enums **contain the word "funding"** — cross is
 * `CONTRACT_MAIN_SETTLE_FEE_USER_IN/OUT`, isolated is
 * `MARGIN_SETTLE_FEE_USER_IN/OUT` (the former confirmed by testing, the
 * latter from the official enum table). Matching by "contains funding" used
 * to hit none of them, and the symptom was only "funding is always 0" — no
 * error, not visibly a bug, which is exactly why such criteria must be
 * pinned to observed samples.
 *
 * Matched by the `SETTLE_FEE_USER_` substring rather than four exact
 * matches: the cross/isolated groups differ only in prefix; matching too
 * broadly costs at most one record of a similar category slipping in,
 * matching too strictly costs a whole batch silently missed.
 *
 * "One more some day" is **already here**: the official enum also has
 * `RWA_FIXED_SETTLE_FEE_USER_*` and `RWA_CONTRACT_MAIN_SETTLE_FEE_USER_*`
 * (dividends of RWA stock tokens, whose Chinese names also include
 * "资金费用" (funding fee)), which hit this substring too. Not excluding them
 * is **deliberate**: they really are booked through the same funding
 * settlement mechanism, and excluding them would silently under-count for
 * accounts holding RWA perps; and since we currently only wire USDT-margined
 * crypto perps, the actual impact is zero. To separate them, the criterion
 * would have to be symbolType, not the record type. (The `_SYSTEM_` ones
 * are counterpart entries of collection/retention accounts, without
 * `_USER_`, so naturally excluded.)
 */
export function isBitgetFundingType(v: string | null | undefined) {
  return typeof v === 'string' && v.includes('SETTLE_FEE_USER_');
}

/**
 * The funding amount of one funding row: `positionAmount` for isolated,
 * `amount` for cross; `null` when it can't be read (pure function, exported
 * for unit tests).
 *
 * Pinned to observed data (demo UTA, 90-day window, 2026-10-28): 122/122
 * isolated funding rows had `amount:"0"` and a non-zero `positionAmount`
 * whose sum matched `history-position`'s `totalFunding`; 42/42 cross rows the
 * reverse. Reading only `amount` stored every isolated fee as 0 (#1280).
 *
 * Isolated = `positionType` is `isolated`, **or** the type is the isolated
 * enum `MARGIN_SETTLE_FEE_USER_*` (the two always agreed in testing; either
 * one is enough, so a missing positionType doesn't fall back to `amount`).
 *
 * Edge cases, none of which were observed:
 * - **both fields non-zero**: take the mode's field, never the sum — if
 *   Bitget ever mirrors the fee into both, summing would double it;
 * - **the mode's field missing, unparseable or zero**: `null`, the row is
 *   skipped. Not "fall back to the other field" (that would be guessing a
 *   layout we haven't seen) and not "store 0": funding_payments inserts with
 *   onConflictDoNothing, so a wrongly stored row is **never corrected** by
 *   later syncs — this bug sat silently precisely because the 0 was
 *   accepted. A skipped row is retried every round and lands as soon as the
 *   read is fixed. A genuinely zero fee contributes nothing, so skipping it
 *   loses nothing.
 */
export function bitgetFundingAmount(
  raw: BitgetFinancialRecordRaw,
): string | null {
  const isolated =
    raw.positionType === 'isolated' ||
    (raw.type?.startsWith('MARGIN_SETTLE_FEE_USER_') ?? false);
  const v = isolated ? raw.positionAmount : raw.amount;
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? v : null;
}

/**
 * Financial record row → funding record.
 *
 * The amount is **carried through with its sign untouched**: in testing
 * `_OUT` (we paid) is already negative and `_IN` (we received) positive,
 * for both `amount` (cross) and `positionAmount` (isolated) — exactly the
 * unified model's basis. Don't infer a sign from the enum name and multiply
 * again — that would reverse both sides.
 */
export function mapBitgetFundingBill(
  raw: BitgetFinancialRecordRaw,
): FundingPayment | null {
  if (!isBitgetFundingType(raw.type)) return null;
  const category = normalizeBitgetCategory(raw.category);
  // Coin-margined / spot not integrated; same basis as mapBitgetFill
  if (!category.endsWith('-FUTURES') || category === 'COIN-FUTURES') {
    return null;
  }
  const ts = Number(raw.ts);
  if (!raw.id || !raw.symbol || !Number.isFinite(ts) || ts <= 0) return null;
  const amount = bitgetFundingAmount(raw);
  if (!amount) return null;
  return {
    ref: bitgetPerpRef(raw.symbol, category),
    recordId: raw.id,
    amount,
    currency: raw.coin || '',
    ts,
  };
}

/**
 * Financial record types that count as "principal moves" (#800; same basis
 * as OKX's OKX_TRANSFER_SUB_TYPES).
 *
 * Enums from `references/enum.md#type-financial-record`, plus one **not in
 * the docs**:
 * - `PAPTRADING_USER_IN`: claiming demo funds on demo trading (tested
 *   2026-10-06, category=`OTHER`, one row per currency, positive amount).
 *   Only appears on demo trading, but it is "money coming in from outside";
 * - `TRANSFER_IN/OUT`: transfers between the unified account and classic /
 *   funding accounts (the main path for real users);
 * - `TRACE_TRANSFER_*`: copy trading moving money between UTA and the
 *   funding account; `MT5_*`: transfers to/from MT5 accounts;
 *   `FINANCIAL_TRANSFER_*`: into / back from Earn; `BGPAY_*`: BG Pay payment
 *   / refund; `ON_CHAIN_TRANSFER_*`: on-chain trade payment / refund.
 *
 * **Deliberately excluded**: `CONVERT_TRANSFER_*` (convert: one coin out,
 * one in, swapping currency within the same account, like OKX's system
 * conversion), `TRACE_LOCK_*` (copy-trading freezes; the money never left
 * the account), the institutional lending and liquidation-conversion batch
 * (loans aren't principal), and the various funding / trade / profit-share
 * types (they're PnL).
 *
 * ⚠️ Demo trading can't produce real `TRANSFER_IN/OUT`: `POST
 * /api/v3/account/transfer` returns HTTP 404 / 40404 on demo trading
 * (2026-10-06 illegal-value probe: an illegal fromType got 404 before
 * reaching parameter validation), and the whole set of funding-account
 * endpoints is 40404 too. So these two types' category and sign are
 * **untested** — which is exactly why getAccountTransfers queries **every**
 * category and filters locally; the sign follows the convention already
 * tested on the same table (`_OUT` negative, `_IN` positive; see
 * mapBitgetFundingBill) as is, without re-inferring from the type name.
 * What type a direct deposit into the unified account (`deposit-account`
 * set to unified) is recorded as has no matching enum entry, and is
 * likewise unknown.
 */
/**
 * All values of the `financial-records` request parameter `category`
 * (`account-assets-balance.md#get-financial-records`). All six were tested
 * queryable (demo trading 2026-10-06, all returning 00000).
 */
const BITGET_FINANCIAL_CATEGORIES = [
  'SPOT',
  'MARGIN',
  'USDT-FUTURES',
  'COIN-FUTURES',
  'USDC-FUTURES',
  'OTHER',
] as const;

const BITGET_TRANSFER_TYPES = new Set([
  'TRANSFER_IN',
  'TRANSFER_OUT',
  'PAPTRADING_USER_IN',
  'TRACE_TRANSFER_USER_OUT',
  'TRACE_TRANSFER_USER_IN',
  'TRACE_TRANSFER_REFUND_IN',
  'MT5_TRANSFER_IN',
  'MT5_REFUND_IN',
  'MT5_TRANSFER_OUT',
  'FINANCIAL_TRANSFER_OUT',
  'FINANCIAL_TRANSFER_IN',
  'BGPAY_TRANSFER_OUT',
  'BGPAY_REFUND_IN',
  'ON_CHAIN_TRANSFER_OUT',
  'ON_CHAIN_TRANSFER_REFUND',
]);

/**
 * `assets[]` → currency (uppercase) to USD rate (`usdValue / equity`).
 * Currencies with equity 0 or any field unreadable as a number are omitted —
 * prices that can't be derived aren't guessed (pure function, exported for
 * unit tests).
 */
export function bitgetUsdRates(
  raw: BitgetUtaAssets | null | undefined,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of raw?.assets ?? []) {
    const equity = Number(a?.equity);
    const usd = Number(a?.usdValue);
    if (!a?.coin || a.usdValue == null || a.equity == null) continue;
    if (!Number.isFinite(equity) || equity === 0 || !Number.isFinite(usd))
      continue;
    out.set(a.coin.toUpperCase(), usd / equity);
  }
  return out;
}

/**
 * Financial record row → transfer. Returns null when the type isn't
 * allowlisted, fields are missing or the amount is 0
 */
export function mapBitgetTransferRecord(
  raw: BitgetFinancialRecordRaw,
): AccountTransfer | null {
  if (!raw.type || !BITGET_TRANSFER_TYPES.has(raw.type)) return null;
  const ts = Number(raw.ts);
  // Number('') is 0: empty strings must be rejected explicitly (several
  // fields return null on demo trading, also stopped here)
  if (!raw.id || !raw.ts || !Number.isFinite(ts) || ts <= 0) return null;
  const amount = raw.amount;
  if (!amount || !raw.coin) return null;
  const n = Number(amount);
  if (!Number.isFinite(n) || n === 0) return null;
  return { recordId: raw.id, amount, currency: raw.coin, ts };
}

/**
 * Fields of interest from GET /api/v3/trade/unfilled-strategy-orders
 * (type=trigger)
 */
export interface BitgetStrategyOrderRaw {
  orderId: string;
  clientOid?: string | null;
  symbol: string;
  category?: string | null;
  qty?: string | null;
  side?: string | null;
  posSide?: string | null;
  /**
   * Open/close flag in hedge mode (open | close); net mode looks at
   * reduceOnly
   */
  tradeSide?: string | null;
  /** pending | success | failed | cancelled | submitting */
  status?: string | null;
  reduceOnly?: string | null;
  triggerBy?: string | null;
  triggerPrice?: string | null;
  triggerOrderType?: string | null;
  triggerOrderPrice?: string | null;
  createdTime?: string | null;
}

/**
 * Fields **of interest** on `unfilled-strategy-orders?type=tpsl` rows.
 *
 * **Preset style confirmed by testing** (Bitget demo trading; see
 * api/scripts/smoke-perp-tpsl-attach.ts): one row is the two legs of one
 * position side, with field names identical to the preset fields sent on
 * placement (see buildBitgetPresetTpsl); an observed row looks like:
 *
 * ```
 * { orderId, clientOid, symbol: 'BTCUSDT', category: 'USDT-FUTURES', qty: '0.0001',
 *   posSide: 'long', tpTriggerBy: 'mark', slTriggerBy: 'mark',
 *   takeProfit: '85231.9', stopLoss: '73609.3',
 *   tpOrderType: 'market', slOrderType: 'market', tpLimitPrice: '', slLimitPrice: '',
 *   marginMode: 'crossed', type: 'tpsl', status: 'pending',
 *   triggerPrice: null, triggerBy: null, ... }
 * ```
 *
 * Note `triggerPrice` is always null on tpsl rows — precisely the basis on
 * which mapBitgetStrategyOrder separates the two kinds by "no triggerPrice
 * means a tpsl row mixed in"; the two sides agree.
 *
 * **The "single-leg" form doesn't exist in testing**: declaring only a
 * stop-loss still returns this shape, with the other leg as an empty string
 * (`takeProfit: ''`). A branch was once written on speculation for "one row
 * per leg, telling legs apart by planType/strategyType"; testing confirmed
 * it was unreachable, and it was deleted — keeping an unverified branch
 * isn't defense, it's dressing up "I assume" as "I know". If the shape
 * really changes, groupBitgetTpslOrders' fail-closed catches it.
 */
export interface BitgetTpslOrderRaw {
  orderId: string;
  symbol: string;
  category?: string | null;
  posSide?: string | null;
  side?: string | null;
  qty?: string | null;
  /**
   * tpsl | trigger (this read path queries only tpsl; kept to confirm the
   * right thing was queried when troubleshooting)
   */
  type?: string | null;
  status?: string | null;
  createdTime?: string | null;
  /**
   * crossed | isolated; paired with position rows to compute scope (see
   * bitgetPositionKey)
   */
  marginMode?: string | null;
  // —— Preset style ——
  takeProfit?: string | null;
  tpTriggerBy?: string | null;
  tpOrderType?: string | null;
  tpLimitPrice?: string | null;
  stopLoss?: string | null;
  slTriggerBy?: string | null;
  slOrderType?: string | null;
  slLimitPrice?: string | null;
  /**
   * **Always null** on tpsl rows (tested). Kept in the type because it is
   * precisely the criterion for splitting trigger / tpsl rows:
   * mapBitgetStrategyOrder separates them by "no triggerPrice means a tpsl
   * row mixed in", and the two sides agree.
   */
  triggerPrice?: string | null;
}

/**
 * order-info echo → registration state of each leg (exported for unit
 * tests).
 *
 * Key absent = unknown (omitted); key present but value empty = not
 * registered. See the comment on
 * BitgetPrivateTradingClient.getAttachedTpslState for the difference — it is
 * this function's entire reason to exist; merging them would turn "we can't
 * read it" into "you have no stop-loss".
 *
 * Key names are **confirmed by testing**: order-info echoes takeProfit /
 * stopLoss, the same names as the preset fields sent on placement (live run
 * on demo trading; see api/scripts/smoke-perp-tpsl-attach.ts).
 */
export function readBitgetPresetTpslEcho(row: Record<string, unknown>): {
  takeProfit?: boolean;
  stopLoss?: boolean;
} {
  // The first is the **tested and confirmed** key name (the order-info echo
  // shares the placement preset names; see the real payload printed by
  // smoke-perp-tpsl-attach.ts); the rest are aliases seen in various
  // versions, kept for compatibility — missing them only degrades to unknown,
  // never a false report
  const ALIASES = {
    takeProfit: [
      'takeProfit',
      'presetStopSurplusPrice',
      'stopSurplusTriggerPrice',
    ],
    stopLoss: ['stopLoss', 'presetStopLossPrice', 'stopLossTriggerPrice'],
  } as const;
  const out: { takeProfit?: boolean; stopLoss?: boolean } = {};
  for (const leg of ['takeProfit', 'stopLoss'] as const) {
    const present = ALIASES[leg].filter((k) => k in row);
    // No key present at all: unknown, no verdict
    if (present.length === 0) continue;
    out[leg] = present.some((k) => {
      const v = row[k];
      return v !== null && v !== undefined && v !== '' && Number(v) > 0;
    });
  }
  return out;
}

/** Bitget triggerBy → unified trigger price type (bitgetTriggerBy inverted) */
function bitgetSourceOf(
  triggerBy: string | null | undefined,
): 'last' | 'mark' | 'index' {
  if (triggerBy === 'mark') return 'mark';
  // Plan order readback can return index (the two attached tp/sl fields
  // can't)
  if (triggerBy === 'index') return 'index';
  return 'last';
}

function bitgetTpslLeg(
  leg: 'takeProfit' | 'stopLoss',
  orderId: string,
  triggerPrice: string | null | undefined,
  triggerBy: string | null | undefined,
  orderType: string | null | undefined,
  limitPrice: string | null | undefined,
  quantity: string | undefined,
  /**
   * This order's placement time (`createdTime`, ms string). Shared by both
   * legs — on Bitget they are the same row anyway. Omitted if it can't be
   * read as a number: the panel shows "—" rather than passing local time off
   * as it (see PositionTpslLeg.createdTs).
   */
  createdTime?: string | null,
): PositionTpslLeg | undefined {
  if (!triggerPrice || Number(triggerPrice) <= 0) return undefined;
  const execution = orderType === 'limit' ? 'limit' : 'market';
  const createdTs = Number(createdTime);
  return {
    leg,
    orderId,
    triggerPrice,
    source: bitgetSourceOf(triggerBy),
    execution,
    ...(execution === 'limit' && limitPrice ? { orderPrice: limitPrice } : {}),
    ...(quantity ? { quantity } : {}),
    ...(Number.isFinite(createdTs) && createdTs > 0 ? { createdTs } : {}),
  };
}

/**
 * tpsl rows → protection legs grouped by (instrument, position side)
 * (exported for unit tests).
 *
 * **Throws if not a single row can be recognized**, rather than returning
 * an empty array. The preset field names are confirmed by testing, but this
 * protection must stay: if Bitget renames fields in some version, the
 * symptom is exactly "no row yields any leg" — returning an empty array then
 * would show **every position with a stop-loss** as "no protection" on the
 * panel, users would re-attach accordingly, and the same position would end
 * up with two stop-losses. Throwing makes the upper layer record "unknown"
 * (see perp_positions.tpsl's three states), and the panel says nothing.
 * Failing to read it is our problem; the user's position shouldn't bear it.
 *
 * Conversely, when `rows` really is empty (genuinely no protection), it must
 * return an empty array normally — that's a known "none", not unknown. That
 * difference is this function's entire point.
 */
export function groupBitgetTpslOrders(
  rows: BitgetTpslOrderRaw[],
  /**
   * Current position sizes (bitgetPositionKey → total), used to tag each
   * leg's scope; not tagged if omitted (default unknown). When the adapter
   * fails to read positions it passes an empty map, so everything lands on
   * unknown too.
   */
  positionTotals?: ReadonlyMap<string, string>,
): PositionTpsl[] {
  const groups = new Map<string, PositionTpsl>();
  let parsed = 0;
  for (const raw of rows) {
    const category = normalizeBitgetCategory(raw.category);
    // Coin-margined / inverse contracts are rejected along the whole path
    // (same as mapBitgetStrategyOrder)
    if (!category.endsWith('-FUTURES') || category === 'COIN-FUTURES') continue;
    const ref = bitgetPerpRef(raw.symbol, category);
    const qty = raw.qty && Number(raw.qty) > 0 ? raw.qty : undefined;

    const legs: PositionTpslLeg[] = [];
    // Preset style first: both legs are on one row
    const tp = bitgetTpslLeg(
      'takeProfit',
      raw.orderId,
      raw.takeProfit,
      raw.tpTriggerBy,
      raw.tpOrderType,
      raw.tpLimitPrice,
      qty,
      raw.createdTime,
    );
    const sl = bitgetTpslLeg(
      'stopLoss',
      raw.orderId,
      raw.stopLoss,
      raw.slTriggerBy,
      raw.slOrderType,
      raw.slLimitPrice,
      qty,
      raw.createdTime,
    );
    if (tp) legs.push(tp);
    if (sl) legs.push(sl);
    if (legs.length === 0) continue;
    parsed++;
    if (positionTotals) {
      const scope = bitgetTpslScope(raw, positionTotals);
      for (const l of legs) l.scope = scope;
    }

    const positionSide =
      raw.posSide === 'long' || raw.posSide === 'short'
        ? raw.posSide
        : undefined;
    const key = `${ref.symbol}|${positionSide ?? ''}`;
    const group = groups.get(key);
    if (group) group.legs.push(...legs);
    else {
      groups.set(key, {
        symbol: ref.symbol,
        ...(positionSide ? { positionSide } : {}),
        legs,
      });
    }
  }
  if (rows.length > 0 && parsed === 0) {
    throw new ExchangeUnavailableError(
      'bitget',
      `bitget position tpsl unparseable: ${rows.length} rows, 0 legs (keys=${Object.keys(rows[0] ?? {}).join(',')})`,
      { code: 'position_tpsl_unparseable' },
    );
  }
  return [...groups.values()];
}

/**
 * Pairing key between tpsl rows and position rows: instrument + side + margin
 * mode. In net mode both sides are still labeled long/short (readbacks of
 * both current-position and unfilled-strategy-orders, tested 2026-10-16).
 * Missing fields build a key that won't match — no match means unknown, no
 * guessing.
 */
export function bitgetPositionKey(
  r: Pick<BitgetTpslOrderRaw, 'symbol' | 'posSide' | 'marginMode'>,
): string {
  return `${r.symbol}|${r.posSide ?? ''}|${r.marginMode ?? ''}`;
}

/**
 * Whether a tpsl covers a fixed quantity (`order`) or can't be told
 * (`unknown`) — Bitget's way of determining PositionTpslLeg.scope (#1016,
 * exported for unit tests). **Never reports `position`**: the case that
 * can't be told apart can only be unknown.
 *
 * Basis (`apps/api/scripts/probe-bitget-tpsl-scope-fields.ts`, demo trading
 * 2026-10-16, one_way_mode):
 * - readback has no tpslMode; a whole-position order (placed without
 *   tpslMode) and a `partial qty=position size` order are field-for-field
 *   identical apart from id / price / time — no undocumented distinguishing
 *   field.
 * - a whole-position order's qty moves **in sync** with the position: after
 *   adding or reduce-only reducing, the first readback (+100~200ms) already
 *   matches; partial orders and the one generated by a placement preset keep
 *   a fixed qty (the preset one doesn't shrink after a manual reduce either,
 *   #566).
 *
 * So "qty ≠ current position size" can only be a fixed-quantity order; when
 * equal they can't be told apart (the position consists of a single order
 * with a preset, or the user placed a partial whose qty happens to equal the
 * position), and it's blocked like whole-position. The position size must be
 * read at the same moment as the tpsl (see getPositionTpsl's sandwiched
 * read); no position, or qty unreadable → unknown.
 */
export function bitgetTpslScope(
  raw: Pick<BitgetTpslOrderRaw, 'symbol' | 'posSide' | 'marginMode' | 'qty'>,
  positionTotals: ReadonlyMap<string, string>,
): 'order' | 'unknown' {
  const qty = Number(raw.qty);
  const total = Number(positionTotals.get(bitgetPositionKey(raw)));
  if (!(qty > 0) || !(total > 0)) return 'unknown';
  return qty === total ? 'unknown' : 'order';
}

const BITGET_STRATEGY_STATUS: Record<string, ConditionalOrder['status']> = {
  pending: 'active',
  submitting: 'active',
  success: 'triggered',
  failed: 'failed',
  cancelled: 'canceled',
  canceled: 'canceled',
};

export function mapBitgetStrategyOrder(
  raw: BitgetStrategyOrderRaw,
): ConditionalOrder | null {
  const category = normalizeBitgetCategory(raw.category);
  if (!category.endsWith('-FUTURES') || category === 'COIN-FUTURES') {
    return null;
  }
  // A trigger row always has a trigger price; none means a tpsl row mixed in
  if (!raw.triggerPrice) return null;
  const ref = bitgetPerpRef(raw.symbol, category);
  // The trigger type mostly reads back empty (per the docs clientOid only
  // applies to type=tpsl); leave it empty honestly, and the upper layer claims
  // by the exchange-side orderId (see perp-plan.resolvePlanLedger)
  const clientOid = raw.clientOid ?? '';
  const reduceOnly = bitgetIsReduceOnly(raw);
  const hasPosSide = raw.posSide === 'long' || raw.posSide === 'short';
  /**
   * Whether the reduce-only attribute was **really** read back (rules in
   * bitgetReduceOnlyKnown)
   */
  const reduceOnlyKnown = bitgetReduceOnlyKnown(raw);
  /**
   * When the side field is missing (the docs don't list everything), infer
   * from posSide + tradeSide.
   *
   * posSide alone isn't enough: `posSide=long` may be opening long (buy) or
   * closing long (sell), the difference lying entirely in tradeSide. Inferring
   * "open" without it would show a close-long plan order as open long — the
   * direction in the list exactly reversed, while users decide whether to
   * cancel based on that list.
   */
  const hasSide = raw.side === 'sell' || raw.side === 'buy';
  const side: 'buy' | 'sell' = hasSide
    ? (raw.side as 'buy' | 'sell')
    : raw.posSide === 'short'
      ? reduceOnly
        ? 'buy'
        : 'sell'
      : raw.posSide === 'long'
        ? reduceOnly
          ? 'sell'
          : 'buy'
        : // posSide also missing (net mode): direction can't be determined;
          // 'buy' is only a type placeholder
          'buy';
  /**
   * When it can't be inferred, **honestly report unknown**; never let the
   * placeholder reach the UI. In net mode Bitget's endpoint returns neither
   * side nor posSide/tradeSide, and defaulting to "买入·开仓" (buy · open)
   * would make the direction of every sell order and every reduce-only order
   * in the list wrong.
   */
  const unknownFields: Array<'side' | 'reduceOnly'> = [
    ...(hasSide || (hasPosSide && reduceOnlyKnown) ? [] : (['side'] as const)),
    ...(reduceOnlyKnown ? [] : (['reduceOnly'] as const)),
  ];
  const executionType = raw.triggerOrderType === 'limit' ? 'limit' : 'market';
  return {
    ref,
    conditionalOrderId: raw.orderId,
    clientOrderId: clientOid,
    status: BITGET_STRATEGY_STATUS[raw.status ?? ''] ?? 'active',
    ...(unknownFields.length ? { unknownFields } : {}),
    request: {
      ref,
      side,
      quantity: raw.qty || '0',
      trigger: {
        // All three sources must be recognized: index was once folded into
        // last by a binary split here, so an order placed on the index price
        // showed as "last price trigger" in the list — users judged whether to
        // cancel from a wrong trigger track
        source: bitgetSourceOf(raw.triggerBy),
        price: raw.triggerPrice,
        // The exchange doesn't read back direction (it infers it from the
        // price level at placement), so fill a placeholder by the common
        // shape: buys trigger rising, sells trigger falling. Only for type
        // completeness; the UI doesn't show it
        direction: side === 'buy' ? 'risesTo' : 'fallsTo',
      },
      execution: {
        type: executionType,
        ...(executionType === 'limit' && raw.triggerOrderPrice
          ? { price: raw.triggerOrderPrice }
          : {}),
      },
      ...(reduceOnly ? { reduceOnly: true } : {}),
      clientOrderId: clientOid,
    },
    createdTs: Number(raw.createdTime) || 0,
  };
}

/**
 * Bitget strategy-order `status` → unified terminal state (exported for unit
 * tests). Unseen values are always unknown.
 *
 * **`success` means "executed"** (the status table in
 * `trade-strategy.md#history-strategy-orders`: `pending` / `success`
 * "已执行" (executed) / `failed` / `cancelled` / `submitting`). The regex
 * here used not to match `success`, so a leg in history that had
 * **triggered** was answered `unknown`, while OCO reaping cancels the
 * sibling only on `'triggered'` — so the sibling stayed live on the
 * exchange: an entry OCO became a double open, a close OCO a double close
 * (audit 2026-09-09 M-B2). The same value already mapped to `triggered` in
 * the resting table {@link BITGET_STRATEGY_STATUS}, so the two contradicted
 * each other. That table is now authoritative; the regex is only a fallback
 * for wording it doesn't cover.
 */
export function mapBitgetStrategyStatus(
  status: string | undefined,
): ConditionalOrderState {
  const v = (status ?? '').toLowerCase();
  if (!v) return 'unknown';
  const known = BITGET_STRATEGY_STATUS[v];
  // 'failed' (execution failed) is deliberately not folded: it's neither
  // triggered nor cancelled, and the reaper, given unknown, falls back to
  // position evidence and does nothing — exactly the conservative handling
  // wanted
  if (known === 'active') return 'live';
  if (known === 'triggered' || known === 'canceled') return known;
  if (/cancel/.test(v)) return 'canceled';
  if (/execut|trigger|fill|success/.test(v)) return 'triggered';
  if (v === 'live' || v === 'not_trigger' || v === 'untriggered') return 'live';
  return 'unknown';
}

/** `GET /api/v3/position/history-position` row (fields used; all strings) */
export interface BitgetPositionHistoryRaw {
  positionId: string;
  symbol: string;
  marginCoin: string;
  posSide: string;
  /** `crossed` / `isolated` */
  marginMode: string;
  openPriceAvg?: string;
  closePriceAvg?: string;
  /** Base quantity (UTA sizes are in base coin, no contract conversion) */
  openTotalPos?: string;
  closeTotalPos?: string;
  /** Price PnL, excluding fees and funding */
  cumRealisedPnl?: string;
  netProfit?: string;
  /** Empty until the first settlement = no funding yet, i.e. 0 */
  totalFunding?: string;
  openFeeTotal?: string;
  closeFeeTotal?: string;
  createdTime: string;
  updatedTime: string;
}

/**
 * history-position row → PositionHistoryRecord (pure, exported for unit
 * tests). Only ended lifecycles are listed (measured 2026-10-28: a partial
 * close produces no record), so `closed` is always true.
 *
 * Fee = openFeeTotal + closeFeeTotal, both already negative when charged
 * (`netProfit` = cumRealisedPnl + totalFunding + the two fees on real rows).
 * Returns null when key, side, margin mode or times are unusable.
 */
export function mapBitgetPositionHistory(
  raw: BitgetPositionHistoryRaw,
): PositionHistoryRecord | null {
  if (!raw.positionId || !raw.symbol) return null;
  const openedAt = Number(raw.createdTime);
  const updatedAt = Number(raw.updatedTime);
  if (!raw.createdTime || !Number.isFinite(openedAt) || openedAt <= 0) {
    return null;
  }
  if (!raw.updatedTime || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return null;
  }
  if (raw.posSide !== 'long' && raw.posSide !== 'short') return null;
  const marginMode =
    raw.marginMode === 'crossed'
      ? 'cross'
      : raw.marginMode === 'isolated'
        ? 'isolated'
        : undefined;
  if (!marginMode) return null;
  const opt = (v: string | undefined) => {
    const s = (v ?? '').trim();
    return s !== '' && Number.isFinite(Number(s)) ? s : undefined;
  };
  // Exact decimal add: the two fees are the exchange's own strings, and a
  // float round trip would trim precision the record carries
  const openFee = opt(raw.openFeeTotal) ?? '0';
  const closeFee = opt(raw.closeFeeTotal) ?? '0';
  const fee = subtractDecimalStrings(
    openFee,
    closeFee.startsWith('-') ? closeFee.slice(1) : `-${closeFee}`,
  );
  const openQuantity = opt(raw.openTotalPos);
  const closedQuantity = opt(raw.closeTotalPos);
  const openAvgPrice = opt(raw.openPriceAvg);
  const closeAvgPrice = opt(raw.closePriceAvg);
  const netPnl = opt(raw.netProfit);
  return {
    ref: bitgetPerpRef(raw.symbol, 'USDT-FUTURES'),
    recordKey: raw.positionId,
    side: raw.posSide,
    marginMode,
    closed: true,
    openedAt,
    updatedAt,
    ...(openQuantity ? { openQuantity } : {}),
    ...(closedQuantity ? { closedQuantity } : {}),
    ...(openAvgPrice ? { openAvgPrice } : {}),
    ...(closeAvgPrice ? { closeAvgPrice } : {}),
    pnl: opt(raw.cumRealisedPnl) ?? '0',
    fee,
    funding: opt(raw.totalFunding) ?? '0',
    ...(netPnl ? { netPnl } : {}),
    currency: raw.marginCoin || 'USDT',
  };
}
