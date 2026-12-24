import { createHmac } from 'node:crypto';
import type {
  AccountModeBlocker,
  ApiKeyCheckResult,
  Balance,
  ExecKind,
  Fill,
  InstrumentRef,
  MarketType,
  NormalizedRejectReason,
  Order,
  Position,
  PositionEffect,
  PositionTpsl,
  PositionTpslLeg,
} from '@hoko/schemas';
import {
  ACCOUNT_MODE_BLOCKERS,
  formatDecimal,
  optionTickStepIndex,
} from '@hoko/schemas';
import { OKX_BROKER_CODE_RE } from '../../core/broker-code';
import type {
  AccountMarginSummary,
  AccountTransfer,
  ConditionalOrderChildren,
  ConditionalOrderState,
  FundingPayment,
  MaxAvailableSize,
  OptionSettlementRecord,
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
  NormalizedError,
  OrderGoneError,
  PermissionError,
  RateLimitError,
  UnsupportedError,
} from '../../core/errors';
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
  AmendAttachedTpslRequest,
  AmendConditionalAttachedTpslRequest,
  AmendConditionalOrderRequest,
  AmendOrderRequest,
  AmendPositionTpslLeg,
  AmendPositionTpslRequest,
  AttachedTpSl,
  CancelPositionTpslRequest,
  ConditionalOrder,
  PlaceConditionalOrderRequest,
  PlaceOrderRequest,
} from '../../core/requests';
import {
  attachedLimitPrice,
  isRemovalOnlyAttachedTpsl,
} from '../../core/requests';
import type { ConnectionStatus, Subscription } from '../../core/subscription';
import { isOkxAuthCode } from './auth-codes';
import {
  mulDecimal,
  okxInstFamily,
  okxInstIdToRef,
  okxOptionInstIdToSymbol,
  refToOkxInstId,
  tickBandsToSteps,
} from './map';
import { OkxPositionStream } from './ws-private';

const DEFAULT_REST = 'https://www.okx.com';

/**
 * Per-page cap of the resting / plan order list endpoints (OKX fixes it at
 * 100; excess is silently truncated, so paging is required)
 */
const OKX_LIST_PAGE_LIMIT = 100;
/**
 * Hard page cap (10 pages = 1000 rows): guards against an infinite loop on a
 * bad cursor; when hit, warns that the list may be incomplete
 */
const OKX_LIST_MAX_PAGES = 10;
/**
 * positions-history keeps "positions updated in the last 3 months"; asking
 * for older is pointless. 90 days is the conservative reading of 3 months.
 */
const OKX_POSITION_HISTORY_RETENTION_MS = 90 * 86_400_000;
/**
 * positions-history page cap: 100 pages = 10,000 lifecycles, well past what
 * three months of retention holds even for a busy account. Unlike the other
 * lookback reads it **throws** when hit: pages run newest-first, so a cap
 * drops the oldest records, and the caller's first full pull is the only
 * one that reaches them — a silent short read would never be repaired.
 */
const OKX_POSITION_HISTORY_MAX_PAGES = 100;
/**
 * How getPaged finishes when it hits the page cap (see that method's
 * comment). `what` goes into both the error message and raw.code
 * (`open_orders_truncated` etc.); upper layers use that code to decide "not
 * usable this round, keep the previous round".
 * Note the Bitget side no longer has a code of the same name: its strategy
 * order endpoint was measured not to paginate (account-level hard cap of 200,
 * all returned at once), and paging plus the page guard were removed there —
 * don't add them back by copying this.
 */
type OkxPagedTruncation =
  | { mode: 'warn' }
  | {
      mode: 'throw';
      what:
        | 'open_orders'
        | 'plan_orders'
        | 'position_tpsl'
        | 'transfers'
        | 'position_history'
        | 'funding';
    };

/**
 * Audit L25: exceptions thrown by fetch are normalized to NetworkError;
 * cancellation via AbortSignal (caller timeout / explicit cancel) and real
 * network failures are both "this request got no result", distinguished only
 * in the message to help debugging.
 */
export function okxRequestError(path: string, cause: unknown): NetworkError {
  const aborted = cause instanceof Error && cause.name === 'AbortError';
  return new NetworkError(
    'okx',
    `okx request ${aborted ? 'aborted (timeout/cancelled)' : 'failed'}: ${path}`,
    undefined,
    { cause: fetchErrorCause(cause) },
  );
}

export interface OkxEnvelope<T> {
  code: string;
  msg: string;
  data: T[];
}

/** Fields of interest from GET /api/v5/account/config */
export interface OkxAccountConfig {
  uid: string;
  mainUid: string;
  /** Comma-separated: "read_only,trade" / "read_only,trade,withdraw" */
  perm: string;
  /** Comma-separated bound IPs; empty string when none are bound */
  ip: string;
  /**
   * Account mode (official definition; see the "查看账户配置" (Get account
   * configuration) section of skills/okx-api):
   * `1` spot mode / `2` futures mode / `3` multi-currency margin mode /
   * `4` portfolio margin mode. OKX used to call the first two "simple
   * trading mode / single-currency margin mode"; old names still found in
   * the repo refer to the same two tiers, with unchanged semantics.
   */
  acctLv?: string;
  /**
   * Position mode: long_short_mode (hedge) / net_mode (net); only meaningful
   * for FUTURES/SWAP
   */
  posMode?: string;
  /**
   * Whether options trading is activated: '0' not activated / '1' activated.
   *
   * This is a **one-time account-level gate**, unrelated to key permissions
   * or account mode: without it every option order is rejected with 51198
   * (the message tells the user to click any contract on the options chain in
   * the app/web once to activate). Measured (2026-09-07, three OKX accounts,
   * acctLv 1 and 2): the field is always present, with value '1'; we have no
   * account to reproduce the '0' side, so the check only blocks when it
   * **explicitly equals '0'** and lets everything else through (see
   * getTradingEligibility's fail-open convention).
   */
  opAuth?: string;
}

/**
 * Response row of GET /api/v5/account/set-account-switch-precheck.
 *
 * **This endpoint uses HTTP 200 + envelope code=0 to mean "checked", not
 * "can switch"** — whether it can switch is in `sCode`, and what's blocking
 * is in `unmatchedInfoCheck`. Measured (2026-09-01, a demo sub-account
 * holding two isolated option positions):
 * `{"sCode":"1","unmatchedInfoCheck":[{"type":"isolated_option",
 * "posList":["…","…"]}]}`, returned as a normal success, after which the
 * real set-account-level returned 59134.
 */
interface OkxSwitchPrecheck {
  /**
   * '0' = can switch directly; non-'0' = unresolved items (see
   * unmatchedInfoCheck)
   */
  sCode?: string;
  /**
   * Things unsupported in the target mode that the user must resolve first
   * (isolated option positions, isolated margin positions…)
   */
  unmatchedInfoCheck?: { type?: string; posList?: string[] }[] | null;
  /** Positions exceeding tier limits in the target mode */
  posTierCheck?: unknown[] | null;
}

/**
 * Precheck response → whether switching is possible. **Only an sCode that
 * explicitly says "0" counts as switchable**; with no row or no sCode it stays
 * fail-open (this is only an early notice; if it really can't,
 * set-account-level will still reject).
 *
 * Exported for unit tests: this logic used to be "no error thrown means
 * switchable", and OKX precisely doesn't throw — the panel then showed
 * "可代切" (can switch for you), and the user only hit 59134 after clicking;
 * that is this function's entire reason to exist.
 */
export function okxSwitchPrecheckOutcome(
  row: OkxSwitchPrecheck | undefined,
): SwitchPrecheckOutcome {
  if (!row || row.sCode === undefined) return { switchable: true };
  if (row.sCode === '0') return { switchable: true };
  const blockers = (row.unmatchedInfoCheck ?? [])
    .map((u) => u?.type)
    .filter((t): t is string => typeof t === 'string' && t.length > 0);
  const parts = [`precheck sCode=${row.sCode}`];
  if (blockers.length) parts.push(`unmatched=${blockers.join(',')}`);
  if (row.posTierCheck?.length) {
    parts.push(`posTier=${row.posTierCheck.length}`);
  }
  // sCode 3/4 (leverage not set / tier gradient) only occur when switching
  // down from portfolio margin; we only switch to futures mode, so other is
  // enough
  const codes = normalizeBlockers(
    blockers.length ? blockers.map(okxUnmatchedBlocker) : ['other'],
  );
  return { switchable: false, reason: parts.join(' '), codes };
}

export interface SwitchPrecheckOutcome {
  switchable: boolean;
  reason?: string;
  codes?: AccountModeBlocker[];
}

/**
 * `unmatchedInfoCheck[].type` → normalized category (#218). The enum comes
 * from the response table of the official docs' "预检查账户模式切换"
 * (precheck account mode switch) (.claude/skills/okx-api,
 * trading-account-config). Grouped by **the action the user must take**, not
 * by OKX's business line: `pending_algos` (iceberg, TWAP…) and
 * `pending_orders` are both "cancel orders" to the user. Anything unlisted
 * (`asset_validation`, `contract_long_short`, and future additions to the
 * docs) is other, and the frontend falls back to the generic path.
 * Exported for unit tests.
 */
export function okxUnmatchedBlocker(type: string): AccountModeBlocker {
  switch (type) {
    case 'pending_orders':
    case 'pending_algos':
      return 'open_orders';
    case 'isolated_option':
    case 'cross_option_buyer':
      return 'option_positions';
    case 'all_positions':
    case 'isolated_contract':
    case 'growth_fund':
      return 'positions';
    case 'repay_borrowings':
    case 'isolated_margin':
    case 'cross_margin':
      return 'borrowings';
    case 'spot_lead_copy_only_simple_single':
    case 'stop_spot_custom':
    case 'stop_futures_custom':
    case 'lead_portfolio':
    case 'futures_smart_sync':
      return 'copy_trading';
    case 'compliance_restriction':
    case 'compliance_kyc2':
      return 'compliance';
    default:
      return 'other';
  }
}

/**
 * Dedupes and sorts in ACCOUNT_MODE_BLOCKERS order: the same set of reasons
 * renders in the same order every time
 */
function normalizeBlockers(codes: AccountModeBlocker[]): AccountModeBlocker[] {
  const set = new Set(codes);
  return ACCOUNT_MODE_BLOCKERS.filter((c) => set.has(c));
}

/** Response row of GET /api/v5/account/leverage-info */
/**
 * One row of GET /api/v5/account/max-avail-size (amounts in the contract's
 * settlement currency)
 */
interface OkxMaxAvailSizeRow {
  instId?: string;
  availBuy?: string;
  availSell?: string;
}

/**
 * One row of GET /api/v5/account/max-size (perp: max long / short open size
 * **in contracts**)
 */
interface OkxMaxSizeRow {
  instId?: string;
  maxBuy?: string;
  maxSell?: string;
}

interface OkxLeverageInfoRow {
  instId?: string;
  mgnMode?: string;
  /** One row each for long/short in long/short mode; net in buy/sell mode */
  posSide?: string;
  lever?: string;
}

/**
 * The valid option tdMode values depend on the account mode; mismatches are
 * all rejected (51010 / 51000):
 * - Spot mode (1): only cash. Note the positions endpoint also reports
 *   mgnMode=cross for buyer positions in spot mode (measured); passing a
 *   position row's mgnMode back into an order is always rejected — so spot
 *   mode unconditionally overrides to cash.
 * - Futures mode (2): options are a margin product and **don't accept
 *   cash** (measured 2026-08-28 live: buying a Put returned
 *   `51000 Parameter tdMode error`). This used to pass the caller's input
 *   through, and when absent the downstream buildOkxPlaceOrderBody's buyer
 *   default wrote cash — so any account upgraded to acctLv=2 for perps
 *   (switchAccountMode upgrades to exactly this tier) permanently lost
 *   option buys. Hence: respect the caller's cross/isolated, and correct
 *   both cash and absent to isolated (buyer risk is capped at the premium;
 *   isolated matches "max loss is the full premium", and also matches the
 *   downstream seller default of isolated).
 * - Multi-currency (3) / portfolio (4): no cash concept; the cross/isolated
 *   a position reports is trustworthy; default cross.
 * - acctLv unknown (config fetch failed): no override; keep the original
 *   behavior and let the exchange decide.
 * Exported for unit tests.
 */
export function resolveOkxOptionTdMode(
  acctLv: string | undefined,
  requested: 'cross' | 'isolated' | 'cash' | undefined,
): 'cross' | 'isolated' | 'cash' | undefined {
  switch (acctLv) {
    case '1':
      return 'cash';
    case '2':
      return requested === 'cross' ? 'cross' : 'isolated';
    case '3':
    case '4':
      return requested === 'isolated' ? 'isolated' : 'cross';
    default:
      return requested;
  }
}

/**
 * All permission codes of an OKX API key (account/config.perm): read-only /
 * trade / withdraw.
 * Audit L9: recognize the full set rather than only the safe ones — a code
 * not in this table means OKX added a business type with unknown capability
 * bounds → counted in unknownScopes and blocked fail-closed (same basis as
 * Bitget), instead of being silently ignored as before.
 */
const OKX_KNOWN_PERMS = new Set(['read_only', 'trade', 'withdraw']);

/**
 * account/config → unified credential check result (exported for unit
 * tests)
 */
export function mapAccountConfigToCheck(
  cfg: OkxAccountConfig,
): ApiKeyCheckResult {
  const codes = cfg.perm
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const perms = new Set(codes);
  // Audit L9: unknown permission codes are passed to the user as is, so they
  // know which one to turn off
  const unknownScopes = codes.filter((p) => !OKX_KNOWN_PERMS.has(p));
  // account/config's ip is the key's complete bound IP list → complete; a
  // missing one can be inferred from it
  const ips = cfg.ip
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    valid: true,
    permissions: {
      read: perms.has('read_only'),
      trade: perms.has('trade'),
      withdraw: perms.has('withdraw'),
    },
    ...(unknownScopes.length ? { unknownScopes } : {}),
    ipWhitelisted: ips.length > 0,
    ...(ips.length ? { ipWhitelist: { entries: ips, complete: true } } : {}),
    accountId: cfg.uid,
    // Main account: uid === mainUid; no conclusion when mainUid is missing
    // (legacy / abnormal response)
    ...(cfg.mainUid
      ? {
          accountKind: cfg.uid === cfg.mainUid ? 'master' : 'sub',
          masterAccountId: cfg.mainUid,
        }
      : {}),
    // Attribution can't be derived from the user's key on OKX: account/config
    // has no channel / inviter / broker field at all (confirmed by
    // measurement), so Bitget's approach of reading channelCode doesn't apply
    // here. Attribution must be queried via the partner-side endpoints with
    // the Broker main account's credentials (hosted edition lives in
    // src/cloud/, #897), backfilled by the API layer after validation; here
    // we honestly report unknown.
    brokerAffiliation: 'unknown',
  };
}

/**
 * **Top-level** fields of GET /api/v5/account/balance (account-level basis).
 *
 * Top-level availEq only has a value under multi-currency margin (acctLv=3)
 * / portfolio margin (acctLv=4); single-currency modes return an empty
 * string — exactly this difference decides whether available margin is
 * taken at account level or per currency.
 */
export interface OkxAccountBalanceRaw {
  /** Total account equity (USD) */
  totalEq?: string;
  /**
   * Account-level available equity (USD); only set in multi-currency /
   * portfolio margin modes
   */
  availEq?: string;
  details?: OkxBalanceDetail[];
}

/**
 * Fields of interest from GET /api/v5/account/balance (trading account;
 * per-currency details include the USD conversion)
 */
export interface OkxBalanceDetail {
  ccy: string;
  /** Equity in this currency; may be an empty string for non-trading ones */
  eq: string;
  availEq: string;
  availBal: string;
  frozenBal: string;
  /** USD conversion of this currency's equity */
  eqUsd: string;
}

/** OKX numeric fields may be empty strings (no data); fall back to "0" */
function numOrZero(s: string | undefined): string {
  return s && s.trim() !== '' ? s : '0';
}

/**
 * Empty string / non-numeric → undefined (to tell "the exchange gave no
 * value for this" from "it gave 0")
 */
function numOrUndef(s: string | undefined): string | undefined {
  if (!s || s.trim() === '') return undefined;
  return Number.isFinite(Number(s)) ? s : undefined;
}

/**
 * account/balance → account-level margin summary (exported for unit tests).
 *
 * Available margin source priority:
 *   1. Top-level availEq — the **account-level** available equity (USD) of
 *      multi-currency / portfolio margin accounts. Such accounts trade USDT
 *      perps with BTC/ETH as collateral, and the USDT detail may be 0;
 *      reading per currency would report a perfectly tradable account as
 *      "max open size 0".
 *   2. USDT detail's availEq / availBal — in single-currency modes
 *      (acctLv 1/2) the top level is an empty string, and the account's
 *      capacity equals that margin currency's available amount anyway.
 * The 1:1 USD≈USDT approximation is acceptable here: this number is only
 * the denominator of "max open size", and OKX's own risk basis is USD too.
 */
export function mapOkxAccountMargin(
  raw: OkxAccountBalanceRaw | undefined,
): AccountMarginSummary {
  const details = raw?.details ?? [];
  const usdt = details.find((d) => d.ccy === 'USDT');
  const available =
    numOrUndef(raw?.availEq) ??
    numOrUndef(usdt?.availEq) ??
    numOrUndef(usdt?.availBal);
  const equityUsd =
    numOrUndef(raw?.totalEq) ??
    // Only when the top level is missing, sum the per-currency USD conversions
    // (currencies without a conversion are excluded — better to undercount
    // than compute our own conversion from spot prices that differs from the
    // exchange's risk basis)
    // Float-summed USD amount: String() would print 1234.5600000000001 (#399)
    formatDecimal(
      details.reduce((sum, d) => sum + Number(numOrUndef(d.eqUsd) ?? 0), 0),
      8,
    );
  return {
    ...(available !== undefined ? { available } : {}),
    ...(equityUsd !== undefined ? { equityUsd } : {}),
  };
}

/** balance detail → unified Balance (exported for unit tests) */
export function mapBalanceDetail(d: OkxBalanceDetail): Balance {
  return {
    currency: d.ccy,
    total: numOrZero(d.eq),
    // availEq is an empty string for non-margin currencies; fall back to
    // availBal
    available: numOrZero(d.availEq !== '' ? d.availEq : d.availBal),
    frozen: numOrZero(d.frozenBal),
    usdValue: numOrZero(d.eqUsd),
  };
}

/** Fields of interest from GET /api/v5/account/positions */
export interface OkxPositionRaw {
  /** SWAP | OPTION | FUTURES | MARGIN */
  instType: string;
  instId: string;
  /** cross | isolated */
  mgnMode: string;
  /**
   * long | short | net (always net in net mode; direction from the sign of
   * pos)
   */
  posSide: string;
  /** Position size, in contracts */
  pos: string;
  avgPx: string;
  markPx: string;
  /** Unrealized PnL */
  upl: string;
  /**
   * Unrealized PnL ratio (0.12 = +12%); may be absent on some historical
   * data
   */
  uplRatio?: string;
  /**
   * Realized PnL over this position's lifetime, in the margin currency (ccy);
   * resets to zero once the position is fully closed.
   * Official definition: `realizedPnl` =
   * `pnl`+`fee`+`fundingFee`+`liqPenalty`+`settledPnl` (see the response
   * table of "获取持仓信息" (Get positions) in skills/okx-api), **including**
   * fees and funding fees.
   * Empty string on positions without this concept (spot/margin etc.).
   */
  realizedPnl?: string;
  /**
   * Accumulated PnL of closing orders (**excluding** fees) — the "平仓收益"
   * (close PnL) item in the breakdown
   */
  pnl?: string;
  /**
   * Accumulated fees since open (positive = fee kickback, negative =
   * charged) — the "手续费" (fees) item in the breakdown
   */
  fee?: string;
  /** Accumulated funding fees — the "资金费用" (funding) item in the breakdown */
  fundingFee?: string;
  /** Position notional value (USD conversion) */
  notionalUsd?: string;
  /**
   * Latest underlying index price (BTC-USD etc.); used to convert
   * coin-margined PnL to USD
   */
  idxPx?: string;
  /**
   * Margin currency (coin-margined option = underlying coin, USD-margined =
   * USDT/USDC family); upl is denominated in it
   */
  ccy?: string;
  lever: string;
  /**
   * Estimated liquidation price; empty string where there's no liquidation
   * (e.g. long options)
   */
  liqPx: string;
  /**
   * Breakeven price (fees included), bePx in the official "获取持仓信息" (Get
   * positions) response table; may be an empty string
   */
  bePx?: string;
  /** Cross initial margin */
  imr: string;
  /** Isolated margin */
  margin: string;
  /**
   * Position **creation** time (verbatim per the official response table).
   * Distinct from uTime: adding to / partially closing the position and
   * funding fee collection all bump uTime, while this column stays fixed
   * since open; the panel's "开仓时间" (Open time) reads it.
   * Optional: mocks and historical snapshots written before this field went
   * live lack it.
   */
  cTime?: string;
  uTime: string;
}

/**
 * OKX instType → unified marketType; only the two integrated types that have
 * a position concept
 */
const POSITION_MARKET_TYPES: Record<string, 'perp' | 'option'> = {
  SWAP: 'perp',
  OPTION: 'option',
};

/**
 * Unified marketType → OKX instType (spot has no positions, returns
 * undefined)
 */
const INST_TYPE_BY_MARKET: Partial<Record<MarketType, string>> = {
  perp: 'SWAP',
  option: 'OPTION',
};

/**
 * The instType accepted by the strategy order read endpoint
 * (`GET /api/v5/trade/orders-algo-pending`).
 *
 * **Perp only**, for two reasons, both required:
 * - The official enum is `SPOT`/`SWAP`/`FUTURES`/`MARGIN`, **no OPTION**
 *   (see "获取未完成策略委托单列表" (Get algo order list) in
 *   .claude/skills/okx-api/references/algo-trading.md). Passing a value the
 *   docs don't have leaves the exchange's reply to guesswork, and an empty
 *   result on this path is read by the panel as "this position has no
 *   protection".
 * - On the product side, option TP/SL is all hosted by Hoko (engine
 *   platform-side conditional orders), so no option protection legs exist on
 *   the exchange anyway; asking returns empty.
 *
 * Hence separate from INST_TYPE_BY_MARKET: that table is for position/order
 * reads, where options are valid.
 */
const ALGO_PENDING_INST_TYPES: Partial<Record<MarketType, string>> = {
  perp: 'SWAP',
};

/**
 * positions row → unified Position (exported for unit tests).
 * ctVal is the contract value (1 contract = ctVal base): OKX's pos is in
 * contracts while the unified model is in base; without conversion option
 * quantities are off by two orders of magnitude (OKX option ctVal is always
 * 0.01/0.1).
 * Unintegrated position types (FUTURES/MARGIN) and empty positions return
 * null, to be dropped by the caller.
 */
export function mapPosition(
  raw: OkxPositionRaw,
  ctVal: string,
): Position | null {
  const marketType = POSITION_MARKET_TYPES[raw.instType];
  if (!marketType) return null;
  const qty = Number(raw.pos);
  if (!Number.isFinite(qty) || qty === 0) return null;

  const side =
    raw.posSide === 'net'
      ? qty > 0
        ? 'long'
        : 'short'
      : raw.posSide === 'short'
        ? 'short'
        : 'long';
  const leverage = Number(raw.lever);
  // Isolated reads margin, cross reads imr; only one of them has a value
  const marginUsed = raw.margin || raw.imr;

  // PnL to USD: upl is in the margin currency — USD family (USDT/USDC) as is;
  // coin-margined (ccy = underlying coin) converted at the underlying index
  // price; any other combination isn't understood and gets nothing (better
  // missing than wrong)
  const upl = Number(raw.upl);
  const idxPx = Number(raw.idxPx);
  const base = raw.instId.split('-')[0];
  const uplUsd = raw.ccy?.startsWith('USD')
    ? raw.upl
    : raw.ccy === base && Number.isFinite(upl) && idxPx > 0
      ? // Display basis: 2 decimals, which also avoids scientific notation
        // breaking the decimal convention
        (upl * idxPx).toFixed(2)
      : undefined;

  // Realized PnL: the USD conversion check is word for word the same as upl
  // (same currency, same index price). Empty string is treated as "not
  // given" — `Number('')` is 0, and passing an empty string through would
  // make the panel show "this exchange didn't give it" as a hard 0.00
  const realized = (raw.realizedPnl ?? '').trim();
  const realizedNum = Number(realized);
  const realizedOk = realized !== '' && Number.isFinite(realizedNum);
  const realizedUsd = !realizedOk
    ? undefined
    : raw.ccy?.startsWith('USD')
      ? realized
      : raw.ccy === base && idxPx > 0
        ? (realizedNum * idxPx).toFixed(2)
        : undefined;
  // The three breakdown items follow realizedPnl's official formula (pnl +
  // fee + fundingFee + penalty + settled). Only given when the total has a
  // value: the three items alone have no total to reconcile against, and the
  // panel would compute a fake "其他" (Other). Missing items count as 0 — OKX
  // writes an empty string for "this position never paid funding"
  const part = (v: string | undefined) => {
    const n = Number((v ?? '').trim());
    // formatDecimal rather than String(): String prints tiny amounts < 1e-6
    // as '1e-7', and the decimal schema rejects exponential form (#399)
    return Number.isFinite(n) ? formatDecimal(n) : '0';
  };

  return {
    ref: okxInstIdToRef(raw.instId, marketType),
    side,
    quantity: mulDecimal(String(Math.abs(qty)), ctVal),
    contracts: formatDecimal(Math.abs(qty)),
    ...(raw.notionalUsd ? { notionalUsd: raw.notionalUsd } : {}),
    entryPrice: numOrZero(raw.avgPx),
    markPrice: numOrZero(raw.markPx),
    unrealizedPnl: numOrZero(raw.upl),
    ...(raw.uplRatio ? { unrealizedPnlRatio: raw.uplRatio } : {}),
    ...(uplUsd !== undefined ? { unrealizedPnlUsd: uplUsd } : {}),
    ...(realizedOk ? { realizedPnl: realized } : {}),
    ...(realizedUsd !== undefined ? { realizedPnlUsd: realizedUsd } : {}),
    ...(realizedOk
      ? {
          realizedPnlParts: {
            closingPnl: part(raw.pnl),
            funding: part(raw.fundingFee),
            fee: part(raw.fee),
          },
        }
      : {}),
    ...(Number.isFinite(leverage) && leverage > 0 ? { leverage } : {}),
    ...(raw.mgnMode === 'cross' || raw.mgnMode === 'isolated'
      ? { marginMode: raw.mgnMode }
      : {}),
    ...(raw.liqPx ? { liquidationPrice: raw.liqPx } : {}),
    ...(raw.bePx && Number(raw.bePx) > 0 ? { breakEvenPrice: raw.bePx } : {}),
    ...(marginUsed ? { marginUsed } : {}),
    // 0 / empty string are never given: absent means "open time not read",
    // and writing 0 would render as 1970
    ...(Number(raw.cTime) > 0 ? { openedTs: Number(raw.cTime) } : {}),
    ts: Number(raw.uTime) || 0,
  };
}

/**
 * Fields shared by GET /api/v5/trade/orders-pending and /trade/order (order
 * lookup)
 */
export interface OkxPendingOrderRaw {
  /** SWAP | OPTION | FUTURES | MARGIN | SPOT */
  instType: string;
  instId: string;
  ordId: string;
  clOrdId: string;
  /** Order price; empty string for market orders */
  px: string;
  /** Order size, in contracts */
  sz: string;
  /** Accumulated filled size, in contracts */
  accFillSz: string;
  /** Average fill price; empty string when unfilled */
  avgPx: string;
  /**
   * live | partially_filled | canceled | mmp_canceled | filled (the pending
   * endpoint only shows the first two)
   */
  state: string;
  side: string;
  /** market | limit | post_only | fok | ioc | ... */
  ordType: string;
  reduceOnly: string;
  /**
   * Trade mode: cross / isolated / cash (spot). The only source of the margin
   * mode for fills placed elsewhere (#586)
   */
  tdMode?: string;
  cTime: string;
  uTime: string;
  /**
   * Client-defined algo order ID. **Only set on child orders triggered from
   * an algo order** — sent as `attachAlgoClOrdId` at placement, and the
   * exchange backfills it onto the execution order at the moment of trigger
   * (`trade-rest.md`: "策略订单触发，且策略单有 algoClOrdId 时有值" (set when
   * triggered by an algo order that has an algoClOrdId)).
   *
   * This is the only key for claiming "TP/SL / plan order executions placed
   * by the exchange" back into Hoko: that order's `clOrdId` is empty, and
   * its fills match no local order row.
   * **The fills endpoint doesn't return this field**, so claiming can only go
   * through order queries.
   */
  algoClOrdId?: string;
  /**
   * Id of the algo order that placed this one ("策略委托单ID，策略订单触发时有值，
   * 否则为\"\"" (set when triggered by an algo order, else ""),
   * `trade-rest.md` 获取未成交订单列表). Present even when the algo has no
   * `algoClOrdId` — a position stop set in the OKX app — and equal to the
   * `algoId` the position-level TP/SL list reported for that leg
   */
  algoId?: string;
  /**
   * Order category: normal / adl / full_liquidation / partial_liquidation /
   * delivery …
   */
  category?: string;
}

const PENDING_ORDER_STATUS: Record<string, Order['status']> = {
  live: 'open',
  partially_filled: 'partiallyFilled',
  canceled: 'canceled',
  // Market-maker protection cancel: same as canceled in the unified model
  mmp_canceled: 'canceled',
  filled: 'filled',
};

/**
 * orders-pending row → unified Order (exported for unit tests).
 * Same quantity basis as mapPosition: OKX counts in contracts, the unified
 * model in base, so convert by multiplier.
 * Unintegrated market types return null, to be dropped by the caller.
 */
export function mapPendingOrder(
  raw: OkxPendingOrderRaw,
  multiplier: string,
  brokerCode?: string,
): Order | null {
  const marketType = POSITION_MARKET_TYPES[raw.instType];
  if (!marketType) return null;
  return {
    ref: okxInstIdToRef(raw.instId, marketType),
    orderId: raw.ordId,
    // Restore the pure business ID in reports: the Broker prefix is an
    // attribution mechanism, not a business identifier
    clientOrderId: stripBrokerPrefix(raw.clOrdId, brokerCode),
    side: raw.side === 'sell' ? 'sell' : 'buy',
    // post_only/fok/ioc are all the limit family; the unified model only has
    // market/limit
    type: raw.ordType === 'market' ? 'market' : 'limit',
    ...(raw.px ? { price: raw.px } : {}),
    quantity: mulDecimal(raw.sz, multiplier),
    filledQuantity: mulDecimal(numOrZero(raw.accFillSz), multiplier),
    // `avgPx` **may be the string "0"** rather than an empty string when
    // unfilled (`trade-rest.md`'s "获取未成交订单列表" (Get order list)
    // response table: "如果还没成交，系统返回 0" (returns 0 if not yet
    // filled)); a truthiness check would pass it through as a valid average
    // fill price of 0 (audit 2026-09-09 L-O3)
    ...(Number(raw.avgPx) > 0 ? { avgFillPrice: raw.avgPx } : {}),
    status: PENDING_ORDER_STATUS[raw.state] ?? 'open',
    reduceOnly: raw.reduceOnly === 'true',
    // cash (spot / non-margin) is not a margin mode; treated as absent in the
    // unified model
    ...(raw.tdMode === 'cross' || raw.tdMode === 'isolated'
      ? { marginMode: raw.tdMode }
      : {}),
    createdTs: Number(raw.cTime) || 0,
    updatedTs: Number(raw.uTime) || 0,
    ...(raw.algoClOrdId
      ? {
          algoClientOrderId: stripBrokerPrefix(raw.algoClOrdId, brokerCode),
        }
      : {}),
    ...(raw.algoId ? { algoOrderId: raw.algoId } : {}),
    ...(raw.category && OKX_ORDER_CATEGORY[raw.category]
      ? { kind: OKX_ORDER_CATEGORY[raw.category] as ExecKind }
      : {}),
  };
}

/** One row of GET /api/v5/trade/fills (only the fields we use) */
export interface OkxFillRaw {
  instType: string;
  instId: string;
  tradeId: string;
  ordId: string;
  clOrdId: string;
  /** Fill price */
  fillPx: string;
  /** Fill size, in contracts */
  fillSz: string;
  side: string;
  /** T = taker, M = maker */
  execType: string;
  /**
   * Fee; on OKX's basis **negative is a charge** (fee kickbacks are
   * positive)
   */
  fee: string;
  feeCcy: string;
  /**
   * Timestamp at which the system generated this fill record. **Don't sort
   * by it**: the docs say explicitly
   * "此字段与 fillTime（实际撮合成交时间）不同。若需按时间顺序排列成交记录，请使用 fillTime"
   * (this differs from fillTime, the actual match time; use fillTime to sort
   * fills chronologically).
   */
  ts: string;
  /** Actual match time (same as the orders channel's fillTime) */
  fillTime?: string;
  /**
   * Fill type (the full subType table in `trade-rest.md` "获取成交明细" (Get
   * transaction details)). This column is **the exchange saying outright
   * "how this fill happened"**: 3/4 open long/short, 5/6 close long/short,
   * 100–107 forced reduction / liquidation, 112/113 delivery close
   * long/short, 125–128 ADL.
   * The column used to be unmapped, so the panel drew liquidations, ADL,
   * expiry deliveries and the user's own closes as identical rows — when the
   * user asked "how did my position disappear" we had no answer.
   */
  subType?: string;
  /**
   * Realized PnL of this fill, denominated in `feeCcy`; **only closing
   * fills** have a value, opening ones are always "0".
   * Not used in our own ledger calculation (different basis: the exchange
   * uses the position average price, the ledger uses lot cost), only as a
   * display and reconciliation reference; see Fill.realizedPnl.
   */
  fillPnl?: string;
  /**
   * Index price at execution (`trade-rest.md` "获取成交明细" (Get
   * transaction details)). Coin-margined option PnL is converted to USD with
   * it (#774). In the docs' example it can be an empty string; mapping only
   * accepts positive numbers.
   */
  fillIdxPx?: string;
  /** Paging cursor */
  billId: string;
}

/**
 * OKX fill `subType` → unified (kind, open/close) pair.
 *
 * subTypes outside the table (conversion, block trades, rollover, spread…)
 * are all **left empty rather than defaulting to normal**: "unknown" and
 * "normal fill" are two different statements to the user (same as the
 * tri-state handling of registered).
 */
const OKX_FILL_SUB_TYPE: Record<
  string,
  { kind?: ExecKind; effect?: PositionEffect }
> = {
  '1': { kind: 'normal' }, // buy (spot/margin, no open/close semantics)
  '2': { kind: 'normal' }, // sell
  '3': { kind: 'normal', effect: 'open' }, // open long
  '4': { kind: 'normal', effect: 'open' }, // open short
  '5': { kind: 'normal', effect: 'close' }, // close long
  '6': { kind: 'normal', effect: 'close' }, // close short
  '100': { kind: 'liquidation', effect: 'close' }, // force-reduce, close long
  '101': { kind: 'liquidation', effect: 'close' }, // force-reduce, close short
  '102': { kind: 'liquidation' }, // force-reduce, buy
  '103': { kind: 'liquidation' }, // force-reduce, sell
  '104': { kind: 'liquidation', effect: 'close' }, // liquidation, close long
  '105': { kind: 'liquidation', effect: 'close' }, // liquidation, close short
  '106': { kind: 'liquidation' }, // liquidation, buy
  '107': { kind: 'liquidation' }, // liquidation, sell
  '112': { kind: 'delivery', effect: 'close' }, // delivery, close long
  '113': { kind: 'delivery', effect: 'close' }, // delivery, close short
  '125': { kind: 'adl', effect: 'close' }, // ADL, close long
  '126': { kind: 'adl', effect: 'close' }, // ADL, close short
  '127': { kind: 'adl' }, // ADL, buy
  '128': { kind: 'adl' }, // ADL, sell
};

/**
 * OKX order `category` → unified kind (the order category enum in
 * `trade-rest.md`).
 * `twap` / `ddh` / `auto_conversion` are system conversion and hedging
 * orders that match none of our five values; **left empty** rather than
 * forced into normal.
 */
const OKX_ORDER_CATEGORY: Record<string, ExecKind> = {
  normal: 'normal',
  adl: 'adl',
  full_liquidation: 'liquidation',
  partial_liquidation: 'liquidation',
  delivery: 'delivery',
};

/**
 * fills row → unified Fill (exported for unit tests).
 * Same quantity basis as mapPendingOrder: OKX counts in contracts, converted
 * back to base by multiplier.
 * Fees are negated to a unified "**charge is positive**" — OKX uses negative
 * numbers for charges, and passing them straight through would turn
 * "fee -0.5" into income on the attribution basis.
 *
 * clientOrderId must have the Broker prefix stripped, same as
 * mapPendingOrder / mapOkxAlgoOrder: the clOrdId on the wire is
 * `<prefix><business ID>`, while local orders.client_order_id stores the
 * pure business ID. Passing the prefix through would mean the clientOrderId
 * fallback for matching fills to local orders (the only matching path for
 * orders with an ack_unknown place timeout and no exchangeOrderId on the
 * row yet; see perp-activity.matchFillsToOrders) never matches in Broker
 * mode, and those fills get silently dropped as orders placed elsewhere,
 * leaving history permanently missing.
 */
export function mapOkxFill(
  raw: OkxFillRaw,
  multiplier: string,
  brokerCode?: string,
): Fill | null {
  const marketType = POSITION_MARKET_TYPES[raw.instType];
  if (!marketType) return null;
  const fee = Number(raw.fee);
  const clientOrderId = stripBrokerPrefix(raw.clOrdId ?? '', brokerCode);
  const sub = raw.subType ? OKX_FILL_SUB_TYPE[raw.subType] : undefined;
  return {
    ref: okxInstIdToRef(raw.instId, marketType),
    fillId: raw.tradeId,
    orderId: raw.ordId,
    ...(clientOrderId ? { clientOrderId } : {}),
    side: raw.side === 'sell' ? 'sell' : 'buy',
    price: raw.fillPx,
    quantity: mulDecimal(raw.fillSz, multiplier),
    fee: Number.isFinite(fee) ? formatDecimal(-fee) : '0',
    feeCurrency: raw.feeCcy || '',
    liquidity: raw.execType === 'M' ? 'maker' : 'taker',
    ...(sub?.kind ? { kind: sub.kind } : {}),
    ...(sub?.effect ? { effect: sub.effect } : {}),
    // OKX returns "0" for opening fills; only passed through when non-zero —
    // printing an opening fill's 0 on the panel as "realized PnL 0" says
    // something different from "this fill has no realized PnL"
    ...(Number(raw.fillPnl) !== 0 && Number.isFinite(Number(raw.fillPnl))
      ? { realizedPnl: raw.fillPnl as string, realizedPnlCurrency: raw.feeCcy }
      : {}),
    ...(Number(raw.fillIdxPx) > 0
      ? { indexPrice: raw.fillIdxPx as string }
      : {}),
    // Match time first (audit 2026-09-09 L-O2): `ts` is the record creation
    // time, which the docs single out as unsuitable for sorting, and the lot
    // ledger orders multiple fills within the same millisecond by exactly
    // this time
    ts: Number(raw.fillTime) || Number(raw.ts) || 0,
  };
}

/**
 * One row of GET /api/v5/account/bills (only fields used for option
 * delivery / exercise entries).
 *
 * ⚠️ Field names follow the official docs (docs-v5 "Get bills details (last
 * 7 days)") and haven't been smoke-tested against a real key (same handling
 * as Bitget's available margin back then: docs and real responses may
 * differ; after wiring up a live/demo key this must be verified once before
 * removing this note). Doc facts already checked:
 * - subType `170: Exercised` (exercised at expiry, buyer) /
 *   `171: Counterparty exercised` (assigned, seller) / `172: Expired OTM`
 *   (expired worthless);
 * - `sz` "For FUTURES/SWAP/OPTION, it is fill quantity or position
 *   quantity, the unit is contract. The value is always positive." —
 *   contract count is always positive;
 * - `px` "Exercise price for 170/171/172" — the docs call it "exercise
 *   price", which **may be the strike rather than the settlement price**;
 *   verify in the smoke test; if it really is the strike, it should be set
 *   empty (the strike is already in the symbol);
 * - `pnl` Profit and loss (signed), `ccy` Account balance currency,
 *   `ts` milliseconds, `billId` the paging cursor, i.e. the entry number.
 */
export interface OkxBillRaw {
  instType: string;
  instId: string;
  billId: string;
  type: string;
  subType: string;
  /** Quantity: OPTION in contracts, always positive */
  sz: string;
  /**
   * Price under subType 170/171/172; may be empty. The docs say "exercise
   * price", but checked against production data it is **the USD index price
   * at delivery**, not the strike (2026-09-30 read-only query:
   * `ETH-30SEP26-2750-C` returned 2673.478, `BTC-17SEP26-74500-P` returned
   * 76421.512 — neither equals the strike; both are on the order of that
   * day's delivery index). #774 uses it to convert coin-margined delivery
   * PnL.
   */
  px: string;
  /** Settlement PnL (signed, raw booked value) */
  pnl: string;
  /**
   * Account balance change caused by this event, in `ccy`, signed.
   * **Measured always "0" on funding fee rows**; don't use it as the funding
   * amount (see mapOkxFundingBill).
   */
  balChg?: string;
  /** Currency of pnl / balance change */
  ccy: string;
  ts: string;
}

/**
 * subType of the option delivery / exercise category → position side at
 * settlement.
 * 170 exercised = buyer (long) exercised at expiry; 171 counterparty
 * exercised = seller (short) assigned by the counterparty; 172 expired OTM =
 * out of the money, zeroed; both long and short get this row, so the side
 * can't be determined and is left empty.
 */
const OKX_OPTION_SETTLEMENT_SIDES: Record<
  string,
  'long' | 'short' | undefined
> = {
  '170': 'long',
  '171': 'short',
  '172': undefined,
};

export function isOkxOptionSettlementSubType(subType: string): boolean {
  return subType in OKX_OPTION_SETTLEMENT_SIDES;
}

/**
 * Delivery / exercise bill row → unified OptionSettlementRecord (pure
 * function, exported for unit tests).
 * Same quantity basis as mapOkxFill: OKX counts in contracts, converted back
 * to base by multiplier; when multiplier is missing (expired contracts are
 * mostly delisted from the contract table) quantity is left empty — never a
 * fake quantity from a fallback of 1; pnl is the reason this entry exists,
 * so the whole row isn't dropped just because conversion is impossible.
 * Rows with missing / non-numeric pnl return null (pnl is non-nullable in
 * the table), skipped by the caller after a warn.
 */
/**
 * Funding fee bill subTypes: **173 = paid, 174 = received** (OKX bill
 * category 8 "资金费用" (funding fee)).
 * Both are needed: collecting only 173 would count short positions that
 * receive funding as zero cost.
 */
const OKX_FUNDING_SUB_TYPES = new Set(['173', '174']);

export function isOkxFundingSubType(subType: string): boolean {
  return OKX_FUNDING_SUB_TYPES.has(subType);
}

/**
 * Bill row → funding fee entry.
 *
 * Under the funding category `balChg`/`pnl` are **signed raw booked values**
 * (negative = paid). Passed through as is, no absolute value — longs paying
 * and shorts receiving is the entire information content of this data.
 * When key fields are missing (empty billId / empty ts / unparsable instId)
 * returns null, and the caller logs a warn and skips: making one up would
 * pollute the cost basis.
 */
export function mapOkxFundingBill(raw: OkxBillRaw): FundingPayment | null {
  if (!isOkxFundingSubType(raw.subType)) return null;
  const ts = Number(raw.ts);
  // Number('') is 0: empty strings must be rejected explicitly; isFinite alone
  // isn't enough
  if (!raw.billId || !raw.ts || !Number.isFinite(ts) || ts <= 0) return null;
  if (!raw.instId) return null;
  /**
   * The amount is taken from `pnl`.
   *
   * ## Don't change it to `balChg` (measured 2026-09-09; audit M-O1's
   * conclusion was **backwards**)
   * Based on the docs, the audit once proposed "`balChg` is the signed raw
   * booked value valid for both directions; `pnl` is only backed by the note
   * for subType=173" — sounds reasonable, but real payloads say otherwise:
   * of 100 bill rows on smoke-okx-master, 81 had non-zero `balChg`, while
   * **all 19 funding rows (subType=173) had `balChg` of
   * `"0.0000000000000000"`**, with the amount only on `pnl` (e.g.
   * `pnl="-0.010452" balChg="0.0000000000000000"`).
   * Switching to balChg would record the whole funding ledger as 0 — a
   * textbook case of "following the docs made it worse"; before changing
   * this line, run `scripts/probe-docking-readonly-2026-09-09.ts` first.
   *
   * The accounts at hand were always long and paying across settlements;
   * **there is no sample of subType=174 (funding received)**: whether `pnl`
   * can be empty on that side is still unproven. If a 174 with empty `pnl`
   * does show up, it's judged null and skipped (better one row fewer than a
   * made-up one), never written as a fake 0.
   */
  const amount = raw.pnl;
  if (!amount || !Number.isFinite(Number(amount))) return null;
  return {
    ref: okxInstIdToRef(raw.instId, 'perp'),
    recordId: raw.billId,
    amount,
    currency: raw.ccy,
    ts,
  };
}

/** `GET /api/v5/account/positions-history` row (fields used; all strings) */
export interface OkxPositionHistoryRaw {
  instType: string;
  instId: string;
  posId: string;
  /**
   * Last close type: 1 partial, 2 full, 3 liquidation, 4 forced reduction
   * (强减), 5 ADL still open, 6 ADL fully closed
   */
  type: string;
  mgnMode: string;
  /** `net` in one-way mode; `direction` then carries the side */
  posSide: string;
  direction: string;
  cTime: string;
  uTime: string;
  openAvgPx: string;
  closeAvgPx: string;
  /** Contracts */
  openMaxPos: string;
  /** Contracts */
  closeTotalPos: string;
  pnl: string;
  fee: string;
  fundingFee: string;
  liqPenalty: string;
  realizedPnl: string;
  ccy: string;
}

/**
 * Close types meaning the lifecycle is over: 2 full close, 3 liquidation,
 * 6 ADL fully closed. `1` (partial) and `5` (ADL, still open) are a
 * still-open position that already has a record — OKX creates it on the
 * first partial close and rewrites it to `2` on the last (measured
 * 2026-10-28), so they are kept but marked open.
 *
 * `4` is 强减 — a forced **reduction** (okx-api skill,
 * references/trading-account-balance-positions.md, the `type` row of
 * positions-history), not a full close, so it counts as open too. A
 * position that a forced reduction happened to take to zero then never
 * reads as closed here; the review falls back to bills / unknown for it,
 * which beats pairing a still-open lifecycle.
 */
const OKX_POSITION_CLOSED_TYPES = new Set(['2', '3', '6']);

/**
 * positions-history row → PositionHistoryRecord (pure, exported for unit
 * tests).
 *
 * `multiplier` undefined (contract delisted, or an inverse perp whose ctVal
 * is USD face value) leaves the quantities out rather than dropping the
 * record: funding — the reason the record exists — doesn't depend on them.
 * Returns null when the key, side or times are unusable; inventing them
 * would mis-pair funding with the wrong local position.
 */
export function mapOkxPositionHistory(
  raw: OkxPositionHistoryRaw,
  multiplier: string | undefined,
): PositionHistoryRecord | null {
  if (raw.instType !== 'SWAP' || !raw.instId || !raw.posId) return null;
  const openedAt = Number(raw.cTime);
  const updatedAt = Number(raw.uTime);
  // Number('') is 0; reject empties explicitly
  if (!raw.cTime || !Number.isFinite(openedAt) || openedAt <= 0) return null;
  if (!raw.uTime || !Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  // One-way mode reports posSide=net; the side is in `direction`
  const side =
    raw.posSide === 'long' || raw.posSide === 'short'
      ? raw.posSide
      : raw.direction;
  if (side !== 'long' && side !== 'short') return null;
  if (raw.mgnMode !== 'cross' && raw.mgnMode !== 'isolated') return null;
  const openMax = numOrUndef(raw.openMaxPos);
  const closedTotal = numOrUndef(raw.closeTotalPos);
  const openAvgPrice = numOrUndef(raw.openAvgPx);
  const closeAvgPrice = numOrUndef(raw.closeAvgPx);
  const liquidationPenalty = numOrUndef(raw.liqPenalty);
  const netPnl = numOrUndef(raw.realizedPnl);
  return {
    ref: okxInstIdToRef(raw.instId, 'perp'),
    // posId alone collides: OKX reuses it across lifecycles
    recordKey: `${raw.posId}:${raw.cTime}`,
    side,
    marginMode: raw.mgnMode,
    closed: OKX_POSITION_CLOSED_TYPES.has(raw.type),
    openedAt,
    updatedAt,
    ...(multiplier && openMax
      ? { openQuantity: mulDecimal(openMax, multiplier) }
      : {}),
    ...(multiplier && closedTotal
      ? { closedQuantity: mulDecimal(closedTotal, multiplier) }
      : {}),
    ...(openAvgPrice ? { openAvgPrice } : {}),
    ...(closeAvgPrice ? { closeAvgPrice } : {}),
    pnl: numOrZero(raw.pnl),
    fee: numOrZero(raw.fee),
    funding: numOrZero(raw.fundingFee),
    ...(liquidationPenalty ? { liquidationPenalty } : {}),
    ...(netPnl ? { netPnl } : {}),
    currency: raw.ccy,
  };
}

/**
 * Trading account "principal movement" bills (#230): requested by type,
 * narrowed by subType.
 *
 * The enum comes from a measured `GET /api/v5/account/subtypes` response
 * (2026-10-06, demo 028abcd5), not from memory:
 * - type 1 Transfer: 11/12 transfers between accounts (funding ↔ trading,
 *   master/sub), 283–287 copy-trading transfers in/out, 288/292 issuance
 *   and reclaim of trading bonus;
 * - type 12 Strategy transfer: 200–203 transfers to / back from strategy
 *   bots.
 *
 * **Deliberately excluded** (they are earnings or internal conversions,
 * part of today's PnL itself): type 1's 381/392/429 (Earn interest, staking
 * rewards, Earn rewards), 257 (vouchers), 420 (loan reduction); type 11
 * system conversion (118/119, currency swap within the same account); type
 * 12's profit sharing (267–269).
 * "Wealth products outside the trading account" like structured products
 * (type 26) and simple options (type 35) aren't collected this round: the
 * amount moved in would read as that day's loss — noted here so the next
 * person doesn't think it was overlooked.
 */
const OKX_TRANSFER_BILL_TYPES = ['1', '12'] as const;
const OKX_TRANSFER_SUB_TYPES = new Set([
  '11',
  '12',
  '283',
  '284',
  '285',
  '286',
  '287',
  '288',
  '292',
  '200',
  '201',
  '202',
  '203',
]);

/**
 * Bill row → transfer. The amount is **`balChg`** (signed trading account
 * balance change).
 *
 * The exact opposite of `mapOkxFundingBill`; don't "unify" them into one
 * field: funding rows carry the amount only on `pnl` (balChg always 0, see
 * above), while transfer rows were measured (2026-10-06 demo, subType=11)
 * as `balChg="5000"`, `pnl=""`. Missing fields or a zero amount return null.
 */
export function mapOkxTransferBill(raw: OkxBillRaw): AccountTransfer | null {
  if (!OKX_TRANSFER_SUB_TYPES.has(raw.subType)) return null;
  const ts = Number(raw.ts);
  // Number('') is 0: empty strings must be rejected explicitly; isFinite alone
  // isn't enough
  if (!raw.billId || !raw.ts || !Number.isFinite(ts) || ts <= 0) return null;
  const amount = raw.balChg;
  if (!amount || !raw.ccy) return null;
  const n = Number(amount);
  if (!Number.isFinite(n) || n === 0) return null;
  return { recordId: raw.billId, amount, currency: raw.ccy, ts };
}

export function mapOkxSettlementBill(
  raw: OkxBillRaw,
  multiplier?: string,
): OptionSettlementRecord | null {
  if (raw.instType !== 'OPTION') return null;
  if (!isOkxOptionSettlementSubType(raw.subType)) return null;
  // Number('') is 0: empty strings must be rejected explicitly; isFinite alone
  // isn't enough
  const ts = Number(raw.ts);
  if (!raw.billId || !raw.ts || !Number.isFinite(ts) || ts <= 0) return null;
  if (!raw.pnl || !Number.isFinite(Number(raw.pnl))) return null;
  let symbol: string;
  try {
    symbol = okxOptionInstIdToSymbol(raw.instId);
  } catch {
    // Malformed instId: skip this row; don't let one dirty row sink the batch
    return null;
  }
  const side = OKX_OPTION_SETTLEMENT_SIDES[raw.subType];
  const px = Number(raw.px);
  return {
    symbol,
    ...(side ? { side } : {}),
    ...(multiplier ? { quantity: mulDecimal(raw.sz, multiplier) } : {}),
    ...(Number.isFinite(px) && px > 0 ? { settlementPrice: raw.px } : {}),
    // px is the USD index price at delivery (see the evidence on
    // OkxBillRaw.px); coin-margined option delivery PnL is converted to USD
    // with it (#774)
    ...(Number.isFinite(px) && px > 0 ? { indexPrice: raw.px } : {}),
    pnl: raw.pnl,
    pnlCurrency: raw.ccy || '',
    exchangeRecordId: raw.billId,
    ts,
    raw,
  };
}

/**
 * Contract metadata needed for order / position conversion (raw basis, all
 * in contracts).
 * multiplier = ctVal × ctMult (1 contract = multiplier base): OKX has
 * changed the meaning of the two option fields over time; only the product
 * is stable, and any use of ctVal alone is a hazard.
 */
export interface OkxInstMeta {
  multiplier: string; // 1 contract = this much base
  lotSz: string; // quantity step (contracts)
  minSz: string; // minimum order size (contracts)
  /**
   * Price step. **On options this value can't be used directly for
   * rounding**: instruments gives the **smallest** band of the family's tick
   * bands (stated explicitly in the official docs' `tickSz` row); the real
   * step varies by price band — see tickBands / priceTickSz.
   */
  tickSz: string;
  /**
   * Option price tick bands (`GET /api/v5/public/instrument-tick-bands`,
   * fetched per instFamily), sorted by minPx ascending. Options only; absent
   * when unavailable (priceTickSz falls back to tickSz).
   */
  tickBands?: OkxTickBand[];
  /**
   * Inverse (coin-margined) SWAP: ctVal is in **USD face value**, not base.
   * The "1 contract = multiplier base" meaning doesn't hold for these
   * contracts, so every path converting quantity by multiplier must reject
   * them first (see instrumentMeta).
   */
  inverse?: boolean;
}

/** One price tick band: the minimum price increment within [minPx, maxPx) */
export interface OkxTickBand {
  minPx: string;
  maxPx: string;
  tickSz: string;
}

/**
 * Multiplier for delisted contracts: borrowed from any live contract in the
 * same instFamily (first two segments of instId, e.g. BTC-USD). OKX options
 * / futures in one family share ctVal × ctMult (BTC-USD options are always
 * 0.01 BTC), and expired contracts in order history are converted back to
 * base quantity with it. None left in the family → undefined.
 * Exported for unit tests.
 */
export function familyMultiplier(
  metas: ReadonlyMap<string, OkxInstMeta>,
  instId: string,
): string | undefined {
  const prefix = `${instId.split('-').slice(0, 2).join('-')}-`;
  for (const [id, meta] of metas) {
    if (id.startsWith(prefix)) return meta.multiplier;
  }
  return undefined;
}

/**
 * Which tickSz band applies to this price.
 *
 * The option minimum price increment is **banded by price range** (BTC-USD
 * measured: 0.1 for the low premium band, 1 for the high band), while the
 * `tickSz` of `GET /api/v5/public/instruments` is only the smallest of
 * those bands. Rounding a high-priced contract with it produces a finer
 * price than the exchange allows and gets a 51006 back (order price outside
 * the limit / not on the step) — place, amend, trigger price and attached
 * TP/SL all go down this path.
 *
 * At a boundary take the **coarser** band: a `px` exactly on the border of
 * two bands (e.g. 100) counts in the upper one. The opposite (finer band)
 * would produce an outright illegal price, whereas coarser only loses a bit
 * of price precision.
 * Exported for unit tests.
 */
export function priceTickSz(meta: OkxInstMeta, price: string): string {
  // OKX's raw form is a `[minPx, maxPx)` range table; first normalize it to
  // the unified model's abovePrice table (tickBandsToSteps, whose
  // equivalence preconditions are guarded by assertions there), then use the
  // same banding logic as the other three call sites.
  // For a range table the two representations agree: bands sorted by minPx
  // ascending, tickSz monotonically coarser, and each upper bound exactly
  // the next band's lower bound, so "the matched range" is "the coarsest
  // band with abovePrice ≤ px"; the coarse-band rule beyond the top band's
  // upper bound is preserved too (no falling back to the smallest band).
  const steps = tickBandsToSteps(meta.tickBands, meta.tickSz);
  const i = optionTickStepIndex(steps, Number(price), Number(meta.tickSz));
  return i < 0 ? meta.tickSz : (steps?.[i]?.tickSize ?? meta.tickSz);
}

/**
 * Contract metadata cache: instruments are public data (user-independent),
 * while private clients are created per request and thrown away, so caching
 * on the instance amounts to no cache — hence module-level, bucketed by
 * environment (live and demo contract tables differ).
 */
const instMetaCache = new Map<
  string,
  { exp: number; values: Map<string, OkxInstMeta> }
>();
const INST_META_TTL_MS = 5 * 60_000;
/**
 * Cache lifetime of a family's contract table when the option price tick
 * bands were **not fetched** (Issue #560 L3).
 *
 * Bands are fetched in the same batch as the contract table and stored in
 * the same entry (see optionTickBands). The band request is fail-open: the
 * pre-read deadline before placing (core/pre-write.ts) often lets the
 * contract table return first and cuts off the bands, so the cache gets
 * metadata **missing the bands**. With a 5-minute cache, every option order
 * in those 5 minutes rounds its price at the smallest band, those in the
 * high-price range get rejected by the exchange with 51006 — while the next
 * pre-read would quite likely have succeeded.
 *
 * Not "no cache at all": the tick-bands endpoint is rate-limited at 5 / 2s
 * (per IP, public-data-rest.md "获取期权价格梯度" (Get option tick bands));
 * if it's rate-limited (429) or keeps hanging, not caching means one more
 * request per order, pinning ourselves to the limit. A short lifetime gets
 * a quick refetch next round.
 */
const INST_META_DEGRADED_TTL_MS = 15_000;

/**
 * Account mode (acctLv) cache: option orders must resolve tdMode by account
 * mode first (see resolveOkxOptionTdMode), and hitting account/config for
 * every order is too heavy. Client instances are thrown away per request, so
 * like instMetaCache it's module-level, bucketed by key + environment.
 * Account mode rarely changes; a short TTL covers the "user just switched
 * modes" window.
 */
const acctLvCache = new Map<
  string,
  { exp: number; lv: string; perm: string; opAuth?: string }
>();
const ACCT_LV_TTL_MS = 5 * 60_000;

/**
 * Position mode (posMode) cache. Perp orders must know whether the account
 * is in net or hedge mode: in hedge mode omitting posSide is rejected
 * (51000), and in net mode including it is rejected too — both directions
 * fail, with nothing but a "parameter error" message, leaving the user no
 * clue. Same caching strategy as acctLv.
 */
const posModeCache = new Map<string, { exp: number; mode: string }>();

/**
 * Result cache for the account mode switch precheck
 * (GET /account/set-account-switch-precheck). The panel polls eligibility
 * per account; without caching that's one exchange call every 30s for every
 * user in the "wrong mode", while this conclusion changes at the rate of
 * "user went to OKX and changed a setting" — minute-level is enough.
 */
const switchPrecheckCache = new Map<
  string,
  SwitchPrecheckOutcome & { exp: number }
>();
const SWITCH_PRECHECK_TTL_MS = 60_000;

/**
 * Tests only. The caches above are module-level and `bun test` runs every
 * file in one process, so a fixture contract table cached by one test file
 * is still served to the next file for up to five minutes. In CI on
 * 2026-11-07 (release PR #1410), position-history.test.ts cached a SWAP table
 * with only ETH-USDT-SWAP. rest-private.test.ts ran after it and its
 * BTC-USDT-SWAP orders failed as INSTRUMENT_NOT_FOUND (24 failures). The
 * failure only showed under some file orders (`bun test --seed=3` reproduces
 * it). Each test file that seeds or reads these caches clears them at its
 * edges instead of relying on file order.
 */
export function resetOkxModuleCachesForTest(): void {
  instMetaCache.clear();
  acctLvCache.clear();
  posModeCache.clear();
  switchPrecheckCache.clear();
}

/**
 * Account mode (acctLv) → readable label, named as in OKX's Chinese UI
 */
const OKX_ACCOUNT_MODE_LABELS: Record<string, string> = {
  '1': '现货模式',
  '2': '合约模式',
  '3': '跨币种保证金模式',
  '4': '组合保证金模式',
};

/** The lowest tier that can trade perps: futures mode */
const OKX_PERP_MIN_ACCT_LV = '2';
/**
 * Portfolio margin mode. In this tier, **cross** leverage for futures/perps
 * is managed by the exchange (not adjustable, not queryable)
 */
const OKX_PORTFOLIO_MARGIN_ACCT_LV = '4';

/**
 * Account modes where reduce-only applies: futures mode (2) and
 * multi-currency margin mode (3).
 * Portfolio margin mode (4) is not among them — "can trade perps" doesn't
 * imply "can reduce-only"; these are two separate gates.
 */
const OKX_REDUCE_ONLY_ACCT_LVS = new Set(['2', '3']);

/**
 * Whether perps can place reduce-only orders (see
 * `PerpLeverageSetting.reduceOnlySupported`), derived from one
 * account/config.
 *
 * Two conditions, both required, and **if either can't be read the whole
 * thing returns undefined** (no guessing):
 *
 * ① Buy/sell mode (`net_mode`). In long/short mode the OKX docs state that
 *    "所有的平仓单都有只减仓逻辑，**不受该字段传值的影响**" (all close
 *    orders have reduce-only logic, **unaffected by this field's value**) —
 *    there it neither errors nor takes effect; a switch that does nothing
 *    when pressed;
 * ② Account mode is futures mode (2) or multi-currency margin mode (3). The
 *    docs' "仅适用于合约模式和跨币种保证金模式" (only applies to futures mode
 *    and multi-currency margin mode) excludes portfolio margin mode (4);
 *    spot mode (1) can't trade perps in the first place (see
 *    getTradingEligibility) and also falls outside this.
 */
export function reduceOnlySupportedFrom(
  cfg: Pick<OkxAccountConfig, 'posMode' | 'acctLv'> | undefined,
): boolean | undefined {
  const posMode = cfg?.posMode;
  const acctLv = cfg?.acctLv;
  if (!posMode || !acctLv) return undefined;
  return posMode === 'net_mode' && OKX_REDUCE_ONLY_ACCT_LVS.has(acctLv);
}

/**
 * Whether reduce-only plan orders can be placed (#718), based only on
 * position mode: net mode → false, hedge → true, unreadable → undefined (no
 * guessing). Rationale and measurements in `planReduceOnlySupported`.
 */
export function planReduceOnlySupportedFrom(
  posMode: string | undefined,
): boolean | undefined {
  if (!posMode) return undefined;
  return posMode !== 'net_mode';
}

export type OkxCredentials = Extract<
  ExchangeCredentials,
  { passphrase: string }
>;

/**
 * OKX v5 auth headers: OK-ACCESS-SIGN =
 * Base64(HMAC-SHA256(timestamp + method + path(+query) + body)).
 * Demo Trading keys use the same domain as live, distinguished by
 * x-simulated-trading: 1.
 * Exported for unit tests (ts injectable).
 */
export function okxAuthHeaders(
  credentials: OkxCredentials,
  method: string,
  pathWithQuery: string,
  body = '',
  ts = new Date().toISOString(),
): Record<string, string> {
  const sign = createHmac('sha256', credentials.apiSecret)
    .update(ts + method + pathWithQuery + body)
    .digest('base64');
  return {
    'OK-ACCESS-KEY': credentials.apiKey,
    'OK-ACCESS-SIGN': sign,
    'OK-ACCESS-TIMESTAMP': ts,
    'OK-ACCESS-PASSPHRASE': credentials.passphrase,
    'Content-Type': 'application/json',
    ...(credentials.simulated ? { 'x-simulated-trading': '1' } : {}),
  };
}

/**
 * OKX private client (REST). Currently implements credential validation
 * (binding flow P0); remaining trading/account capabilities and private WS
 * come in later milestones.
 * Plaintext secrets live only in memory, never written to disk or logged.
 */
export class OkxPrivateTradingClient implements PrivateTradingClient {
  readonly exchange = 'okx' as const;
  private readonly baseUrl: string;
  private readonly logger?: Logger;
  private readonly brokerCode?: string;
  /** Audit L25: the caller's cancellation signal, passed to every fetch */
  private readonly signal?: AbortSignal;
  /**
   * Shared deadline override for pre-write reads (tests only; see
   * core/pre-write.ts)
   */
  private readonly preWriteReadTimeoutMs?: number;

  /**
   * Key for the per-key module-level caches, instead of the plaintext apiKey
   * (#682)
   */
  private readonly credentialCacheId: string;

  constructor(
    private readonly credentials: OkxCredentials,
    config?: AdapterConfig,
  ) {
    // Credential fields non-enumerable + cache key without the plaintext
    // apiKey (#682; see core/credential-hygiene)
    hideSecretFields(this, 'credentials');
    this.credentialCacheId = credentialCacheId(credentials.apiKey);
    this.baseUrl = config?.endpoints?.rest ?? DEFAULT_REST;
    this.logger = config?.logger;
    this.brokerCode = config?.broker?.code || undefined;
    // `tag` must be "字母（区分大小写）与数字的组合，长度 1-16 位" (a
    // combination of case-sensitive letters and digits, 1-16 chars)
    // (trade-rest.md place order request table). The Broker code goes into
    // tag as is; too long / containing symbols would get **every single
    // order** rejected, with only a parameter error as the reason. A config
    // error should blow up at construction, not wait until placing (audit
    // 2026-09-09 L-O8)
    if (this.brokerCode && !OKX_BROKER_CODE_RE.test(this.brokerCode)) {
      throw new Error(
        `okx broker code must be 1-16 alphanumeric chars: ${this.brokerCode}`,
      );
    }
    this.signal = config?.signal;
    this.preWriteReadTimeoutMs = config?.preWriteReadTimeoutMs;
  }

  /**
   * Pre-read deadline for one write (#555): created at the write method's
   * entry and passed to every read before the POST
   */
  private preWrite(): PreWriteReads {
    return preWriteReads(this.preWriteReadTimeoutMs);
  }

  /**
   * Addressing for cancel / amend / query: ordId first; with only a
   * clientOrderId, by clOrdId with the Broker prefix restored (the exchange
   * registered the prefixed version).
   *
   * **When the prefixed request finds no such order, retry once with the
   * unprefixed business id** (#892). The exchange registered the prefix as of
   * "the moment of placement": before #892 the OKX code defaulted to empty,
   * so orders sent from environments without a code were registered as bare
   * `hk…`; once the code became injected by default, rows still in flight at
   * deploy time with no local order id (ack_unknown, the ack round-trip
   * window) would miss when looked up by "code + id", and a miss upstream is
   * OrderGoneError — the sync path would then settle an actually filled order
   * as canceled, and engine's cancel-by-clientOrderId would judge a still
   * live order as "never accepted", leaving that order on the exchange
   * unmanaged from then on.
   *
   * Only "no such order" codes ({@link isOkxClOrdIdMiss}) fall back;
   * answers like already canceled / already completed / contract expired,
   * which show the prefixed version **was found**, are thrown as is. If the
   * fallback also misses, the first request's error is thrown (the prefixed
   * version is the current basis; keep it in logs); if the fallback hits a
   * different error (network, rate limit), that one is thrown — at that
   * point "does this order exist" went unanswered and can't be folded into
   * gone.
   *
   * Cost: in environments with a code, a genuine miss addressed by
   * clientOrderId costs one extra request. Only rows without a local order
   * id take this path, so volume is tiny; once pre-deploy orders have all
   * passed OKX's 7-day retention window, the fallback can be removed.
   */
  private async withOrderAddress<T>(
    id: { orderId?: string; clientOrderId?: string },
    run: (addr: { ordId: string } | { clOrdId: string }) => Promise<T>,
  ): Promise<T> {
    if (id.orderId) return run({ ordId: id.orderId });
    const bare = id.clientOrderId ?? '';
    try {
      return await run({ clOrdId: `${this.brokerCode ?? ''}${bare}` });
    } catch (err) {
      if (!this.brokerCode || !isOkxClOrdIdMiss(err)) throw err;
      try {
        return await run({ clOrdId: bare });
      } catch (retryErr) {
        throw isOkxClOrdIdMiss(retryErr) ? err : retryErr;
      }
    }
  }

  /**
   * Signed GET. `pre` is only passed by a write's pre-reads (#555): with it,
   * this read is bound by that write's shared deadline and throws
   * PreWriteTimeoutError when cut off (waiting for headers and reading the
   * body both count). Without it, the original behavior — pure read paths'
   * time limits are still set by the caller via signal.
   */
  private async get<T>(
    path: string,
    params?: Record<string, string>,
    pre?: PreWriteReads,
  ): Promise<T[]> {
    const qs = params ? `?${new URLSearchParams(params)}` : '';
    const pathWithQuery = `${path}${qs}`;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${pathWithQuery}`, {
        headers: okxAuthHeaders(this.credentials, 'GET', pathWithQuery),
        signal: preWriteReadSignal(this.signal, pre), // audit L25 / #555
        /**
         * Requests with signed headers never follow redirects (#677). Under
         * the default `follow`, Bun (measured on 1.4.2) strips only
         * `Authorization` when following a **cross-origin** 3xx, sending the
         * custom headers `OK-ACCESS-KEY` / `OK-ACCESS-PASSPHRASE` /
         * `OK-ACCESS-SIGN` to the new host as is — one cross-origin redirect
         * from the exchange or its CDN and the other end gets the apiKey +
         * passphrase in plaintext and a replayable signature; a POST would
         * also be turned into a GET by a 302 and sent again. The exchange's
         * private API has no legitimate redirects; `'error'` makes fetch throw
         * outright (TypeError `UnexpectedRedirect`), going through the
         * existing NetworkError normalization below: for reads it's "didn't
         * get it this time", for writes the outcome is unknown and left to
         * query-back (accepted ≠ filled). Every signed fetch in this package
         * does the same (pinned by a source-text test).
         */
        redirect: 'error',
      });
    } catch (cause) {
      if (pre?.signal.aborted) {
        throw preWriteTimeoutError('okx', pre, path, cause);
      }
      throw okxRequestError(path, cause);
    }
    if (res.status === 429)
      throw new RateLimitError('okx', `okx rate limited: ${path}`);

    // On failure OKX mostly returns HTTP 401/400, with the body still a
    // standard envelope (code/msg).
    // Body cut off mid-read by the pre-read deadline: that's a timeout, not
    // "empty envelope"
    const body = (await res.json().catch((cause: unknown) => {
      if (pre?.signal.aborted) {
        throw preWriteTimeoutError('okx', pre, path, cause);
      }
      return null;
    })) as OkxEnvelope<T> | null;
    const failure = okxResponseError(res.status, body, path);
    if (failure) throw failure;
    return (body as OkxEnvelope<T>).data; // no failure ⇒ body is non-null
  }

  /**
   * Paged GET (for resting / plan order lists). These OKX endpoints return
   * at most 100 rows per page, silently truncating the rest without error —
   * without paging, the 101st resting order doesn't exist for the
   * reconciliation loop.
   * Cursor semantics: `after=<last row ID of the previous page>` returns
   * **older** records, until a short page ends it.
   * A hard page cap guards against infinite loops from a bad cursor.
   *
   * When the cap is hit (or the cursor breaks) the list **may be
   * incomplete**; how to finish is specified by the caller per the read
   * path's failure semantics (`truncated`):
   * - `'warn'`: warn and return the partial list as usual. Suits
   *   **incremental** history reads like fills/bills — a missing tail just
   *   means a few fewer rows this round; the next round picks them up via
   *   since;
   * - `'throw'`: throw ExchangeUnavailableError
   *   (raw.code=`<what>_truncated`). Suits **full snapshot** reads like
   *   resting orders / plan orders / position protection legs — downstream
   *   rebuilds the snapshot wholesale via delete+insert, judges gone by "not
   *   in the list", and splits OCO groups by "not readable"; there a partial
   *   list looks exactly like "that's all", missed orders vanish from the
   *   panel and protection legs show as "unprotected". Throwing lets the
   *   upper layer settle on "unknown / keep the previous round".
   *   (This convention only applies to endpoints that **really paginate**:
   *   Bitget's strategy order endpoint was measured not to paginate, and it
   *   no longer has a corresponding truncated code.)
   */
  private async getPaged<T>(
    path: string,
    params: Record<string, string> | undefined,
    cursor: (row: T) => string,
    truncated: OkxPagedTruncation,
    /**
     * Time-window cutoff (optional): stop on a page **older than `since`**.
     *
     * For read paths that "should filter with `begin` but can't" — see
     * getOrderHistory: those two endpoints switch to **ascending** order once
     * `begin` is passed, while the cursor here is `after` (older); combined,
     * the newest few orders could never be reached.
     */
    stopBefore?: { since: number; ts: (row: T) => number },
    /** Page cap; defaults to OKX_LIST_MAX_PAGES */
    maxPages = OKX_LIST_MAX_PAGES,
    /** Checked before each page: the caller gave up, stop spending requests */
    signal?: AbortSignal,
  ): Promise<T[]> {
    const all: T[] = [];
    let after: string | undefined;
    let reason = 'page cap reached';
    for (let page = 0; page < maxPages; page++) {
      signal?.throwIfAborted();
      const rows = await this.get<T>(path, {
        ...(params ?? {}),
        limit: String(OKX_LIST_PAGE_LIMIT),
        ...(after ? { after } : {}),
      });
      all.push(...rows);
      if (rows.length < OKX_LIST_PAGE_LIMIT) return all;
      // The last row of this page (descending ⇒ the oldest row) is already
      // before the window start: further pages are only older
      const oldest = rows[rows.length - 1];
      if (stopBefore && oldest && stopBefore.ts(oldest) < stopBefore.since) {
        return all;
      }
      const next = cursor(rows[rows.length - 1] as T);
      if (!next) {
        // Malformed cursor field: better one page fewer than spinning in
        // place with an empty after. A full page that can't advance is
        // likewise "list may be incomplete"; leaving via a different path
        // doesn't make it a complete read
        reason = 'cursor missing on a full page';
        break;
      }
      after = next;
    }
    if (truncated.mode === 'throw') {
      throw new ExchangeUnavailableError(
        'okx',
        `okx ${truncated.what} truncated at ${maxPages} pages (${reason}): ${path}`,
        { code: `${truncated.what}_truncated` },
      );
    }
    this.logger?.warn(`okx paged list may be incomplete: ${reason}`, {
      path,
      pages: maxPages,
      rows: all.length,
    });
    return all;
  }

  /**
   * Signed POST. Returns the raw envelope without the generic error
   * translation: when an order fails, OKX's envelope code is 1 and the real
   * reason is in data[0].sCode/sMsg (e.g. 51008 insufficient balance), which
   * the caller must map to InvalidOrderError by business semantics; the
   * generic translation would degrade everything to ExchangeUnavailable.
   */
  private async postRaw<T>(
    path: string,
    payload: unknown,
    /**
     * This write's pre-read deadline (#555): only used to check once,
     * **before going out**, whether the pre-read has already timed out, and
     * if so not send. It **doesn't go into** the signal of the fetch below —
     * once the POST is out, the result can only be queried back, never cut
     * off by us at the low level (accepted ≠ filled; see core/pre-write.ts).
     */
    pre?: PreWriteReads,
  ): Promise<{ status: number; body: OkxEnvelope<T> | null }> {
    assertPreWriteOpen('okx', pre, path);
    const bodyText = JSON.stringify(payload);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: okxAuthHeaders(this.credentials, 'POST', path, bodyText),
        body: bodyText,
        // Audit L25; writes don't carry the pre-read deadline (#555)
        signal: this.signal,
        // Signed headers don't follow redirects out (#677; reason in OKX get)
        redirect: 'error',
        /**
         * Writes don't use the keep-alive connection pool (#563). A reused
         * connection Bun's fetch takes from the pool, if closed by the peer
         * before a full response, is **transparently resent as is** — the
         * caller only sees the last attempt, though every earlier one already
         * went out. Since 1.3.14, HTTP/1.1 only resends RFC-idempotent methods
         * (GET/PUT/DELETE) and no longer POST, but that's runtime-version
         * behavior, not our contract; `keepalive: false` takes effect before
         * the connection is taken, opening a new connection each time,
         * regardless of version.
         * Don't switch to a `Connection: close` header: it only sets
         * disable_keepalive in buildRequest, after the connection was already
         * taken from the pool, and was measured to still resend. The cost is
         * one extra TCP+TLS handshake per write.
         */
        keepalive: false,
      });
    } catch (cause) {
      throw okxRequestError(path, cause);
    }
    if (res.status === 429)
      throw new RateLimitError('okx', `okx rate limited: ${path}`);
    const body = (await res.json().catch(() => null)) as OkxEnvelope<T> | null;
    return { status: res.status, body };
  }

  // ---------- Credential validation (binding flow P0) ----------

  async verifyCredentials(): Promise<ApiKeyCheckResult> {
    try {
      const [cfg] = await this.get<OkxAccountConfig>('/api/v5/account/config');
      if (!cfg)
        throw new ExchangeUnavailableError(
          'okx',
          'account/config returned empty',
        );
      return mapAccountConfigToCheck(cfg);
    } catch (err) {
      // Invalid key / bad signature / wrong passphrase / IP not allowlisted →
      // a normal business result, not an exception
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
    return (await this.accountBalance())?.details?.map(mapBalanceDetail) ?? [];
  }

  /**
   * Account-level margin summary. Same endpoint as getBalances, but reads the
   * **top-level** fields — per-currency details lack the available margin of
   * multi-currency accounts (see mapOkxAccountMargin).
   */
  async getAccountMargin(): Promise<AccountMarginSummary> {
    return mapOkxAccountMargin(await this.accountBalance());
  }

  /**
   * The settlement-currency amount available for orders on this contract
   * (`/api/v5/account/max-avail-size`).
   *
   * Why not the balance rows of `getBalances()`: see the MaxAvailableSize
   * comment — measured, an account with 4983 USDT reports `availBuy=0` for
   * `BTC-USD_UM-…-C` (USD-margined options don't take USDT); only this
   * endpoint can answer. The value is in the settlement currency
   * (coin-margined BTC/ETH; USD-margined, that exchange's stablecoin), the
   * same currency as "premium per contract".
   *
   * tdMode is required and, on options, tightly bound to the account mode
   * (wrong one returns 51000/51010) — uses **the same**
   * `resolveOkxOptionTdMode` as placeOrder, otherwise acctLv=1 accounts
   * always get 51000 here and acctLv=2 always get the cash rejection, and
   * the whole path is wired up for nothing. When it can't be resolved
   * (config fetch failed), fall to cross: option buyers are cross in tiers
   * 3/4 anyway, and tiers 1/2 get rejected by the exchange with an explicit
   * error code, which is then handled as "couldn't ask" — safer than
   * guessing a more dangerous value.
   *
   * Non-zero business codes all **return undefined rather than throw**: this
   * is a "nice to have" figure, and callers fail open on undefined (see the
   * interface comment). Transport / auth failures are still thrown by
   * `this.get`, not swallowed here.
   */
  async getMaxAvailable(
    ref: InstrumentRef,
    opts?: { marginMode?: 'cross' | 'isolated' | 'cash' },
  ): Promise<MaxAvailableSize | undefined> {
    const instId = refToOkxInstId(ref);
    const tdMode =
      ref.marketType === 'option'
        ? (resolveOkxOptionTdMode(
            await this.accountLevel(),
            opts?.marginMode,
          ) ?? 'cross')
        : (opts?.marginMode ?? 'cross');
    let rows: OkxMaxAvailSizeRow[];
    try {
      rows = await this.get<OkxMaxAvailSizeRow>(
        '/api/v5/account/max-avail-size',
        { instId, tdMode },
      );
    } catch (err) {
      /**
       * Failures with a business code (51000 tdMode mismatch, 51010 account
       * mode unsupported, etc.) only mean "this contract can't be asked",
       * not a broken path → undefined, callers fail open.
       * Those without a business code (gateway 5xx / non-JSON), plus
       * AuthError / RateLimitError / network errors, are thrown as usual:
       * those are path problems, and swallowing them would make a revoked key
       * look like "the exchange says you can't buy".
       */
      if (err instanceof ExchangeUnavailableError && err.raw?.code) {
        this.logger?.warn('okx max-avail-size unavailable', {
          instId,
          tdMode,
          code: err.raw.code,
        });
        return undefined;
      }
      throw err;
    }
    const row = rows[0];
    if (!row) return undefined;
    const buy = numOrUndef(row.availBuy);
    const sell = numOrUndef(row.availSell);
    if (buy === undefined && sell === undefined) return undefined;
    return {
      ...(buy !== undefined ? { buy } : {}),
      ...(sell !== undefined ? { sell } : {}),
    };
  }

  /**
   * Perp max open size (`/api/v5/account/max-size`; see PerpMaxOpenSize).
   *
   * The endpoint takes `leverage` (defaults to the exchange's current
   * multiple) and `px` (when absent, "永续取当前限价计算" (perps compute at
   * the current limit price) — i.e. market orders are computed at the limit
   * band's side, more conservative than last price), and returns
   * **contracts**, converted to base by multiplier here. Measured (demo
   * BTC-USDT-SWAP): with leverage 3→10, maxBuy went 17.68→58.35 contracts;
   * with px at 80000/90000, both sides moved inversely with the floating
   * loss — both parameters take effect.
   *
   * One call carries only one leverage, while maxBuy/maxSell correspond to
   * opening long/short: when long and short leverage differ (isolated +
   * long/short mode) ask once per side and take the matching side each time.
   *
   * In net mode maxSell **includes the part that closes the existing long**
   * (#472, measured on demo SOL-USDT-SWAP cross 5x): no position buy=188.68 /
   * sell=190.66; after opening a 1.62 long, buy=187.09 / sell=192.26 — the
   * sell side gains exactly X, the buy side loses the margin used; a limit
   * sell of sell × 0.99 at market +0.3% (190.33) was accepted. The docs'
   * "max open short" in net mode is "the largest this one sell order can be"
   * (close the long first, open short with the rest); passed through as is,
   * without deducting the opposite position.
   *
   * Business-code failures (portfolio margin cross not supported, etc.) →
   * undefined, falling back to a local estimate, same basis as
   * getMaxAvailable; transport / auth failures are thrown as usual.
   */
  async getPerpMaxOpen(
    ref: InstrumentRef,
    query: PerpMaxOpenQuery,
  ): Promise<PerpMaxOpenSize | undefined> {
    const instId = refToOkxInstId(ref);
    const meta = await this.instrumentMeta(ref, instId);
    const ask = async (
      leverage: number,
    ): Promise<OkxMaxSizeRow | undefined> => {
      try {
        const [row] = await this.get<OkxMaxSizeRow>(
          '/api/v5/account/max-size',
          {
            instId,
            tdMode: query.marginMode,
            leverage: String(leverage),
            ...(query.orderType === 'limit' && query.price
              ? { px: query.price }
              : {}),
          },
        );
        return row;
      } catch (err) {
        if (err instanceof ExchangeUnavailableError && err.raw?.code) {
          this.logger?.warn('okx max-size unavailable', {
            instId,
            code: err.raw.code,
          });
          return undefined;
        }
        throw err;
      }
    };
    const { long, short } = query.leverage;
    const longRow = await ask(long);
    const shortRow = short === long ? longRow : await ask(short);
    const toBase = (contracts: string | undefined) => {
      const n = numOrUndef(contracts);
      return n === undefined ? undefined : mulDecimal(n, meta.multiplier);
    };
    const buy = toBase(longRow?.maxBuy);
    const sell = toBase(shortRow?.maxSell);
    if (buy === undefined && sell === undefined) return undefined;
    return {
      ...(buy !== undefined ? { buy } : {}),
      ...(sell !== undefined ? { sell } : {}),
    };
  }

  private async accountBalance(): Promise<OkxAccountBalanceRaw | undefined> {
    const [data] = await this.get<OkxAccountBalanceRaw>(
      '/api/v5/account/balance',
    );
    return data;
  }

  async getPositions(type?: MarketType): Promise<Position[]> {
    const instType = type ? INST_TYPE_BY_MARKET[type] : undefined;
    if (type && !instType) return []; // spot has no position concept
    const rows = await this.get<OkxPositionRaw>(
      '/api/v5/account/positions',
      instType ? { instType } : undefined,
    );
    // Only held contracts need the contract value; filter first, then fetch,
    // saving the instruments request when there are no positions
    const held = rows.filter(
      (r) => POSITION_MARKET_TYPES[r.instType] && Number(r.pos) !== 0,
    );
    if (held.length === 0) return [];
    const metas = await this.contractMetas(held);
    return held.flatMap((r) => {
      // Audit M4: a missing multiplier always fails closed, never falls back to
      // 1 — OKX option ctVal is actually 0.01/0.1; converting at 1 would
      // inflate base quantity 100×, and the snapshot would feed back into
      // real close order sizes. Same for SWAP (perp ctVal isn't 1 either), so
      // no branching by instType; both read paths reject alike.
      // Inverse (coin-margined) **perps** are rejected here too; for options,
      // inverse is only a margin-currency marker and converts as usual (see
      // assertLinearMeta).
      const meta = this.assertLinearMeta(
        r.instId,
        metas.get(r.instId),
        'position',
        r.instType,
      );
      return mapPosition(r, meta.multiplier) ?? [];
    });
  }

  /**
   * Metadata check for read paths (positions / resting orders / fills / plan
   * orders), same basis as the place path's instrumentMeta.
   *
   * Besides "not found", **inverse (coin-margined) SWAP** must be blocked:
   * its ctVal is USD face value (100 for BTC-USD-SWAP), not base quantity,
   * and converting by multiplier inflates position size ~100×. The place
   * side already fails closed on inverse (see instrumentMeta), but the read
   * side converting by multiplier anyway would show a fake number off by
   * orders of magnitude in the list. Better to report the whole read as
   * "unavailable" and send the user to check on the exchange than to give a
   * normal-looking wrong number.
   *
   * ⚠️ But **this does not apply to options**; must branch by instType:
   * OKX option ctType denotes the **margin currency** (inverse =
   * coin-margined, linear = USD-margined; see mapOptionInstrument), not
   * "face value in USD" — coin-margined options' ctVal × ctMult is still
   * base quantity (0.01 BTC for BTC-USD-…-C), and conversion holds fully.
   * Without the branch, coin-margined options (the BTC-USD-* family, exactly
   * the one this product actually trades) would be rejected by the whole
   * read path, showing as the panel's "同步失败：交易所暂时不可用" (sync
   * failed: exchange temporarily unavailable), while the place path lets
   * them through (instrumentMeta only blocks inverse for perp) — the two
   * sides contradicting each other.
   */
  private assertLinearMeta(
    instId: string,
    meta: OkxInstMeta | undefined,
    scope: string,
    instType: string,
  ): OkxInstMeta {
    // scope carries the inverse suffix: logs must tell "not found in the
    // contract table" from "it's an inverse contract" at a glance
    if (!meta) throw this.contractMetaUnavailable(instId, scope);
    if (instType !== 'OPTION' && meta.inverse) {
      throw this.contractMetaUnavailable(instId, `${scope}:inverse`);
    }
    return meta;
  }

  /**
   * Audit M4: the unified fail-closed error when contract metadata
   * (multiplier) is missing.
   * Callers (api real-time position reads / reconciliation loop) already
   * have try/catch taking the unavailable branch, so they honestly report
   * "not fetched" instead of 100×-inflated fake data, let alone placing
   * blind orders on it.
   */
  private contractMetaUnavailable(
    instId: string,
    scope: string,
  ): ExchangeUnavailableError {
    this.logger?.error('okx contract meta unavailable', { instId, scope });
    return new ExchangeUnavailableError(
      'okx',
      `okx contract_meta_unavailable: ${instId}`,
      { code: 'contract_meta_unavailable', message: instId },
    );
  }

  /**
   * Fetches metadata for the contracts of this batch of positions
   * (multiplier for contract value conversion).
   * instruments is a public endpoint, also readable with signed headers, so
   * the private client's get() is reused directly — a demo key gets the demo
   * contract table via x-simulated-trading, exactly the one we want.
   */
  private async contractMetas(
    rows: { instType: string; instId: string }[],
  ): Promise<Map<string, OkxInstMeta>> {
    // Perps fetch the whole table at once; options must be fetched per
    // instFamily (first two segments of instId, e.g. BTC-USD)
    const groups = new Map<string, Record<string, string>>();
    for (const r of rows) {
      if (r.instType === 'SWAP') {
        groups.set(this.metaCacheKey('SWAP'), { instType: 'SWAP' });
      } else if (r.instType === 'OPTION') {
        const instFamily = r.instId.split('-').slice(0, 2).join('-');
        groups.set(this.metaCacheKey(`OPTION:${instFamily}`), {
          instType: 'OPTION',
          instFamily,
        });
      }
    }

    const merged = new Map<string, OkxInstMeta>();
    await Promise.all(
      [...groups].map(async ([key, params]) => {
        for (const [instId, meta] of await this.cachedInstMetas(key, params)) {
          merged.set(instId, meta);
        }
      }),
    );
    return merged;
  }

  private metaCacheKey(suffix: string): string {
    return `${this.credentials.simulated ? 'demo' : 'live'}:${suffix}`;
  }

  private async cachedInstMetas(
    key: string,
    params: Record<string, string>,
    pre?: PreWriteReads,
  ): Promise<Map<string, OkxInstMeta>> {
    const hit = instMetaCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.values;
    const [rows, tickBands] = await Promise.all([
      this.get<{
        instId: string;
        ctVal?: string;
        ctMult?: string;
        ctType?: string;
        lotSz: string;
        minSz: string;
        tickSz: string;
      }>('/api/v5/public/instruments', params, pre),
      this.optionTickBands(params, pre),
    ]);
    const values = new Map(
      rows.map((r) => [
        r.instId,
        {
          multiplier: mulDecimal(r.ctVal || '1', r.ctMult || '1'),
          lotSz: r.lotSz || '1',
          minSz: r.minSz || '1',
          tickSz: r.tickSz || '0',
          ...(tickBands.bands ? { tickBands: tickBands.bands } : {}),
          inverse: r.ctType === 'inverse',
        },
      ]),
    );
    instMetaCache.set(key, {
      exp:
        Date.now() +
        (tickBands.degraded ? INST_META_DEGRADED_TTL_MS : INST_META_TTL_MS),
      values,
    });
    return values;
  }

  /**
   * Option price tick bands (all contracts in one instFamily share a table).
   *
   * Fetched in the same batch and stored in the same cache entry as
   * instruments: both are public data refreshed every 5 minutes, and caching
   * them separately would only add a "fresh contract table, stale bands"
   * mismatch.
   *
   * **Returns undefined on failure, doesn't throw**: bands only make
   * rounding more accurate; without them priceTickSz falls back to the
   * instruments tickSz, i.e. the behavior before this change — failing the
   * whole order path over an auxiliary table treats an add-on as the
   * backbone.
   *
   * But "couldn't fetch" and "the exchange says this family has no bands"
   * are reported separately (`degraded`): the former lives in the cache only
   * for INST_META_DEGRADED_TTL_MS, the latter the usual 5 minutes (#560 L3).
   */
  private async optionTickBands(
    params: Record<string, string>,
    pre?: PreWriteReads,
  ): Promise<{ bands?: OkxTickBand[]; degraded: boolean }> {
    if (params.instType !== 'OPTION') return { degraded: false };
    try {
      const rows = await this.get<{ tickBand?: OkxTickBand[] }>(
        '/api/v5/public/instrument-tick-bands',
        {
          instType: 'OPTION',
          ...(params.instFamily ? { instFamily: params.instFamily } : {}),
        },
        pre,
      );
      // With instFamily passed there's only one row; without it, still take
      // only the first row (callers always fetch per family)
      const bands = rows[0]?.tickBand;
      if (!bands?.length) return { degraded: false };
      // Sort by minPx ascending: priceTickSz's range check depends on order,
      // and upstream order can't be relied on
      return {
        bands: [...bands].sort((a, b) => Number(a.minPx) - Number(b.minPx)),
        degraded: false,
      };
    } catch (err) {
      this.logger?.warn('okx option tick bands unavailable', {
        instFamily: params.instFamily,
        error: err instanceof Error ? err.message : String(err),
      });
      return { degraded: true };
    }
  }

  /**
   * Single-contract metadata (for place-time conversion / validation); not
   * found in the contract table = not tradable
   */
  private async instrumentMeta(
    ref: InstrumentRef,
    instId: string,
    pre?: PreWriteReads,
  ): Promise<OkxInstMeta> {
    const params: Record<string, string> =
      ref.marketType === 'option'
        ? {
            instType: 'OPTION',
            instFamily: instId.split('-').slice(0, 2).join('-'),
          }
        : ref.marketType === 'perp'
          ? { instType: 'SWAP' }
          : { instType: 'SPOT', instId };
    // SPOT is queried singly by instId; the cache key must include instId, or
    // a single-row result would pollute the whole-table key
    const suffix =
      ref.marketType === 'option'
        ? `OPTION:${params.instFamily}`
        : ref.marketType === 'perp'
          ? 'SWAP'
          : `SPOT:${instId}`;
    const metas = await this.cachedInstMetas(
      this.metaCacheKey(suffix),
      params,
      pre,
    );
    const meta = metas.get(instId);
    if (!meta) {
      // The contract table is fetched for this account's environment (a demo
      // key fetches the demo table); not found = the contract doesn't exist
      // in the current environment, not "trading suspended" (#221)
      throw new InvalidOrderError(
        'okx',
        'INSTRUMENT_NOT_FOUND',
        `okx instrument not found: ${instId}`,
      );
    }
    // Inverse (coin-margined) SWAP: ctVal is USD face value, not base
    // quantity. baseQtyToContracts would treat "0.1 BTC" as "0.1 ÷ 100
    // contracts" and compute an absurd contract count — at best rejected by
    // grid validation, at worst filled at a completely wrong size. Supporting
    // inverse contracts needs a separate price-based conversion; until then
    // fail closed and never let it into any multiplier-based conversion path.
    if (ref.marketType === 'perp' && meta.inverse) {
      throw new InvalidOrderError(
        'okx',
        'INVERSE_NOT_SUPPORTED',
        `okx inverse swap not supported: ${instId}`,
      );
    }
    return meta;
  }

  /**
   * Set leverage (POST /account/set-leverage). On OKX, perp leverage is a
   * **per-contract setting** rather than an order parameter, so it must be
   * called separately before placing. OKX also returns success when already
   * at the target multiple, so no read-before-write is needed.
   *
   * posSide handling: in net mode passing it is rejected; in **hedge mode +
   * isolated** OKX conversely requires per-side setting, and omitting it
   * gives 51000 — while placeOrder supports hedge mode (deriving posSide
   * from open/close), so every isolated order on such accounts would get
   * stuck at "leverage not applied" first and never go out. So when this
   * combination is detected, set the same multiple on both sides (same basis
   * as Bitget's longLeverage/shortLeverage: the order panel doesn't set per
   * side). When position mode can't be detected, don't guess; keep omitting
   * it and let the exchange decide.
   */
  async setLeverage(
    ref: InstrumentRef,
    leverage: number,
    marginMode: 'cross' | 'isolated',
    posSide?: 'long' | 'short',
  ): Promise<void> {
    if (!Number.isFinite(leverage) || leverage <= 0) {
      throw new InvalidOrderError(
        'okx',
        'LEVERAGE_EXCEEDED',
        `invalid leverage: ${leverage}`,
      );
    }
    const instId = refToOkxInstId(ref);
    const pre = this.preWrite();
    if (await this.leverageIsUnmanageable(ref, marginMode, pre)) {
      // Cross perps on portfolio margin accounts: the exchange manages
      // leverage, and set-leverage would be rejected. The pre-place
      // set-leverage call **rejects the order on failure**; without a no-op,
      // such accounts couldn't send a single order
      return;
    }
    const perSide = await this.leverageIsPerSide(ref, marginMode, pre);
    // The gate sits before the first set-leverage rather than in each call:
    // when setting per side, the time before the second call includes the
    // first POST itself, and stopping it with the pre-read budget would leave
    // "long set, short not set"
    assertPreWriteOpen('okx', pre, '/api/v5/account/set-leverage');
    if (perSide) {
      // Only one side (when the adjust-leverage dialog sets long/short
      // separately): the other side stays as is.
      if (posSide) {
        await this.postSetLeverage(ref, instId, leverage, marginMode, posSide);
        return;
      }
      // Serial, not concurrent: two set-leverage calls on the same contract;
      // concurrent writes on OKX's side occasionally give 51000
      await this.postSetLeverage(ref, instId, leverage, marginMode, 'long');
      await this.postSetLeverage(ref, instId, leverage, marginMode, 'short');
      return;
    }
    // In other modes the exchange stores a single multiple, and posSide must
    // be **dropped** rather than sent: with posSide under cross / net mode,
    // OKX returns 51000 (parameter error) outright
    await this.postSetLeverage(ref, instId, leverage, marginMode);
  }

  /**
   * Whether long and short have separate leverage settings for this contract
   * in this margin mode.
   * Only "isolated + long/short mode (long_short_mode)" does — under cross
   * and buy/sell mode OKX stores a single multiple, and set-leverage doesn't
   * even accept posSide.
   */
  private async leverageIsPerSide(
    ref: InstrumentRef,
    marginMode: 'cross' | 'isolated',
    pre?: PreWriteReads,
  ): Promise<boolean> {
    return (
      marginMode === 'isolated' &&
      ref.marketType === 'perp' &&
      (await this.positionMode(pre)) === 'long_short_mode'
    );
  }

  /**
   * Whether leverage for this contract in this margin mode is **managed by
   * the exchange, neither changeable nor readable by us** (audit 2026-09-09
   * M-O2).
   *
   * Only one case: **cross** futures/perps under portfolio margin mode
   * (`acctLv=4`). The docs say so twice — at the end of
   * `trading-account-margin-leverage.md#set-leverage`
   * "组合保证金账户下交割和永续的全仓不能调整杠杆倍数" (cross leverage of
   * futures and perps can't be adjusted under portfolio margin), and at the
   * end of `#get-leverage`
   * "…不能获取杠杆倍数" (…can't be retrieved). getLeverage already handled it
   * via "empty data → undefined", but setLeverage didn't: the pre-place
   * set-leverage call **rejects the order on failure** (see perp-order), so a
   * PM account opening a cross perp would land as rejected "杠杆设置未生效"
   * (leverage not applied), and not a single order could go out.
   *
   * When acctLv can't be read it is **not treated as PM** (no guessing); the
   * original path stays and the exchange decides.
   */
  private async leverageIsUnmanageable(
    ref: InstrumentRef,
    marginMode: 'cross' | 'isolated',
    pre?: PreWriteReads,
  ): Promise<boolean> {
    if (marginMode !== 'cross' || ref.marketType !== 'perp') return false;
    return (await this.accountLevel(pre)) === OKX_PORTFOLIO_MARGIN_ACCT_LV;
  }

  /**
   * A single set-leverage request and its error reading (setLeverage calls it
   * twice when setting per side)
   */
  private async postSetLeverage(
    ref: InstrumentRef,
    instId: string,
    leverage: number,
    marginMode: 'cross' | 'isolated',
    posSide?: 'long' | 'short',
  ): Promise<void> {
    const path = '/api/v5/account/set-leverage';
    const { status, body: envelope } = await this.postRaw<{ lever: string }>(
      path,
      {
        instId,
        lever: String(leverage),
        mgnMode: marginMode,
        ...(posSide ? { posSide } : {}),
      },
    );
    // Same error reading as placing: when envelope code=1, the real reason is
    // in data[0].sCode
    const row = envelope?.data?.[0] as
      | { sCode?: string; sMsg?: string }
      | undefined;
    if (row?.sCode && row.sCode !== '0') {
      const reason = OKX_ORDER_REJECT_REASONS[row.sCode];
      if (reason) {
        throw new InvalidOrderError(
          'okx',
          reason,
          `okx set-leverage rejected ${row.sCode}: ${row.sMsg}`,
          { code: row.sCode, message: row.sMsg },
        );
      }
      throw new ExchangeUnavailableError(
        'okx',
        `okx set-leverage rejected ${row.sCode}: ${row.sMsg}`,
        { code: row.sCode, message: row.sMsg },
      );
    }
    if (envelope?.code !== '0') {
      // 50123 uses the same attribution as the place path (see placeOrder).
      // Set-leverage runs **before** placing, so read-only keys and spot mode
      // both get rejected here first; by okxResponseError's generic rule it
      // would become AuthError and then be collapsed upstream into
      // "杠杆设置未生效" (leverage not applied) — what the user actually needs
      // to do (grant the key trading permission / switch account mode)
      // vanishes entirely, leaving only a misleading message about leverage.
      // Attribution must happen at this step; doing it in placeOrder is too
      // late.
      if (envelope?.code === '50123') {
        throw await this.accountModeError(ref.marketType, envelope.msg);
      }
      throw (
        okxResponseError(status, envelope, path) ??
        new ExchangeUnavailableError(
          'okx',
          `okx set-leverage failed: http ${status}`,
        )
      );
    }
  }

  /**
   * Adjust isolated position margin
   * (POST /api/v5/account/position/margin-balance).
   *
   * `posSide` is translated by position mode, same check as the place path
   * (see the derivation in placeOrder): in long/short mode
   * (long_short_mode) it's the position's long/short; in buy/sell mode
   * (net_mode) the exchange only accepts `net` — sending long/short gets
   * rejected with 51000 parameter error, while the position row the caller
   * sees says exactly long/short (derived by getPositions from the sign of
   * pos). When position mode can't be read, don't guess: send the position
   * side as is and let the exchange decide.
   *
   * This endpoint's rejections land on the **envelope code** (not hidden in
   * data[0].sCode like placing), so envelope.code is read directly. The
   * three deterministic rejections each map to a code with an actionable
   * hint (see OKX_MARGIN_ADJUST_REJECT_REASONS); the rest go through the
   * generic translation (auth / permission ones like 50123 become
   * AuthError/PermissionError via okxResponseError).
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
        'okx',
        'UNKNOWN',
        `invalid margin amount: ${params.amount}`,
      );
    }
    const path = '/api/v5/account/position/margin-balance';
    const pre = this.preWrite();
    const posMode = await this.positionMode(pre);
    const posSide = posMode === 'net_mode' ? 'net' : params.positionSide;
    const { status, body: envelope } = await this.postRaw<unknown>(
      path,
      {
        instId: refToOkxInstId(ref),
        posSide,
        type: params.type,
        amt: params.amount,
      },
      pre,
    );
    if (envelope?.code === '0') return;
    const code = envelope?.code;
    const reason = code ? OKX_MARGIN_ADJUST_REJECT_REASONS[code] : undefined;
    if (reason) {
      throw new InvalidOrderError(
        'okx',
        reason,
        `okx margin-balance rejected ${code}: ${envelope?.msg}`,
        { code, message: envelope?.msg },
      );
    }
    throw (
      okxResponseError(status, envelope, path) ??
      new ExchangeUnavailableError(
        'okx',
        `okx margin-balance failed: http ${status}`,
      )
    );
  }

  /**
   * Perp position mode (account/config's posMode; the same cache used to
   * derive posSide before placing).
   * `net_mode` = net, `long_short_mode` = hedge; unreadable or unseen values
   * return undefined.
   */
  async getPerpPositionMode(): Promise<PerpPositionMode | undefined> {
    const mode = await this.positionMode();
    if (mode === 'net_mode') return 'one_way';
    if (mode === 'long_short_mode') return 'hedge';
    return undefined;
  }

  /**
   * Reads back per-contract leverage (GET /api/v5/account/leverage-info).
   * The order panel uses it as the default, so each open doesn't overwrite
   * the multiple the user set on OKX with our hard-coded one.
   *
   * Returned per mgnMode: cross and isolated are two independent settings,
   * and switching margin mode requires a re-query.
   *
   * Two cases return undefined (= upstream didn't give it; the caller falls
   * back to the default; not an error):
   * - Under portfolio margin, **cross futures/perps can't get lever**
   *   (stated in the official docs); measured as empty data, not an error;
   * - lever is not a valid positive number.
   *
   * In long/short mode (long_short_mode), long/short each return a row,
   * **possibly with different multiples**; both rows are returned as is (no
   * longer collapsed into one): collapsing means "long 20x, short 10x" is
   * indistinguishable on the panel, and the pre-place setLeverage would
   * write the shown number back to both sides.
   *
   * Buy/sell mode (net) has a single row, filled into both sides — the
   * exchange has a single multiple then.
   */
  async getLeverage(
    ref: InstrumentRef,
    marginMode: 'cross' | 'isolated',
  ): Promise<PerpLeverageSetting> {
    // Cross perps on portfolio margin accounts can't get leverage (stated in
    // the docs); measured as empty data, not an error, and lever() below
    // already handles it as undefined — so send as usual, no extra check
    const rows = await this.get<OkxLeverageInfoRow>(
      '/api/v5/account/leverage-info',
      { instId: refToOkxInstId(ref), mgnMode: marginMode },
    );
    // account/config is read only once (release #721 review): it's cached
    // only on success, and on read failure the three checks — per-side /
    // reduce-only / reduce-only plan orders — would each read it again,
    // tripling the panel's worst-case latency. All three derive from the same
    // cfg (the checks themselves are in the comments of
    // reduceOnlySupportedFrom / planReduceOnlySupportedFrom /
    // leverageIsPerSide)
    const cfg = await this.accountConfig();
    const perSide =
      marginMode === 'isolated' &&
      ref.marketType === 'perp' &&
      cfg?.posMode === 'long_short_mode';
    const reduceOnlySupported = reduceOnlySupportedFrom(cfg);
    const planReduceOnlySupported = planReduceOnlySupportedFrom(cfg?.posMode);
    const lever = (row: OkxLeverageInfoRow | undefined) => {
      const n = Number(row?.lever);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const bySide = (side: 'long' | 'short') =>
      lever(rows.find((r) => r.posSide === side)) ??
      // The row without posSide (net / cross) is the value shared by both sides
      lever(rows.find((r) => r.posSide !== 'long' && r.posSide !== 'short'));
    const long = bySide('long');
    const short = bySide('short');
    // Even with no rows at all (cross perps on portfolio margin accounts),
    // perSide is still returned: whether sides can be set separately depends
    // on the account's position mode, not on "was this contract ever set"
    return {
      perSide,
      ...(reduceOnlySupported !== undefined ? { reduceOnlySupported } : {}),
      ...(planReduceOnlySupported !== undefined
        ? { planReduceOnlySupported }
        : {}),
      ...(long !== undefined ? { long } : {}),
      ...(short !== undefined ? { short } : {}),
    };
  }

  /**
   * Whether reduce-only plan orders can be placed (#718).
   *
   * Our plan orders are `ordType: trigger`. In the docs `reduceOnly` only
   * appears in the TP/SL (conditional/oco), chase and trailing TP/SL
   * sections, **not in the plan order section**; measured on demo 2026-09-29
   * (scripts/probe-718-okx-trigger-reduce-only.ts, acctLv=2 / net_mode):
   * trigger + reduceOnly → 51205; trigger without reduceOnly is accepted but
   * reads back `"false"` — not protection. Hedge mode is unaffected — there
   * the close direction is expressed by `posSide`, and reduceOnly is never
   * sent anyway (see perpSideParams).
   *
   * So only position mode matters: net mode → false, hedge → true,
   * unreadable → undefined (no guessing). Account mode doesn't participate:
   * spot mode can't trade perps, portfolio margin mode is untested; neither
   * is concluded here.
   */
  async planReduceOnlySupported(): Promise<boolean | undefined> {
    return planReduceOnlySupportedFrom(await this.positionMode());
  }

  /**
   * Account mode (acctLv). A fetch failure doesn't block placing: returns
   * undefined, tdMode keeps the caller's input, and the exchange decides —
   * if the key is revoked, placing itself fails too, so the error isn't
   * lost.
   */
  private async accountLevel(pre?: PreWriteReads): Promise<string | undefined> {
    return (await this.accountConfig(pre))?.acctLv;
  }

  /**
   * Position mode: 'long_short_mode' = hedge mode (orders must carry
   * posSide).
   * A fetch failure returns undefined — then don't guess; keep the caller's
   * input and let the exchange decide.
   */
  private async positionMode(pre?: PreWriteReads): Promise<string | undefined> {
    const key = this.metaCacheKey(`POSMODE:${this.credentialCacheId}`);
    const hit = posModeCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.mode;
    return (await this.accountConfig(pre))?.posMode;
  }

  /**
   * One fetch of account/config; acctLv and posMode are each cached.
   *
   * Read failures are all swallowed into undefined (fail-open; see
   * accountLevel / positionMode) — including being cut off by a write's
   * pre-read deadline (#555). In that case the flow reaches the POST and is
   * stopped by `assertPreWriteOpen` at postRaw's entry, so swallowing the
   * error here never makes an order go out late.
   */
  private async accountConfig(
    pre?: PreWriteReads,
  ): Promise<OkxAccountConfig | undefined> {
    const lvKey = this.metaCacheKey(`ACCT:${this.credentialCacheId}`);
    const posKey = this.metaCacheKey(`POSMODE:${this.credentialCacheId}`);
    const lvHit = acctLvCache.get(lvKey);
    const posHit = posModeCache.get(posKey);
    const now = Date.now();
    if (lvHit && lvHit.exp > now && posHit && posHit.exp > now) {
      return {
        uid: '',
        mainUid: '',
        perm: lvHit.perm,
        ip: '',
        acctLv: lvHit.lv,
        posMode: posHit.mode,
        // Option eligibility comes from the same request as acctLv and must
        // be carried back on cache hits too — without it,
        // getTradingEligibility('option') never gets a value while the cache
        // is live, so it always fails open and the gate only works on the
        // single cold-cache call
        ...(lvHit.opAuth !== undefined ? { opAuth: lvHit.opAuth } : {}),
      };
    }
    try {
      const [cfg] = await this.get<OkxAccountConfig>(
        '/api/v5/account/config',
        undefined,
        pre,
      );
      if (!cfg) return undefined;
      if (cfg.acctLv) {
        setBounded(acctLvCache, lvKey, {
          exp: now + ACCT_LV_TTL_MS,
          lv: cfg.acctLv,
          // perm is cached too: 50123 attribution relies on it to tell "the
          // key really lacks trade permission" from "the account mode
          // doesn't do this business"; it can't be an empty string exactly
          // when it's most needed
          perm: cfg.perm ?? '',
          ...(cfg.opAuth !== undefined ? { opAuth: cfg.opAuth } : {}),
        });
      }
      if (cfg.posMode) {
        setBounded(posModeCache, posKey, {
          exp: now + ACCT_LV_TTL_MS,
          mode: cfg.posMode,
        });
      }
      return cfg;
    } catch (err) {
      this.logger?.warn('okx account/config unavailable, tdMode not resolved', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  // ---------- Account mode ----------

  /**
   * Perp taker fee rate (Issue #697): `GET /api/v5/account/trade-fee`,
   * instType=SWAP + instFamily (docs: instFamily applies to
   * futures/perps/options, mutually exclusive with groupId).
   *
   * The rate is in `feeGroup[].taker`, **negative = charged by the
   * platform** (docs note: positive is a fee kickback); top-level `taker` /
   * `takerU` are deprecated and not read. Querying by instFamily, feeGroup
   * should have only the group for that family; if there are several, take
   * the one **charging the most** — this can only make the breakeven price
   * looser (leaving a bit more for fees), never tighter. If no value can be
   * read at all, return undefined, not 0.
   */
  async getTakerFeeRate(ref: InstrumentRef): Promise<number | undefined> {
    if (ref.marketType !== 'perp') return undefined;
    const rows = await this.get<{
      feeGroup?: { taker?: string | null }[] | null;
    }>('/api/v5/account/trade-fee', {
      instType: 'SWAP',
      instFamily: okxInstFamily(refToOkxInstId(ref)),
    });
    // Filter empty strings first: `Number('')` is 0 and would be taken as a
    // "zero fee rate" — exactly what must not happen
    const charged = (rows[0]?.feeGroup ?? [])
      .filter((g) => typeof g.taker === 'string' && g.taker.trim() !== '')
      .map((g) => -Number(g.taker))
      .filter((v) => Number.isFinite(v));
    if (!charged.length) return undefined;
    return Math.max(0, ...charged);
  }
  /**
   * Account-level trading eligibility for this product type. Perps require
   * account mode ≥ futures mode (acctLv=2): spot mode only does spot and
   * **option buying**; perp orders get rejected by the exchange with 50123,
   * whose message reads "API Key 没有交易权限" (API key lacks trading
   * permission) — taking that literally only sends the user to re-bind a
   * perfectly fine key over and over.
   *
   * Options require the account to have **options trading activated**
   * (`account/config.opAuth`): otherwise orders are rejected with 51198, a
   * one-time gate the user clears by clicking once on the options chain in
   * the app/web — making them fill in the whole order form and actually send
   * an order to find out is the most needless kind of failure.
   *
   * When unreadable, treat as "tradable" (fail-open): this is only an
   * **early** notice; if it really can't, placing gets rejected anyway, so
   * optimism here removes no protection; conversely, locking the order panel
   * over one failed read costs far more.
   */
  async getTradingEligibility(type: MarketType): Promise<TradingEligibility> {
    if (type === 'option') return this.optionEligibility();
    if (type !== 'perp') return { eligible: true };
    const cfg = await this.accountConfig();
    const lv = cfg?.acctLv;
    if (!lv) return { eligible: true };
    const mode = OKX_ACCOUNT_MODE_LABELS[lv] ?? `账户模式 ${lv}`;
    if (lv >= OKX_PERP_MIN_ACCT_LV) return { eligible: true, mode };
    const precheck = await this.accountSwitchPrecheck(OKX_PERP_MIN_ACCT_LV);
    return {
      eligible: false,
      mode,
      switchable: precheck.switchable,
      ...(precheck.reason ? { blockedReason: precheck.reason } : {}),
      ...(precheck.codes?.length ? { blockedCodes: precheck.codes } : {}),
    };
  }

  /**
   * Option eligibility: whether the account has options trading activated.
   *
   * **Ineligible only when `opAuth` is explicitly '0'**; everything else
   * (field missing, value not understood, whole config unreadable) is let
   * through. Measured on the three OKX accounts at hand (acctLv 1 / 2, main
   * and sub-accounts): the field is always present and '1'; the '0' side
   * can't be reproduced — treating "not read" as ineligible too would lock
   * users' order panels on an unverified check.
   *
   * `switchable` is always false: OKX has no API to activate options; only
   * the user can click once on the options chain in the app or web. Unlike
   * the perp gate (where we can switch acctLv on their behalf).
   */
  private async optionEligibility(): Promise<TradingEligibility> {
    const cfg = await this.accountConfig();
    if (cfg?.opAuth !== '0') return { eligible: true };
    return { eligible: false, switchable: false };
  }

  /**
   * Switch to an account mode that can trade perps (acctLv=2). **An
   * account-level settings change**; the caller must confirm with the user
   * first. The exchange has its own gates (open positions / resting orders,
   * derivatives risk assessment not completed, sub-account governed by the
   * main account, etc.), returning 51070/59134 when unmet.
   *
   * Those two codes are **business conditions the user can resolve
   * themselves**, not upstream failures: throwing ExchangeUnavailableError as
   * is would make api report a 502 "exchange unavailable", leaving the user
   * not knowing what to do and thinking we're broken. So they are normalized
   * here into InvalidOrderError + a normalized reason (api already has the
   * InvalidOrderError → 422 e.reason path).
   *
   * Success path measured on demo 2026-10-06 (#218): a freshly created
   * sub-account (acctLv=1, no positions or resting orders, precheck
   * switchable) got code=0 back in ~0.4s, `account/config` immediately read
   * acctLv=2, and posMode stayed net_mode. getTradingEligibility had run
   * once before the switch, writing acctLv=1 into the 5-minute cache; the
   * same client re-read right after switching and judged futures mode,
   * proving the two cache invalidation lines below work — remove them and
   * for 5 minutes after a successful switch the panel would keep saying
   * "spot mode, switch required".
   */
  async switchAccountMode(type: MarketType): Promise<void> {
    if (type !== 'perp') {
      throw new UnsupportedError(
        'okx',
        'switchAccountMode',
        `okx switchAccountMode: unsupported market type ${type}`,
      );
    }
    const path = '/api/v5/account/set-account-level';
    const { status, body: envelope } = await this.postRaw<unknown>(path, {
      acctLv: OKX_PERP_MIN_ACCT_LV,
    });
    if (envelope?.code !== '0') {
      const err =
        okxResponseError(status, envelope, path) ??
        new ExchangeUnavailableError(
          'okx',
          `okx set-account-level failed: http ${status}`,
        );
      throw okxAccountModeSwitchError(err);
    }
    // The mode changed, so the cached copy is necessarily stale (the next
    // order must resolve tdMode by the new mode)
    acctLvCache.delete(this.metaCacheKey(`ACCT:${this.credentialCacheId}`));
    switchPrecheckCache.delete(this.switchPrecheckKey(OKX_PERP_MIN_ACCT_LV));
  }

  private switchPrecheckKey(acctLv: string): string {
    return this.metaCacheKey(`SWITCH:${this.credentialCacheId}:${acctLv}`);
  }

  /**
   * Asks the exchange "can this account be switched to the target mode via
   * API". Both kinds of "can't" must be recognized:
   * - a business **error** (typically 51070: switch conditions not met) —
   *   the thrown path;
   * - a business **answer** (sCode≠0 + unmatchedInfoCheck) — HTTP 200,
   *   envelope code=0, nothing thrown. Previously only the former counted,
   *   so blockers like "holding isolated option positions" were treated as
   *   "can switch", and the user only hit 59134 on set-account-level after
   *   clicking.
   *
   * Both become switchable=false + the original message, for the upper layer
   * to relay to the user verbatim.
   */
  private async accountSwitchPrecheck(
    acctLv: string,
  ): Promise<SwitchPrecheckOutcome> {
    const key = this.switchPrecheckKey(acctLv);
    const hit = switchPrecheckCache.get(key);
    const now = Date.now();
    if (hit && hit.exp > now) {
      const { exp: _exp, ...cached } = hit;
      return cached;
    }
    let outcome: SwitchPrecheckOutcome;
    try {
      const [row] = await this.get<OkxSwitchPrecheck>(
        '/api/v5/account/set-account-switch-precheck',
        { acctLv },
      );
      outcome = okxSwitchPrecheckOutcome(row);
    } catch (err) {
      const raw = err instanceof NormalizedError ? err.raw : undefined;
      const reason = typeof raw?.message === 'string' ? raw.message : undefined;
      // 51070 = account doesn't meet the requirements to upgrade to this mode
      // (docs: must be completed on web or app first, e.g. the derivatives
      // risk assessment quiz); other thrown errors don't explain the cause,
      // so other
      const codes: AccountModeBlocker[] = [
        raw?.code === '51070' ? 'not_eligible' : 'other',
      ];
      outcome = { switchable: false, ...(reason ? { reason } : {}), codes };
    }
    setBounded(switchPrecheckCache, key, {
      exp: now + SWITCH_PRECHECK_TTL_MS,
      ...outcome,
    });
    return outcome;
  }

  /**
   * Attribution of 50123. OKX uses one code (and HTTP 401) to cover two
   * entirely different things:
   * - the key really lacks trade permission → the user should re-create the
   *   key;
   * - the account mode doesn't do this business (perps in spot mode) → the
   *   user should switch account mode; re-creating the key a hundred times
   *   won't help.
   * Distinguished via account/config's perm and acctLv; when indistinguishable
   * it stays as is (AuthError) — better a vague message than pointing the
   * user the wrong way.
   */
  private async accountModeError(
    marketType: MarketType,
    envelopeMsg: string,
  ): Promise<Error> {
    const cfg = await this.accountConfig();
    const raw = { code: '50123', message: envelopeMsg };
    switch (classifyOkx50123(marketType, cfg?.perm, cfg?.acctLv)) {
      case 'no_trade_permission':
        return new PermissionError(
          'okx',
          `okx api key lacks trade permission: ${envelopeMsg}`,
          raw,
        );
      case 'account_mode':
        return new InvalidOrderError(
          'okx',
          'ACCOUNT_MODE_UNSUPPORTED',
          `okx account mode ${cfg?.acctLv} cannot trade ${marketType}: ${envelopeMsg}`,
          raw,
        );
      default:
        return new AuthError('okx', `okx auth failed: ${envelopeMsg}`, raw);
    }
  }

  // ---------- Orders ----------

  async placeOrder(req: PlaceOrderRequest): Promise<Order> {
    const instId = refToOkxInstId(req.ref);
    // Pre-place reads (contract table / account config) share one deadline
    // (#555)
    const pre = this.preWrite();
    const meta = await this.instrumentMeta(req.ref, instId, pre);
    // Option tdMode is tightly bound to account mode (mismatch rejected with
    // 51010); resolve by acctLv before placing
    if (req.ref.marketType === 'option') {
      req = {
        ...req,
        marginMode: resolveOkxOptionTdMode(
          await this.accountLevel(pre),
          req.marginMode,
        ),
      };
    }
    // Perp + hedge mode: posSide is required, 51000 without it. The caller
    // (order panel) shouldn't be forced to understand the exchange's position
    // mode, so derive it here from "open/close × buy/sell":
    // open buy→long, sell→short; reduce-only is the reverse (a buy closes a
    // short)
    if (req.ref.marketType === 'perp' && !req.positionSide) {
      const posMode = await this.positionMode(pre);
      if (posMode === 'long_short_mode') {
        const opening = !req.reduceOnly;
        const positionSide =
          req.side === 'buy'
            ? opening
              ? ('long' as const)
              : ('short' as const)
            : opening
              ? ('short' as const)
              : ('long' as const);
        req = { ...req, positionSide };
      }
    }
    const body = buildOkxPlaceOrderBody(req, instId, meta, this.brokerCode);
    const path = '/api/v5/trade/order';
    const { status, body: envelope } = await this.postRaw<OkxPlaceOrderData>(
      path,
      body,
      pre,
    );

    // On order failure the envelope code is 1 (msg only a vague "All
    // operations failed"); the real reason is in data[0].sCode/sMsg — the
    // row's business code must be checked first, envelope-level translation
    // comes last
    const row = envelope?.data?.[0];
    if (row && row.sCode !== '0') throw okxPlaceRejectError(row, 'order');
    if (envelope?.code !== '0' || !row) {
      // 50123 is the code shared by "no trade permission" and "the account
      // mode doesn't do this business", and comes back as 401 — by
      // okxResponseError's generic rule it would always become AuthError
      // (externally "Key 失效，请重新绑定" (key invalid, please re-bind)),
      // sending spot-mode users to re-bind a good key over and over
      if (envelope?.code === '50123') {
        throw await this.accountModeError(req.ref.marketType, envelope.msg);
      }
      throw (
        okxResponseError(status, envelope, path) ??
        new ExchangeUnavailableError('okx', `okx order failed: http ${status}`)
      );
    }

    const now = Number(row.ts) || Date.now();
    return {
      ref: req.ref,
      orderId: row.ordId,
      // Restore the pure business ID in reports: the Broker prefix is an
      // attribution mechanism, not a business identifier
      clientOrderId: stripBrokerPrefix(row.clOrdId, this.brokerCode),
      side: req.side,
      type: req.type,
      // The price as sent (tick-snapped by priceRounding), not as requested:
      // callers persist it, and the requested one can sit off the tick grid
      price: typeof body.px === 'string' ? body.px : req.price,
      quantity: req.quantity,
      // Fill progress is synced via private WS / order queries; the place ack
      // only confirms acceptance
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
        'okx',
        'UNKNOWN',
        'amendOrder requires orderId or clientOrderId',
      );
    }
    if (req.newPrice === undefined && req.newQuantity === undefined) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'amendOrder requires newPrice or newQuantity',
      );
    }
    const instId = refToOkxInstId(req.ref);
    const pre = this.preWrite();
    const meta = await this.instrumentMeta(req.ref, instId, pre);
    const path = '/api/v5/trade/amend-order';
    const changes = {
      ...(req.newPrice !== undefined
        ? {
            newPx: roundPriceToStep(
              req.newPrice,
              priceTickSz(meta, req.newPrice),
              req.priceRounding,
            ),
          }
        : {}),
      ...(req.newQuantity !== undefined
        ? { newSz: baseQtyToContracts(req.newQuantity, meta) }
        : {}),
    };
    await this.withOrderAddress(req, async (addr) => {
      const { status, body: envelope } = await this.postRaw<OkxAmendOrderData>(
        path,
        { instId, ...addr, ...changes },
        pre,
      );

      // Same shape as place/cancel: on failure the real reason is in
      // data[0].sCode/sMsg
      const row = envelope?.data?.[0];
      if (row && row.sCode !== '0') throw okxAmendRejectError(row);
      if (envelope?.code !== '0' || !row) {
        throw (
          okxResponseError(status, envelope, path) ??
          new ExchangeUnavailableError(
            'okx',
            `okx amend failed: http ${status}`,
          )
        );
      }
    });
  }
  /**
   * Amend the attached TP/SL of a resting order: `amend-order` +
   * `attachAlgoOrds`.
   *
   * With existing attached legs `attachAlgoId` is required (docs: mandatory
   * when amending); it's only in the order details'
   * `attachAlgoOrds[].attachAlgoId` — so read the order once first. With no
   * attached leg (adding), no id is sent; the parent order's clOrdId is used
   * as `attachAlgoClOrdId` (the ownership key, same as placing).
   * Delete = pass `0` for both trigger price and order price (same reason as
   * cancelPositionTpsl).
   * Measured on demo 2026-09-09 (scripts/diag-order-attach-amend.ts
   * Q1/Q2/Q10): adding, amending one leg only and deleting one leg only all
   * work, with the other leg preserved as is.
   */
  async amendAttachedTpsl(req: AmendAttachedTpslRequest): Promise<void> {
    if (req.takeProfit === undefined && req.stopLoss === undefined) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'amendAttachedTpsl requires takeProfit or stopLoss',
      );
    }
    const instId = refToOkxInstId(req.ref);
    const pre = this.preWrite();
    const meta = await this.instrumentMeta(req.ref, instId, pre);
    const rows = await this.get<{
      clOrdId?: string;
      attachAlgoOrds?: { attachAlgoId?: string; attachAlgoClOrdId?: string }[];
    }>('/api/v5/trade/order', { instId, ordId: req.orderId }, pre);
    const row = rows[0];
    if (!row) {
      throw new OrderGoneError('okx', `okx order not found: ${req.orderId}`);
    }
    const existing = row.attachAlgoOrds?.find((a) => a.attachAlgoId);
    /**
     * **Delete only, and this order has no attached leg at all on the
     * exchange**: settle as success directly without sending a request.
     *
     * Measured on demo 2026-09-12 (a one-off probe in scripts): sending
     * `newSlTriggerPx:'0'` without attachAlgoId, OKX returns
     * `51000 Parameter attachAlgoOrds error` — a generic parameter code that
     * maps to no business rejection reason and ends up degrading to a 502
     * "upstream unavailable". Yet the caller's situation here is exactly "a
     * leg exists locally but not on the exchange" (place-time read-back
     * timed out leaving `registered` absent, or the leg was silently dropped);
     * if it can't be deleted now it never can.
     *
     * Catching it by code doesn't work: 51000 is a generic parameter error,
     * and swallowing it would swallow real payload errors too. So decide
     * **before sending**: what's to be deleted doesn't exist, which is
     * already the end state of this intent.
     */
    const onlyRemovals = isRemovalOnlyAttachedTpsl(req);
    if (onlyRemovals && !existing?.attachAlgoId) return;
    const body = buildOkxAmendAttachBody(req, meta, {
      ...(existing?.attachAlgoId
        ? { attachAlgoId: existing.attachAlgoId }
        : {}),
      ...(row.clOrdId ? { clOrdId: row.clOrdId } : {}),
    });
    const path = '/api/v5/trade/amend-order';
    const { status, body: envelope } = await this.postRaw<OkxAmendOrderData>(
      path,
      { instId, ordId: req.orderId, ...body },
      pre,
    );
    const r = envelope?.data?.[0];
    if (r && r.sCode !== '0') {
      /**
       * 51527 "At least 1 of the attached TP/SL orders does not exist": the
       * leg to delete doesn't exist on the exchange at all. When **the whole
       * request is deletion only**, that's the same end state as this
       * intent, so settle as success (same as cancelOrder's handling of
       * 51410), letting the caller clear the local leg as usual — this is
       * precisely the cleanup path for fake legs of the `registered:false`
       * kind (parent accepted, leg silently dropped); reporting it as
       * "upstream unavailable" would keep the user retrying with the fake leg
       * stuck on the panel forever.
       *
       * If any part of the request is a **set** (add / reprice), it can't be
       * settled as success: that part didn't take effect, so throw as usual.
       *
       * Complements the "decide before sending" gate above: this one covers
       * **attachAlgoId present, but the named leg is already gone** (the
       * other leg still exists, so the gate above let it through).
       */
      if (r.sCode === '51527' && onlyRemovals) return;
      throw okxAmendRejectError(r);
    }
    if (envelope?.code !== '0' || !r) {
      throw (
        okxResponseError(status, envelope, path) ??
        new ExchangeUnavailableError('okx', `okx amend failed: http ${status}`)
      );
    }
  }
  async cancelOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<void> {
    if (!id.orderId && !id.clientOrderId) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'cancelOrder requires orderId or clientOrderId',
      );
    }
    const path = '/api/v5/trade/cancel-order';
    const instId = refToOkxInstId(ref);
    await this.withOrderAddress(id, async (addr) => {
      const { status, body: envelope } = await this.postRaw<OkxCancelOrderData>(
        path,
        { instId, ...addr },
      );

      // Same shape as placing: on failure the envelope code is 1 (msg only a
      // vague "All operations failed"); the real reason is in
      // data[0].sCode/sMsg
      const row = envelope?.data?.[0];
      if (row && row.sCode !== '0') {
        const rejected = okxCancelRejectError(row);
        if (rejected) throw rejected;
        // 51410 already being canceled: same end state as this intent,
        // treated as success
        return;
      }
      if (envelope?.code !== '0' || !row) {
        // Codes for "no longer live" like expired contract (51027) surface at
        // the envelope level (data empty, no sCode to read); translated to
        // OrderGoneError on the same basis as order queries, otherwise this
        // order could never be canceled
        const failure =
          okxResponseError(status, envelope, path) ??
          new ExchangeUnavailableError(
            'okx',
            `okx cancel failed: http ${status}`,
          );
        throw okxOrderGoneError(failure, id.orderId ?? id.clientOrderId ?? '');
      }
    });
  }
  /**
   * Order query (GET /api/v5/trade/order): the read source for terminal
   * state reconciliation — whether an order that left the pending list
   * filled or was canceled can only be answered here. OKX keeps completed
   * orders for only 7 days; earlier queries report OrderGoneError just like
   * "order does not exist", and the upper layer decides the fallback basis.
   */
  async getOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<Order> {
    if (!id.orderId && !id.clientOrderId) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'getOrder requires orderId or clientOrderId',
      );
    }
    const instId = refToOkxInstId(ref);
    const raw = await this.withOrderAddress(id, async (addr) => {
      let rows: OkxPendingOrderRaw[];
      try {
        rows = await this.get<OkxPendingOrderRaw>('/api/v5/trade/order', {
          instId,
          ...addr,
        });
      } catch (err) {
        // 51603 order does not exist (including beyond the 7-day retention
        // window) / 51027 contract expired: to the upper layer it's "no
        // longer live", not a failure
        if (err instanceof ExchangeUnavailableError) {
          throw okxOrderGoneError(err, id.orderId ?? id.clientOrderId ?? '');
        }
        throw err;
      }
      const first = rows[0];
      if (!first) {
        throw new OrderGoneError(
          'okx',
          `okx order not found: ${id.orderId ?? id.clientOrderId}`,
        );
      }
      return first;
    });
    // Audit M4: when the contract value can't be found in the contract table
    // (expired and delisted / environment mismatch), no more fallback to 1 —
    // a fallback quantity would be inflated 100× (OKX option ctVal is
    // 0.01/0.1); reconciliation would write the snapshot back from it, and
    // the snapshot would feed back into close order sizes. Instead fail
    // closed and throw, letting the caller handle it as "not fetched".
    // SWAP and OPTION share this method, and perps shouldn't use a wrong
    // multiplier either, so no branching by instType.
    let multiplier: string;
    try {
      multiplier = (await this.instrumentMeta(ref, instId)).multiplier;
    } catch (err) {
      // Contract not in the contract table (instrumentMeta reports
      // INSTRUMENT_NOT_FOUND) → metadata unavailable; everything else (auth
      // failure / network / rate limit / upstream error) keeps its original
      // error type — its semantics shouldn't be rewritten
      throw err instanceof InvalidOrderError
        ? this.contractMetaUnavailable(instId, 'order')
        : err;
    }
    const order = mapPendingOrder(raw, multiplier, this.brokerCode);
    if (!order) {
      throw new ExchangeUnavailableError(
        'okx',
        `okx order market type not supported: ${raw.instType} ${instId}`,
      );
    }
    return order;
  }
  async getOpenOrders(type?: MarketType): Promise<Order[]> {
    // Same basis as positions: only integrated perp/option (spot resting
    // orders aren't integrated)
    const instType = type ? INST_TYPE_BY_MARKET[type] : undefined;
    if (type && !instType) return [];
    // 100 per page, silently truncated: must page by the ordId cursor,
    // otherwise the 101st resting order doesn't exist for upper layers
    const rows = await this.getPaged<OkxPendingOrderRaw>(
      '/api/v5/trade/orders-pending',
      instType ? { instType } : undefined,
      (r) => r.ordId,
      // Full snapshot read: a partial list would make downstream judge missed
      // orders as gone (see getPaged)
      { mode: 'throw', what: 'open_orders' },
    );
    const known = rows.filter((r) => POSITION_MARKET_TYPES[r.instType]);
    if (known.length === 0) return [];
    const metas = await this.contractMetas(known);
    return known.flatMap((r) => {
      // Audit M4: same as getPositions — missing multiplier or inverse perp
      // fails closed; no faked quantity
      const meta = this.assertLinearMeta(
        r.instId,
        metas.get(r.instId),
        'open-order',
        r.instType,
      );
      return mapPendingOrder(r, meta.multiplier, this.brokerCode) ?? [];
    });
  }
  /**
   * Recent fills. **Two endpoints, split by `deep`**:
   * - default `/api/v5/trade/fills` — keeps only the last **3 days**, rate
   *   limit 60/2s; used by incremental rounds;
   * - `deep: true` uses `/api/v5/trade/fills-history` — last **3 months**,
   *   rate limit 10/2s.
   *
   * Why the latter is required: the local fills table is the lot ledger's
   * only upstream, and once the incremental cursor falls 3 days behind (user
   * doesn't open the app for days, account drops out of the scheduled scan
   * set, sync keeps failing), those fills are **permanently unrecoverable**
   * from the 3-day window — the ledger can only patch genesis / force
   * write-off to `pnl_basis=unknown`, and reviews show "无法归因" (can't
   * attribute) from then on. The deep tier isn't meant to run every round;
   * it's for the first-round backfill and catching up when "too far behind"
   * (the check is in the caller; see fillsLookbackMs).
   *
   * `since` is passed as the begin parameter for the exchange to filter,
   * rather than fetched and filtered locally: the paging cap is in **pages**,
   * and filtering locally wastes that budget on rows long unwanted.
   */
  async getFills(params: {
    since: number;
    until?: number;
    type?: MarketType;
    deep?: boolean;
  }): Promise<Fill[]> {
    const instType = params.type ? INST_TYPE_BY_MARKET[params.type] : undefined;
    if (params.type && !instType) return [];
    const rows = await this.getPaged<OkxFillRaw>(
      params.deep ? '/api/v5/trade/fills-history' : '/api/v5/trade/fills',
      {
        ...(instType ? { instType } : {}),
        ...(params.since > 0
          ? { begin: String(Math.floor(params.since)) }
          : {}),
        // `end` (ms, per the fills / fills-history parameter tables): lets a
        // caller reach an old window before the page cap runs out
        ...(params.until !== undefined
          ? { end: String(Math.floor(params.until)) }
          : {}),
      },
      (r) => r.billId,
      // Incremental history read: the few rows missed come back next round via
      // since; a partial list is usable
      { mode: 'warn' },
    );
    const known = rows.filter((r) => POSITION_MARKET_TYPES[r.instType]);
    if (known.length === 0) return [];
    const metas = await this.contractMetas(known);
    return known.flatMap((r) => {
      // Same fail-closed as audit M4: no multiplier, no conversion — never a
      // fake quantity from a fallback of 1
      const meta = this.assertLinearMeta(
        r.instId,
        metas.get(r.instId),
        'fill',
        r.instType,
      );
      return mapOkxFill(r, meta.multiplier, this.brokerCode) ?? [];
    });
  }

  /**
   * Order history (terminal orders). **Two endpoints, split by `deep`**, for
   * the same reason as getFills:
   * - `/api/v5/trade/orders-history` — last **7 days**, rate limit 40/2s;
   * - `deep: true` → `/api/v5/trade/orders-history-archive` — last
   *   **3 months**, 20/2s.
   *
   * ## It solves "child orders placed by the exchange"
   * When Hoko's attached TP/SL / plan orders on the exchange trigger, the
   * exchange generates an execution order itself: it's not in our orders
   * table and its `clOrdId` is empty, so its fills match no local order row
   * → they're labeled as fills from elsewhere (`source='external'`) and
   * filtered out of the panel by default. The stop-loss the user set in Hoko
   * took out the position, yet nothing shows up in the app.
   *
   * The only thing on that order that can claim it back is
   * **`algoClOrdId`** (= the `attachAlgoClOrdId` sent at placement / the
   * plan order's `algoClOrdId`, both Hoko clientOrderIds), and **the fills
   * endpoint doesn't return this field** — hence this extra order query.
   *
   * ## ⚠️ The deep tier **doesn't return algoClOrdId** (measured on demo
   * 2026-09-12)
   * The official docs list `algoClOrdId` in both the orders-history and
   * orders-history-archive response tables, but measured **only the shallow
   * tier provides it**: same account, same batch of orders, 5 of 77 shallow
   * rows carry it, **0** of 199 deep rows.
   *
   * So the deep tier can't replace the shallow tier: to claim child orders
   * the caller must **always also hit the shallow tier** (see
   * planOrderHistoryPasses in api/lib/history-window.ts). The deep tier's
   * value is coverage and order kind (`category`), not the key.
   *
   * Returns the same `Order` shape as getOpenOrders (plus
   * `algoClientOrderId` and `kind`), with multiplier conversion and Broker
   * prefix stripping all on the same basis.
   */
  async getOrderHistory(params: {
    since: number;
    type?: MarketType;
    deep?: boolean;
  }): Promise<Order[]> {
    const instType = params.type ? INST_TYPE_BY_MARKET[params.type] : undefined;
    // instType is a **required** parameter of both endpoints; if the product
    // type can't be determined, don't send this request
    if (!instType) return [];
    /**
     * ⚠️ **No `begin`** (measured on demo 2026-09-15; the docs say nothing):
     * once `orders-history` and `orders-history-archive` get a `begin`, the
     * response flips from the default **descending** (newest first) to
     * **ascending** (oldest first) — while the paging cursor `after` means
     * "older data". Combined, paging continues from the window's oldest page
     * toward even older, and **the newest few orders are never read**:
     * measured, the newest of this account's 199 rows stopped at 4 hours
     * ago, the child order just taken out by a stop-loss never appeared once,
     * so claiming on OKX silently fails for **any account with hundreds of
     * historical orders**.
     *
     * Switched to "no time filter + descending paging + stop once past the
     * window start": relies only on the documented default order and `after`
     * semantics, and the first page gets the newest batch — exactly what
     * claiming needs most. Window filtering moves local (the `since` filter
     * below).
     *
     * `fills` isn't affected: measured the same day, it stays descending
     * with `begin`; that path is unchanged.
     */
    const rows = await this.getPaged<OkxPendingOrderRaw>(
      params.deep
        ? '/api/v5/trade/orders-history-archive'
        : '/api/v5/trade/orders-history',
      { instType },
      (r) => r.ordId,
      // Incremental history read, like getFills: a partial list is usable,
      // the rest comes back next round via since.
      // **Must not use throw** — this isn't a full snapshot read; downstream
      // doesn't judge gone from it
      { mode: 'warn' },
      params.since > 0
        ? { since: params.since, ts: (r) => Number(r.cTime) || 0 }
        : undefined,
    );
    const known = rows.filter(
      (r) =>
        POSITION_MARKET_TYPES[r.instType] &&
        // Time-window filter moved local (why it can't go to `begin` is
        // explained above)
        (params.since <= 0 || (Number(r.cTime) || 0) >= params.since),
    );
    if (known.length === 0) return [];
    const metas = await this.contractMetas(known);
    return known.flatMap((r) => {
      /**
       * **This must not fail closed** (unlike getOpenOrders / getFills).
       *
       * Order history mostly holds expired contracts that are already
       * delisted (options, futures), for which `contractMetas` can't find a
       * multiplier. Failing closed on the resting-order and fill paths is
       * right — a wrong quantity would show a fake position on the panel;
       * here the quantity only displays one history row, and throwing away
       * **the whole claim batch** (including stop-loss child orders waiting
       * to be claimed) over one old order without a multiplier costs far
       * more. If unavailable, skip this row and warn.
       */
      const meta = metas.get(r.instId);
      /**
       * Inverse contracts are still rejected (the multiplier meaning doesn't
       * hold; see assertLinearMeta) — but **options are exempt**: OKX option
       * ctType denotes margin currency, not face value, and `inverse` just
       * means coin-margined (the BTC-USD-* family, the one this product
       * actually trades). Without the branch, coin-margined options' order
       * history would be dropped entirely, and not a single delivery /
       * liquidation execution order could be claimed back.
       */
      if (meta?.inverse && r.instType !== 'OPTION') {
        this.logger?.warn('okx order history row skipped (inverse contract)', {
          instId: r.instId,
          ordId: r.ordId,
        });
        return [];
      }
      /**
       * Not found in the contract table (expired and delisted) **doesn't skip
       * the whole row**: delivery orders by definition happen on delisted
       * instIds, so skipping them would make option-side claiming a dead
       * letter. Option multipliers are borrowed by instFamily from a live
       * contract in the same family (OKX options in one family share ctVal:
       * BTC-USD is always 0.01 BTC); only if none is available, convert at 1
       * and warn — this row is only used for claiming and kind labeling,
       * never for positions.
       */
      if (!meta) {
        const multiplier = familyMultiplier(metas, r.instId);
        this.logger?.warn('okx order history row without contract meta', {
          instId: r.instId,
          ordId: r.ordId,
          multiplier: multiplier ?? '1',
        });
        return mapPendingOrder(r, multiplier ?? '1', this.brokerCode) ?? [];
      }
      return mapPendingOrder(r, meta.multiplier, this.brokerCode) ?? [];
    });
  }

  /**
   * Settlement entries for option expiry delivery / exercise
   * (GET /api/v5/account/bills; OKX keeps only 7 days).
   *
   * ⚠️ Endpoint field semantics follow the official docs and haven't been
   * smoke-tested against a real key (details in the OkxBillRaw comment).
   * Only instType=OPTION + begin is sent; the delivery / exercise category
   * (subType 170/171/172) is filtered locally — no type/subType parameter:
   * the docs outsource the category mapping to the "Get bill types"
   * endpoint, and rather than bet on a possibly wrong type number that the
   * exchange silently filters to empty, page through a few more regular
   * trading bills (option bill volume in a 7-day window is small; the paging
   * cap is backstopped as in getPaged).
   *
   * Any single row that fails to parse is skipped with a warn, never letting
   * the delivery fetch sink the main sync path; when the contract multiplier
   * is unavailable (expired contracts are often delisted), that row's
   * quantity is left empty and pnl is booked as usual.
   */
  async getOptionSettlements(params: {
    since: number;
  }): Promise<OptionSettlementRecord[]> {
    const rows = await this.getPaged<OkxBillRaw>(
      '/api/v5/account/bills',
      {
        instType: 'OPTION',
        ...(params.since > 0
          ? { begin: String(Math.floor(params.since)) }
          : {}),
      },
      (r) => r.billId,
      { mode: 'warn' }, // incremental history read, like getFills
    );
    const hits = rows.filter((r) => isOkxOptionSettlementSubType(r.subType));
    if (hits.length === 0) return [];
    // Multiplier is best-effort: expired contracts are mostly delisted from
    // the contract table, so quantity is left empty if unavailable.
    // Not via assertLinearMeta's fail-closed — that would swallow the whole
    // batch of settlement entries, while pnl (the reason this table exists)
    // doesn't need a multiplier at all.
    let metas = new Map<string, OkxInstMeta>();
    try {
      metas = await this.contractMetas(hits);
    } catch (e) {
      this.logger?.warn('okx settlement contract metas unavailable', {
        message: e instanceof Error ? e.message : String(e),
      });
    }
    return hits.flatMap((r) => {
      const meta = metas.get(r.instId);
      const rec = mapOkxSettlementBill(
        r,
        // An inverse contract's multiplier meaning doesn't hold (see
        // OkxInstMeta.inverse); likewise left empty
        meta && !meta.inverse ? meta.multiplier : undefined,
      );
      if (!rec) {
        this.logger?.warn('okx settlement bill unmappable, skipped', {
          billId: r.billId,
          instId: r.instId,
          subType: r.subType,
        });
        return [];
      }
      return [rec];
    });
  }

  /**
   * Funding fee entries already incurred (bill category 8, subType
   * 173/174).
   *
   * Deliberately separate from `getFundingRate` (current rate): the rate
   * reprices every 8 hours, and multiplying the current value by holding
   * time gives not "funding paid" but a coincidence. The review page would
   * rather mark "不含资金费" (funding not included) than fill the gap with an
   * estimate.
   */
  async getFundingHistory(params: {
    since: number;
    type?: MarketType;
    strict?: boolean;
  }): Promise<FundingPayment[]> {
    const instType = params.type ? INST_TYPE_BY_MARKET[params.type] : 'SWAP';
    const rows = await this.getPaged<OkxBillRaw>(
      '/api/v5/account/bills',
      {
        ...(instType ? { instType } : {}),
        ...(params.since > 0
          ? { begin: String(Math.floor(params.since)) }
          : {}),
      },
      (r) => r.billId,
      // Incremental history read, like getFills; strict callers record
      // coverage and must hear about a short read (see the interface)
      params.strict ? { mode: 'throw', what: 'funding' } : { mode: 'warn' },
    );
    return rows.flatMap((r) => {
      if (!isOkxFundingSubType(r.subType)) return [];
      const rec = mapOkxFundingBill(r);
      if (!rec) {
        // A strict caller records "complete" coverage from this read; a bill
        // dropped here would then read as "paid none" at that settlement
        if (params.strict) {
          throw new ExchangeUnavailableError(
            'okx',
            `okx funding bill unmappable: billId=${r.billId} instId=${r.instId}`,
            { code: 'funding_unmappable' },
          );
        }
        this.logger?.warn('okx funding bill unmappable, skipped', {
          billId: r.billId,
          instId: r.instId,
          subType: r.subType,
        });
        return [];
      }
      return [rec];
    });
  }

  /**
   * Perp position lifecycles updated since `since` (#1283).
   *
   * Paged newest-first by `after` = uTime (the endpoint's own cursor; rows
   * sharing a uTime all come back in the same page, per the parameter
   * table, so the boundary can't split them). `before` is not used to
   * bound the window: same reason as getOrderHistory — stop on the first
   * page older than `since` instead.
   */
  async getPositionHistory(params: {
    since: number;
    signal?: AbortSignal;
  }): Promise<PositionHistoryRecord[]> {
    const since = Math.max(
      Math.floor(params.since),
      Date.now() - OKX_POSITION_HISTORY_RETENTION_MS,
    );
    const rows = await this.getPaged<OkxPositionHistoryRaw>(
      '/api/v5/account/positions-history',
      { instType: 'SWAP' },
      (r) => r.uTime,
      { mode: 'throw', what: 'position_history' },
      { since, ts: (r) => Number(r.uTime) },
      OKX_POSITION_HISTORY_MAX_PAGES,
      params.signal,
    );
    const inWindow = rows.filter((r) => Number(r.uTime) >= since);
    if (inWindow.length === 0) return [];
    const metas = await this.contractMetas(inWindow);
    return inWindow.flatMap((r) => {
      const meta = metas.get(r.instId);
      // Unlike positions/fills this doesn't fail closed: quantities are
      // informational here and simply omitted (see mapOkxPositionHistory)
      const multiplier = meta && !meta.inverse ? meta.multiplier : undefined;
      const rec = mapOkxPositionHistory(r, multiplier);
      if (!rec) {
        this.logger?.warn('okx position history unmappable, skipped', {
          posId: r.posId,
          instId: r.instId,
          type: r.type,
        });
        return [];
      }
      return [rec];
    });
  }

  /**
   * Trading account transfers in/out (#230). `/account/bills` only records
   * the trading account — the same account as the `/account/balance` that
   * getBalances reads; on-chain deposits land in the funding account and
   * only count once moved in, so the bases align naturally (category
   * choices in OKX_TRANSFER_SUB_TYPES).
   *
   * Requested by type rather than fetching everything to filter locally: an
   * account with many trades today can have hundreds of trading bills a
   * day, while these two categories usually number a handful a day.
   * Truncation is handled as throw (contract in the interface comment).
   */
  async getAccountTransfers(params: {
    since: number;
  }): Promise<AccountTransfer[]> {
    const out: AccountTransfer[] = [];
    for (const type of OKX_TRANSFER_BILL_TYPES) {
      const rows = await this.getPaged<OkxBillRaw>(
        '/api/v5/account/bills',
        { type, begin: String(Math.floor(params.since)) },
        (r) => r.billId,
        { mode: 'throw', what: 'transfers' },
      );
      for (const r of rows) {
        const rec = mapOkxTransferBill(r);
        if (rec) out.push(rec);
      }
    }
    return out;
  }

  // ---------- Conditional orders (native order-algo trigger) ----------

  /**
   * Plan order = OKX trigger order (POST /trade/order-algo,
   * ordType=trigger).
   * The trigger direction isn't sent: OKX infers it from the trigger price's
   * position relative to the current price at placement
   * (req.trigger.direction only expresses the caller's intent; see
   * core/requests).
   * Idempotency: algoClOrdId uniqueness is guaranteed by the exchange, and
   * resubmissions are rejected (51065); the upper layer shows "勿重复下单"
   * (don't place duplicate orders) based on DUPLICATE_CLIENT_ORDER_ID.
   */
  async placeConditionalOrder(
    req: PlaceConditionalOrderRequest,
  ): Promise<ConditionalOrder> {
    const instId = refToOkxInstId(req.ref);
    const pre = this.preWrite();
    const meta = await this.instrumentMeta(req.ref, instId, pre);
    // Option tdMode is tightly bound to account mode (mismatch rejected with
    // 51010): same resolution as placeOrder. Without this step, option
    // trigger orders on acctLv=1/3/4 accounts are always rejected — and it's
    // the kind of failure that **may only surface at the moment of
    // trigger**, harder to debug than a rejected parent order.
    if (req.ref.marketType === 'option') {
      req = {
        ...req,
        marginMode: resolveOkxOptionTdMode(
          await this.accountLevel(pre),
          req.marginMode,
        ),
      };
    }
    // Perp + hedge mode: posSide derived the same way as placeOrder
    let positionSide = req.positionSide;
    if (req.ref.marketType === 'perp' && !positionSide) {
      const posMode = await this.positionMode(pre);
      // A reduce-only plan order in net mode is always rejected with 51205
      // (see planReduceOnlySupported): reject before going out, saving a
      // round trip and sparing the guesswork from a "what did the exchange
      // reject" log
      if (posMode === 'net_mode' && req.reduceOnly) {
        throw new InvalidOrderError(
          'okx',
          'REDUCE_ONLY_UNSUPPORTED',
          'okx net_mode: trigger orders do not accept reduceOnly (51205)',
        );
      }
      if (posMode === 'long_short_mode') {
        const opening = !req.reduceOnly;
        positionSide =
          req.side === 'buy'
            ? opening
              ? 'long'
              : 'short'
            : opening
              ? 'short'
              : 'long';
      }
    }
    const body = buildOkxAlgoOrderBody(
      { ...req, positionSide },
      instId,
      meta,
      this.brokerCode,
    );
    const path = '/api/v5/trade/order-algo';
    const { status, body: envelope } = await this.postRaw<OkxAlgoOrderData>(
      path,
      body,
      pre,
    );
    const row = envelope?.data?.[0];
    if (row && row.sCode !== '0') throw okxPlaceRejectError(row, 'algo order');
    if (envelope?.code !== '0' || !row) {
      // Same handling as placeOrder: 50123 must tell a key without permission
      // from an unsupported account mode
      if (envelope?.code === '50123') {
        throw await this.accountModeError(req.ref.marketType, envelope.msg);
      }
      throw (
        okxResponseError(status, envelope, path) ??
        new ExchangeUnavailableError(
          'okx',
          `okx algo order failed: http ${status}`,
        )
      );
    }
    return {
      ref: req.ref,
      conditionalOrderId: row.algoId,
      clientOrderId: req.clientOrderId,
      status: 'active',
      request: { ...req, positionSide },
      ...(req.attached ? { attached: req.attached } : {}),
      createdTs: Date.now(),
    };
  }

  async cancelConditionalOrder(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<void> {
    const path = '/api/v5/trade/cancel-algos';
    const { status, body: envelope } = await this.postRaw<{
      algoId: string;
      sCode: string;
      sMsg: string;
    }>(path, [{ algoId: conditionalOrderId, instId: refToOkxInstId(ref) }]);
    const row = envelope?.data?.[0];
    if (row && row.sCode !== '0') {
      // Already triggered / canceled / nonexistent: not a failure to the panel
      // user; refreshing the list is enough
      if (
        OKX_ALGO_GONE_CODES.has(row.sCode) ||
        /not exist|already|canceled|cancelled/i.test(row.sMsg ?? '')
      ) {
        throw new OrderGoneError(
          'okx',
          `okx algo not cancelable ${row.sCode}: ${row.sMsg}`,
          { code: row.sCode, message: row.sMsg },
        );
      }
      throw new ExchangeUnavailableError(
        'okx',
        `okx algo cancel rejected ${row.sCode}: ${row.sMsg}`,
        { code: row.sCode, message: row.sMsg },
      );
    }
    if (envelope?.code !== '0' || !row) {
      throw (
        okxResponseError(status, envelope, path) ??
        new ExchangeUnavailableError(
          'okx',
          `okx algo cancel failed: http ${status}`,
        )
      );
    }
  }

  /**
   * Amend a resting plan order (trigger type). `/trade/amend-algos`.
   *
   * **cxlOnFail is never sent (= false)**. It means "if the amend fails,
   * cancel the order" — for a resting stop-loss, that turns "the price
   * change didn't go through" into "you now have no stop-loss". Keeping the
   * original order on a failed amend is the only acceptable failure shape on
   * this path.
   *
   * `newSz` is sent **only when the caller explicitly asks to change
   * quantity**: sz is in contracts, and converting the snapshot's base
   * quantity back to contracts and resending it can silently change an
   * order's quantity through rounding.
   *
   * ## "Send only what changes" is right — the docs' two "required"s don't
   * hold (measured 2026-09-09)
   *
   * The **plan order** parameter table of
   * `algo-trading.md#post-amend-algo-order` marks both `newTriggerPx` and
   * `newOrdPx` as "是（必须）" (required) (only the TP/SL table makes them
   * all optional), and a change to "the trigger branch always sends both"
   * was proposed based on it. But the endpoint's own **request example**
   * only sends `{algoId, newSz, instId}`; example and table contradict each
   * other, so it was run for real on smoke-okx-master
   * (`scripts/probe-okx-amend-algos-trigger.ts`, BTC-USDT-SWAP, reading back
   * orders-algo-pending after every amend):
   * - only `newSz` → `sCode=0`, quantity changed, trigger price and order
   *   price preserved;
   * - only `newTriggerPx` → changed, order price preserved;
   * - only `newOrdPx` → changed, trigger price preserved;
   * - a market-execution order (ordPx=-1) with only `newTriggerPx` →
   *   changed, still market.
   *
   * I.e. the two fields are **neither required nor reset when omitted**, and
   * `sCode=0` is a real acceptance, not "accept and drop". Always sending
   * both would require callers to also hand over "current trigger price /
   * current order price", and failing that, reject locally — trading a
   * nonexistent problem for a new failure path.
   * `newTriggerPxType` was likewise measured to be preserved when omitted
   * (placed with `mark` trigger, changed only the price, read back still
   * mark).
   */
  async amendConditionalOrder(
    req: AmendConditionalOrderRequest,
  ): Promise<void> {
    if (
      req.newTriggerPrice === undefined &&
      req.newPrice === undefined &&
      req.newQuantity === undefined &&
      req.newExecution === undefined &&
      req.newTriggerSource === undefined
    ) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'amendConditionalOrder requires at least one new value',
      );
    }
    /**
     * On OKX the execution mode **has no field of its own**; it's encoded in
     * the order price: `newOrdPx = -1` means a market order (verbatim from
     * that row of the docs' `amend-algos` plan order parameter table). So
     * "switch to market" = send `-1`, "switch to limit" = send that price,
     * rather than finding another parameter.
     *
     * Switching to limit without a price is the caller's fault, not the
     * exchange's (a market order has no order price to inherit): reject
     * locally, rather than letting it become a `51000 参数错误` (parameter
     * error).
     */
    const execNext = req.newExecution ?? req.execution;
    if (execNext === 'limit' && req.newExecution !== undefined) {
      if (req.newPrice === undefined) {
        throw new InvalidOrderError(
          'okx',
          'UNKNOWN',
          'amendConditionalOrder: switching to limit requires newPrice',
        );
      }
    }
    const instId = refToOkxInstId(req.ref);
    const pre = this.preWrite();
    const meta = await this.instrumentMeta(req.ref, instId, pre);
    const newOrdPx =
      execNext === 'market'
        ? // Send -1 only when **this amend really turns it into market**.
          // Echoing it back as is would amend one field for nothing (same
          // basis as newSz below: unsent fields were measured to be
          // preserved)
          req.newExecution === 'market'
          ? '-1'
          : undefined
        : req.newPrice !== undefined
          ? roundToStep(req.newPrice, priceTickSz(meta, req.newPrice))
          : undefined;
    await this.postAmendAlgos(
      {
        instId,
        algoId: req.conditionalOrderId,
        ...(req.newTriggerPrice !== undefined
          ? {
              newTriggerPx: roundTriggerToStep(
                req.newTriggerPrice,
                priceTickSz(meta, req.newTriggerPrice),
                req.triggerDirection === 'risesTo',
              ),
            }
          : {}),
        ...(newOrdPx !== undefined ? { newOrdPx } : {}),
        // Omitted means preserved (see the measurement above), so only sent
        // when really changing source
        ...(req.newTriggerSource !== undefined
          ? { newTriggerPxType: req.newTriggerSource }
          : {}),
        ...(req.newQuantity !== undefined
          ? { newSz: baseQtyToContracts(req.newQuantity, meta) }
          : {}),
      },
      pre,
    );
  }

  /**
   * Amend the TP/SL **attached** to a resting plan order: the same
   * `/trade/amend-algos`, using the `attachAlgoOrds` set of fields (the plan
   * order's own trigger price goes via newTriggerPx; see the previous
   * method).
   *
   * Three differences from the "regular resting order" path
   * (`amendAttachedTpsl`):
   * - **No need to query the order for attachAlgoId first**: an algo order's
   *   attached legs aren't independent objects; `amend-algos` locates the
   *   parent directly by algoId;
   * - trigger price and order price are **required as a pair** (docs:
   *   "如果填写此参数，必须填写止盈委托价" (if this is set, the TP order
   *   price must be set)), so `newXxOrdPx` is always sent, `-1` for market
   *   execution;
   * - removal (`'remove'`, #1666) sends `0` for trigger and order price;
   *   callers only remove a leg they just read back, so the two 51000/51527
   *   fallbacks aren't needed.
   *
   * Measured on demo 2026-09-13 (scripts/probe-okx-amend-algos-attach.ts):
   * sending one leg preserves the other as is, sending both amends both,
   * omitting the trigger price type preserves it. Rerun it before changing
   * this method.
   */
  async amendConditionalAttachedTpsl(
    req: AmendConditionalAttachedTpslRequest,
  ): Promise<void> {
    if (req.takeProfit === undefined && req.stopLoss === undefined) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'amendConditionalAttachedTpsl requires takeProfit or stopLoss',
      );
    }
    const instId = refToOkxInstId(req.ref);
    const pre = this.preWrite();
    const meta = await this.instrumentMeta(req.ref, instId, pre);
    await this.postAmendAlgos(
      {
        instId,
        algoId: req.conditionalOrderId,
        attachAlgoOrds: [buildOkxAmendAlgoAttachLeg(req, meta)],
      },
      pre,
    );
  }

  /**
   * Amend a set of resting protection legs (oco / conditional). The same
   * `/trade/amend-algos` with a different set of fields — OKX splits "plan
   * order trigger price" and "protection leg TP/SL trigger price" into two
   * sets of parameter names, and both legs of one order share an algoId.
   *
   * Directional rounding of trigger prices depends on **the leg**, not on a
   * direction passed by the caller: TP is on the position's profit side, SL
   * on its loss side, and position direction isn't available here. So always
   * `nearest` (roundToStep) — protection leg trigger prices are derived by
   * the strategy and already aligned by direction upstream (see
   * api/lib/perp-tpsl.ts); rounding directionally again here could push them
   * the wrong way.
   */
  async amendPositionTpsl(req: AmendPositionTpslRequest): Promise<void> {
    const tp = req.takeProfit;
    const sl = req.stopLoss;
    const empty = (l: AmendPositionTpslLeg | undefined) =>
      l?.triggerPrice === undefined &&
      l?.price === undefined &&
      l?.execution === undefined;
    if (empty(tp) && empty(sl)) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'amendPositionTpsl requires at least one new value',
      );
    }
    const instId = refToOkxInstId(req.ref);
    const pre = this.preWrite();
    const meta = await this.instrumentMeta(req.ref, instId, pre);
    const px = (v: string) => roundToStep(v, priceTickSz(meta, v));
    /**
     * The order price cell carries both "price" and "execution mode", and
     * **`0` on the same field deletes the leg** (docs:
     * "如果止盈触发价或者委托价为 0，那代表删除止盈" (a TP trigger or order
     * price of 0 deletes the TP)). So there are only three valid outputs, no
     * fourth:
     * - `execution: 'market'` → `-1` (market TP/SL);
     * - `execution: 'limit'`  → that price, which **must exist**; if it
     *   can't be given, reject locally;
     * - execution mode unchanged → the old basis: send the price if given,
     *   otherwise nothing.
     * If no positive number can be computed, better send nothing — never let
     * a 0 slip onto the wire; that would delete the protection leg.
     */
    const ordPx = (
      leg: AmendPositionTpslLeg | undefined,
      which: 'takeProfit' | 'stopLoss',
    ): string | undefined => {
      if (!leg) return undefined;
      if (leg.execution === 'market') return '-1';
      if (leg.execution === 'limit' && leg.price === undefined) {
        throw new InvalidOrderError(
          'okx',
          'UNKNOWN',
          `amendPositionTpsl: ${which} switching to limit requires price`,
        );
      }
      if (leg.price === undefined) return undefined;
      const v = px(leg.price);
      if (!(Number(v) > 0)) {
        throw new InvalidOrderError(
          'okx',
          'UNKNOWN',
          `amendPositionTpsl: ${which} order price rounds to 0（0 在 OKX 上是删除该腿）`,
        );
      }
      return v;
    };
    const tpOrdPx = ordPx(tp, 'takeProfit');
    const slOrdPx = ordPx(sl, 'stopLoss');
    await this.postAmendAlgos(
      {
        instId,
        algoId: req.orderId,
        ...(tp?.triggerPrice !== undefined
          ? { newTpTriggerPx: px(tp.triggerPrice) }
          : {}),
        ...(tpOrdPx !== undefined ? { newTpOrdPx: tpOrdPx } : {}),
        // Trigger price type is independent of price: changing source doesn't
        // require changing the price (the two lines are of the same
        // magnitude; what changes is which price it's judged by)
        ...(tp?.triggerSource !== undefined
          ? { newTpTriggerPxType: tp.triggerSource }
          : {}),
        ...(sl?.triggerPrice !== undefined
          ? { newSlTriggerPx: px(sl.triggerPrice) }
          : {}),
        ...(slOrdPx !== undefined ? { newSlOrdPx: slOrdPx } : {}),
        ...(sl?.triggerSource !== undefined
          ? { newSlTriggerPxType: sl.triggerSource }
          : {}),
      },
      pre,
    );
  }

  /**
   * Remove a set of resting protection legs: **amend the trigger price to
   * `0`**, not cancel-algos.
   *
   * OKX's amend docs are clear: `newTpTriggerPx` (or order price) of `0`
   * **deletes the TP**, `newSlTriggerPx` of `0` deletes the SL. Measured on
   * demo 2026-09-09, holding at both stages:
   * - resting order (parent unfilled): pass 0 in `amend-order`'s
   *   attachAlgoOrds; after deleting the TP the SL remains as is; passing 0
   *   for both makes `attachAlgoOrds` read back empty;
   * - filled (legs are already a position-level oco): pass 0 to
   *   `amend-algos`, `sCode=0`, read-back leg count drops to zero.
   *
   * Why not cancel-algos: it cancels **the whole order together**, so
   * canceling the TP takes the SL along; passing 0 can delete just one leg
   * (the `legs` parameter). Historically there was a heavier reason too —
   * in the 2026-09-04 round cancel-algos always returned 51412, and OKX's
   * "撤销" (Cancel) button was disabled entirely because of it; a 2026-09-09
   * rerun of cancel-algos succeeded twice, showing 51412 was an environment
   * timeout at the time. Since the documented delete semantics are stable,
   * go with them rather than betting on whether that timeout comes back.
   */
  async cancelPositionTpsl(req: CancelPositionTpslRequest): Promise<void> {
    const legs = req.legs ?? ['takeProfit', 'stopLoss'];
    if (legs.length === 0) {
      throw new InvalidOrderError(
        'okx',
        'UNKNOWN',
        'cancelPositionTpsl requires at least one leg',
      );
    }
    await this.postAmendAlgos({
      instId: refToOkxInstId(req.ref),
      algoId: req.orderId,
      // Send 0 for trigger price and order price together: the docs say
      // either being 0 deletes the leg, and sending both avoids a half state
      // of "trigger price gone but order price still there" (sending both was
      // measured to be accepted)
      ...(legs.includes('takeProfit')
        ? { newTpTriggerPx: '0', newTpOrdPx: '0' }
        : {}),
      ...(legs.includes('stopLoss')
        ? { newSlTriggerPx: '0', newSlOrdPx: '0' }
        : {}),
    });
  }

  /**
   * Shared sending and rejection handling for the two amend entry points
   * (response shape same as place/cancel: the real reason is in data[0])
   */
  private async postAmendAlgos(
    body: Record<string, unknown>,
    pre?: PreWriteReads,
  ): Promise<void> {
    const path = '/api/v5/trade/amend-algos';
    const { status, body: envelope } = await this.postRaw<{
      algoId: string;
      algoClOrdId?: string;
      sCode: string;
      sMsg: string;
    }>(path, [body], pre);
    const row = envelope?.data?.[0];
    if (row && row.sCode !== '0') throw okxAlgoAmendRejectError(row);
    if (envelope?.code !== '0' || !row) {
      throw (
        okxResponseError(status, envelope, path) ??
        new ExchangeUnavailableError(
          'okx',
          `okx algo amend failed: http ${status}`,
        )
      );
    }
  }

  async getOpenConditionalOrders(
    type?: MarketType,
  ): Promise<ConditionalOrder[]> {
    const instType = type ? ALGO_PENDING_INST_TYPES[type] : undefined;
    if (type && !instType) return [];
    // Paged on the same basis as getOpenOrders; the cursor is algoId
    const rows = await this.getPaged<OkxAlgoPendingRaw>(
      '/api/v5/trade/orders-algo-pending',
      { ordType: 'trigger', ...(instType ? { instType } : {}) },
      (r) => r.algoId,
      // Full snapshot read: downstream rebuilds perp_plan_orders wholesale and
      // splits OCO groups from it (see getPaged)
      { mode: 'throw', what: 'plan_orders' },
    );
    const known = rows.filter((r) => POSITION_MARKET_TYPES[r.instType]);
    if (known.length === 0) return [];
    const metas = await this.contractMetas(known);
    return known.flatMap((r) => {
      // Same basis as audit M4: missing multiplier or inverse perp fails
      // closed; no faked quantity
      const meta = this.assertLinearMeta(
        r.instId,
        metas.get(r.instId),
        'algo-order',
        r.instType,
      );
      return mapOkxAlgoOrder(r, meta.multiplier, this.brokerCode) ?? [];
    });
  }

  /**
   * Plan order terminal state (`GET /api/v5/trade/order-algo?algoId=`;
   * answers for both live and historical).
   * Measured on demo: a canceled trigger order returns `state=canceled`,
   * `triggerTime=0`; a triggered one returns `effective` (child order in
   * `ordId`). `order_failed` (triggered but the child order was rejected) is
   * neither "canceled" nor "closed"; it lands as unknown so the caller falls
   * back to position evidence.
   */
  async getConditionalOrderState(
    _ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<ConditionalOrderState> {
    let rows: { state?: string }[];
    try {
      rows = await this.get<{ state?: string }>('/api/v5/trade/order-algo', {
        algoId: conditionalOrderId,
      });
    } catch (e) {
      if (e instanceof OrderGoneError) return 'unknown';
      throw e;
    }
    return mapOkxAlgoState(rows[0]?.state);
  }

  /**
   * Child orders placed after triggering (the same
   * `GET /api/v5/trade/order-algo`, additionally reading `ordIdList`; see
   * algo-trading.md#order-book-trading-algo-trading-get-algo-order-details).
   *
   * Two points copied from the docs; don't change them from memory:
   * - `ordIdList` is an **Array of strings**,
   *   "当止盈止损存在市价拆单时，会有多个" (multiple when a market TP/SL is
   *   split); the docs mark the
   *   `ordId` column "即将废弃" (to be deprecated), so it's only a fallback
   *   when ordIdList is empty;
   * - a chase order (trigger + chase) generates a **strategy order** on
   *   trigger, which lands in `subAlgoIdList`, not `ordIdList`. This repo
   *   doesn't place chase orders, so that column isn't read here — reading
   *   it would hand an algoId to getOrder as a regular order id, a
   *   guaranteed 404.
   *
   * State normalization reuses `mapOkxAlgoState` (same basis as OCO
   * reaping), but the caller's check should be `childOrderIds` non-empty:
   * `partially_effective` counts as `live` on that basis, while the child
   * order actually exists already.
   */
  async getConditionalOrderChildren(
    _ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<ConditionalOrderChildren> {
    let rows: { state?: string; ordId?: string; ordIdList?: string[] }[];
    try {
      rows = await this.get<{
        state?: string;
        ordId?: string;
        ordIdList?: string[];
      }>('/api/v5/trade/order-algo', { algoId: conditionalOrderId });
    } catch (e) {
      // Order gone = child orders can't be asked; honestly return unknown +
      // empty (**not** "not triggered")
      if (e instanceof OrderGoneError) {
        return { state: 'unknown', childOrderIds: [] };
      }
      throw e;
    }
    // Empty array = this algoId not found (unknown + empty; the caller waits
    // for the next round)
    return mapOkxAlgoChildren(rows[0] ?? {});
  }

  /**
   * Position-level TP/SL (resting protection legs).
   *
   * **Must query twice**: OKX's `ordType` doesn't accept a comma list, and
   * protection legs land in two order types by "how many are placed" —
   * TP only or SL only is `conditional`, both together is one `oco`. Query
   * only one and the other half shows as "unprotected" on the panel, which
   * is exactly the most dangerous direction of false report.
   *
   * No overlap with getOpenConditionalOrders (ordType=trigger): those are
   * entry plan orders, these are protection legs, and OKX really does put
   * them under different ordTypes.
   */
  async getPositionTpsl(type?: MarketType): Promise<PositionTpsl[]> {
    const instType = type ? ALGO_PENDING_INST_TYPES[type] : undefined;
    if (type && !instType) return [];
    /**
     * `conditional` and `oco` in one query (docs: these two support querying
     * together with an ASCII comma; other types only one at a time). Verified
     * on demo 2026-09-09 as "a union, not just the first token": after
     * placing a conditional order, querying `oco,conditional` returned it;
     * the reverse probe `oco,trigger` returned 51000, proving the parameter is
     * really validated, not ignored.
     *
     * After merging, the paging cap goes from "1000 rows per type" to "1000
     * rows combined" — exceeding it throws (the mode:'throw' below); it's
     * loud, never silently half.
     */
    const rows = (
      await this.getPaged<OkxAlgoPendingRaw>(
        '/api/v5/trade/orders-algo-pending',
        { ordType: 'conditional,oco', ...(instType ? { instType } : {}) },
        (r) => r.algoId,
        // Half the protection legs = the panel shows "unprotected"; thrown on
        // the same basis as Bitget, landing as "unknown"
        { mode: 'throw', what: 'position_tpsl' },
      )
    ).filter((r) => POSITION_MARKET_TYPES[r.instType]);
    if (rows.length === 0) return [];

    /**
     * The multiplier only converts contracts to base; **failing to get it
     * isn't fatal**: unlike order lists, quantity here is an annotation, and
     * the trigger price is what the user wants to see. So no
     * assertLinearMeta fail-closed — dropping all protection legs over one
     * annotation field would show "unprotected" on the panel, far worse than
     * one missing quantity. If unavailable, omit quantity (no faking; same
     * basis as audit M4).
     */
    const metas = await this.contractMetas(rows).catch(() => {
      this.logger?.warn('okx position tpsl: contract metas unavailable', {
        rows: rows.length,
      });
      return new Map<string, OkxInstMeta>();
    });

    const out: PositionTpsl[] = [];
    for (const r of rows) {
      const marketType = POSITION_MARKET_TYPES[r.instType];
      if (!marketType) continue;
      const meta = metas.get(r.instId);
      // Inverse contracts are rejected along the whole path (see
      // assertLinearMeta): not let through here either, so no protection leg
      // with an entirely different quantity basis shows up on the panel
      if (meta?.inverse) continue;
      const ref = okxInstIdToRef(r.instId, marketType);
      const quantity =
        meta && Number(r.sz) > 0
          ? mulDecimal(r.sz, meta.multiplier)
          : undefined;
      // Entry conditional orders aren't position protection legs (audit M2)
      if (!okxAlgoIsClosing(r)) continue;
      const legs = okxPositionTpslLegs(
        r,
        r.algoId,
        quantity,
        stripBrokerPrefix(r.algoClOrdId ?? '', this.brokerCode) || undefined,
        {
          ...(Number(r.cTime) > 0 ? { createdTs: Number(r.cTime) } : {}),
          // `state` takes the same values as the plan order read path (live |
          // pause): only an explicit pause counts; anything else (unreadable
          // included) isn't flagged — flagging unknown as paused is a false
          // alarm
          ...(r.state === 'pause' ? { paused: true } : {}),
          scope: okxTpslScope(r),
        },
      );
      if (legs.length === 0) continue;
      out.push({
        symbol: ref.symbol,
        ...(r.posSide === 'long' || r.posSide === 'short'
          ? { positionSide: r.posSide }
          : {}),
        legs,
      });
    }
    return out;
  }

  /**
   * Attached TP/SL read-back (see PrivateTradingClient.getAttachedTpslState).
   * Reads the order details via fetchOkxAttachedTpslState (first measured on
   * the option path, which no longer attaches natively — #1481).
   */
  async getAttachedTpslState(
    ref: InstrumentRef,
    orderId: string,
  ): Promise<{ takeProfit?: boolean; stopLoss?: boolean }> {
    return fetchOkxAttachedTpslState(this.credentials, ref, orderId, {
      endpoints: { rest: this.baseUrl },
      ...(this.signal ? { signal: this.signal } : {}),
    });
  }

  // ---------- Private streams (TODO: ws-private.ts) ----------

  watchOrders(): Subscription<Order> {
    throw new Error('TODO: OKX private WS watchOrders');
  }
  watchFills(): Subscription<Fill> {
    throw new Error('TODO: OKX private WS watchFills');
  }
  watchPositions(): Subscription<Position> {
    throw new Error('TODO: OKX private WS watchPositions');
  }
  watchBalances(): Subscription<Balance> {
    throw new Error('TODO: OKX private WS watchBalances');
  }
  watchStatus(): Subscription<ConnectionStatus> {
    throw new Error('TODO: OKX private WS watchStatus');
  }

  /**
   * Open private position streams: shut down together on close() (the
   * plaintext key's lifetime follows the client)
   */
  private readonly positionStreams = new Set<OkxPositionStream>();

  /**
   * Position change notifications (Issue #353). The host is decided by the
   * credentials' simulated flag, not `config.endpoints.ws` — that override
   * is for the public market data market-env.
   */
  watchPositionChanges(): Subscription<PositionChange> {
    const stream = new OkxPositionStream(this.credentials, {
      label: `okx-private:${this.credentials.simulated ? 'demo' : 'live'}`,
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
    // REST has no connections to reclaim; private streams do
    for (const stream of this.positionStreams) stream.close();
    this.positionStreams.clear();
  }
}

/**
 * Attribution of 50123 (pure function, for unit tests). OKX uses one code +
 * HTTP 401 to cover two entirely different things, whose user actions are
 * **opposite**:
 * - the key really lacks trade permission → re-create the key;
 * - the account mode doesn't do this business (perps in spot mode) → switch
 *   account mode; re-creating the key a hundred times won't help.
 *
 * The check uses only two fields of account/config. When unreadable
 * (perm/acctLv absent) it always returns 'unknown', keeping the original
 * auth error — better a vague message than pointing the user the wrong way.
 *
 * @param perm comma-separated key permissions, e.g. 'read_only,trade'
 * @param acctLv account mode: 1 spot 2 futures 3 multi-currency 4 portfolio
 */
export function classifyOkx50123(
  marketType: MarketType,
  perm: string | undefined,
  acctLv: string | undefined,
): 'no_trade_permission' | 'account_mode' | 'unknown' {
  if (perm && !perm.split(',').includes('trade')) return 'no_trade_permission';
  if (marketType === 'perp' && acctLv && acctLv < OKX_PERP_MIN_ACCT_LV) {
    return 'account_mode';
  }
  return 'unknown';
}

/**
 * Rate-limit business codes (`error-codes.md`). **These three codes also
 * appear on HTTP 200**, and recognizing only 429 would classify them as
 * ExchangeUnavailable (audit 2026-09-09 M-O3):
 * `50011 | 200 | 用户请求频率过快` (user requests too frequent; the same code
 * also has a 429 form), `50061 | 200 | 订单请求频率过快` (order requests too
 * frequent), `60014 用户请求频率过快` (user requests too frequent).
 * Misclassifying them makes the upper layer trip the circuit breaker for an
 * "exchange failure" instead of backing off and retrying — exactly the shape
 * when reconciliation saturates orders-pending / bills.
 */
const OKX_RATE_LIMIT_CODES = new Set(['50011', '50061', '60014']);

/**
 * HTTP status + envelope → the error to throw (null for a normal response).
 * Same shape as Bitget: the envelope's code/msg is the real reason, so check
 * code before the bare status code; otherwise non-2xx responses lose the
 * business code and all degrade to "http 4xx". Exported for unit tests.
 */
export function okxResponseError(
  status: number,
  body: OkxEnvelope<unknown> | null,
  path: string,
): Error | null {
  if (body && body.code !== '0') {
    if (OKX_RATE_LIMIT_CODES.has(body.code)) {
      return new RateLimitError(
        'okx',
        `okx rate limited ${body.code}: ${body.msg}`,
      );
    }
    return status === 401 || isOkxAuthCode(body.code)
      ? new AuthError('okx', `okx auth failed: ${body.msg}`, {
          code: body.code,
          message: body.msg,
        })
      : new ExchangeUnavailableError(
          'okx',
          `okx api error ${body.code}: ${body.msg}`,
          {
            code: body.code,
            message: body.msg,
          },
        );
  }
  if (status === 401) return new AuthError('okx', `okx auth failed: ${status}`);
  // Envelope missing (gateway 5xx / non-JSON) or abnormal status: only the
  // status code is left to report
  if (!body || status < 200 || status >= 300) {
    return new ExchangeUnavailableError('okx', `okx http ${status}: ${path}`);
  }
  return null;
}

/**
 * Account mode switch **business rejection** codes → normalized reason.
 *
 * - 51070: the account doesn't meet the switch conditions (derivatives risk
 *   assessment not done, sub-account governed by the main account, etc.),
 *   only resolvable by the user in the app / web;
 * - 59134: the target mode doesn't support what's currently held (measured:
 *   isolated option positions); the user must close them first.
 *   The two require entirely different user actions, so they don't share a
 *   reason.
 */
const OKX_ACCOUNT_MODE_SWITCH_REASONS: Record<string, NormalizedRejectReason> =
  {
    '51070': 'ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE',
    '59134': 'ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP',
  };

/**
 * Normalizes set-account-level rejections: recognized business codes become
 * InvalidOrderError (api returns 422 + that reason); everything else is
 * returned as is (a real upstream failure should still be 502). Exported for
 * unit tests.
 */
export function okxAccountModeSwitchError(err: Error): Error {
  const code =
    err instanceof NormalizedError && typeof err.raw?.code === 'string'
      ? err.raw.code
      : undefined;
  const reason = code ? OKX_ACCOUNT_MODE_SWITCH_REASONS[code] : undefined;
  if (!reason) return err;
  return new InvalidOrderError('okx', reason, err.message, {
    code,
    message:
      err instanceof NormalizedError && typeof err.raw?.message === 'string'
        ? err.raw.message
        : err.message,
  });
}

/**
 * Envelope-level business codes for "this order is no longer live":
 * 51603 order does not exist (including beyond the 7-day retention window);
 * 51027 contract expired — after expiry the whole contract is delisted, no
 * live orders can remain on it, and order queries / cancels keep returning
 * this code. Without mapping it to OrderGoneError the local live row could
 * never be settled: reconciliation would waste a private REST call to the
 * exchange every round, the panel would keep an uncancelable ghost order,
 * and if the contract still had a position, reservedCloseQty would count it
 * as reserved, lowering the closable quantity.
 */
export const OKX_ORDER_GONE_CODES = new Set(['51603', '51027']);

/**
 * Codes for "no order found by this clOrdId": 51603 order query not found,
 * 51400 on cancel already completed / canceled / nonexistent (OKX doesn't
 * distinguish), 51503 the same on amend. An order query returning `code=0`
 * with empty data counts too (OrderGoneError without a code). 51401 / 51402
 * / 51027 are excluded: they mean the order was found, just already canceled
 * / completed / contract delisted — looking again with another id is
 * pointless.
 * Only used for withOrderAddress's unprefixed fallback check (#892).
 */
const OKX_CL_ORD_ID_MISS_CODES = new Set(['51603', '51400', '51503']);

export function isOkxClOrdIdMiss(err: unknown): boolean {
  if (!(err instanceof OrderGoneError)) return false;
  const code = err.raw?.code;
  return code === undefined || OKX_CL_ORD_ID_MISS_CODES.has(code);
}

/**
 * Envelope-level error → OrderGoneError; returned as is when it isn't "no
 * longer live".
 * Shared by the order query and cancel paths (exported for unit tests).
 */
export function okxOrderGoneError(err: Error, target: string): Error {
  if (
    err instanceof ExchangeUnavailableError &&
    err.raw?.code &&
    OKX_ORDER_GONE_CODES.has(err.raw.code)
  ) {
    return new OrderGoneError(
      'okx',
      `okx order gone ${err.raw.code}: ${target}`,
      err.raw,
    );
  }
  return err;
}

// ---------- Place request assembly (exported for unit tests) ----------

/** Response row of POST /api/v5/trade/order */
interface OkxPlaceOrderData {
  ordId: string;
  clOrdId: string;
  tag: string;
  ts: string;
  sCode: string;
  sMsg: string;
}

/**
 * OKX place business rejection codes → unified rejection reason (the basis
 * for dispatching hints in the PRD's edge cases)
 */
/**
 * Deterministic rejection codes of isolated margin adjustment
 * (margin-balance) → unified reason. Separate from the place table: these
 * codes only appear on this endpoint, and several 593xx meanings don't
 * correspond to similar codes on placing (59301 is "exceeds the max
 * adjustable amount", not insufficient balance — when reducing margin no
 * amount of account balance helps; the user should lower the amount).
 */
export const OKX_MARGIN_ADJUST_REJECT_REASONS: Record<
  string,
  NormalizedRejectReason
> = {
  // Margin add failed, the specified position does not exist
  '59300': 'POSITION_NOT_FOUND',
  // Margin adjustment exceeds the current max adjustable amount
  '59301': 'MARGIN_ADJUST_EXCEEDED',
  // Resting close orders exist; cancel them before modifying
  '59302': 'MARGIN_ADJUST_BLOCKED_BY_ORDERS',
  // Insufficient account balance (can't move that much when adding)
  '59200': 'INSUFFICIENT_BALANCE',
  '59303': 'INSUFFICIENT_BALANCE', // insufficient available margin
  '51008': 'INSUFFICIENT_BALANCE',
};

export const OKX_ORDER_REJECT_REASONS: Record<string, NormalizedRejectReason> =
  {
    '51008': 'INSUFFICIENT_BALANCE',
    '51119': 'INSUFFICIENT_BALANCE',
    '51020': 'MIN_SIZE_NOT_MET',
    '51121': 'QTY_NOT_REPRESENTABLE', // contracts not a multiple of lotSz
    '51006': 'PRICE_OUT_OF_RANGE', // outside the exchange's price limit band
    // TP/SL trigger price on the wrong side of the current price (triggers on
    // acceptance). The four codes are one family of "trigger price vs last
    // price" checks, split by OKX into four by leg and direction. **Must be
    // mapped**: landing in the unmapped branch makes it
    // ExchangeUnavailable(502), which the frontend treats as a retryable
    // upstream failure, whereas this is a deterministic business rejection
    // — retrying any number of times gives the same result (audit T2)
    '51277': 'TRIGGER_PRICE_INVALID',
    '51278': 'TRIGGER_PRICE_INVALID',
    '51279': 'TRIGGER_PRICE_INVALID',
    '51280': 'TRIGGER_PRICE_INVALID',
    // The other half of the same family: direction checks of "trigger price
    // vs **order price**" (the four above are trigger price vs last price).
    // 51046 TP trigger should be above the order price / 51047 SL trigger
    // should be below the order price / 51048 TP should be below / 51049 SL
    // should be above — two per side for buy and sell.
    // With limit execution on attached TP/SL, the trigger price is rounded
    // by direction and the order price to the nearest step, independently;
    // when they collide after rounding, these four codes result. Unmapped,
    // the frontend only has "下单被拒绝（UNKNOWN）" (order rejected
    // (UNKNOWN)), and the user doesn't know whether to change the trigger
    // price or the order price (audit 2026-09-09)
    '51046': 'TRIGGER_PRICE_INVALID',
    '51047': 'TRIGGER_PRICE_INVALID',
    '51048': 'TRIGGER_PRICE_INVALID',
    '51049': 'TRIGGER_PRICE_INVALID',
    '51016': 'DUPLICATE_CLIENT_ORDER_ID',
    // 51784 duplicate in-flight clOrdId: the first order with the same ID is
    // still being processed (60s idempotency window); this attempt certainly
    // placed no new order, but the first may be live — must go through
    // DUPLICATE reconciliation (settle by querying the clOrdId); classifying
    // it as a plain rejection would falsely report "下单失败" (order failed)
    // when the first order actually stands
    '51784': 'DUPLICATE_CLIENT_ORDER_ID',
    // 51065 algoClOrdId already exists: the duplicate submission code for
    // plan orders (not 51527 — that's the amend-family "TP/SL order does not
    // exist"; the earlier comment was wrong); reconciled on the same basis as
    // 51016
    '51065': 'DUPLICATE_CLIENT_ORDER_ID',
    // 51068 "{param0} 已经在 algoClOrdId 和 attachAlgoClOrdId 中存在"
    // ({param0} already exists in algoClOrdId and attachAlgoClOrdId): the
    // second attempt of a parent order with attached TP/SL — the first was
    // accepted and its attached leg id registered, so resending collides on
    // the attached leg's key. Same thing as 51016 (the first one stands);
    // unmapped it becomes UNKNOWN → api records rejected, while a real order
    // exists on the exchange (#568)
    '51068': 'DUPLICATE_CLIENT_ORDER_ID',
    '51022': 'INSTRUMENT_SUSPENDED',
    // 51001 instrument ID does not exist: the exchange rejects it as a
    // backstop when the local contract table cache hasn't expired but the
    // exchange has delisted it (or demo doesn't have it). Unmapped it's
    // UNKNOWN "下单被拒绝" (order rejected) (#221)
    '51001': 'INSTRUMENT_NOT_FOUND',
    // 51198 options trading not activated on the account: sMsg verbatim
    // "Visit the options trading page on the app or web, then click any
    // symbol on the options chain to activate trading".
    // A live-only one-time account gate (not reproducible on demo, so smoke
    // tests never hit it); classified as UNKNOWN, the frontend would only
    // have "下单被拒绝（UNKNOWN）" (order rejected (UNKNOWN)), and the user
    // would miss the only useful instruction
    '51198': 'OPTION_TRADING_NOT_ACTIVATED',
    // Option accounts can't hold a net short: triggered when total close
    // quantity (resting close orders + this one) exceeds the position;
    // semantically "exceeds the closable quantity"
    '51018': 'REDUCE_ONLY_CONFLICT',
  };

/**
 * Codes that apply only to **plan orders** (order-algo), layered on top of
 * the shared code table.
 *
 * 51205 "不支持只减仓操作" (reduce-only not supported): a plan order with
 * reduceOnly in net mode (#718). It's already blocked by position mode
 * before going out; this catches the case where position mode wasn't read,
 * or the user just switched modes in the app.
 * Not in the shared table (release #721 review): regular orders use the
 * same table, and market closes in net mode always carry reduceOnly; if OKX
 * returned 51205 for a close at some account tier (docs: reduceOnly only
 * takes effect for acctLv 2/3), the frontend's
 * "去掉『只减仓』或切换为双向持仓" (remove reduce-only or switch to hedge
 * mode) wouldn't hold for a close — closes have no such checkbox. Regular
 * orders hitting it stay UNKNOWN + the exchange's original message.
 */
const OKX_ALGO_REJECT_REASONS: Record<string, NormalizedRejectReason> = {
  '51205': 'REDUCE_ONLY_UNSUPPORTED',
};

/**
 * Row-level business rejection of place / plan order → InvalidOrderError
 * (exported for unit tests).
 * Reaching here presumes a standard envelope with data[0].sCode ≠ '0': the
 * exchange **received and explicitly rejected** the order, which certainly
 * never entered matching — a deterministic rejection, not "outcome unknown".
 * The same holds for unmapped sCodes, classified as reason='UNKNOWN' with
 * the exchange's original message kept; they used to fall into
 * ExchangeUnavailableError, which upstream (finalizeFailedOrder) handled as
 * ack_unknown: the pending row could never be settled, the idempotency key
 * was occupied forever, and the reverse flow falsely reported "may have
 * opened a position".
 * Envelope-level failures (HTTP error / code≠0 with empty data / timeout)
 * don't go through this function — those are the truly unknown outcomes
 * and must stay ExchangeUnavailableError (audit M2).
 */
export function okxPlaceRejectError(
  row: { sCode: string; sMsg: string },
  kind: 'order' | 'algo order',
): InvalidOrderError {
  return new InvalidOrderError(
    'okx',
    (kind === 'algo order' ? OKX_ALGO_REJECT_REASONS[row.sCode] : undefined) ??
      OKX_ORDER_REJECT_REASONS[row.sCode] ??
      'UNKNOWN',
    `okx ${kind} rejected ${row.sCode}: ${row.sMsg}`,
    { code: row.sCode, message: row.sMsg },
  );
}

/** Response row of POST /api/v5/trade/cancel-order */
interface OkxCancelOrderData {
  ordId: string;
  clOrdId: string;
  ts: string;
  sCode: string;
  sMsg: string;
}

/**
 * Business codes for a cancel target no longer live: 51400 filled /
 * canceled / nonexistent, 51401 canceled, 51402 completed, plus 51027
 * contract expired (no live orders can remain on a delisted contract; see
 * OKX_ORDER_GONE_CODES) — whether it comes envelope-level or row-level
 * depends on OKX's validation order, so both are covered.
 */
const OKX_CANCEL_GONE_CODES = new Set(['51400', '51401', '51402', '51027']);

/**
 * Cancel business rejection row → the error to throw (exported for unit
 * tests).
 * null means no throw: 51410 "already being canceled" is the same end state
 * as this cancel intent, treated as success.
 * "No longer live" is its own OrderGoneError — not a failure to the panel
 * user; refreshing the list is enough.
 */
export function okxCancelRejectError(row: {
  sCode: string;
  sMsg: string;
}): Error | null {
  if (row.sCode === '51410') return null;
  const raw = { code: row.sCode, message: row.sMsg };
  return OKX_CANCEL_GONE_CODES.has(row.sCode)
    ? new OrderGoneError(
        'okx',
        `okx order not cancelable ${row.sCode}: ${row.sMsg}`,
        raw,
      )
    : new ExchangeUnavailableError(
        'okx',
        `okx cancel rejected ${row.sCode}: ${row.sMsg}`,
        raw,
      );
}

/** Response row of POST /api/v5/trade/amend-order (same shape as cancel) */
interface OkxAmendOrderData {
  ordId: string;
  clOrdId: string;
  ts: string;
  sCode: string;
  sMsg: string;
}

/**
 * Amend business rejection row → the error to throw (exported for unit
 * tests).
 * 51503 "order does not exist or is completed", 51027 "contract expired" →
 * OrderGoneError: not a failure to the panel user, refreshing the list is
 * enough (the chaser stops amending on it rather than retrying as a
 * failure); price / quantity rejections reuse the place code table (51006
 * outside the price limit band, 51121 quantity grid, etc.).
 */
export function okxAmendRejectError(row: {
  sCode: string;
  sMsg: string;
}): Error {
  const raw = { code: row.sCode, message: row.sMsg };
  if (row.sCode === '51503' || row.sCode === '51027') {
    return new OrderGoneError(
      'okx',
      `okx order not amendable ${row.sCode}: ${row.sMsg}`,
      raw,
    );
  }
  // Amend parameters unchanged before vs after: OKX publishes no fixed code,
  // so match on message keywords (only on the amend path, not in the place
  // code table) — classifying it as UNKNOWN would show the user a raw
  // English message
  const reason =
    OKX_ORDER_REJECT_REASONS[row.sCode] ??
    (/same as (the )?(original|current)|no change|未做?任何?(修改|变化)|与原.*相同/i.test(
      row.sMsg,
    )
      ? ('AMEND_NO_CHANGE' as const)
      : undefined);
  if (reason) {
    return new InvalidOrderError(
      'okx',
      reason,
      `okx amend rejected ${row.sCode}: ${row.sMsg}`,
      raw,
    );
  }
  return new ExchangeUnavailableError(
    'okx',
    `okx amend rejected ${row.sCode}: ${row.sMsg}`,
    raw,
  );
}

/**
 * Conditional order amend business rejection row → the error to throw
 * (exported for unit tests).
 *
 * Separate from the parent order's okxAmendRejectError because the "already
 * gone" codes differ: algo orders use 51293/51427 (see OKX_ALGO_GONE_CODES),
 * parent orders 51503/51027. Hitting these codes must yield OrderGoneError —
 * the panel refreshes the list on it, rather than prompting a retry as a
 * failure.
 */
export function okxAlgoAmendRejectError(row: {
  sCode: string;
  sMsg: string;
}): Error {
  const raw = { code: row.sCode, message: row.sMsg };
  if (
    OKX_ALGO_GONE_CODES.has(row.sCode) ||
    /not exist|already|canceled|cancelled/i.test(row.sMsg ?? '')
  ) {
    return new OrderGoneError(
      'okx',
      `okx algo not amendable ${row.sCode}: ${row.sMsg}`,
      raw,
    );
  }
  const reason =
    OKX_ORDER_REJECT_REASONS[row.sCode] ??
    (/same as (the )?(original|current)|no change|未做?任何?(修改|变化)|与原.*相同/i.test(
      row.sMsg,
    )
      ? ('AMEND_NO_CHANGE' as const)
      : undefined);
  if (reason) {
    return new InvalidOrderError(
      'okx',
      reason,
      `okx algo amend rejected ${row.sCode}: ${row.sMsg}`,
      raw,
    );
  }
  return new ExchangeUnavailableError(
    'okx',
    `okx algo amend rejected ${row.sCode}: ${row.sMsg}`,
    raw,
  );
}

/**
 * clOrdId constraint: alphanumeric, ≤32 chars (the Broker prefix takes a
 * segment, so business IDs must leave enough room)
 */
const CL_ORD_ID_RE = /^[A-Za-z0-9]{1,32}$/;

/**
 * Broker attribution: clOrdId prefix injected; reports restore the pure
 * business ID
 */
export function stripBrokerPrefix(
  clOrdId: string,
  brokerCode?: string,
): string {
  return brokerCode && clOrdId.startsWith(brokerCode)
    ? clOrdId.slice(brokerCode.length)
    : clOrdId;
}

/**
 * base quantity → contracts (shared by place / amend): validates it's on the
 * lotSz grid and not below minSz, stopping obviously illegal quantities
 * locally instead of hitting the exchange for a bare error code. Exported
 * for unit tests.
 */
export function baseQtyToContracts(
  quantity: string,
  meta: OkxInstMeta,
): string {
  const mult = Number(meta.multiplier) || 1;
  const contracts = Number(quantity) / mult;
  const lot = Number(meta.lotSz) || 1;
  const onGrid = Math.abs(contracts / lot - Math.round(contracts / lot)) < 1e-6;
  if (!(contracts > 0) || !onGrid) {
    throw new InvalidOrderError(
      'okx',
      'QTY_NOT_REPRESENTABLE',
      `quantity ${quantity} is not representable in contracts (multiplier=${meta.multiplier}, lotSz=${meta.lotSz})`,
    );
  }
  if (contracts < Number(meta.minSz)) {
    throw new InvalidOrderError(
      'okx',
      'MIN_SIZE_NOT_MET',
      `quantity ${quantity} below min size ${meta.minSz} contracts`,
    );
  }
  return roundToStep(String(contracts), meta.lotSz);
}

/**
 * Aligns a value to a step (tickSz/lotSz), rounding to the nearest step;
 * returns as is when the step is 0 / invalid
 */
/**
 * Rounded result → fixed decimal string. Formatted **by the step's number
 * of decimals**, not toFixed(12) then stripping zeros:
 * `1200001 * 0.1 = 120000.10000000001`, toFixed(12) gives
 * "120000.100000000006", the last digit isn't 0, and the zero-stripping
 * regex can't eat a single character — that string would go to the exchange
 * as the order / trigger price as is, getting back a "price not on step"
 * rejection.
 *
 * **No zero-stripping** when the step has no decimals: running `/\.?0+$/` on
 * an integer string would cut "120000" down to "120".
 */
function formatToStep(rounded: number, step: string): string {
  const dot = step.indexOf('.');
  const dp = dot < 0 ? 0 : Math.min(step.length - dot - 1, 12);
  const s = rounded.toFixed(dp);
  return dp > 0 ? s.replace(/\.?0+$/, '') || '0' : s;
}

export function roundToStep(value: string, step: string): string {
  const v = Number(value);
  const s = Number(step);
  if (!(s > 0) || !Number.isFinite(v)) return value;
  return formatToStep(Math.round(v / s) * s, step);
}

/**
 * Order price alignment (audit R4-11): rounds in the direction the caller
 * gives, nearest by default.
 *
 * `down`/`up` are for **limit prices typed by the user** — floor for buys,
 * ceil for sells, so the fill price never crosses the number the user
 * wrote. Platform-chosen opposite prices pass no direction and stay nearest
 * (pushing toward the conservative side would leave them unfilled; see
 * PlaceOrderRequest.priceRounding).
 * Each of the three exchanges keeps its own implementation of the same name;
 * **changing one means checking the other two**.
 */
export function roundPriceToStep(
  value: string,
  step: string,
  mode: 'nearest' | 'down' | 'up' = 'nearest',
): string {
  if (mode === 'nearest') return roundToStep(value, step);
  return roundTriggerToStep(value, step, mode === 'up');
}

/**
 * Directional alignment **for trigger prices only**: rising triggers always
 * ceil, falling triggers always floor.
 *
 * Nearest rounding is unsafe for trigger prices: a trigger hugging the
 * anchor (entry price / current price) gets pushed back onto the anchor, or
 * even across it, flipping the trigger direction — a long's stop-loss lands
 * above the entry price and triggers as soon as it's placed.
 * Order prices (px/orderPx/tpOrdPx) aren't bound by this and still use
 * roundToStep.
 *
 * The authoritative alignment happens on the api side (only it knows the
 * anchor; see lib/perp-tpsl.ts alignAway and lib/perp-plan.ts
 * alignTriggerAway); this is the adapter-layer fallback, only guaranteeing
 * rounding doesn't flip the direction. Exported for unit tests.
 */
export function roundTriggerToStep(
  value: string,
  step: string,
  up: boolean,
): string {
  const v = Number(value);
  const s = Number(step);
  if (!(s > 0) || !Number.isFinite(v)) return value;
  // Float noise (0.3/0.1 = 2.9999999999999996) would make ceil push one step
  // for nothing
  const eps = 1e-9;
  const steps = v / s;
  const r = (up ? Math.ceil(steps - eps) : Math.floor(steps + eps)) * s;
  return formatToStep(r, step);
}

/**
 * Trigger direction of attached TP/SL legs: for a long, TP is up and SL
 * down; reversed for a short.
 * Same basis as signFor in api's lib/perp-tpsl.ts — **changing one means
 * checking the other**.
 * Net mode has no posSide, so it's inferred from "open buy = long /
 * reduce-only buy = closing a short".
 */
export function attachedLegUp(
  leg: 'tp' | 'sl',
  req: {
    side: 'buy' | 'sell';
    reduceOnly?: boolean;
    positionSide?: 'long' | 'short';
  },
): boolean {
  const long = req.positionSide
    ? req.positionSide === 'long'
    : req.reduceOnly
      ? req.side === 'sell'
      : req.side === 'buy';
  return leg === 'tp' ? long : !long;
}

const TIF_TO_ORD_TYPE: Record<string, string> = {
  gtc: 'limit',
  ioc: 'ioc',
  fok: 'fok',
  postOnly: 'post_only',
};

/**
 * Unified place request → OKX /trade/order body. Pure function, exported for
 * unit tests.
 * - Quantity: the unified model counts in base, OKX sz in contracts
 *   (sz = quantity ÷ multiplier); off the lotSz grid throws
 *   QTY_NOT_REPRESENTABLE, below minSz throws MIN_SIZE_NOT_MET — validated
 *   locally first, so obviously illegal orders don't hit the exchange for a
 *   bare error code.
 * - tdMode: option buyers use cash (non-margin mode in spot and futures
 *   modes), sellers need margin; perps default to cross. A caller-provided
 *   marginMode wins — option marginMode was already resolved by account mode
 *   in placeOrder (resolveOkxOptionTdMode), not corrected again here.
 * - Broker attribution: injected through both the clOrdId prefix and tag
 *   (OKX API Broker integration convention).
 * - Attached TP/SL: single-element attachAlgoOrds (tp/sl in one object);
 *   ordPx=-1 means market execution after trigger — note OKX options don't
 *   support market orders yet, so option templates should use limit
 *   execution.
 */
export function buildOkxPlaceOrderBody(
  req: PlaceOrderRequest,
  instId: string,
  meta: OkxInstMeta,
  brokerCode?: string,
): Record<string, unknown> {
  const clOrdId = `${brokerCode ?? ''}${req.clientOrderId}`;
  if (!CL_ORD_ID_RE.test(clOrdId)) {
    throw new InvalidOrderError(
      'okx',
      'UNKNOWN',
      `invalid clOrdId (broker prefix + business id must be alnum ≤32): ${clOrdId}`,
    );
  }

  const sz = baseQtyToContracts(req.quantity, meta);

  // Options don't support market orders (`trade-rest.md` place section:
  // "期权合约不支持市价委托" (option contracts don't support market orders),
  // and the scope of ordType=market lists only "币币/杠杆/交割/永续"
  // (spot/margin/futures/perps)). Without blocking here the rejection lands
  // on the exchange side, and after normalization only an UNKNOWN remains
  // (audit 2026-09-09 L-O9)
  if (req.ref.marketType === 'option' && req.type === 'market') {
    throw new InvalidOrderError(
      'okx',
      'UNKNOWN',
      'okx 期权不支持市价委托（请用限价 + IOC）',
    );
  }
  const ordType =
    req.type === 'market'
      ? 'market'
      : TIF_TO_ORD_TYPE[req.timeInForce ?? 'gtc'];
  const tdMode =
    req.marginMode ??
    (req.ref.marketType === 'option'
      ? req.side === 'buy'
        ? 'cash'
        : 'isolated'
      : req.ref.marketType === 'perp'
        ? 'cross'
        : 'cash');

  const attach: Record<string, string> = {};
  if (req.attached?.takeProfit) {
    const tp = req.attached.takeProfit;
    attach.tpTriggerPx = roundTriggerToStep(
      tp.triggerPrice,
      priceTickSz(meta, tp.triggerPrice),
      attachedLegUp('tp', req),
    );
    attach.tpTriggerPxType = tp.source;
    attach.tpOrdPx = okxAttachedOrdPx('tp', tp, meta);
  }
  if (req.attached?.stopLoss) {
    const sl = req.attached.stopLoss;
    attach.slTriggerPx = roundTriggerToStep(
      sl.triggerPrice,
      priceTickSz(meta, sl.triggerPrice),
      attachedLegUp('sl', req),
    );
    attach.slTriggerPxType = sl.source;
    attach.slOrdPx = okxAttachedOrdPx('sl', sl, meta);
  }

  /**
   * Ownership key of attached legs (measured on demo 2026-09-04): send **the
   * parent order's clOrdId as is** in `attachAlgoClOrdId`, and the exchange
   * echoes it as `algoClOrdId` on the oco/conditional rows of
   * orders-algo-pending. Without it, position-level read-back returns only
   * the exchange's own algoId, and no column on the local order row matches
   * it — "which order placed this stop-loss" becomes undecidable after the
   * fact.
   *
   * Reusing the same string (rather than deriving another) was measured: OKX
   * accepts a parent clOrdId identical to the attached leg's
   * attachAlgoClOrdId; the two aren't in the same uniqueness namespace. So
   * ownership is a single equality match, with no mapping table to store
   * locally.
   */
  if (Object.keys(attach).length) attach.attachAlgoClOrdId = clOrdId;

  return {
    instId,
    tdMode,
    side: req.side,
    ordType,
    sz,
    ...(req.type === 'limit'
      ? {
          px: roundPriceToStep(
            req.price ?? '0',
            priceTickSz(meta, req.price ?? '0'),
            req.priceRounding,
          ),
        }
      : {}),
    clOrdId,
    ...(brokerCode ? { tag: brokerCode } : {}),
    // posSide is only meaningful for FUTURES/SWAP (spot/option reject it)
    ...perpSideParams(req),
    ...(Object.keys(attach).length ? { attachAlgoOrds: [attach] } : {}),
  };
}

/**
 * Amend body for a resting order's attached TP/SL (the `attachAlgoOrds` set
 * of `amend-order`); pure function, exported for unit tests.
 *
 * - Trigger prices are aligned directionally per leg (TP further toward the
 *   profit side, SL further toward the loss side), same as the place attach
 *   (attachedLegUp);
 * - market execution `newXxOrdPx=-1`; limit sends the aligned order price;
 * - `newXxTriggerPxType` is required when adding a leg (stated in the docs),
 *   and sent when amending an existing leg too — omitted, the exchange keeps
 *   the old type, while the user just changed it on the form;
 * - delete: pass `0` for both trigger price and order price;
 * - `attachAlgoId` is sent when present (required when amending an existing
 *   attachment); otherwise the parent's clOrdId is used as
 *   `attachAlgoClOrdId` (ownership key, same as buildOkxPlaceOrderBody).
 */
export function buildOkxAmendAttachBody(
  req: AmendAttachedTpslRequest,
  meta: OkxInstMeta,
  existing: { attachAlgoId?: string; clOrdId?: string },
): { attachAlgoOrds: Record<string, string>[] } {
  const attach: Record<string, string> = {};
  if (existing.attachAlgoId) attach.attachAlgoId = existing.attachAlgoId;
  else if (existing.clOrdId) attach.attachAlgoClOrdId = existing.clOrdId;
  const legs = [['tp', req.takeProfit] as const, ['sl', req.stopLoss] as const];
  for (const [leg, spec] of legs) {
    if (spec === undefined) continue;
    const cap = leg === 'tp' ? 'Tp' : 'Sl';
    if (spec === 'remove') {
      attach[`new${cap}TriggerPx`] = '0';
      attach[`new${cap}OrdPx`] = '0';
      continue;
    }
    attach[`new${cap}TriggerPx`] = roundTriggerToStep(
      spec.triggerPrice,
      priceTickSz(meta, spec.triggerPrice),
      attachedLegUp(leg, req),
    );
    attach[`new${cap}TriggerPxType`] = spec.source;
    attach[`new${cap}OrdPx`] = okxAttachedOrdPx(leg, spec, meta);
  }
  return { attachAlgoOrds: [attach] };
}

/**
 * An attached leg's `xxOrdPx`: `-1` for market execution; limit execution
 * takes the order price and **rejects when missing** (no fallback to the
 * trigger price; reason in attachedLimitPrice). Shared by place / resting
 * amend / plan order attachments.
 */
function okxAttachedOrdPx(
  leg: 'tp' | 'sl',
  spec: AttachedTpSl,
  meta: OkxInstMeta,
): string {
  if (spec.execution === 'market') return '-1';
  const px = attachedLimitPrice('okx', leg, spec);
  return roundToStep(px, priceTickSz(meta, px));
}

/**
 * Amend body for a plan order's attached TP/SL (single-element
 * `attachAlgoOrds` of `amend-algos`).
 *
 * Separate from `buildOkxAmendAttachBody` (the regular resting order one)
 * rather than adding a parameter: that one has the attachAlgoId /
 * attachAlgoClOrdId ownership keys and the `'remove'` tri-state, this one
 * has neither — an algo order's attached legs are located by algoId, and
 * this request type doesn't delete. Merging them would make a function with
 * half its fields mutually exclusive.
 *
 * Trigger prices are rounded directionally (TP toward the profit side, SL
 * toward the loss side; see `attachedLegUp`): nearest rounding could push
 * the SL to the other side of the fill price, i.e. "triggers as soon as it's
 * placed".
 */
export function buildOkxAmendAlgoAttachLeg(
  req: AmendConditionalAttachedTpslRequest,
  meta: OkxInstMeta,
): Record<string, string> {
  const attach: Record<string, string> = {};
  const legs = [['tp', req.takeProfit] as const, ['sl', req.stopLoss] as const];
  for (const [leg, spec] of legs) {
    if (spec === undefined) continue;
    const cap = leg === 'tp' ? 'Tp' : 'Sl';
    if (spec === 'remove') {
      // `0` on the trigger and order price takes the leg off (#1666 probe
      // P1; see AmendConditionalAttachedTpslRequest)
      attach[`new${cap}TriggerPx`] = '0';
      attach[`new${cap}OrdPx`] = '0';
      continue;
    }
    attach[`new${cap}TriggerPx`] = roundTriggerToStep(
      spec.triggerPrice,
      priceTickSz(meta, spec.triggerPrice),
      attachedLegUp(leg, req),
    );
    attach[`new${cap}TriggerPxType`] = spec.source;
    // Order price and trigger price are required as a pair (docs); -1 for
    // market execution
    attach[`new${cap}OrdPx`] = okxAttachedOrdPx(leg, spec, meta);
  }
  return attach;
}

/**
 * posSide / reduceOnly, one or the other (**never sent together**).
 *
 * OKX's reduceOnly only applies to net mode; in hedge (long/short) mode
 * open/close is expressed by `side × posSide`, and adding a reduceOnly is at
 * best ignored, at worst judged a parameter conflict and the whole order
 * rejected — and this path is exactly the close, so a rejection means "the
 * user clicked close and nothing happened". So with posSide only posSide is
 * sent: it fully expresses the close semantics.
 *
 * Net mode has no posSide; reduceOnly is the only "reduce, never increase"
 * guarantee and must be sent.
 * Exported for unit tests.
 */
export function perpSideParams(req: {
  ref: InstrumentRef;
  positionSide?: 'long' | 'short';
  reduceOnly?: boolean;
}): Record<string, unknown> {
  if (req.positionSide && req.ref.marketType === 'perp') {
    return { posSide: req.positionSide };
  }
  return req.reduceOnly ? { reduceOnly: true } : {};
}

// ---------- Attached TP/SL verification (place path) ----------

/**
 * Queries the order back to confirm whether the attached TP/SL was really
 * registered by the exchange.
 * Measured (demo): OKX silently drops attachAlgoOrds on OPTION parent orders
 * — place sCode=0 but the tp/sl fields in the order details are all empty.
 * Claiming "stop-loss placed" upstream based on a successful place creates
 * a false sense of security, a fund-safety issue, so every order with
 * attachments must be verified by query-back, and missing legs are
 * honestly downgraded to deferred.
 */
export async function fetchOkxAttachedTpslState(
  credentials: OkxCredentials,
  ref: InstrumentRef,
  ordId: string,
  config?: AdapterConfig,
): Promise<{ takeProfit: boolean; stopLoss: boolean }> {
  const path = '/api/v5/trade/order';
  const pathWithQuery = `${path}?${new URLSearchParams({
    instId: refToOkxInstId(ref),
    ordId,
  })}`;
  let res: Response;
  try {
    res = await fetch(
      `${config?.endpoints?.rest ?? DEFAULT_REST}${pathWithQuery}`,
      {
        headers: okxAuthHeaders(credentials, 'GET', pathWithQuery),
        signal: config?.signal, // audit L25
        // Signed headers don't follow redirects out (#677; reason in OKX get)
        redirect: 'error',
      },
    );
  } catch (cause) {
    throw okxRequestError(path, cause);
  }
  if (res.status === 429)
    throw new RateLimitError('okx', `okx rate limited: ${path}`);
  const body = (await res.json().catch(() => null)) as OkxEnvelope<{
    tpTriggerPx?: string;
    slTriggerPx?: string;
    attachAlgoOrds?: { tpTriggerPx?: string; slTriggerPx?: string }[];
  }> | null;
  const failure = okxResponseError(res.status, body, path);
  if (failure) throw failure;
  const o = (body as NonNullable<typeof body>).data[0];
  if (!o)
    throw new ExchangeUnavailableError('okx', `okx order not found: ${ordId}`);
  // Single-leg attachments echo in the order's top-level fields; split TPs
  // echo in attachAlgoOrds
  const attach = o.attachAlgoOrds ?? [];
  return {
    takeProfit: !!o.tpTriggerPx || attach.some((a) => a.tpTriggerPx),
    stopLoss: !!o.slTriggerPx || attach.some((a) => a.slTriggerPx),
  };
}

// ---------- Trigger (plan) orders: build + map (exported for tests) ----------

/** Response row of POST /api/v5/trade/order-algo */
interface OkxAlgoOrderData {
  algoId: string;
  algoClOrdId: string;
  sCode: string;
  sMsg: string;
}

/**
 * Business codes for "no longer live" when canceling / amending a trigger
 * order: 51293 trigger order does not exist, 51427/51410 already being
 * canceled, 51291 "The bot doesn't exist or has already stopped" —
 * **measured**: amend-algos after canceling a spot algo order returns
 * exactly this code (see api/scripts/diag-okx-amend-algos.ts). It used to
 * be caught only by a message regex at the call site, relying on an English
 * message's wording staying unchanged to decide "the order is gone" — too
 * brittle.
 *
 * The regex fallback stays: OKX's algo-family gone codes are scattered and
 * poorly documented; when unrecognized, better throw as a failure than
 * misjudge success.
 */
/**
 * Codes for algo orders "already gone". 51527 is the one hit when removing
 * protection legs —
 * `Order modification failed. At least 1 of the attached TP/SL orders does
 * not exist.` (measured 2026-09-09: deleting a leg again after it was
 * deleted returns it). It used to become OrderGoneError only when "does not
 * exist" in sMsg matched the regex, and that text is **localizable
 * upstream** — in another language it would degrade to "upstream
 * unavailable" and keep the user retrying. The code is deterministic; the
 * regex is only a fallback.
 */
export const OKX_ALGO_GONE_CODES = new Set([
  '51291',
  '51293',
  '51427',
  '51527',
]);

/**
 * Unified conditional order request → OKX /trade/order-algo body
 * (ordType=trigger). Pure function.
 * - sz in contracts (base ÷ multiplier); grid / minimum size validated
 *   locally first;
 * - orderPx=-1 = market execution after trigger;
 * - attached TP/SL go via attachAlgoOrds (placed with the child order once
 *   it triggers and fills);
 * - trailingOffset isn't part of the trigger type (OKX's trailing TP/SL is a
 *   separate ordType); rejected.
 */
export function buildOkxAlgoOrderBody(
  req: PlaceConditionalOrderRequest,
  instId: string,
  meta: OkxInstMeta,
  brokerCode?: string,
): Record<string, unknown> {
  if (req.trailingOffset !== undefined) {
    throw new InvalidOrderError(
      'okx',
      'UNKNOWN',
      'trailingOffset 不适用于 trigger 型触发单（OKX 移动止盈止损是独立 ordType）',
    );
  }
  const algoClOrdId = `${brokerCode ?? ''}${req.clientOrderId}`;
  if (!/^[A-Za-z0-9]{1,32}$/.test(algoClOrdId)) {
    throw new InvalidOrderError(
      'okx',
      'UNKNOWN',
      `invalid algoClOrdId (broker prefix + business id must be alnum ≤32): ${algoClOrdId}`,
    );
  }
  const sz = baseQtyToContracts(req.quantity, meta);
  const tdMode =
    req.marginMode ?? (req.ref.marketType === 'perp' ? 'cross' : 'cash');

  const attach: Record<string, string> = {};
  if (req.attached?.takeProfit) {
    const tp = req.attached.takeProfit;
    attach.tpTriggerPx = roundTriggerToStep(
      tp.triggerPrice,
      priceTickSz(meta, tp.triggerPrice),
      attachedLegUp('tp', req),
    );
    attach.tpTriggerPxType = tp.source;
    attach.tpOrdPx = okxAttachedOrdPx('tp', tp, meta);
  }
  if (req.attached?.stopLoss) {
    const sl = req.attached.stopLoss;
    attach.slTriggerPx = roundTriggerToStep(
      sl.triggerPrice,
      priceTickSz(meta, sl.triggerPrice),
      attachedLegUp('sl', req),
    );
    attach.slTriggerPxType = sl.source;
    attach.slOrdPx = okxAttachedOrdPx('sl', sl, meta);
  }

  // Order price after trigger: defaults to the trigger price (market
  // execution writes -1 directly below and doesn't use this value)
  const orderPx = req.execution.price ?? req.trigger.price;

  return {
    instId,
    tdMode,
    side: req.side,
    ordType: 'trigger',
    sz,
    triggerPx: roundTriggerToStep(
      req.trigger.price,
      priceTickSz(meta, req.trigger.price),
      req.trigger.direction === 'risesTo',
    ),
    triggerPxType: req.trigger.source,
    orderPx:
      req.execution.type === 'market'
        ? '-1'
        : roundToStep(orderPx, priceTickSz(meta, orderPx)),
    algoClOrdId,
    ...(brokerCode ? { tag: brokerCode } : {}),
    // Same as the parent order: posSide and reduceOnly are never sent together
    // (see perpSideParams)
    ...perpSideParams(req),
    ...(Object.keys(attach).length ? { attachAlgoOrds: [attach] } : {}),
  };
}

/**
 * Is this algo order in the **closing** direction (audit M2, 2026-09-02).
 *
 * `getPositionTpsl` pulls all live rows of `ordType=oco|conditional`, and
 * previously made no open/close judgment: anything with tp/sl trigger price
 * fields was treated as "this position's protection leg".
 * But the same order type is also used to **open**: a user placing a
 * `side=buy, posSide=long, slTriggerPx=X` breakout add-on order in the OKX
 * app would get mapped by us to that long's stop-loss leg — X above the
 * current price looks exactly like a raised stop-loss, and the user thinks
 * they're protected; when it really triggers, it adds to the position. In
 * net mode, a non-reduceOnly opposite order larger than the position would
 * even flip it outright.
 *
 * The two position modes use different checks:
 * - hedge (explicit posSide): only the sell/long and buy/short combinations
 *   close;
 * - net (posSide absent or net): only `reduceOnly === 'true'`.
 *
 * When upstream gives no reduceOnly field (older responses) it's **let
 * through** — the column was added later, and failing open to the
 * pre-change behavior is far safer than dropping real protection legs
 * wholesale (panel showing "unprotected"). "Not given" includes the empty
 * string: OKX conventionally returns `""` for inapplicable / unset fields
 * rather than omitting the key (sz/px everywhere), and accepting only
 * undefined would silently drop real protection legs with
 * `reduceOnly: ""` as entry orders — the same false-report direction this
 * guards against.
 */
export function okxAlgoIsClosing(r: {
  side: string;
  posSide?: string;
  reduceOnly?: string;
}): boolean {
  if (r.posSide === 'long') return r.side === 'sell';
  if (r.posSide === 'short') return r.side === 'buy';
  if (!r.reduceOnly) return true;
  return r.reduceOnly === 'true';
}

/**
 * Fields of interest from GET /api/v5/trade/orders-algo-pending
 * (ordType=trigger)
 */
export interface OkxAlgoPendingRaw {
  instType: string;
  instId: string;
  algoId: string;
  algoClOrdId?: string;
  side: string;
  posSide?: string;
  /** Order size, in contracts */
  sz: string;
  /**
   * Position-level TP/SL "close fraction": `1` = whole position (docs: only
   * `1` is accepted for now, mutually exclusive with `sz`); empty string for
   * size-based ones (including the one generated after an attached order
   * fills). See okxTpslScope.
   */
  closeFraction?: string;
  triggerPx: string;
  /** last | index | mark */
  triggerPxType?: string;
  /** -1 = market after trigger */
  ordPx?: string;
  /** live | pause */
  state: string;
  reduceOnly?: string;
  cTime: string;
  /** Attached TP/SL: in some cases echoed in top-level fields */
  tpTriggerPx?: string;
  tpOrdPx?: string;
  tpTriggerPxType?: string;
  slTriggerPx?: string;
  slOrdPx?: string;
  slTriggerPxType?: string;
  /**
   * Attached TP/SL: sent via attachAlgoOrds at placement (see
   * buildOkxAlgoOrderBody), and OKX echoes them in the same array. Reading
   * only the top-level fields would make protection orders "disappear" after
   * one list refresh, and the UI would show still-resting TP/SL as absent.
   */
  attachAlgoOrds?: {
    tpTriggerPx?: string;
    tpOrdPx?: string;
    tpTriggerPxType?: string;
    slTriggerPx?: string;
    slOrdPx?: string;
    slTriggerPxType?: string;
  }[];
}

function okxTriggerSource(t: string | undefined): 'last' | 'mark' | 'index' {
  return t === 'mark' || t === 'index' ? t : 'last';
}

function okxAttachedLeg(
  triggerPx: string | undefined,
  ordPx: string | undefined,
  pxType: string | undefined,
): AttachedTpSl | undefined {
  if (!triggerPx) return undefined;
  const market = !ordPx || ordPx === '-1';
  return {
    triggerPrice: triggerPx,
    source: okxTriggerSource(pxType),
    execution: market ? 'market' : 'limit',
    ...(market ? {} : { price: ordPx }),
  };
}

/**
 * oco / conditional rows of orders-algo-pending → position-level protection
 * legs (exported for unit tests).
 *
 * Both top-level fields and attachAlgoOrds must be read, for the same reason
 * as mapOkxAlgoOrder: single legs echo at the top level, those derived from
 * attachAlgoOrds echo in the array. Read only one side and the other side's
 * protection legs vanish from the panel.
 *
 * Both legs sharing one algoId is **correct**, not a bug: an oco is a single
 * order on OKX's side, and canceling cancels the whole thing (see the
 * PositionTpslLeg.orderId comment).
 */
export function okxPositionTpslLegs(
  raw: Pick<
    OkxAlgoPendingRaw,
    | 'tpTriggerPx'
    | 'tpOrdPx'
    | 'tpTriggerPxType'
    | 'slTriggerPx'
    | 'slOrdPx'
    | 'slTriggerPxType'
    | 'attachAlgoOrds'
  >,
  orderId: string,
  quantity: string | undefined,
  /**
   * This protection order's algoClOrdId (Broker prefix stripped). On legs
   * attached to a parent order it is **the parent's clOrdId** (see the
   * attachAlgoClOrdId comment in buildOkxPlaceOrderBody), and ownership is
   * an equality match on it. Legs the user placed in the exchange app lack
   * it; absent means "ownership unknown", not "belongs to no order".
   */
  clientOrderId?: string,
  /**
   * This order's own placement time and pause flag (`cTime` / `state`).
   * Shared by both legs — they are the same order to begin with. A separate
   * parameter rather than part of the `Pick` above: `cTime`/`state` are
   * required on `OkxAlgoPendingRaw`, and `Pick`ing them would force every
   * caller (unit tests included) to fabricate the two fields, which have no
   * bearing on the legs' pricing semantics.
   */
  order?: {
    createdTs?: number;
    paused?: boolean;
    scope?: PositionTpslLeg['scope'];
  },
): PositionTpslLeg[] {
  const att = raw.attachAlgoOrds?.[0];
  const pairs = [
    {
      leg: 'takeProfit' as const,
      attached:
        okxAttachedLeg(raw.tpTriggerPx, raw.tpOrdPx, raw.tpTriggerPxType) ??
        okxAttachedLeg(att?.tpTriggerPx, att?.tpOrdPx, att?.tpTriggerPxType),
    },
    {
      leg: 'stopLoss' as const,
      attached:
        okxAttachedLeg(raw.slTriggerPx, raw.slOrdPx, raw.slTriggerPxType) ??
        okxAttachedLeg(att?.slTriggerPx, att?.slOrdPx, att?.slTriggerPxType),
    },
  ];
  return pairs.flatMap(({ leg, attached }) =>
    attached
      ? [
          {
            leg,
            orderId,
            triggerPrice: attached.triggerPrice,
            source: attached.source,
            execution: attached.execution,
            ...(attached.price ? { orderPrice: attached.price } : {}),
            ...(quantity ? { quantity } : {}),
            ...(clientOrderId ? { clientOrderId } : {}),
            ...(order?.createdTs ? { createdTs: order.createdTs } : {}),
            ...(order?.paused ? { paused: true } : {}),
            ...(order?.scope ? { scope: order.scope } : {}),
          },
        ]
      : [],
  );
}

/**
 * Whether this protection order covers the whole position or a fixed
 * quantity (PositionTpslLeg.scope, #1016; exported for unit tests).
 *
 * Based on the place endpoint's constraint: `sz` and `closeFraction` are
 * required, exactly one of them, and `closeFraction` currently only accepts
 * `1` (algo-trading.md #post-place-algo-order). Demo read-back 2026-10-15
 * (probe report §8.1): the oco generated after an attached order fills is
 * `sz=<added quantity>`, `closeFraction` empty; the full-close oco placed by
 * the position carrier is `closeFraction=1` (§1.3). On 2026-10-16 both
 * position modes (net_mode / long_short_mode) × cross / isolated read back
 * the same shape (§8.4): whole-position oco `sz=""`, `closeFraction="1"`;
 * size-based orders and ocos generated from attachments `sz=<order size>`,
 * `closeFraction=""`; in long/short mode each order carries its own side's
 * `posSide`.
 *
 * **`closeFraction` takes precedence**: a whole-position order's `sz` isn't
 * necessarily empty on read-back — the docs' orders-algo-history response
 * example is exactly `closeFraction="1"` with `sz="100"`; "has sz means
 * per-order" would report a whole-position order as `order`, precisely the
 * direction that must not be wrong. `closeFraction` is accepted as "> 0",
 * not the literal `1`: if partial fractions are ever allowed, a
 * fraction-based close's size also moves with the position, likewise not a
 * fixed quantity. Neither present → `unknown`, which the gate still blocks
 * as whole-position.
 */
export function okxTpslScope(
  raw: Pick<OkxAlgoPendingRaw, 'sz' | 'closeFraction'>,
): NonNullable<PositionTpslLeg['scope']> {
  // Non-empty but not a positive number (unreadable) isn't treated as
  // per-order either: when field semantics change, better block more
  const fraction = raw.closeFraction?.trim();
  if (fraction) return Number(fraction) > 0 ? 'position' : 'unknown';
  if (Number(raw.sz) > 0) return 'order';
  return 'unknown';
}

/**
 * orders-algo-pending row → unified ConditionalOrder (exported for unit
 * tests).
 * Same quantity basis as mapPendingOrder: contracts → base. OKX doesn't read
 * back the trigger direction; request.trigger.direction is filled with a
 * placeholder of "buy up, sell down" (type completeness only).
 */
export function mapOkxAlgoOrder(
  raw: OkxAlgoPendingRaw,
  multiplier: string,
  brokerCode?: string,
): ConditionalOrder | null {
  const marketType = POSITION_MARKET_TYPES[raw.instType];
  if (!marketType) return null;
  const ref = okxInstIdToRef(raw.instId, marketType);
  const side: 'buy' | 'sell' = raw.side === 'sell' ? 'sell' : 'buy';
  const market = !raw.ordPx || raw.ordPx === '-1';
  // Top-level fields first, falling back to attachAlgoOrds[0] when absent
  // (that's exactly where placement sent them)
  const att = raw.attachAlgoOrds?.[0];
  const takeProfit =
    okxAttachedLeg(raw.tpTriggerPx, raw.tpOrdPx, raw.tpTriggerPxType) ??
    okxAttachedLeg(att?.tpTriggerPx, att?.tpOrdPx, att?.tpTriggerPxType);
  const stopLoss =
    okxAttachedLeg(raw.slTriggerPx, raw.slOrdPx, raw.slTriggerPxType) ??
    okxAttachedLeg(att?.slTriggerPx, att?.slOrdPx, att?.slTriggerPxType);
  const attached = {
    ...(takeProfit ? { takeProfit } : {}),
    ...(stopLoss ? { stopLoss } : {}),
  };
  const clientOrderId = stripBrokerPrefix(raw.algoClOrdId ?? '', brokerCode);
  return {
    ref,
    conditionalOrderId: raw.algoId,
    clientOrderId,
    // The pending endpoint only shows live orders (live/pause are both still
    // "managed"): status stays active, but pause isn't live — the exchange
    // says it's not in effect right now, so pass that through faithfully (see
    // the paused comment)
    status: 'active',
    request: {
      ref,
      side,
      quantity: mulDecimal(raw.sz, multiplier),
      trigger: {
        source: okxTriggerSource(raw.triggerPxType),
        price: raw.triggerPx,
        direction: side === 'buy' ? 'risesTo' : 'fallsTo',
      },
      execution: {
        type: market ? 'market' : 'limit',
        ...(market ? {} : { price: raw.ordPx }),
      },
      ...(raw.reduceOnly === 'true' ? { reduceOnly: true } : {}),
      ...(raw.posSide === 'long' || raw.posSide === 'short'
        ? { positionSide: raw.posSide }
        : {}),
      clientOrderId,
    },
    ...(Object.keys(attached).length ? { attached } : {}),
    ...(raw.state === 'pause' ? { paused: true } : {}),
    createdTs: Number(raw.cTime) || 0,
  };
}

/**
 * OKX algo order details → child orders placed after triggering (exported
 * for unit tests).
 *
 * Two points follow the docs
 * (algo-trading.md#order-book-trading-algo-trading-get-algo-order-details):
 * - `ordIdList` is an Array of strings, "当止盈止损存在市价拆单时，会有多个"
 *   (multiple when a market TP/SL is split);
 * - the docs mark `ordId` as "最新一笔订单ID，即将废弃" (latest order ID, to
 *   be deprecated), so it's only a fallback when ordIdList is empty, and
 *   empty strings must be filtered — when not triggered OKX returns `""` in
 *   this column rather than omitting it, and unfiltered, an empty string
 *   would go to getOrder as a child order id.
 *
 * **`subAlgoIdList` is not read**: it holds the algoIds of **strategy
 * orders** generated when a chase order (trigger + chase) triggers. This
 * repo doesn't place chase orders; reading it would query an algoId as a
 * regular order id, a guaranteed 404.
 */
export function mapOkxAlgoChildren(raw: {
  state?: string;
  ordId?: string;
  ordIdList?: string[];
}): ConditionalOrderChildren {
  const ids = (raw?.ordIdList ?? []).filter((id) => !!id);
  if (ids.length === 0 && raw?.ordId) ids.push(raw.ordId);
  return { state: mapOkxAlgoState(raw?.state), childOrderIds: ids };
}

/** OKX algo `state` → unified terminal state (exported for unit tests) */
export function mapOkxAlgoState(
  state: string | undefined,
): ConditionalOrderState {
  switch (state) {
    case 'live':
    case 'pause':
    case 'partially_effective':
      return 'live';
    case 'effective':
    case 'partially_failed':
      // partially_failed = triggered, child order partly rejected: the trigger
      // itself has happened
      return 'triggered';
    case 'canceled':
      return 'canceled';
    default:
      return 'unknown';
  }
}
