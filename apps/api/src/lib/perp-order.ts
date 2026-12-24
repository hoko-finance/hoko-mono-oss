import { createHash } from 'node:crypto';
import { schema } from '@hoko/db';
import {
  AuthError,
  derivedClientOrderId,
  type ExchangeCredentials,
  generateClientOrderId,
  getAdapter,
  InvalidOrderError,
  NormalizedError,
  OrderGoneError,
  PermissionError,
  type PerpLeverageSetting,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import type {
  AccountModeBlocker,
  AdjustPerpMarginRequest,
  AmendPerpOrderRequest,
  Balance,
  CancelPerpOrderRequest,
  ChasePerpOrderRequest,
  ChasePerpOrderResult,
  ClosePerpPositionRequest,
  ConditionalSpec,
  ConflictOrderRef,
  ExchangeId,
  InstrumentRef,
  Order,
  PerpAccountEligibility,
  PerpAccountSummary,
  PerpFeeRateInfo,
  PerpFeeRateQuery,
  PerpLeverageInfo,
  PerpLeverageQuery,
  PerpMaxOpenInfo,
  PerpMaxOpenRequest,
  PerpOrderRequest,
  PerpOrderResult,
  PerpReverseResult,
  PerpReverseSkipReason,
  PerpTpslLeg,
  Position,
  ReversePerpPositionRequest,
  SetPerpLeverageRequest,
  SwitchPerpAccountModeRequest,
} from '@hoko/schemas';
import {
  PERP_CHASE_RAW_KEY,
  perpCloseDigestInput,
  perpLeverage,
  perpOrderDigestInput,
  perpTpslLeg,
  readPerpChase,
  tpslAnchorPrice,
} from '@hoko/schemas';
import { captureError, trackEvent } from '@hoko/telemetry';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { pickAccountRow } from './account-pick';
import { authFailureCode } from './auth-failure';
import {
  cancelPerpLegsAfterPositionClosed,
  insertTpslLegs,
} from './conditional-orders';
import { db } from './db';
import {
  decimalString,
  gridDecimalString,
  PRICE_DP,
  QTY_DP,
  subtractDecimalStrings,
} from './decimal';
import {
  DUPLICATE_REASON,
  isDuplicateClientOrderId,
  reconcileDuplicateOrder,
} from './duplicate-clordid';
import { closeLockKey, withLock } from './lock';
import { cached, getPublicClient, marketEnvTag } from './market';
import { notifyInlineFill } from './notify-events';
import {
  type Fail,
  isUniqueViolation,
  marketCircuitOpen,
  OPEN_STATUSES,
  optionAdapterConfig,
  resolveOptionAccount,
  upstreamMsg,
  withTimeout,
} from './option-order';
import { settleOrdersWithFillNotify } from './order-settle';
import { planPerpTemplateTpsl, type planPerpTpsl } from './perp-tpsl';
import { amendAckUnknown } from './perp-tpsl-amendments';
import {
  type OpeningCarrierConflict,
  openingCarrierConflict,
} from './perp-tpsl-carrier-gate';
import {
  isPreWriteTimeout,
  PRE_WRITE_TIMEOUT,
  PRE_WRITE_TIMEOUT_STATUS,
  rejectedReplayStatus,
} from './pre-write-timeout';
import { markMirrorPatched } from './snapshot-watermark';

const { exchangeAccounts, orders, tpslTemplates } = schema;

/**
 * Perp trading orchestration (place / cancel / amend / close / set
 * leverage).
 *
 * What's deliberately kept the same as the option path
 * (lib/option-order.ts): account and credential resolution, clientOrderId
 * and idempotency keys, the "store pending first, then act" write order, and
 * the M2 semantics that an unknown outcome (timeout/network) is never written
 * as rejected — these are fund-safety constraints, not style, so both paths
 * must share one basis and the primitives exported by option-order are reused
 * directly rather than rewritten.
 *
 * What's deliberately different:
 * - **Positions and orders are read live from the exchange**, with no local
 *   snapshot table. A perp position is a net concept, with no option-style
 *   need to "attribute TP/SL legs to the opening order"; live reads skip a
 *   reconciliation layer, and with it a class of "locally shows a position
 *   while the exchange has actually liquidated it" errors.
 * - **TP/SL is always attached natively**; shapes that can't be placed are
 *   rejected before ordering (see perp-tpsl.ts).
 * - **No engine conditional orders**: engine's executor currently only
 *   implements options.
 */

/**
 * Perp exchanges whose private trading path is wired up. Bitget supports only
 * the unified account (UTA, v3): classic account Keys are rejected fail-closed
 * at order time (ACCOUNT_MODE_UNSUPPORTED).
 * The web side has a matching list on the same basis (lib/perp-orders.ts);
 * change both together.
 */
export const PERP_TRADE_EXCHANGES = ['okx', 'bitget'] as const;
export type PerpTradeExchange = (typeof PERP_TRADE_EXCHANGES)[number];

export function isPerpTradeExchange(
  exchange: ExchangeId,
): exchange is PerpTradeExchange {
  return (PERP_TRADE_EXCHANGES as readonly ExchangeId[]).includes(exchange);
}

const fail = (status: Fail['status'], error: string): Fail => ({
  ok: false,
  status,
  error,
});

/**
 * Uniform timeouts for exchange requests: 10s for order-type, 8s for reads
 * (same tier as the option path)
 */
const PLACE_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 8_000;
/**
 * Timeout for the attached TP/SL read-back. **It sits on the critical path of
 * the order response**, so it's tighter than generic reads: the main order is
 * already on the exchange, and leaving the user's order ack hanging 8 more
 * seconds for a "was the protection registered" check would only buy the
 * same "unverified". On timeout, treated as unverified (see
 * verifyAttachedTpsl's invariant 1).
 */
const TPSL_VERIFY_TIMEOUT_MS = 4_000;

/**
 * Close serialization lock TTL: same value as the option path / engine (key
 * format too; symbol naturally distinguishes product). Reasoning and the
 * worst-case path budget are at the constant of the same name in engine
 * conditional-orders/executor.ts.
 */
const CLOSE_LOCK_TTL_MS = 150_000;

/**
 * Max conflicting same-contract orders canceled before one close (same
 * meaning and value as the constant of the same name in engine executor).
 *
 * The cap isn't an optimization but **a precondition of the lock**: the
 * clearing loop cancels one by one, PLACE_TIMEOUT_MS each, and unbounded, the
 * critical section's duration grows linearly with the number of conflicting
 * orders (grid strategies resting dozens of same-contract limit orders is
 * normal), so no CLOSE_LOCK_TTL_MS would be enough — the lock expiring
 * mid-order = a second close request let through, exactly what this lock
 * exists to prevent.
 *
 * Truncation is **not** a silent downgrade: if not all are canceled,
 * `complete=false`, the ack carries conflictCancelIncomplete, and a warn is
 * logged. The perp side has no option-style reserved fallback; overselling
 * is stopped by reduceOnly + live position clamping; truncation only costs
 * that remaining resting orders may trigger STP and make this IOC fill less,
 * and the user can click again per the ack (the next one continues clearing)
 * — which is exactly what honest reporting is meant to achieve.
 */
const CONFLICT_CANCEL_MAX = 5;

/**
 * Size lower bound: inputs below this can only come from forgery or float
 * residue (same as the option path's L2 guardrail)
 */
const MIN_BASE_QTY = 1e-9;

export type PlacePerpOrderResult = { ok: true; result: PerpOrderResult } | Fail;

function perpRef(exchange: PerpTradeExchange, symbol: string): InstrumentRef {
  return { exchange, marketType: 'perp', symbol };
}

/**
 * Account resolution. The function name says Option for historical reasons —
 * what it does is product-agnostic (by userId + exchange, take the first
 * active binding; under dev degradation, host one with the .env platform
 * credentials); perps reuse the same rule, and the frontend
 * useExchangeSimulated's account selection aligns with it.
 */
async function resolveAccount(
  userId: string,
  exchange: PerpTradeExchange,
  /**
   * The account chosen in the request (#829); when absent, the exchange must
   * have exactly one account in use; see resolveOptionAccount
   */
  accountId: string | undefined,
): Promise<
  | {
      row: typeof exchangeAccounts.$inferSelect;
      credentials: ExchangeCredentials;
    }
  | Fail
> {
  return resolveOptionAccount(userId, exchange, accountId);
}

function privateClient(
  exchange: PerpTradeExchange,
  credentials: ExchangeCredentials,
): PrivateTradingClient {
  return getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
}

/**
 * Reads this contract's current leverage setting on the exchange (read-only,
 * a one-shot client closed after use). When the exchange has no readable
 * per-contract leverage (doesn't implement getLeverage), returns undefined
 * and the caller decides what to do.
 */
export async function readPerpLeverage(
  exchange: PerpTradeExchange,
  credentials: ExchangeCredentials,
  ref: InstrumentRef,
  marginMode: 'cross' | 'isolated',
): Promise<PerpLeverageSetting | undefined> {
  const client = privateClient(exchange, credentials);
  try {
    if (!client.getLeverage) return undefined;
    return await withTimeout(
      client.getLeverage(ref, marginMode),
      READ_TIMEOUT_MS,
    );
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Exchange error → business failure code. Read endpoints
 * (positions/orders/balances) use it to turn exceptions into a "data not
 * fetched" reason code: the frontend uses it to tell "really no positions"
 * from "positions not read", and showing an empty list for the latter would
 * be a false report.
 */
function readErrorCode(e: unknown): string {
  if (e instanceof AuthError) return authFailureCode(e);
  if (e instanceof PermissionError) return 'trade_permission_missing';
  return 'exchange_unavailable';
}

/**
 * Leverage-setting failure → rejection code + status code (shared by opening
 * orders and plan orders).
 *
 * `leverage_not_applied` should be reserved for failures **really related to
 * leverage**. Setting leverage is the first write on this path to hit the
 * exchange, so problems with nothing to do with leverage, like "the Key
 * lacks trade permission" or "the account mode doesn't do perps", also blow
 * up here first — folding them all into "杠杆设置未生效" (Leverage setting
 * not applied) deletes the one piece of information the user can act on,
 * and they'll just keep fiddling with the multiplier dropdown.
 *
 * Three classes of deterministic rejection go 422: the order definitely
 * didn't go out, so retrying with a new idempotency key is safe (see
 * isDeterministicPerpReject). A pre-write read timeout (#560) likewise
 * definitely didn't go out — the set-leverage POST never left — but the
 * exchange rejected nothing; this one read was just too slow, so it returns
 * 409 `pre_write_timeout` (can retry directly) instead of a vague "leverage
 * setting not applied". Only when attribution fails does it stay 502 +
 * leverage_not_applied.
 */
export function leverageFailure(e: unknown): {
  status: 409 | 422 | 502;
  reason: string;
} {
  if (isPreWriteTimeout(e)) {
    return { status: PRE_WRITE_TIMEOUT_STATUS, reason: PRE_WRITE_TIMEOUT };
  }
  if (e instanceof InvalidOrderError) return { status: 422, reason: e.reason };
  if (e instanceof PermissionError) {
    return { status: 422, reason: 'trade_permission_missing' };
  }
  if (e instanceof AuthError)
    return { status: 422, reason: authFailureCode(e) };
  return { status: 502, reason: 'leverage_not_applied' };
}

/**
 * Reporting of leverage-setting failures (shared by opening orders and plan
 * orders).
 *
 * Raw exchange codes **go only here, never into user-facing copy**: showing
 * the user a 51012 helps nothing, yet it's exactly the one useful thing for
 * our troubleshooting. Structured into a single `exchange_code` field, it can
 * be grouped by code in PostHog, showing which kinds dominate the big
 * "杠杆设置未生效" (Leverage setting not applied) bucket — previously there
 * was only free text in a console.warn, impossible to group or count.
 *
 * What's reported is the **raw exception** (the NormalizedError thrown by the
 * adapter), whose stack points straight at the failing adapter code; same
 * basis as upstreamMsg (option-order.ts), which the set-leverage path
 * doesn't go through.
 *
 * Level by attribution: those clearly attributable to user-side configuration
 * (permission not enabled, wrong account mode, multiplier over the tier) are
 * warning — not a fault, just an account not ready yet; only unattributable
 * ones are error, the kind that needs someone to look.
 */
export function captureLeverageFailure(
  e: unknown,
  ctx: LeverageFailureContext,
): void {
  captureError(e, leverageTelemetry(e, ctx));
}

export type LeverageFailureContext = {
  reason: string;
  exchange: PerpTradeExchange;
  symbol: string;
  marginMode: string;
  leverage: number;
};

/**
 * Assembles report properties (pure function, exported for unit tests —
 * reporting itself is fire-and-forget and can't be tested)
 */
export function leverageTelemetry(
  e: unknown,
  ctx: LeverageFailureContext,
): Record<string, unknown> {
  return {
    source: 'perp-leverage',
    // Only the two unattributable kinds are error: nothing applied at all, or
    // long applied but short didn't (#572; the exchange side is now in a
    // combination the user never asked for, which someone needs to look at)
    level:
      ctx.reason === 'leverage_not_applied' ||
      ctx.reason === 'leverage_partially_applied'
        ? 'error'
        : 'warning',
    reason: ctx.reason,
    exchange: ctx.exchange,
    symbol: ctx.symbol,
    margin_mode: ctx.marginMode,
    leverage: ctx.leverage,
    // The exchange's own code (OKX sCode/envelope code, Bitget code). Short
    // strings aren't masked by the redaction rules (TOKEN_RE only eats 24+
    // chars), good enough for grouping
    exchange_code: e instanceof NormalizedError ? e.raw?.code : undefined,
  };
}

// ---------- Read-only: account / positions / orders ----------

/**
 * Account summary for the order panel (available margin = denominator of
 * max openable size).
 * marginCurrency is the contract's settlement currency (USDT for
 * USDT-margined contracts).
 */
export async function getPerpAccountSummary(
  userId: string,
  exchange: ExchangeId,
  accountId: string | undefined,
): Promise<PerpAccountSummary> {
  if (!isPerpTradeExchange(exchange)) {
    return { error: 'exchange_not_supported' };
  }
  const resolved = await resolveAccount(userId, exchange, accountId);
  if ('ok' in resolved) return { error: resolved.error };
  const { row, credentials } = resolved;
  const base = {
    accountId: row.id,
    exchange,
    simulated: row.simulated,
    marginCurrency: 'USDT',
  };
  const client = privateClient(exchange, credentials);
  try {
    const margin = await withTimeout(accountMargin(client), READ_TIMEOUT_MS);
    const equityUsd = Number(margin.equityUsd ?? 0);
    return {
      ...base,
      availableMargin: margin.available ?? '0',
      // Absent for exchanges that can't separate wallet balance (e.g. OKX:
      // account-level available margin can't yield a single-currency balance);
      // the frontend falls back to availableMargin — the two numbers must not
      // stand in as each other's default
      ...(margin.walletBalance !== undefined
        ? { walletBalance: margin.walletBalance }
        : {}),
      // < 1 cent reported as 0: decimalString throws on "a positive number
      // rounded to 0" (underflow guardrail), so formatting dust-level balances
      // with it would turn a normal balance query into a 502
      equityUsd: equityUsd >= 0.01 ? decimalString(equityUsd, 2) : '0',
      // Account mode threshold: if it can be stated up front, don't wait for
      // the order to be rejected (in OKX spot mode perps return a completely
      // misleading "Key 无交易权限" (Key lacks trade permission)). A read
      // failure doesn't affect the balance part of the response
      ...(await perpEligibility(client, row.id)),
    };
  } catch (e) {
    console.warn(
      `[perp] balances unavailable account=${row.id}: ${e instanceof Error ? e.message : e}`,
    );
    return { ...base, error: readErrorCode(e) };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Unified lookup of available margin / total equity.
 *
 * If the adapter implements getAccountMargin, it's authoritative (OKX:
 * available margin for multi-currency and portfolio margin accounts is an
 * account-level number that can't be derived from the USDT balance row — an
 * account fully collateralized with BTC would be computed as 0 available,
 * locking up the whole order panel). For exchanges that don't implement it
 * (Bitget UTA), the row getBalances returns is itself the account-level
 * aggregate, taken on the original basis.
 */
async function accountMargin(
  client: PrivateTradingClient,
): Promise<{ available?: string; equityUsd?: string; walletBalance?: string }> {
  if (client.getAccountMargin) return client.getAccountMargin();
  const balances = await client.getBalances();
  const usdt = balances.find((b: Balance) => b.currency === 'USDT');
  // Total equity sums each currency's usdValue; currencies the exchange gives
  // no conversion for are excluded (better to undercount than to convert at
  // spot price ourselves into a number different from the exchange's risk
  // basis)
  const equityUsd = balances.reduce(
    (sum: number, b: Balance) => sum + Number(b.usdValue ?? 0),
    0,
  );
  return {
    ...(usdt?.available !== undefined ? { available: usdt.available } : {}),
    ...(usdt?.walletBalance !== undefined
      ? { walletBalance: usdt.walletBalance }
      : {}),
    equityUsd: String(equityUsd),
  };
}

/**
 * Account-level trading eligibility (optional capability). Not implemented by
 * the adapter = the exchange has no such threshold; read failures are treated
 * as "don't show" — better one hint fewer than locking the order panel over a
 * network blip.
 */
async function perpEligibility(
  client: PrivateTradingClient,
  accountId: string,
): Promise<{ eligibility?: PerpAccountEligibility }> {
  if (!client.getTradingEligibility) return {};
  try {
    const e = await withTimeout(
      client.getTradingEligibility('perp'),
      READ_TIMEOUT_MS,
    );
    return { eligibility: e };
  } catch (err) {
    console.warn(
      `[perp] eligibility unavailable account=${accountId}: ${err instanceof Error ? err.message : err}`,
    );
    return {};
  }
}

/**
 * Categories the user must clear first, after which switching works (cancel
 * orders / close positions / repay)
 */
const CLEANUP_BLOCKERS: ReadonlySet<AccountModeBlocker> = new Set([
  'open_orders',
  'option_positions',
  'positions',
  'borrowings',
]);

/**
 * Rejection returned to the frontend when the pre-check finds "can't switch
 * on the user's behalf" (#218). Reuses the two normalized codes from when the
 * exchange rejects the switch step, so the frontend shares one set of copy;
 * only unrecognized categories return the generic blocked. `not_eligible`
 * takes priority: without completing the upgrade requirements, clearing
 * positions won't allow switching either, so don't make the user close a
 * position for nothing.
 */
export function blockedSwitchReason(
  codes: readonly AccountModeBlocker[] | undefined,
): string {
  if (codes?.includes('not_eligible')) {
    return 'ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE';
  }
  if (codes?.some((c) => CLEANUP_BLOCKERS.has(c))) {
    return 'ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP';
  }
  return 'account_mode_switch_blocked';
}

/**
 * Switches the exchange account mode to the lowest tier that supports perps.
 *
 * This is an **account-level settings change** (it affects the user's whole
 * exchange account, not just this order), so: the frontend must confirm
 * first; the server sends this step only when the adapter explicitly reports
 * switchable — no "try it and see"; the exchange's thresholds (open
 * positions/orders, contract risk assessment not done, sub-account governed
 * by the master account) are faster for users to handle in the app
 * themselves, and we just relay its wording.
 */
export async function switchPerpAccountMode(
  userId: string,
  req: SwitchPerpAccountModeRequest,
): Promise<PerpMutationResult> {
  const { exchange } = req;
  if (!isPerpTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const resolved = await resolveAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;
  const client = privateClient(exchange, credentials);
  try {
    if (!client.switchAccountMode || !client.getTradingEligibility) {
      return fail(501, 'account_mode_switch_not_supported');
    }
    const eligibility = await withTimeout(
      client.getTradingEligibility('perp'),
      READ_TIMEOUT_MS,
    );
    // Already in a compliant mode: idempotent success
    if (eligibility.eligible) return { ok: true };
    if (!eligibility.switchable) {
      // The exchange already said it can't switch; don't hit it again just to
      // hear it say so again
      return fail(422, blockedSwitchReason(eligibility.blockedCodes));
    }
    await withTimeout(client.switchAccountMode('perp'), READ_TIMEOUT_MS);
    console.log(
      `[audit] perp account mode switched user=${userId} exchange=${exchange} account=${account.id} from=${eligibility.mode ?? '?'} simulated=${account.simulated}`,
    );
    return { ok: true };
  } catch (e) {
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    console.warn(
      `[perp] account mode switch failed user=${userId} exchange=${exchange}: ${e instanceof Error ? e.message : e}`,
    );
    return fail(502, upstreamMsg(e));
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * The three list reads of positions / orders / fills moved to
 * lib/perp-activity.ts (local snapshots + background reconciliation). No live
 * read version is kept here: if kept, someone would reach for it in new code,
 * and two coexisting read paths mean the panel and other places see two
 * possibly inconsistent copies of the data.
 *
 * There's only one place on the trading path that **still queries the
 * exchange live**, and it must stay: the position check before close /
 * reverse (see closePerpPosition). It reads "how much is left to close right
 * now"; placing a reduceOnly order from a snapshot up to a minute stale would
 * produce misleading errors when the position has been liquidated or closed
 * elsewhere. Snapshots are for people to look at; orders can only be based on
 * live data.
 */

// ---------- Contract metadata ----------

interface PerpMeta {
  lotSize: number;
  minTradeSize: number;
  tickSize: number;
  maxLeverage: number;
  /**
   * Inverse (coin-margined) contract: face value in USD; the size basis is
   * entirely different from linear contracts
   */
  inverse: boolean;
}

class InstrumentNotFound extends Error {}

/**
 * Contract trading rules (step / min size / max leverage). The whole SWAP list
 * is cached inside the adapter; a 60s in-process cache is layered on top here
 * to avoid "scanning the full table on every order".
 */
export async function perpInstrumentMeta(
  exchange: PerpTradeExchange,
  symbol: string,
  simulated: boolean,
): Promise<PerpMeta> {
  const tag = marketEnvTag(exchange, simulated);
  return cached(`perp:inst:${exchange}${tag}:${symbol}`, 60_000, async () => {
    const found = (
      await getPublicClient(exchange, { simulated }).getInstruments('perp')
    ).find((i) => i.ref.symbol === symbol);
    // Throw rather than return null: cached only writes the cache on a
    // successful return, and a miss shouldn't occupy a slot
    if (!found) throw new InstrumentNotFound();
    return {
      lotSize: Number(found.lotSize),
      minTradeSize: Number(found.minTradeSize),
      tickSize: Number(found.tickSize),
      maxLeverage: found.perp?.maxLeverage ?? 0,
      inverse: found.perp?.inverse ?? false,
    };
  });
}

/**
 * Inverse (coin-margined) perps are always rejected.
 *
 * The symbol rule (`^[A-Z0-9]+-[A-Z]+-PERP$`) admits `BTC-USD-PERP`, which on
 * OKX is an inverse SWAP: 1 contract = ctVal **USD** face value, not ctVal of
 * base. The whole chain (size conversion, notional, margin, liquidation
 * price) is written on the linear contracts' base basis; feeding it an
 * inverse contract isn't off by a factor, it's a completely wrong contract
 * count — at best rejected, at worst filled at a completely different size.
 *
 * Supporting inverse contracts means changing the conversion itself
 * (contracts = notional USD ÷ ctVal); until then, fail-closed.
 */
export function isInversePerp(meta: PerpMeta): boolean {
  return meta.inverse;
}

// ---------- Placing orders ----------

interface PlaceOpts {
  /** Audit M1: client idempotency key (Idempotency-Key header) */
  idempotencyKey?: string;
}

/**
 * `closePerpPosition`'s options. `onSideFlat` is started once the close is
 * confirmed to have flattened the side (the same point the platform legs are
 * canceled) and **not awaited**: it cancels exchange orders one round trip
 * each (~3s apiece on Bitget demo, 2026-11-22), and holding the close's answer
 * for that made the button take 7s instead of under one. It gets credentials,
 * not the close's client, because that client is closed when the close
 * returns. It's injected rather than imported because what it does — canceling
 * our exchange-side plan legs of that side — lives in perp-plan, which imports
 * this module (Biome `noImportCycles`). Failures are the hook's to swallow.
 */
export interface ClosePerpOpts extends PlaceOpts {
  onSideFlat?: (args: {
    credentials: ExchangeCredentials;
    account: { id: string; exchange: ExchangeId };
    symbol: string;
    positionSide: 'long' | 'short';
    marginMode: 'cross' | 'isolated' | undefined;
  }) => Promise<unknown>;
}

/**
 * Place an open / add-to-position order. Execution order:
 * exchange support → market data circuit breaker → account and credentials →
 * contract rule validation → TP/SL conversion (reject the whole order if it
 * can't be placed) → **store pending (idempotent placeholder)** → set leverage
 * → place → write back final state.
 *
 * Storing before setting leverage is deliberate: the idempotent placeholder
 * must precede **every** exchange-side write; otherwise a replay of the same
 * Idempotency-Key with a different payload would first change the new
 * contract's leverage and only then be rejected with 409.
 */
export async function placePerpOrder(
  userId: string,
  req: PerpOrderRequest,
  opts: PlaceOpts = {},
): Promise<PlacePerpOrderResult> {
  const { exchange, symbol } = req;
  if (!isPerpTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  if (req.type === 'limit' && !(Number(req.price) > 0)) {
    return fail(422, 'limit_price_required');
  }

  const resolved = await resolveAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  // — Idempotent replay first (must precede every pre-check that **can fail
  // for external reasons**) —
  // The circuit breaker, contract metadata, TP/SL anchor and template lookup
  // can all fail for external reasons on retry (the breaker correlates
  // strongly with timeout-heavy windows; the template may have been deleted).
  // If these checks ran before the replay check, a legitimate retry after
  // ackUnknown would get a 422 "definite failure" while the first order may
  // already have filled — a caller re-placing on that basis doubles the
  // position. Requests with a key look up the first row first and replay on a
  // hit; concurrent first orders that miss are still caught by the insert
  // hitting the unique constraint.
  if (opts.idempotencyKey) {
    const clOrdId = derivedClientOrderId(userId, opts.idempotencyKey);
    const existing = await db.query.orders.findFirst({
      where: and(eq(orders.clientOrderId, clOrdId), eq(orders.userId, userId)),
    });
    if (existing) {
      return replayPerpOrder(
        userId,
        clOrdId,
        req,
        account.simulated,
        createHash('sha256').update(perpOrderDigestInput(req)).digest('hex'),
      );
    }
  }

  // Market data circuit breaker: pause the opening entry while the exchange's
  // public WS stays disconnected (cancel/close unaffected)
  if (await marketCircuitOpen(exchange)) {
    return fail(422, 'exchange_market_unavailable');
  }

  const ref = perpRef(exchange, symbol);
  let meta: PerpMeta;
  try {
    meta = await perpInstrumentMeta(exchange, symbol, account.simulated);
  } catch (e) {
    if (e instanceof InstrumentNotFound) return fail(422, 'contract_not_found');
    return fail(502, upstreamMsg(e));
  }
  if (isInversePerp(meta)) return fail(422, 'inverse_contract_not_supported');

  const qty = Number(req.quantity);
  if (!(qty > MIN_BASE_QTY)) return fail(422, 'invalid_quantity');
  if (meta.minTradeSize > 0 && qty < meta.minTradeSize) {
    return fail(422, 'MIN_SIZE_NOT_MET');
  }
  if (req.leverage !== undefined && meta.maxLeverage > 0) {
    if (req.leverage > meta.maxLeverage) return fail(422, 'LEVERAGE_EXCEEDED');
  }

  /**
   * The TP/SL conversion anchor = **the best estimate of the fill price**, not
   * the order price.
   *
   * Market orders anchor on the mark price. Limit orders can't anchor on the
   * order price directly: marketable limit orders get price improvement — at
   * current 95, a buy limit at 100 fills immediately near 95, and a stop
   * converted from 100 (say −2% → 98) lands above the fill price, triggering
   * as soon as placed, or the whole order is even rejected by the exchange as
   * "trigger price on the wrong side". So limit orders anchor on min(order
   * price, mark price) (max for sells): ordinary limit orders resting outside
   * the book are unchanged, while marketable ones converge to the real fill
   * region.
   *
   * Both cases hard-depend on the mark price; if it's unavailable, attaching
   * the template is always rejected — protection lines converted from a stale
   * price are more dangerous than no protection (the user thinks they have a
   * stop).
   */
  let anchorPrice = req.price;
  if (req.templateId) {
    let mark: number;
    try {
      const ticker = await cached(
        `perp:mark:${exchange}${marketEnvTag(exchange, account.simulated)}:${symbol}`,
        1_500,
        () =>
          getPublicClient(exchange, { simulated: account.simulated }).getTicker(
            ref,
          ),
      );
      mark = Number(ticker.markPrice ?? ticker.last);
    } catch {
      return fail(422, 'tpsl_anchor_unavailable');
    }
    if (!(mark > 0) || !Number.isFinite(mark))
      return fail(422, 'tpsl_anchor_unavailable');
    anchorPrice = decimalString(
      tpslAnchorPrice(
        req.side,
        req.type === 'limit' ? Number(req.price) : undefined,
        mark,
      ),
      PRICE_DP,
    );
  }

  // — TP/SL strategy —
  let template: typeof tpslTemplates.$inferSelect | undefined;
  let tpslPlan: ReturnType<typeof planPerpTpsl> | undefined;
  /**
   * Platform-side carrier (staged/trailing shapes): the main order carries no
   * attached; conditional orders are stored pending before the fill
   */
  let platformSpecs: ConditionalSpec[] | undefined;
  let platformLegs: PerpTpslLeg[] | undefined;
  if (req.templateId) {
    const found = await db.query.tpslTemplates.findFirst({
      where: and(
        eq(tpslTemplates.id, req.templateId),
        eq(tpslTemplates.userId, userId),
      ),
    });
    if (!found || found.deletedAt) return fail(422, 'template_not_found');
    if (found.scope !== 'perp') return fail(422, 'template_scope_mismatch');
    // The template → TP/SL step shared with plan orders (verdict, leverage,
    // carrier decision, both carriers' fail-closed conversion; see
    // planPerpTemplateTpsl). ROE basis converts by this order's leverage
    // (#924): the request's if given (it's set below first), otherwise the
    // exchange's current setting
    const planned = await planPerpTemplateTpsl({
      template: found,
      side: req.side,
      qty,
      // Always set by the anchor step above whenever templateId is present
      anchorPrice: anchorPrice ?? '0',
      tickSize: meta.tickSize,
      marginMode: req.marginMode,
      // `attachedTpSl.perp` = this exchange's perp orders can carry native
      // attached TP/SL
      nativeAvailable:
        getAdapter(exchange).capabilities.orders.attachedTpSl.perp,
      leverage: {
        known: req.leverage,
        side: leveragePosSide(req),
        read: () =>
          readPerpLeverage(exchange, credentials, ref, req.marginMode),
      },
    });
    if (!planned.ok) return fail(planned.status, planned.reason);
    template = found;
    tpslPlan = planned.tpslPlan;
    platformSpecs = planned.platformSpecs;
    platformLegs = planned.platformLegs;
  }

  /**
   * Carrier exclusivity gate (audit fix 2026-09-14; the same implementation
   * as attach / plan orders): reject if the same contract and side already
   * has protection on **another carrier** — attached platform legs stacked on
   * exchange-side position TP/SL, or native attachments stacked on local
   * in-flight platform legs, each closing once after triggering. Placed
   * before the placeholder: nothing has side effects yet, so a rejection is a
   * clean 422. If exchange-side protection can't be read, reject with 502
   * (fail-closed, same basis as attach). Orders without a template skip the
   * gate — no protection, no carrier to conflict.
   */
  if (template) {
    const probe = privateClient(exchange, credentials);
    let carrierConflict: OpeningCarrierConflict | undefined;
    try {
      carrierConflict = await openingCarrierConflict({
        client: probe,
        accountId: account.id,
        exchange,
        vehicle: 'order',
        positionMode: account.perpPositionMode,
        symbol,
        openSide: req.side,
        carrier: platformSpecs ? 'platform' : 'native',
      });
    } finally {
      await probe.close().catch(() => {});
    }
    if (carrierConflict) {
      return fail(
        carrierConflict === 'carrier_check_unavailable' ? 502 : 422,
        carrierConflict,
      );
    }
  }

  const clientOrderId = opts.idempotencyKey
    ? derivedClientOrderId(userId, opts.idempotencyKey)
    : generateClientOrderId();
  // The idempotency key is bound to request content: the same key with a
  // different contract/side/size/leverage must 409 explicitly, never silently
  // get the old order's ack. The digest is stored in its own column
  // orders.request_digest (not in raw: raw is overwritten wholesale on both
  // the success and failure write-back paths, so it'd be gone a second later)
  const requestDigest = opts.idempotencyKey
    ? createHash('sha256').update(perpOrderDigestInput(req)).digest('hex')
    : undefined;

  const client = privateClient(exchange, credentials);
  try {
    // — Idempotent placeholder (before any exchange side effect) —
    // The order is a fund-safety constraint, not style: setting leverage is
    // an **exchange-side per-contract write**; placing it before the
    // duplicate check means a replay that "changed the contract under the
    // same key" really changes the new contract's leverage before being
    // rejected with 409 — the user thinks nothing happened, yet their next
    // manual order fills at the new multiplier.
    let pending: typeof orders.$inferSelect | undefined;
    try {
      [pending] = await db
        .insert(orders)
        .values({
          userId,
          exchangeAccountId: account.id,
          exchange,
          // Environment snapshot at order time. Unwritten it's always the DB
          // default false, and demo trading orders would be counted and
          // audited as live (the basis can't join exchange_accounts: rebinding
          // flips it, rewriting history retroactively)
          simulated: account.simulated,
          marketType: 'perp',
          symbol,
          clientOrderId,
          side: req.side,
          type: req.type,
          price: req.type === 'limit' ? req.price : null,
          quantity: req.quantity,
          reduceOnly: req.reduceOnly ?? false,
          // Leverage/margin mode at order time, frozen into columns (the panel
          // badge reads them; see the orders.margin_mode comment). leverage
          // absent = keep the exchange's existing setting, so it's left empty
          // here rather than guessing a multiplier for the user
          marginMode: req.marginMode,
          ...(req.leverage !== undefined ? { leverage: req.leverage } : {}),
          /**
           * Order time-to-live. **Must land on this (idempotent placeholder)
           * insert**, not be moved into a later write-back: engine's ttlScan
           * reads exactly this row, and writing it in the write-back means the
           * TTL doesn't exist during the "accepted but not yet written back"
           * window — the stretch most likely to get stuck. Not passed down to
           * the adapter (native GTD support differs between the two exchanges;
           * engine cancels on schedule uniformly).
           */
          ...(req.ttlMinutes !== undefined
            ? { ttlMinutes: req.ttlMinutes }
            : {}),
          /**
           * Execution constraint of advanced limit orders, frozen into a column
           * (the panel's "Post Only / IOC / FOK" badge reads it). Absent and
           * `'gtc'` are both left unwritten — this column's read contract is
           * "null = gtc" (see the orders.time_in_force comment), and writing
           * gtc would just add a value nobody needs to every ordinary limit
           * order row.
           *
           * **`order_intent` is deliberately not written**: that column stores
           * "the tab the user picked"; options need it because option market
           * orders are also limit at the exchange layer and `type` can't tell
           * them apart; a perp market tab is exactly `type='market'`, the two
           * are always equal, so writing it is pure duplication.
           */
          ...(req.type === 'limit' &&
          req.timeInForce &&
          req.timeInForce !== 'gtc'
            ? { timeInForce: req.timeInForce }
            : {}),
          templateId: template?.id,
          templateVersion: template?.version,
          ...(requestDigest ? { requestDigest } : {}),
          raw: {
            marginMode: req.marginMode,
            leverage: req.leverage,
            timeInForce: req.timeInForce ?? null,
            tpsl: tpslPlan?.ok ? tpslPlan.plan.legs : (platformLegs ?? null),
            ...(platformLegs ? { tpslCarrier: 'platform' as const } : {}),
            /**
             * Audit R4-8: also freeze **what price these two legs were
             * converted from**.
             *
             * Native legs (attachAlgoOrds) go out atomically with the main
             * order, when there's no average fill price yet, so they can only
             * anchor on the fill price estimate from tpslAnchorPrice (limit
             * orders take min/max(order price, mark price), market orders the
             * mark price). When the real average fill deviates from it, a
             * "stop-loss −5%" doesn't actually realize 5%.
             *
             * The deviation can't be removed at order time (legs must go out
             * with the main order), but it **must be recorded**: without the
             * anchor, afterwards you can neither say what these legs were
             * computed from nor pick out which legs are worth re-anchoring
             * after the fill. Same basis on the option side
             * (orders.tpsl.anchorSource).
             */
            ...((tpslPlan?.ok && tpslPlan.plan.legs.length) || platformLegs
              ? {
                  tpslAnchorPrice: anchorPrice,
                  tpslAnchorSource: 'order_price' as const,
                }
              : {}),
          },
        })
        .returning();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Idempotency key replay: the same clientOrderId already exists, so read
      // back the existing row and return the same ack, without sending a second
      // order to the exchange
      return replayPerpOrder(
        userId,
        clientOrderId,
        req,
        account.simulated,
        requestDigest,
      );
    }
    if (!pending) return fail(502, 'order_persist_failed');
    const pendingId = pending.id;

    /**
     * Protection wrap-up **after the main order was accepted by the
     * exchange**: native leg read-back verification, platform leg storage.
     * Returns the legs to freeze into `raw.tpsl` and return to the caller
     * (with the three-state registered).
     *
     * It's a separate function because "accepted" has two entry points:
     * `placeOrder` returning normally, and recovering by clientOrderId after
     * the POST hit `DUPLICATE_CLIENT_ORDER_ID` (#578). The latter used to go
     * straight to idempotent replay: the replay only read back the legs frozen
     * at placeholder time, created no platform legs at all, yet the ack listed
     * legs with registered absent — the panel didn't alarm, engine had no rows
     * to activate, and the position ran naked. Both entry points must do
     * exactly the same thing, hence this single copy.
     *
     * The duplicate-key path won't create legs twice: a duplicate key only
     * happens on **the placeholder row this call itself inserted** (a
     * concurrent second send with the same key hits the insert's unique
     * constraint and never reaches the POST), and the accepted send's ack
     * never came back here, so this row's legs are created nowhere but here.
     */
    const protectAccepted = async (
      exchangeOrderId: string,
    ): Promise<PerpTpslLeg[] | undefined> => {
      /**
       * — Attached TP/SL read-back verification —
       *
       * "The exchange accepted the main order" doesn't mean "the protection
       * legs got registered". On the option side OKX was measured to silently
       * drop attachAlgoOrds (sCode=0, tp/sl all empty in order details), and
       * this perp path long merely **assumed** it reliable without ever
       * verifying — while perps have no deferred fallback (engine's
       * conditional order executor only implements options), so if it were
       * really dropped it would be pure nakedness that nobody knows about.
       *
       * **Deliberately different** from options: there, dropped legs are
       * downgraded to platform-side conditional orders; here there's nowhere
       * to go, so all we can do is record registered=false honestly and alert
       * loudly, putting "protection missing" on the panel for the user to
       * decide (cancel and re-place / attach on the exchange). The main order
       * isn't rolled back — it's already on the exchange, canceling it is
       * another write that can fail, and the user may be counting on this
       * position.
       *
       * Read-back failed / the exchange isn't wired → no registered on the
       * legs (unverified), **not** false.
       */
      const legs = tpslPlan?.ok ? tpslPlan.plan.legs : undefined;
      if (legs?.length && client.getAttachedTpslState) {
        return verifyAttachedTpsl(
          client,
          ref,
          exchangeOrderId,
          legs,
          pendingId,
        );
      }
      // — Platform-side carrier: main order accepted, store conditional
      //    orders pending (engine activates on the first opening fill). A
      //    failure doesn't roll back the main order (it's already on the
      //    exchange); each leg is marked registered=false + ALERT — same basis
      //    as option entry's platform_create_failed; the user must see the
      //    missing protection in the ack and on the panel. —
      if (platformSpecs && platformLegs && template) {
        try {
          await insertTpslLegs(
            db,
            { userId, account, ref, orderId: pendingId },
            platformSpecs,
          );
          return platformLegs.map((l) => ({ ...l, registered: true }));
        } catch (e) {
          console.error(
            `[ALERT][perp-order] platform tpsl legs create FAILED order=${pendingId}: ${e instanceof Error ? e.message : e}`,
          );
          return platformLegs.map((l) => ({ ...l, registered: false }));
        }
      }
      return legs;
    };

    // — Leverage (per-contract setting, must take effect before ordering) —
    // Leverage is set **before** placing, and failure rejects: OKX leverage is
    // a per-contract setting, and ordering first then setting leverage means
    // filling at the previous multiplier, while the margin usage and
    // liquidation price the user sees are all computed at the new one.
    if (req.leverage !== undefined) {
      try {
        await withTimeout(
          client.setLeverage(
            ref,
            req.leverage,
            req.marginMode,
            leveragePosSide(req),
          ),
          READ_TIMEOUT_MS,
        );
      } catch (e) {
        console.warn(
          `[perp] set leverage failed account=${account.id} symbol=${symbol}: ${e instanceof Error ? e.message : e}`,
        );
        // The placeholder row is already stored and must be wrapped up to a
        // final state: the order definitely didn't go out (leverage failure
        // rejects), so store rejected so same-key replays get the same reason,
        // not a vague ack_unknown
        const { status, reason } = leverageFailure(e);
        captureLeverageFailure(e, {
          reason,
          exchange,
          symbol,
          marginMode: req.marginMode,
          leverage: req.leverage,
        });
        await db
          .update(orders)
          .set({
            status: 'rejected',
            rejectReason: reason,
            updatedAt: new Date(),
            // Merge, don't overwrite (same basis as finalizeFailedOrder): this
            // row just froze this submission's original marginMode/leverage/
            // tpsl. Overwriting it wholesale with {error} loses "what
            // multiplier the user actually wanted, what protection to attach"
            // — the basis for troubleshooting and complaints — and leverage
            // failures are exactly the kind that most needs these values
            raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify({
              error: e instanceof Error ? e.message : String(e),
            })}::jsonb`,
          })
          .where(eq(orders.id, pending.id))
          .catch(() => {});
        return fail(status, reason);
      }
    }

    try {
      // Carrier exclusivity assertion (plan §2): platformSpecs and tpslPlan are
      // built mutually exclusive by the if/else above — one main order must
      // never both carry native attached and store engine legs (exactly the
      // shape that stacks into double closes). If anyone breaks the routing in
      // the future, this must blow up before sending, not be discovered via
      // complaints after both carriers fire. The placeholder row is wrapped up
      // as rejected in place (the order definitely didn't go out; same basis
      // as the leverage failure wrap-up above)
      if (platformSpecs && tpslPlan?.ok) {
        console.error(
          `[ALERT][perp-order] tpsl carrier invariant violated template=${template?.id} order=${pending.id}`,
        );
        await db
          .update(orders)
          .set({
            status: 'rejected',
            rejectReason: 'tpsl_carrier_conflict',
            updatedAt: new Date(),
          })
          .where(eq(orders.id, pending.id))
          .catch(() => {});
        return fail(422, 'tpsl_carrier_conflict');
      }
      const placed = await withTimeout(
        client.placeOrder({
          ref,
          side: req.side,
          type: req.type,
          quantity: req.quantity,
          ...(req.type === 'limit' ? { price: req.price } : {}),
          // Audit R4-11: perp limit prices are always typed by the user (market
          // orders carry no price; market closes go IOC without a price), so
          // buys floor / sells ceil to the tick, so the fill never crosses the
          // user's price
          ...(req.type === 'limit'
            ? {
                priceRounding: (req.side === 'buy' ? 'down' : 'up') as
                  | 'down'
                  | 'up',
              }
            : {}),
          // Advanced limit: postOnly/IOC/FOK passed straight to the adapter
          // (gtc equals absent)
          ...(req.type === 'limit' &&
          req.timeInForce &&
          req.timeInForce !== 'gtc'
            ? { timeInForce: req.timeInForce }
            : {}),
          marginMode: req.marginMode,
          clientOrderId,
          ...(req.reduceOnly ? { reduceOnly: true } : {}),
          ...(tpslPlan?.ok && tpslPlan.plan.legs.length
            ? { attached: tpslPlan.plan.attached }
            : {}),
        }),
        PLACE_TIMEOUT_MS,
      );

      // Native leg read-back verification / platform leg storage (see
      // protectAccepted)
      const verifiedLegs = await protectAccepted(placed.orderId);

      /**
       * — Final-state re-check for market opens (audit 2026-09-03) —
       *
       * Market order matching is synchronous: the position is built the moment
       * it's accepted. Yet the ack write-back below only carries `status`,
       * leaving `filledQuantity` at the placeholder's '0'; the re-check comes
       * right after it. The consequences come in two layers:
       *
       * 1. **Platform-side protection legs activate only after a fill**.
       *    engine's `checkActivation` reads exactly `orders.filledQuantity`,
       *    and reading 0 leaves the legs pending. What actually picks them up
       *    is the api's in-process 60s reconciliation timer, or the
       *    `probeSourceFill` probe in engine's polling — for staged/trailing
       *    strategy opens, protection is **not in effect** during that time.
       *    The probe path is a fallback (the last insurance when api is down)
       *    and shouldn't be the main path.
       * 2. On activation, legs re-anchor on the **average fill price** (audit
       *    M5). The average likewise only comes from the re-check; without it,
       *    the legs' trigger prices stay at the pre-order anchor.
       *
       * Word for word the same semantics and **the same order** as the IOC
       * final-state re-check for market closes: store the acceptance first
       * (exchangeOrderId is the only recovery clue after a crash), then spend
       * one round trip on the final state. If it can't be found, leave things
       * as they are and the probe still covers it — filledQuantity in the ack
       * keeps the established basis "only present after a final-state
       * re-check"; absent means "unknown", and callers must not assume filled.
       *
       * **IOC / FOK belong here too** (added 2026-09-18): at the request layer
       * they're `limit + timeInForce`, yet matching likewise completes the
       * moment they're accepted — the criterion is "will this order rest on
       * the book", not the literal `type`. Previously only `type ===
       * 'market'` was checked, so an IOC limit order got an acceptance ack and
       * the local row stayed `open`, while the exchange side was long
       * `state=canceled / accFillSz=0` (measured on OKX demo trading,
       * cancelSource=14). Users choose IOC precisely to know immediately
       * whether it filled, yet the panel had to wait for the next
       * reconciliation round (~20–30s) to correct it.
       *
       * Ordinary limits (gtc / postOnly) still aren't re-checked: resting on
       * the book is the goal achieved, and fill progress converges via the
       * order list / reconciliation.
       */
      await db
        .update(orders)
        .set({
          exchangeOrderId: placed.orderId,
          status: placed.status,
          updatedAt: new Date(),
          // Merge, don't overwrite. This spot loses nothing today (fields match
          // the placeholder's one-to-one), but overwrite-style writing is where
          // the **next** loss starts: add a field on the placeholder side,
          // forget to sync it here, and it quietly vanishes. raw is frozen
          // incrementally; always add, never overwrite
          raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify({
            marginMode: req.marginMode,
            leverage: req.leverage,
            timeInForce: req.timeInForce ?? null,
            // Freeze the **post-verification** copy: the panel and ack both
            // read here, and writing the unverified copy would leave the
            // three-state registered in memory only (see readFrozenTpslLegs)
            tpsl: verifiedLegs ?? null,
            exchangeOrder: placed,
          })}::jsonb`,
        })
        .where(eq(orders.id, pending.id));

      let entryStatus = placed.status;
      let entryFilled =
        Number(placed.filledQuantity) > 0 ? placed.filledQuantity : undefined;
      let entryAvgPx = entryFilled
        ? (placed.avgFillPrice ?? undefined)
        : undefined;
      const settlesImmediately =
        req.type === 'market' ||
        req.timeInForce === 'ioc' ||
        req.timeInForce === 'fok';
      if (settlesImmediately && !entryFilled) {
        const final = await confirmPerpIocOutcome(
          client,
          ref,
          placed.orderId,
        ).catch(() => null);
        /**
         * Write back even on zero fill — but **only once a final state is
         * obtained**.
         *
         * The original criterion was "write only if filled size > 0", enough
         * for market orders (zero fill on a market order is a rare edge case),
         * but for IOC/FOK it misses precisely **the most common case**: an IOC
         * that can't take the opposite side is canceled by the exchange after
         * zero fill, so the local row stays `open` forever.
         *
         * Non-final states (the `partiallyFilled` returned by
         * `confirmPerpIocOutcome` after retries are exhausted) aren't written
         * as final — in this repo that's an "in flight" status, and accepting
         * it as final would shut out later fills; that branch still comes in by
         * fill size under the old basis. Not found (null) always leaves things
         * as they are for reconciliation to cover.
         */
        const settledFill = final && Number(final.filledQuantity) > 0;
        if (final && (settledFill || isTerminalOrderStatus(final.status))) {
          entryStatus = final.status;
          if (settledFill) {
            entryFilled = final.filledQuantity;
            entryAvgPx = final.avgFillPrice ?? undefined;
          }
          // The zero-fill branch doesn't touch filledQuantity / avgFillPrice:
          // they're 0 / null from the placeholder already, writing again is
          // just noise, and writing them wrong (e.g. overwriting avgFillPrice
          // with null) would erase a value just written back elsewhere
          await db
            .update(orders)
            .set({
              status: entryStatus,
              ...(settledFill
                ? {
                    filledQuantity: entryFilled,
                    avgFillPrice: entryAvgPx ?? null,
                  }
                : {}),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, pending.id))
            .catch((e) => {
              console.warn(
                `[perp] entry fill sync failed order=${pending.id}: ${e instanceof Error ? e.message : e}`,
              );
            });
          // Send even if the DB write fails: the fill is an exchange-side fact,
          // and reconciliation's backfill computes the same dedupe key
          if (settledFill) {
            notifyInlineFill(pending, {
              filledQuantity: final.filledQuantity,
              avgFillPrice: final.avgFillPrice,
              status: final.status,
              filledAt: final.updatedTs,
            });
          }
        }
      }

      if (template) {
        // Best-effort: the exchange ack is already stored (the previous
        // update). Throwing into catch over one "last used at" row would make
        // finalizeFailedOrder overwrite raw with { error } and degrade the ack
        // to a 502 ackUnknown — while the order rests perfectly fine on the
        // exchange.
        await db
          .update(tpslTemplates)
          .set({ lastUsedAt: new Date() })
          .where(eq(tpslTemplates.id, template.id))
          .catch((e) => {
            console.warn(
              `[perp] template lastUsedAt update failed id=${template.id}: ${e instanceof Error ? e.message : e}`,
            );
          });
      }
      console.log(
        `[audit] perp order placed user=${userId} exchange=${exchange} order=${pending.id} clOrdId=${clientOrderId} exOrdId=${placed.orderId} symbol=${symbol} side=${req.side} type=${req.type} qty=${req.quantity} lev=${req.leverage ?? '-'} mode=${req.marginMode} reduceOnly=${req.reduceOnly ?? false} simulated=${account.simulated}`,
      );

      return {
        ok: true,
        result: {
          orderId: pending.id,
          clientOrderId,
          exchangeOrderId: placed.orderId,
          exchange,
          symbol,
          side: req.side,
          type: req.type,
          ...(req.type === 'limit' && req.price ? { price: req.price } : {}),
          quantity: req.quantity,
          status: entryStatus,
          ...(entryFilled ? { filledQuantity: entryFilled } : {}),
          ...(entryAvgPx ? { avgFillPrice: entryAvgPx } : {}),
          reduceOnly: req.reduceOnly ?? false,
          marginMode: req.marginMode,
          ...(req.leverage !== undefined ? { leverage: req.leverage } : {}),
          // Read the **stored row**, not the request: the ack should equal what
          // actually took effect, and the replay path reads this column too.
          // The two are equal today, but holding by construction beats
          // holding by coincidence
          ...(pending.ttlMinutes ? { ttlMinutes: pending.ttlMinutes } : {}),
          simulated: account.simulated,
          // The ack gives the **post-verification** copy: the frontend's
          // success message uses it to tell "placed with the order" from
          // "exchange didn't register this protection leg", two statements
          // that mean completely different things to the user.
          // The platform carrier must carry it too — its verifiedLegs are the
          // three-state "conditional order stored or not" (registered); without
          // it, when insertTpslLegs fails the user gets an ordinary success ack
          // and the frontend's "平台侧保护未能创建" (Platform-side protection
          // could not be created) alert is never reached (while the replay ack
          // replayTpsl reads the frozen raw and does carry it — first call and
          // replay would disagree)
          ...(template && (tpslPlan?.ok || platformLegs)
            ? {
                tpsl: {
                  templateId: template.id,
                  templateVersion: template.version,
                  attached:
                    verifiedLegs ??
                    (tpslPlan?.ok ? tpslPlan.plan.legs : (platformLegs ?? [])),
                },
              }
            : {}),
        },
      };
    } catch (err) {
      return finalizeFailedOrder(pending.id, err, userId, {
        client,
        ref,
        clientOrderId,
        // Recovered after a duplicate key = accepted: protection wrap-up is the
        // same as normal acceptance (#578); verified/stored legs are frozen
        // back into raw.tpsl, which the replay below reads
        onPlaced: async (found) => {
          const legs = await protectAccepted(found.orderId);
          if (!legs) return;
          await db
            .update(orders)
            .set({
              raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify(
                { tpsl: legs },
              )}::jsonb`,
              updatedAt: new Date(),
            })
            .where(eq(orders.id, pendingId));
        },
        replay: () =>
          replayPerpOrder(
            userId,
            clientOrderId,
            req,
            account.simulated,
            requestDigest,
          ),
      });
    }
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Unified wrap-up for audit M2 semantics: only "the exchange explicitly
 * rejected" lands as final rejected. Timeouts/network/rate limits are
 * outcome-unknown — the order may have been accepted, and writing rejected
 * would make it forever invisible locally; the user sees "failed" while
 * holding a real position. Unknown always stays pending +
 * rejectReason=ack_unknown.
 *
 * The one exception is a pre-write read timeout (#560): the POST never left,
 * so the order **definitely wasn't placed**, and like an explicit rejection
 * it lands as final rejected (reason `pre_write_timeout`), returning 409 so
 * the user can retry directly. Left in pending / ack_unknown, the row would
 * hold closable size waiting for reconciliation to wrap it up, and retries
 * would be blocked by the frontend as "outcome unknown". Only this one error
 * class counts; the POST's own timeout is still outcome-unknown.
 *
 * The second exception goes the other way: `DUPLICATE_CLIENT_ORDER_ID`
 * (#568), though an InvalidOrderError, is the exchange saying "this order is
 * already here" — first send accepted, second hit the key (network-layer
 * replay / double click). Landing rejected would delete a real order from the
 * reconciliation set. Same basis as engine: **re-query by clientOrderId
 * first**: found → fill in the order id on the row and the ack goes through
 * idempotent replay; gone → canceled; unclear → leave pending + ack_unknown
 * for sync to wrap up. When `dup` is absent (the caller didn't provide the
 * client needed for the re-query) it falls back to the original logic, rather
 * than silently swallowing into ack_unknown.
 */
async function finalizeFailedOrder<R>(
  localOrderId: string,
  err: unknown,
  userId: string,
  dup?: {
    client: PrivateTradingClient;
    ref: InstrumentRef;
    clientOrderId: string;
    /**
     * After the re-query finds "order placed", before replay: do what the
     * normal acceptance path does after the POST (protection legs for opens,
     * #578). Replay happens even if it throws — the order really is on the
     * exchange, and the ack mustn't degrade because of it
     */
    onPlaced?: (found: Order) => Promise<void>;
    /**
     * Ack after the re-query finds "order placed": read back from the row
     * (replayPerpOrder / replayPerpClose)
     */
    replay: () => Promise<R>;
  },
): Promise<Fail | R> {
  if (dup && isDuplicateClientOrderId(err)) {
    const lookup = await reconcileDuplicateOrder({
      client: dup.client,
      ref: dup.ref,
      localOrderId,
      clientOrderId: dup.clientOrderId,
      err,
      withTimeout: (p) => withTimeout(p, 8_000),
      tag: 'perp',
    });
    trackEvent('order_duplicate_reconciled', {
      market_type: 'perp',
      state: lookup.state,
    });
    if (lookup.state === 'placed') {
      await dup.onPlaced?.(lookup.found).catch((e) => {
        console.error(
          `[ALERT][perp-order] post-accept protection after duplicate reconcile FAILED order=${localOrderId}: ${e instanceof Error ? e.message : e}`,
        );
      });
      return dup.replay();
    }
    if (lookup.state === 'gone') return fail(422, DUPLICATE_REASON);
    return { ...fail(502, upstreamMsg(err)), ackUnknown: true };
  }
  const notSubmitted = isPreWriteTimeout(err);
  const rejected =
    notSubmitted ||
    err instanceof InvalidOrderError ||
    err instanceof AuthError ||
    err instanceof PermissionError;
  const rejectReason = notSubmitted
    ? PRE_WRITE_TIMEOUT
    : rejected
      ? err instanceof InvalidOrderError
        ? err.reason
        : err.name
      : 'ack_unknown';
  // Order final-state reporting: a rejection and "acceptance outcome unknown"
  // are very different things, sent separately.
  // ack_unknown especially must be visible — the order may already have filled
  // on the exchange without us knowing locally, the most dangerous kind of
  // failure (re-placing doubles the position).
  // Only non-sensitive dimensions: no size, price, or account id.
  trackEvent(rejected ? 'order_rejected' : 'order_ack_unknown', {
    market_type: 'perp',
    reject_reason: rejectReason,
    error_type: err instanceof Error ? err.name : 'unknown',
  });
  await db
    .update(orders)
    .set({
      ...(rejected ? { status: 'rejected' as const } : {}),
      rejectReason,
      updatedAt: new Date(),
      // Merge, don't overwrite: this row already froze what replay needs (the
      // close's marginMode snapshot, the clearing trace canceledConflicts, the
      // order's original tpsl). Overwriting it wholesale with {error} would
      // erase, on the failure path, the troubleshooting/complaint record of
      // "which resting orders we already canceled on the user's behalf".
      raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      })}::jsonb`,
    })
    .where(eq(orders.id, localOrderId))
    .catch(() => {});
  console.warn(
    `[perp] place failed user=${userId} order=${localOrderId} outcome=${rejected ? 'rejected' : 'ack_unknown'} error=${err instanceof Error ? `${err.name}: ${err.message}` : err}`,
  );
  if (notSubmitted) return fail(PRE_WRITE_TIMEOUT_STATUS, PRE_WRITE_TIMEOUT);
  if (err instanceof InvalidOrderError) return fail(422, err.reason);
  if (err instanceof AuthError) return fail(422, authFailureCode(err));
  if (err instanceof PermissionError)
    return fail(422, 'trade_permission_missing');
  return { ...fail(502, upstreamMsg(err)), ackUnknown: true };
}

/**
 * TP/SL legs in the replay ack: restored from the original frozen into
 * `orders.raw.tpsl` at order time.
 *
 * If the first ack carries tpsl but the replay doesn't, after a timeout retry
 * the frontend shows protection leg info that disagrees with the exchange
 * (the panel would treat it as "this order has no protection"). The legs'
 * authoritative original is already frozen on the row (see the basis in
 * order-tpsl-attribution); this only does one validated read-back — if it
 * can't be parsed it's omitted entirely, never half-trusted into a partial
 * tpsl.
 */
function replayTpsl(row: {
  templateId: string | null;
  templateVersion: number | null;
  raw: unknown;
}): PerpOrderResult['tpsl'] | undefined {
  if (!row.templateId || row.templateVersion === null) return undefined;
  const parsed = readFrozenTpslLegs(row.raw);
  if (!parsed) return undefined;
  return {
    templateId: row.templateId,
    templateVersion: row.templateVersion,
    attached: parsed,
  };
}

/**
 * Reads back attached TP/SL for verification, writing the result into the
 * legs' `registered`.
 *
 * Three invariants; break any one and this function becomes a liability:
 *
 * 1. **A failed read-back doesn't change the verdict**. Timeouts, rate
 *    limits, the exchange not supporting this read-back — always return the
 *    legs unverified as they were (registered absent). On the option side a
 *    failed read-back downgrades to deferred (possible thanks to the
 *    platform-side fallback); perps have no fallback, and writing "couldn't
 *    read" as registered=false would only create a flood of false alarms,
 *    whose cost is users attaching a second stop-loss.
 * 2. **Don't roll back the main order**. The order is already on the
 *    exchange. Canceling is another write that can fail, and it may already
 *    have filled at this point — closing the user's position is far worse
 *    than letting them see "protection missing".
 * 3. **Absent ≠ false**. The adapter side also returns three states per leg
 *    (see getAttachedTpslState); only an explicit read of "this leg isn't
 *    there" lands false.
 */
async function verifyAttachedTpsl(
  client: PrivateTradingClient,
  ref: InstrumentRef,
  orderId: string,
  legs: PerpTpslLeg[],
  localOrderId: string,
): Promise<PerpTpslLeg[]> {
  let state: { takeProfit?: boolean; stopLoss?: boolean };
  try {
    state = await withTimeout(
      // Already null-checked at the call site above; the ?. here only narrows
      // the type
      client.getAttachedTpslState?.(ref, orderId) ?? Promise.resolve({}),
      TPSL_VERIFY_TIMEOUT_MS,
    );
  } catch (e) {
    // Invariant 1: unreadable is unreadable; don't claim protection missing
    // on that basis
    console.warn(
      `[perp-order] tpsl verify failed order=${localOrderId}: ${
        e instanceof Error ? e.message : e
      }`,
    );
    return legs;
  }
  const verified = legs.map((l) =>
    state[l.leg] === undefined ? l : { ...l, registered: state[l.leg] },
  );
  const missing = verified.filter((l) => l.registered === false);
  if (missing.length) {
    // Perps have no platform-side fallback: this log line is the only alarm
    // that "the user is running naked right now"
    console.error(
      `[perp-order] exchange did not register attached tpsl order=${localOrderId} legs=${missing
        .map((l) => l.leg)
        .join(',')}`,
    );
  }
  return verified;
}

/**
 * Reads back the original protection legs frozen on `orders.raw.tpsl`
 * (shared by panel lists and ack replay).
 *
 * "Omit entirely if it can't be parsed" is deliberate: half a set of legs is
 * worse than none — the panel shows "已挂止盈" (TP placed) while the SL
 * actually failed to parse, and the user believes there's downside
 * protection.
 */
export function readFrozenTpslLegs(raw: unknown): PerpTpslLeg[] | undefined {
  const parsed = perpTpslLeg
    .array()
    .safeParse((raw as { tpsl?: unknown } | null)?.tpsl);
  return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
}

/**
 * Idempotency key replay: reads back the existing order row to restore the
 * ack.
 *
 * Each of the three existing states has its own correct response:
 * - **Digest mismatch** → 409 idempotency_conflict. The same key with a
 *   different payload isn't a duplicate order; silently returning the old
 *   order's ack would make the user think the new parameters took effect
 *   (same basis as orders.request_digest).
 * - **Already explicitly rejected** (local validation / leverage failure /
 *   exchange rejection) → return the same reason as is. Such orders
 *   definitely didn't stay on the exchange and shouldn't degrade into a vague
 *   ack_unknown.
 * - **Still in flight** (no exchange order id) → don't fabricate an ack;
 *   respond as "accepted, outcome unknown".
 */
async function replayPerpOrder(
  userId: string,
  clientOrderId: string,
  req: PerpOrderRequest,
  simulated: boolean,
  requestDigest?: string,
): Promise<PlacePerpOrderResult> {
  const existing = await db.query.orders.findFirst({
    where: and(
      eq(orders.clientOrderId, clientOrderId),
      eq(orders.userId, userId),
    ),
  });
  if (!existing) return fail(502, 'order_persist_failed');
  // Old rows with NULL request_digest **explicitly skip** the comparison
  // (backward compatibility, same as the option path)
  if (
    requestDigest &&
    existing.requestDigest &&
    existing.requestDigest !== requestDigest
  ) {
    console.warn(
      `[perp] idempotency conflict user=${userId} clOrdId=${clientOrderId} order=${existing.id}`,
    );
    return fail(409, 'idempotency_conflict');
  }
  console.log(
    `[audit] perp order idempotent replay user=${userId} order=${existing.id} clOrdId=${clientOrderId}`,
  );
  if (existing.status === 'rejected') {
    return fail(
      rejectedReplayStatus(existing.rejectReason),
      existing.rejectReason ?? 'order_rejected',
    );
  }
  if (!existing.exchangeOrderId) {
    return { ...fail(502, 'ack_unknown'), ackUnknown: true };
  }
  // If the first call carries it and the replay doesn't, after a retry the
  // panel would show a protected order as a naked one
  const tpsl = replayTpsl(existing);
  return {
    ok: true,
    result: {
      orderId: existing.id,
      clientOrderId,
      exchangeOrderId: existing.exchangeOrderId,
      exchange: req.exchange,
      symbol: req.symbol,
      side: existing.side,
      type: existing.type,
      ...(existing.price ? { price: existing.price } : {}),
      quantity: existing.quantity,
      status: existing.status,
      reduceOnly: existing.reduceOnly,
      marginMode: req.marginMode,
      ...(req.leverage !== undefined ? { leverage: req.leverage } : {}),
      // TTL comes from the **stored row**, not the request: reaching here on
      // replay means the digest already matched (the same key with a
      // different ttl 409s above), so what actually took effect governs.
      // If the first call carries it and the replay doesn't, after a retry
      // the panel would show an order with a TTL as indefinite
      ...(existing.ttlMinutes ? { ttlMinutes: existing.ttlMinutes } : {}),
      simulated,
      ...(tpsl ? { tpsl } : {}),
    },
  };
}

// ---------- Cancel / amend ----------

export type PerpMutationResult = { ok: true } | Fail;

export async function cancelPerpOrder(
  userId: string,
  req: CancelPerpOrderRequest,
): Promise<PerpMutationResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const resolved = await resolveAccount(userId, req.exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const client = privateClient(req.exchange, resolved.credentials);
  try {
    await withTimeout(
      client.cancelOrder(perpRef(req.exchange, req.symbol), {
        orderId: req.orderId,
      }),
      READ_TIMEOUT_MS,
    );
    /**
     * If there's a matching local row (an order sent by the platform), wrap it
     * up too; orders originating on the exchange side have no local row, which
     * isn't a failure.
     *
     * Audit OT-L2: no blind write of `status='canceled'`. Cancel accepted ≠
     * this order never filled — a limit order may well have partially filled
     * before being canceled, and a blind write changes only the status without
     * filledQuantity: the row immediately leaves the in-flight status set,
     * reconciliation only scans in-flight orders, and the fill size can
     * **never** be backfilled; engine's platform-side TP/SL legs then wrap up
     * as source_unfilled, and the filled part of the position is left
     * unprotected. So use the same wrap-up as order_gone: query the order for
     * its final state and fill size first, then CAS write-back; fall back to
     * today's "wrap up as canceled" (with a warn) only when the re-query truly
     * can't get it. Audit L13's exchange/marketType dimensions and the CAS are
     * all in settleGonePerpOrder.
     */
    await settleGonePerpOrder(
      userId,
      resolved.row.id,
      req.exchange,
      client,
      req.symbol,
      req.orderId,
      { ackedCanceled: true },
    );
    console.log(
      `[audit] perp order canceled user=${userId} exchange=${req.exchange} exOrdId=${req.orderId} symbol=${req.symbol}`,
    );
    return { ok: true };
  } catch (e) {
    // Already filled/canceled/nonexistent: not a fault for the user; the
    // frontend just refreshes the list on this code.
    // But the list reads the local snapshot, where the row still hangs as open
    // — determine its final state in place and wrap it up (see the function
    // comment)
    if (e instanceof OrderGoneError) {
      await settleGonePerpOrder(
        userId,
        resolved.row.id,
        req.exchange,
        client,
        req.symbol,
        req.orderId,
      );
      return fail(422, 'order_gone');
    }
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    // Insufficient permission and invalid Key must be kept apart: for the
    // former, rebinding a Key with the same permissions does nothing
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    return fail(502, upstreamMsg(e));
  } finally {
    await client.close().catch(() => {});
  }
}

export async function amendPerpOrder(
  userId: string,
  req: AmendPerpOrderRequest,
): Promise<PerpMutationResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  if (!getAdapter(req.exchange).capabilities.orders.amend) {
    return fail(501, 'amend_not_supported');
  }
  const resolved = await resolveAccount(userId, req.exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const client = privateClient(req.exchange, resolved.credentials);
  try {
    /**
     * Audit OT-L1: the new order price is aligned to the tick by side on the
     * same basis as placing/closing (buy floor / sell ceil; see
     * placePerpOrder's priceRounding comment). Without it the adapter rounds
     * to nearest by default, and the amended price could cross the price the
     * user typed — amending is precisely when the user is hand-tuning a
     * price. Only the local row knows the side (the exchange amend API doesn't
     * take side): with no local row (another client's order) or a read
     * failure, don't pass it and keep the original nearest; an unreadable
     * side mustn't block the amend itself.
     */
    const side = req.newPrice
      ? await db.query.orders
          .findFirst({
            columns: { side: true },
            where: and(
              eq(orders.userId, userId),
              eq(orders.exchangeAccountId, resolved.row.id),
              eq(orders.exchange, req.exchange),
              eq(orders.marketType, 'perp'),
              eq(orders.exchangeOrderId, req.orderId),
            ),
          })
          .then((row) => row?.side)
          .catch(() => undefined)
      : undefined;
    await withTimeout(
      client.amendOrder({
        ref: perpRef(req.exchange, req.symbol),
        orderId: req.orderId,
        ...(req.newPrice ? { newPrice: req.newPrice } : {}),
        ...(req.newQuantity ? { newQuantity: req.newQuantity } : {}),
        ...(side === 'buy' || side === 'sell'
          ? {
              priceRounding:
                side === 'buy' ? ('down' as const) : ('up' as const),
            }
          : {}),
      }),
      READ_TIMEOUT_MS,
    );
    // Amend has ack semantics (accepted by the exchange = success); the new
    // price/size is written back to the local row on the spot: the panel reads
    // the local snapshot, and without write-back the list still shows the old
    // price after "amend succeeded" until the next reconciliation round.
    // newQuantity is in base like the table's quantity (see the
    // amendPerpOrderRequest comment); fill progress isn't touched — that's
    // reconciliation's job. Same basis as option amend (option-order.ts).
    // Raise the watermark before writing back: the in-flight reconciliation
    // round holds the pre-amend in-flight list, and finding "price changed"
    // would write the old price back (#509; see snapshot-watermark)
    markMirrorPatched('orders', resolved.row.id);
    await db
      .update(orders)
      .set({
        ...(req.newPrice ? { price: req.newPrice } : {}),
        ...(req.newQuantity ? { quantity: req.newQuantity } : {}),
        // The user changed the price by hand = chasing ends: if engine were
        // still following the book, it would overwrite this hand-typed price
        // back to the top of book on the next tick — "I clearly changed the
        // price, why did it change again". Amending only size leaves chasing
        // alone (the price is still set by the book)
        ...(req.newPrice
          ? {
              raw: sql`coalesce(${orders.raw}, '{}'::jsonb) - ${PERP_CHASE_RAW_KEY}`,
            }
          : {}),
        updatedAt: new Date(),
      })
      // Audit L13: same as cancel, the condition must include the
      // exchange/marketType dimensions (the same id across exchanges)
      .where(
        and(
          eq(orders.userId, userId),
          eq(orders.exchangeAccountId, resolved.row.id),
          eq(orders.exchange, req.exchange),
          eq(orders.marketType, 'perp'),
          eq(orders.exchangeOrderId, req.orderId),
        ),
      )
      .catch((e) => {
        // Write-back failure doesn't swallow the amend: the exchange side
        // already took it; the next reconciliation round fixes local state
        console.warn(
          `[perp] amend local sync failed exOrdId=${req.orderId}: ${e instanceof Error ? e.message : e}`,
        );
      });
    console.log(
      `[audit] perp order amended user=${userId} exchange=${req.exchange} exOrdId=${req.orderId} px=${req.newPrice ?? '-'} qty=${req.newQuantity ?? '-'}`,
    );
    return { ok: true };
  } catch (e) {
    // Same as cancel: the local row is still open and a frontend refresh won't
    // change it, so determine the final state in place and wrap it up
    if (e instanceof OrderGoneError) {
      await settleGonePerpOrder(
        userId,
        resolved.row.id,
        req.exchange,
        client,
        req.symbol,
        req.orderId,
      );
      return fail(422, 'order_gone');
    }
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    // Insufficient permission and invalid Key must be kept apart: for the
    // former, rebinding a Key with the same permissions does nothing
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    // Only the amend call can throw in this try (the side read and the
    // write-back swallow their own errors): a timeout is "maybe amended"
    return { ...fail(502, upstreamMsg(e)), ...amendAckUnknown(e) };
  } finally {
    await client.close().catch(() => {});
  }
}

// ---------- Order chasing ----------

/**
 * The price chasing aims for: buy order → best bid, sell order → best ask
 * (**own side's** top of book; queue, don't take). A missing level ('0' /
 * empty string / non-numeric) returns undefined — no fallback to last /
 * mark: those aren't "order book prices", and amending to them means placing
 * at a price the user never saw. Pure function; engine's following check
 * starts from it (see order-chasing/policies.ts).
 */
export function perpChaseTargetPrice(
  side: 'buy' | 'sell',
  book: { bid: string; ask: string },
): string | undefined {
  const raw = side === 'buy' ? book.bid : book.ask;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? raw : undefined;
}

export type ChasePerpOrderOutcome = { ok: true } & ChasePerpOrderResult;

/**
 * Order chasing: immediately amend the order price to the same-side top of
 * book, and set the `raw.chase` marker for engine to keep following (amending
 * along as best bid/ask moves up; see engine order-chasing).
 *
 * The first jump happens in api rather than leaving it all to engine: after
 * clicking confirm the user must see the price move right away, or get the
 * rejection right away (amend rejected / order no longer in flight). engine
 * polls on a 3s cadence; doing the first amend there too would show the user
 * a window of "confirmed but nothing happened" before the price quietly
 * changes.
 *
 * Only **in-flight limit orders placed through this platform** are accepted:
 * other clients' orders have no local row, so engine can't poll them; market
 * orders have no order price to chase. "Not in flight" wraps up as
 * order_gone (the local row may lag; see settleGone).
 */
export async function chasePerpOrder(
  userId: string,
  req: ChasePerpOrderRequest,
): Promise<ChasePerpOrderOutcome | Fail> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  if (!getAdapter(req.exchange).capabilities.orders.amend) {
    return fail(501, 'amend_not_supported');
  }
  const resolved = await resolveAccount(userId, req.exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const row = await db.query.orders.findFirst({
    where: and(
      eq(orders.userId, userId),
      eq(orders.exchangeAccountId, resolved.row.id),
      eq(orders.exchange, req.exchange),
      eq(orders.marketType, 'perp'),
      eq(orders.exchangeOrderId, req.orderId),
    ),
  });
  if (!row || row.symbol !== req.symbol) return fail(422, 'order_not_local');
  if (row.type !== 'limit' || !row.price) {
    return fail(422, 'order_not_chaseable');
  }
  if (!(OPEN_STATUSES as readonly string[]).includes(row.status)) {
    return fail(422, 'order_gone');
  }
  const ref = perpRef(req.exchange, req.symbol);
  const simulated = resolved.row.simulated;
  let target: string | undefined;
  try {
    const ticker = await withTimeout(
      getPublicClient(req.exchange, { simulated }).getTicker(ref),
      READ_TIMEOUT_MS,
    );
    target = perpChaseTargetPrice(row.side, ticker);
  } catch {
    target = undefined;
  }
  if (!target) return fail(422, 'book_unavailable');

  // If the original price is already at the top of book, don't amend: Bitget
  // returns 25571 for "no change between before and after" (the same check as
  // in the amend dialog), so just set the marker and let engine take over
  const amended = Number(target) !== Number(row.price);
  const client = privateClient(req.exchange, resolved.credentials);
  try {
    if (amended) {
      await withTimeout(
        client.amendOrder({
          ref,
          orderId: req.orderId,
          newPrice: target,
          // Align to the tick by side on the same basis as amend/place (buy
          // floor / sell ceil). The top of book is already on the grid; this
          // only denies the adapter's default nearest rounding a chance to
          // cross the book
          priceRounding: row.side === 'buy' ? 'down' : 'up',
        }),
        READ_TIMEOUT_MS,
      );
    }
    const flag = {
      [PERP_CHASE_RAW_KEY]: {
        mode: 'book',
        startedAt: Date.now(),
        fromPrice: row.price,
      },
    };
    // CAS includes the in-flight status set: during the amend round trip
    // reconciliation may already have moved this row to a final state, and a
    // chase marker on a final row would only make the panel's history row show
    // "追单中" (Chasing)
    await db
      .update(orders)
      .set({
        ...(amended ? { price: target } : {}),
        raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify(flag)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(
        and(eq(orders.id, row.id), inArray(orders.status, [...OPEN_STATUSES])),
      )
      .catch((e) => {
        // The exchange side already amended successfully; a failed local
        // write-back doesn't swallow the result. The marker not landing means
        // engine won't take over, and the user sees "price changed, button
        // still says chase"; clicking again suffices
        console.warn(
          `[perp] chase local write failed exOrdId=${req.orderId}: ${e instanceof Error ? e.message : e}`,
        );
      });
    console.log(
      `[audit] perp order chase started user=${userId} exchange=${req.exchange} exOrdId=${req.orderId} side=${row.side} from=${row.price} -> ${target} amended=${amended}`,
    );
    return { ok: true, chasing: true, price: target, amended };
  } catch (e) {
    if (e instanceof OrderGoneError) {
      await settleGonePerpOrder(
        userId,
        resolved.row.id,
        req.exchange,
        client,
        req.symbol,
        req.orderId,
      );
      return fail(422, 'order_gone');
    }
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    return fail(502, upstreamMsg(e));
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Stop chasing: only deletes the local marker, without touching the exchange
 * — the order stays at the last chased price waiting to fill (the user wants
 * "stop following", not a cancel). engine's next scan (≤3s) no longer sees
 * the row and unsubscribes from the book; within that window it amends at
 * most one more tick, which is acceptable.
 */
export async function stopChasePerpOrder(
  userId: string,
  req: ChasePerpOrderRequest,
): Promise<PerpMutationResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  // Stopping only changes the local row's marker without touching the
  // exchange, so there's no account resolution; if an account is given,
  // narrow by it; if not and the same order id matches rows of two accounts,
  // likewise don't pick for the user (same basis as resolveOptionAccount)
  const hits = await db.query.orders.findMany({
    columns: { id: true, symbol: true, raw: true },
    where: and(
      eq(orders.userId, userId),
      ...(req.accountId ? [eq(orders.exchangeAccountId, req.accountId)] : []),
      eq(orders.exchange, req.exchange),
      eq(orders.marketType, 'perp'),
      eq(orders.exchangeOrderId, req.orderId),
    ),
    limit: 2,
  });
  const row = pickAccountRow(hits, req.accountId);
  if (row === 'account_required') return fail(422, row);
  if (!row || row.symbol !== req.symbol) return fail(422, 'order_not_local');
  // Not chasing counts as success too: the target state is already reached,
  // and an error would only confuse the user staring at a button that's gone
  if (!readPerpChase(row.raw)) return { ok: true };
  await db
    .update(orders)
    .set({
      raw: sql`coalesce(${orders.raw}, '{}'::jsonb) - ${PERP_CHASE_RAW_KEY}`,
      updatedAt: new Date(),
    })
    .where(eq(orders.id, row.id));
  console.log(
    `[audit] perp order chase stopped user=${userId} exchange=${req.exchange} exOrdId=${req.orderId}`,
  );
  return { ok: true };
}

/**
 * Local wrap-up after a cancel/amend hits "no longer in flight" (OKX 51503 /
 * Bitget equivalent codes).
 *
 * The exchange only tells us "this order can't be touched", not whether it
 * was **filled** or **canceled**. Before this, both paths just returned
 * order_gone with the local row still hanging as open — the panel reads the
 * local snapshot, so after the frontend's "已为你刷新列表" (List refreshed for
 * you) the row didn't budge. The frontend does push another `/perps/sync` on
 * order_gone, but that reconciliation is held back by the account-level 10s
 * throttle (cross-process SET NX), spinning idle right after a sync; and an
 * order hanging as open forever is also taken for truly in flight by
 * engine's "in-flight child order" checks (all six checks on
 * orders.conditional_order_id filter by the status set).
 *
 * The wrap-up basis is exactly the same as perp-activity's reconcileOrders,
 * not a separate set:
 * - **Query the order** before writing back. Only a query can answer filled
 *   vs canceled; never guess "can't amend = canceled" — guessing wrong writes
 *   a filled order as canceled, and the panel undercounts a position by it;
 * - Only when not found (beyond the exchange retention window / never
 *   accepted) wrap up as canceled;
 * - Both write-backs' WHERE include the **in-flight status set** as a CAS:
 *   during the query round trip, reconciliation / the IOC final-state
 *   re-check may already have written a more accurate final state, which
 *   the older "order not found" observation must not overwrite;
 * - Audit L13: exchangeOrderId is unique only within the "exchange × market"
 *   dimension (OKX/Bitget order ids are pure digits), so the condition must
 *   include exchange/marketType.
 *
 * Plan orders **don't come here**: that path's local carrier is the
 * perp_plan_orders snapshot table (no status column; wrap-up deletes the row
 * instead of changing status); see cancelPerpPlanOrder in perp-plan.ts.
 *
 * Also used after a **successful** cancel (audit OT-L2, `ackedCanceled`):
 * accepted ≠ never filled; partial fills before the cancel can only be
 * obtained by querying, and this is the last chance — a row written as
 * canceled leaves the in-flight set and reconciliation stops scanning it. The
 * only difference: a non-gone query failure retries once (one network blip
 * shouldn't lose the fill size forever).
 *
 * **If the re-query can't get a trustworthy final state, write nothing**
 * (#438, overturning the earlier choice of "ackedCanceled falls back to
 * wrapping up as canceled"): when both re-queries fail, or the re-query still
 * reports in flight (the eventual-consistency window between cancel ack and
 * order query), leave it in the in-flight set for reconciliation. It used to
 * be thought that "leaving it open is worse than missing the fill size";
 * prod proved the reverse: a canceled row missing its fill size makes engine
 * cancel the real position's stop-loss, while leaving it open only hangs one
 * extra round on the panel.
 *
 * Never throws: the caller has already decided what to return, and a failed
 * wrap-up only means one row fewer wrapped up, which the next reconciliation
 * handles anyway — it must never turn a 422/200 into a 500.
 */
async function settleGonePerpOrder(
  userId: string,
  /**
   * Order ids are unique only within "exchange × market"; with several
   * accounts on one exchange, also narrow by account (#829)
   */
  accountId: string,
  exchange: PerpTradeExchange,
  client: PrivateTradingClient,
  symbol: string,
  exchangeOrderId: string,
  opts?: { ackedCanceled?: boolean },
): Promise<void> {
  const target = and(
    eq(orders.userId, userId),
    eq(orders.exchangeAccountId, accountId),
    eq(orders.exchange, exchange),
    eq(orders.marketType, 'perp'),
    eq(orders.exchangeOrderId, exchangeOrderId),
    inArray(orders.status, [...OPEN_STATUSES]),
  );
  let final: Order | undefined;
  let readError: unknown;
  for (let attempt = 0; attempt < 2 && !final; attempt++) {
    try {
      final = await withTimeout(
        client.getOrder(perpRef(exchange, symbol), {
          orderId: exchangeOrderId,
        }),
        READ_TIMEOUT_MS,
      );
    } catch (e) {
      readError = e;
      // Order not found isn't a transient fault; don't retry
      if (e instanceof OrderGoneError) break;
    }
  }
  try {
    if (final) {
      const stillOpen = (OPEN_STATUSES as readonly string[]).includes(
        final.status,
      );
      /**
       * Cancel accepted but the re-query still reports in flight: **write
       * nothing**; leave it in the in-flight set for reconciliation (#438).
       *
       * This used to land canceled with the fill size from the re-query — and
       * the re-query value was precisely the stale state not yet caught up.
       * Prod instance (Bitget): the order fully filled at 12:48:23, the user
       * clicked cancel at 12:48:26, the exchange accepted the cancel and the
       * re-query reported in flight with zero fill → the row was written as
       * canceled/0 → engine canceled two stop-losses as source_unfilled → the
       * real position ran naked. A row written as final leaves the in-flight
       * set and reconciliation never scans it again; no path can ever correct
       * this error on its own.
       *
       * Staying in flight only costs one extra round on the panel:
       * reconciliation sees it's not in the exchange's in-flight list and
       * queries each order's real final state and fill size (perp-activity's
       * reconcileOrders).
       */
      if (opts?.ackedCanceled && stillOpen) {
        console.warn(
          `[perp] cancel acked but read-back still open exOrdId=${exchangeOrderId} filled=${final.filledQuantity}, leaving in flight for reconcile`,
        );
        return;
      }
      const status = final.status;
      // When a cancel/amend hits "already filled", this fill is only ever
      // seen here (#428)
      await settleOrdersWithFillNotify(
        target,
        {
          status,
          filledQuantity: final.filledQuantity,
          avgFillPrice: final.avgFillPrice ?? null,
          updatedAt: new Date(),
        },
        {
          filledQuantity: final.filledQuantity,
          avgFillPrice: final.avgFillPrice,
          status,
          filledAt: final.updatedTs,
        },
      );
      console.log(
        `[perp] settled gone order exOrdId=${exchangeOrderId} status=${status} filled=${final.filledQuantity}`,
      );
      return;
    }
    const gone = readError instanceof OrderGoneError;
    if (!gone) {
      // Query failed: warn only, leave the row to the next reconciliation (ack
      // unaffected). The cancel-accepted path doesn't write either (#438): a
      // fill-less canceled marks a maybe-filled order as a zero-fill final
      // state, and engine would cancel its stop-loss legs on that basis
      console.warn(
        `[perp] ${opts?.ackedCanceled ? 'cancel read-back failed twice' : 'settle gone order failed'} exOrdId=${exchangeOrderId}, leaving in flight for reconcile: ${readError instanceof Error ? readError.message : readError}`,
      );
      return;
    }
    await db
      .update(orders)
      .set({ status: 'canceled', updatedAt: new Date() })
      .where(target);
  } catch (err) {
    // A failed write-back doesn't swallow the cancel/amend result: the exchange
    // side is already final; local is covered by the next reconciliation round
    console.warn(
      `[perp] settle gone order write failed exOrdId=${exchangeOrderId}: ${err instanceof Error ? err.message : err}`,
    );
  }
}

// ---------- 平仓 / 减仓 ---------- (Close / reduce)

/**
 * Close ack: carries the self-trade clearing result on top of the standard ack
 * (cross-cutting audit A3; semantics aligned with the option path's
 * canceledConflicts). All fields optional — identical to PerpOrderResult when
 * no clearing happened.
 */
export type PerpCloseReceipt = PerpOrderResult & {
  /**
   * Number of same-contract opposite in-flight orders already canceled on
   * the user's behalf before placing
   */
  canceledConflicts?: number;
  /**
   * Per-order list: what was canceled must be traceable (complaint basis);
   * returning only a count is too thin
   */
  canceledConflictOrders?: ConflictOrderRef[];
  /**
   * Clearing incomplete (scan failed / some order couldn't be canceled): if
   * the IOC gets zero fill, this is the prime suspect
   */
  conflictCancelIncomplete?: true;
};

export type ClosePerpResult = { ok: true; result: PerpCloseReceipt } | Fail;

/**
 * Result of self-trade clearing (shape aligned with option
 * ConflictCancelOutcome; see option-order.ts)
 */
interface PerpConflictCancelOutcome {
  /**
   * Whether clearing is complete: false if the in-flight list couldn't be read
   * or an order that should be canceled couldn't be (non-OrderGone)
   */
  complete: boolean;
  canceled: number;
  orders: ConflictOrderRef[];
}

/**
 * Target filtering for market close clearing: ordinary in-flight orders on
 * the same contract that are the **opposite counterparty** of the close
 * order (closing a long = sell IOC, which would hit our own buy orders). Pure
 * function, exported for unit tests.
 *
 * The exchange's native TP/SL / plan orders are **not** in this list, so no
 * exemption logic is needed:
 * - OKX: ordinary orders are at /trade/orders-pending, trigger orders
 *   (including those generated after fills from attachAlgoOrds placed with
 *   main orders) at /trade/orders-algo-pending; the two endpoints don't mix
 *   (getOpenOrders only pages the former);
 * - Bitget: ordinary orders are at /v3/trade/unfilled-orders, plan orders at
 *   unfilled-strategy-orders, and preset TP/SL hangs on the position, also not
 *   in the ordinary list.
 * So what's canceled here can only be ordinary limit orders resting on the
 * book; reduceOnly opposite orders (closing the other side in hedge mode)
 * trigger STP too, so they're canceled as well and listed per order in the
 * ack.
 *
 * **Return order is cancel priority** (truncated in this order when the count
 * exceeds CONFLICT_CANCEL_MAX): a close IOC sweeps down from the best level,
 * hitting our own best-priced order first — closing a long (sell IOC) hits
 * the highest buy first, closing a short (buy IOC) the lowest sell first.
 * Truncating in the exchange's return order would cancel a random few,
 * possibly leaving exactly the one sure to be hit. Orders without a price
 * (which in theory shouldn't appear in the ordinary in-flight list) go last,
 * in stable order, without disturbing the relative order of same-price
 * orders.
 */
export function selectPerpCloseConflicts(
  open: Order[],
  symbol: string,
  conflictSide: 'buy' | 'sell',
): Order[] {
  const picked = open.filter(
    (o) => o.ref.symbol === symbol && o.side === conflictSide,
  );
  // conflictSide='buy' → the close is a sell IOC hitting the highest bid
  // first: buys descending; otherwise ascending
  const rank = (o: Order) => {
    const px = Number(o.price);
    if (!(px > 0)) return Number.POSITIVE_INFINITY; // No price: sort last
    return conflictSide === 'buy' ? -px : px;
  };
  return picked
    .map((o, i) => ({ o, i, r: rank(o) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.o);
}

/**
 * In-flight order → per-order ack entry (remnant = unfilled remainder, in
 * base)
 */
function perpConflictRef(o: Order): ConflictOrderRef {
  const remnant = Math.max(0, Number(o.quantity) - Number(o.filledQuantity));
  return {
    exchangeOrderId: o.orderId,
    ...(o.price ? { price: o.price } : {}),
    // Both sides are raw exchange strings, subtracted exactly: float
    // subtraction loses digits at the 15th significant figure on large
    // numbers (#399)
    ...(remnant > MIN_BASE_QTY
      ? { remnant: subtractDecimalStrings(o.quantity, o.filledQuantity) }
      : {}),
  };
}

/**
 * Cancels the user's own same-contract opposite ordinary in-flight orders
 * (cross-cutting audit A3).
 *
 * Why it must cancel: a market close goes IOC, and hitting one's own opposite
 * resting order triggers the exchange's self-trade prevention (measured on
 * the option path with OKX STP: the old order is canceled and the IOC is
 * voided without a single fill) — the user clicks close, gets a 200 ack, the
 * position is untouched, and their resting order is gone too. And opposite
 * resting orders are in the opening direction, conflicting with the intent
 * of "close the position" anyway.
 *
 * Fail-open throughout: scan failures / cancel failures don't block the
 * close (the exit path must not be blocked by preprocessing); complete=false
 * is just honestly marked in the ack; the worst case is back to the status
 * quo (STP triggers, reconciliation converges).
 */
async function cancelPerpCloseConflicts(
  userId: string,
  /**
   * The in-flight list comes from this account's client, and local row
   * write-back only recognizes this account's rows (#829)
   */
  accountId: string,
  client: PrivateTradingClient,
  ref: InstrumentRef,
  conflictSide: 'buy' | 'sell',
): Promise<PerpConflictCancelOutcome> {
  let open: Order[];
  try {
    open = await withTimeout(client.getOpenOrders('perp'), READ_TIMEOUT_MS);
  } catch (e) {
    console.warn(
      `[perp] close conflict scan failed user=${userId} symbol=${ref.symbol}: ${e instanceof Error ? e.message : e}`,
    );
    // Not even the in-flight list was read = nothing checked, let alone
    // canceled: clearing incomplete
    return { complete: false, canceled: 0, orders: [] };
  }
  const outcome: PerpConflictCancelOutcome = {
    complete: true,
    canceled: 0,
    orders: [],
  };
  const conflicts = selectPerpCloseConflicts(open, ref.symbol, conflictSide);
  if (conflicts.length > CONFLICT_CANCEL_MAX) {
    // Truncation means clearing is incomplete: the remaining orders are still
    // on the book and the IOC may still be voided by STP, so the ack must
    // honestly carry conflictCancelIncomplete (see the CONFLICT_CANCEL_MAX
    // comment)
    outcome.complete = false;
    console.warn(
      `[perp] close conflicts truncated user=${userId} symbol=${ref.symbol} total=${conflicts.length} cancelling=${CONFLICT_CANCEL_MAX}（临界区必须有界，余量下一次平仓接着清）`,
    );
  }
  for (const o of conflicts.slice(0, CONFLICT_CANCEL_MAX)) {
    try {
      await withTimeout(
        client.cancelOrder(ref, { orderId: o.orderId }),
        PLACE_TIMEOUT_MS,
      );
    } catch (err) {
      // OrderGone = just filled / already canceled, the conflict vanished on
      // its own; other failures mark clearing incomplete
      if (!(err instanceof OrderGoneError)) {
        outcome.complete = false;
        console.warn(
          `[perp] close conflict cancel failed user=${userId} exOrdId=${o.orderId}: ${err instanceof Error ? err.message : err}`,
        );
      }
      continue;
    }
    outcome.canceled += 1;
    outcome.orders.push(perpConflictRef(o));
    // Sync the local row to canceled (other clients' orders have no local row,
    // so updating 0 rows is normal); the filter adds the exchange + marketType
    // dimensions to avoid mislabeling on order id collisions across exchanges.
    //
    // The fill size from the in-flight list at scan time is written along
    // (#428): writing only status would lose whatever filled before the cancel
    // — the row becomes final, reconciliation no longer backfills it, and the
    // panel, ledger and fill notifications all miss it. New fills in the few
    // hundred ms between scan and cancel are still missed, but an extra query
    // round trip inside the close critical section isn't worth it (the IOC
    // must go out before the book changes). With the in-flight CAS:
    // reconciliation may have just written its real final state; don't
    // overwrite it
    await settleOrdersWithFillNotify(
      and(
        eq(orders.userId, userId),
        eq(orders.exchangeAccountId, accountId),
        eq(orders.exchange, ref.exchange),
        eq(orders.marketType, 'perp'),
        eq(orders.exchangeOrderId, o.orderId),
        inArray(orders.status, [...OPEN_STATUSES]),
      ),
      {
        status: 'canceled',
        filledQuantity: o.filledQuantity,
        ...(o.avgFillPrice ? { avgFillPrice: o.avgFillPrice } : {}),
        updatedAt: new Date(),
      },
      {
        status: 'canceled',
        filledQuantity: o.filledQuantity,
        avgFillPrice: o.avgFillPrice,
        filledAt: o.updatedTs,
      },
    ).catch(() => {});
    console.log(
      `[audit] perp close conflict canceled user=${userId} exOrdId=${o.orderId} symbol=${ref.symbol} side=${o.side}`,
    );
  }
  return outcome;
}

/**
 * Position selection for close/reverse: must locate uniquely by (side,
 * margin mode), not by side alone.
 * - In hedge mode one contract can have both long and short at once — without
 *   positionSide "which side to close" has no answer;
 * - OKX also allows holding cross and isolated positions on the **same side**
 *   of one contract (our own panel lets each order pick its margin mode) —
 *   taking the first by side alone, which one you get depends on the
 *   exchange's return order: the cross size gets closed, isolated is
 *   untouched, and the ack still says success.
 * If more than one remains after filtering, reject — picking any one is
 * guessing for the caller. When a position row lacks marginMode it isn't
 * filtered by it (nothing to compare), and the ambiguity guardrail covers it.
 */
export function selectPerpClosePosition(
  onSymbol: Position[],
  req: {
    positionSide?: 'long' | 'short';
    marginMode?: 'cross' | 'isolated';
  },
):
  | { ok: true; held: Position | undefined }
  | { ok: false; error: 'position_side_required' | 'margin_mode_required' } {
  const candidates = onSymbol.filter(
    (p) =>
      (req.positionSide === undefined || p.side === req.positionSide) &&
      (req.marginMode === undefined ||
        p.marginMode === undefined ||
        p.marginMode === req.marginMode),
  );
  if (candidates.length > 1) {
    const sides = new Set(candidates.map((p) => p.side));
    return {
      ok: false,
      error: sides.size > 1 ? 'position_side_required' : 'margin_mode_required',
    };
  }
  return { ok: true, held: candidates[0] };
}

/**
 * Is this position side really flat after Hoko's full close (#1588)? The
 * close's own facts say "full" (the IOC read back `filled` for at least the
 * size read before the order), **and** a position read after it finds the
 * side empty.
 *
 * The first half alone (#1584) compared with the size read **before** the
 * order: a same-side opening that filled in the few seconds between the
 * read and the close's confirmation left a new position whose freshly
 * activated tp/sl legs were cancelled with the old ones (`position_closed`)
 * — a live position without its protection, on one audit line. Accepted ≠
 * done: the side's state is read back. An unreadable read (`after`
 * undefined) cancels nothing; the sync's reaper takes the legs once the
 * side has been seen empty for `POSITIONLESS_CONFIRM_MS`.
 */
export function perpSideFlatAfterClose(args: {
  filled: boolean;
  filledQty: number;
  heldQty: number;
  after:
    | readonly Pick<Position, 'ref' | 'side' | 'marginMode' | 'quantity'>[]
    | undefined;
  symbol: string;
  side: Position['side'];
  marginMode?: Position['marginMode'];
}): boolean {
  if (!args.filled || !(args.filledQty + 1e-12 >= args.heldQty)) return false;
  if (!args.after) return false;
  return !args.after.some(
    (p) =>
      p.ref.symbol === args.symbol &&
      p.side === args.side &&
      (args.marginMode === undefined ||
        p.marginMode === undefined ||
        p.marginMode === args.marginMode) &&
      Number(p.quantity) > 0,
  );
}

/**
 * Close / reduce.
 *
 * Four stacked safeguards (no layer is dropped because another exists):
 * 1. **Live position read**: clamp the size against the exchange's current
 *    position; the size the user passes can only be smaller;
 * 2. **reduceOnly**: the exchange guarantees reduce-only — under a race the
 *    worst is a rejection, never a reversed open;
 * 3. **Cross-process lock**: closes on the same account and contract are
 *    serialized, shrinking the "read position - place order" race window to
 *    near zero;
 * 4. **Idempotency key**: with an Idempotency-Key, clientOrderId is derived
 *    deterministically from it, and a replay hitting the unique constraint
 *    reads back the first ack.
 *
 * Why layer 4 can't be dropped: the first three only stop "simultaneous",
 * not "sequential". The lock is released when the request ends, and
 * reduceOnly only guarantees no reversed open — after a network timeout the
 * client retries "close 0.1", and as long as the position is large enough
 * the second fills too, so the user actually closes 0.2.
 *
 * The market path additionally does **self-trade clearing** before placing
 * (canceling same-contract opposite ordinary in-flight orders; see
 * cancelPerpCloseConflicts): otherwise the close IOC would be voided by the
 * exchange's STP together with our own resting order — 200 ack, position
 * untouched. Clearing runs after the idempotent placeholder, and the ack
 * lists what was canceled per order.
 */
export async function closePerpPosition(
  userId: string,
  req: ClosePerpPositionRequest,
  opts: ClosePerpOpts = {},
): Promise<ClosePerpResult> {
  const { exchange, symbol } = req;
  if (!isPerpTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  if (req.execution === 'limit' && !(Number(req.price) > 0)) {
    return fail(422, 'limit_price_required');
  }
  const resolved = await resolveAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  const outcome = await withLock(
    closeLockKey(account.id, symbol),
    CLOSE_LOCK_TTL_MS,
    () => doClosePerp(userId, req, account, credentials, opts),
  );
  if (!outcome.acquired) return fail(422, 'close_in_progress');
  // The mirror watermark was raised in doClosePerp **before sending the
  // close** (#522); not raised again here
  return outcome.value;
}

async function doClosePerp(
  userId: string,
  req: ClosePerpPositionRequest,
  account: typeof exchangeAccounts.$inferSelect,
  credentials: ExchangeCredentials,
  opts: ClosePerpOpts,
): Promise<ClosePerpResult> {
  const exchange = req.exchange as PerpTradeExchange;
  const ref = perpRef(exchange, req.symbol);
  const client = privateClient(exchange, credentials);
  // Result of self-trade clearing (only actually executed on the market path;
  // see below). Every failure exit after clearing must carry "how many resting
  // orders were already canceled for you" — the orders really were canceled
  // (not restored) and the close didn't happen, so a user left unaware has
  // simply lost resting orders (same basis as option path audit L15).
  let conflicts: PerpConflictCancelOutcome = {
    complete: true,
    canceled: 0,
    orders: [],
  };
  const withConflicts = (f: Fail): Fail =>
    conflicts.canceled
      ? {
          ...f,
          canceledConflicts: conflicts.canceled,
          canceledConflictOrders: conflicts.orders,
        }
      : f;
  try {
    const positions = await withTimeout(
      client.getPositions('perp'),
      READ_TIMEOUT_MS,
    );
    // With an idempotency key, clientOrderId is derived deterministically from
    // (userId, key) — with a random id, a timeout retry would generate a
    // second id, store a second row, and send a second real order (see item 4
    // in the function header)
    const clientOrderId = opts.idempotencyKey
      ? derivedClientOrderId(userId, opts.idempotencyKey)
      : generateClientOrderId();
    const requestDigest = opts.idempotencyKey
      ? createHash('sha256').update(perpCloseDigestInput(req)).digest('hex')
      : undefined;

    const onSymbol = positions.filter(
      (p: Position) => p.ref.symbol === req.symbol && Number(p.quantity) > 0,
    );
    const selected = selectPerpClosePosition(onSymbol, req);
    if (!selected.ok) return fail(422, selected.error);
    const held = selected.held;
    // After a successful full close the position is zero, and a replay lands
    // here. no_position would be **the wrong answer** then: the first order
    // really filled, and the caller wants that order's ack. So the position
    // check comes first and the idempotency ledger second; with no position,
    // replay the first result first — only if the ledger has nothing is it
    // truly "no position".
    if (!held) {
      if (!opts.idempotencyKey) return fail(422, 'no_position');
      return replayPerpClose(userId, clientOrderId, req, account.simulated, {
        requestDigest,
        marginMode: 'cross',
        missing: fail(422, 'no_position'),
      });
    }

    const heldQty = Number(held.quantity);
    const wanted = req.quantity !== undefined ? Number(req.quantity) : heldQty;
    // Clamp by the live position: the requested size can only shrink. Sending
    // the excess as is would make reduceOnly reject the whole order on the
    // exchange, as if the user's close never went out
    let qty = Math.min(wanted, heldQty);
    if (!(qty > MIN_BASE_QTY)) return fail(422, 'invalid_quantity');

    /**
     * Size grid alignment **must come before self-trade clearing** (audit M3,
     * 2026-09-02).
     *
     * Previously this path didn't fetch contract metadata at all: it only did
     * `min(wanted, held)` and the minimum size, leaving grid violations for the
     * adapter to throw `QTY_NOT_REPRESENTABLE` / `MIN_SIZE_NOT_MET`. But that
     * step happens **after canceling the user's opposite resting orders** —
     * when validation fails the user's close doesn't go out, yet several
     * resting orders are already gone (up to 5, not restored). Destructive side
     * effects from invalid parameters are avoidable before placing.
     *
     * Along the way "reject" became "round down": rounding the close size only
     * closes a little less and never exceeds the position; rejecting outright
     * would fail a request that could have closed most of the position.
     * If metadata is unavailable, skip (keeping the pre-change behavior, with
     * the adapter as fallback) — one market data read blip shouldn't shut the
     * close out; closing is the exit path.
     */
    const closeMeta = await perpInstrumentMeta(
      exchange,
      req.symbol,
      account.simulated,
    ).catch(() => undefined);
    if (closeMeta) {
      if (closeMeta.lotSize > 0) {
        const floored =
          Math.floor(qty / closeMeta.lotSize + 1e-9) * closeMeta.lotSize;
        if (floored > 0) qty = floored;
      }
      if (!(qty > MIN_BASE_QTY)) return fail(422, 'invalid_quantity');
      if (closeMeta.minTradeSize > 0 && qty < closeMeta.minTradeSize) {
        return fail(422, 'MIN_SIZE_NOT_MET');
      }
    }

    const side = held.side === 'long' ? 'sell' : 'buy';
    // Stringified at the lot's decimal places (#399); falls back to the
    // quantity-class precision when contract rules are unavailable
    const quantity = gridDecimalString(qty, closeMeta?.lotSize, QTY_DP);

    let pending: typeof orders.$inferSelect | undefined;
    try {
      [pending] = await db
        .insert(orders)
        .values({
          userId,
          exchangeAccountId: account.id,
          exchange,
          simulated: account.simulated,
          marketType: 'perp',
          symbol: req.symbol,
          clientOrderId,
          side,
          type: req.execution,
          price: req.execution === 'limit' ? (req.price ?? null) : null,
          quantity,
          reduceOnly: true,
          // A close only knows the mode (from the live position row); the
          // multiplier is a property of the position, not a parameter this
          // order declares, so leverage isn't written — the panel prints only
          // the mode here
          marginMode: held.marginMode ?? 'cross',
          ...(requestDigest ? { requestDigest } : {}),
          raw: {
            close: true,
            positionSide: held.side,
            // The replay ack must restore marginMode, and by then the position
            // can no longer be queried
            marginMode: held.marginMode ?? 'cross',
          },
        })
        .returning();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Idempotency key replay: the first close is already stored; read back
      // its ack and don't send a second one (the digest excludes the size the
      // server computes from the live position, so a different clamp result on
      // replay isn't a conflict)
      return replayPerpClose(userId, clientOrderId, req, account.simulated, {
        requestDigest,
        marginMode: held.marginMode ?? 'cross',
      });
    }
    if (!pending) return fail(502, 'order_persist_failed');

    // — Market path: self-trade clearing (**after** the idempotent placeholder,
    // before placing) —
    // Canceling is an exchange-side write and must come after the
    // placeholder: a replay hitting the unique constraint at the placeholder
    // returns the first ack before getting here, so it won't cancel the
    // user's newly placed orders again.
    // Limit closes don't clear: a limit order resting on the book won't match
    // our own resting order immediately, and amend/cancel stays in the user's
    // hands.
    if (req.execution === 'market') {
      conflicts = await cancelPerpCloseConflicts(
        userId,
        account.id,
        client,
        ref,
        side === 'sell' ? 'buy' : 'sell',
      );
    }

    /**
     * The position mirror watermark is taken **before sending the close** (the
     * #509 guard; #522 changed where it's taken): readings earlier than it are
     * necessarily the pre-close position, and the tail of the in-flight
     * reconciliation round may no longer write them.
     *
     * The watermark used to be raised only after the whole close finished
     * (including the IOC final-state re-check, up to several seconds), while
     * fast lane readings triggered by fill pushes landed exactly "after the
     * fill, before the watermark" — new readings, yet skipped as old, so the
     * closed position lingered on the panel for one more round. Taking it
     * before sending costs only that readings in the tens of ms between "send"
     * and "fill" aren't blocked; even if written, they're overwritten by the
     * fast lane's subsequent newer reading by readAt (commitPositionSnapshot's
     * guard).
     * If the close doesn't happen (rejected / unfilled) the watermark is raised
     * for nothing, costing only one reconciliation round's position write
     * being deferred.
     */
    markMirrorPatched('positions', account.id);
    try {
      const placed = await withTimeout(
        client.placeOrder({
          ref,
          side,
          type: req.execution,
          quantity,
          ...(req.execution === 'limit' ? { price: req.price } : {}),
          // Audit R4-11: limit close prices are typed by the user; align
          // conservatively (same reasoning as the open path)
          ...(req.execution === 'limit'
            ? {
                priceRounding: (side === 'buy' ? 'down' : 'up') as
                  | 'down'
                  | 'up',
              }
            : {}),
          // Market closes go IOC: take what fills, cancel the remainder
          // immediately, leave no residue on the book
          ...(req.execution === 'market'
            ? { timeInForce: 'ioc' as const }
            : {}),
          marginMode: held.marginMode ?? 'cross',
          reduceOnly: true,
          clientOrderId,
        }),
        PLACE_TIMEOUT_MS,
      );
      await db
        .update(orders)
        .set({
          exchangeOrderId: placed.orderId,
          status: placed.status,
          updatedAt: new Date(),
          // Merge, don't overwrite (same basis as finalizeFailedOrder): the
          // `raw.marginMode` frozen at placeholder time is the only source for
          // restoring the replay ack (see the comment where it's stored above
          // and replayPerpClose) — overwriting wholesale would make a replay
          // after a successful isolated close report the hard-coded 'cross'
          // in the ack, giving the user a wrong mode
          raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify({
            close: true,
            positionSide: held.side,
            exchangeOrder: placed,
            // Clearing trace (troubleshooting/complaint basis): which orders
            // were canceled, whether clearing was complete
            ...(conflicts.canceled
              ? { canceledConflicts: conflicts.orders }
              : {}),
            ...(conflicts.complete ? {} : { conflictCancelIncomplete: true }),
          })}::jsonb`,
        })
        .where(eq(orders.id, pending.id));

      // — IOC final-state re-check (market closes only) —
      // Market closes go IOC and matching completes instantly: "accepted" ≠
      // "filled". Without a re-check all we could return to the caller is
      // placeOrder's fixed accepted state (status='open', filledQuantity='0'),
      // and "close then open" paths like reverse decide whether to place the
      // opposite order on exactly that.
      // Limit closes aren't re-checked — resting on the book is the goal
      // achieved, and fill progress converges via the order list.
      // When the re-check fails (null), filledQuantity **doesn't appear** in
      // the ack: absent means "unknown".
      const terminal =
        req.execution === 'market'
          ? await confirmPerpIocOutcome(client, ref, placed.orderId)
          : null;
      if (terminal) {
        await db
          .update(orders)
          .set({
            status: terminal.status,
            filledQuantity: terminal.filledQuantity,
            avgFillPrice: terminal.avgFillPrice ?? null,
            updatedAt: new Date(),
          })
          .where(eq(orders.id, pending.id))
          .catch((e) => {
            console.warn(
              `[perp] ioc outcome sync failed order=${pending.id}: ${e instanceof Error ? e.message : e}`,
            );
          });
        // #428: market close fills are only ever seen here (reconciliation
        // only scans in-flight rows); not sent now means never sent
        notifyInlineFill(pending, {
          filledQuantity: terminal.filledQuantity,
          avgFillPrice: terminal.avgFillPrice,
          status: terminal.status,
          filledAt: terminal.updatedTs,
        });
      }
      console.log(
        `[audit] perp position closed user=${userId} exchange=${exchange} order=${pending.id} exOrdId=${placed.orderId} symbol=${req.symbol} side=${side} qty=${quantity} exec=${req.execution} filled=${terminal?.filledQuantity ?? '?'} status=${terminal?.status ?? placed.status} simulated=${account.simulated}`,
      );
      /**
       * Closed in full (#1583): the read-back filled the whole position side
       * → the platform legs that protected it are void (reasoning in
       * cancelPerpLegsAfterPositionClosed; options do the same). Still
       * under the close lock. Partial closes leave legs alone — engine clamps
       * to the live position at trigger time. Failing here doesn't change
       * the close's answer (the position is already closed); it's logged.
       */
      const full =
        terminal?.status === 'filled' &&
        Number(terminal.filledQuantity) + 1e-12 >= heldQty;
      // #1588: read the side back before calling it closed
      const after = full
        ? await withTimeout(client.getPositions('perp'), READ_TIMEOUT_MS).catch(
            (e) => {
              console.warn(
                `[perp] position read after full close failed account=${account.id} symbol=${req.symbol}, legs left to the sync reaper: ${e instanceof Error ? e.message : e}`,
              );
              return undefined;
            },
          )
        : undefined;
      const flat =
        full &&
        perpSideFlatAfterClose({
          filled: true,
          filledQty: Number(terminal?.filledQuantity),
          heldQty,
          after,
          symbol: req.symbol,
          side: held.side,
          marginMode: held.marginMode,
        });
      if (full && after && !flat) {
        console.log(
          `[audit] perp full close but side still open account=${account.id} symbol=${req.symbol} side=${held.side}: platform legs kept`,
        );
      }
      if (flat) {
        await cancelPerpLegsAfterPositionClosed({
          exchangeAccountId: account.id,
          symbol: req.symbol,
          positionSide: held.side,
          marginMode: held.marginMode,
        }).catch((e) => {
          console.error(
            `[ALERT][perp] cancel legs after full close failed account=${account.id} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
          );
        });
        // Exchange-side plan legs of that side, in the background (see
        // ClosePerpOpts)
        void opts
          .onSideFlat?.({
            credentials,
            account: { id: account.id, exchange },
            symbol: req.symbol,
            positionSide: held.side,
            marginMode:
              held.marginMode === 'cross' || held.marginMode === 'isolated'
                ? held.marginMode
                : undefined,
          })
          .catch((e) => {
            console.error(
              `[ALERT][perp] plan legs after full close failed account=${account.id} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
            );
          });
      }
      return {
        ok: true,
        result: {
          orderId: pending.id,
          clientOrderId,
          exchangeOrderId: placed.orderId,
          exchange,
          symbol: req.symbol,
          side,
          type: req.execution,
          ...(req.execution === 'limit' && req.price
            ? { price: req.price }
            : {}),
          quantity,
          status: terminal?.status ?? placed.status,
          ...(terminal ? { filledQuantity: terminal.filledQuantity } : {}),
          ...(terminal?.avgFillPrice
            ? { avgFillPrice: terminal.avgFillPrice }
            : {}),
          reduceOnly: true,
          marginMode: held.marginMode ?? 'cross',
          simulated: account.simulated,
          ...(conflicts.canceled
            ? {
                canceledConflicts: conflicts.canceled,
                canceledConflictOrders: conflicts.orders,
              }
            : {}),
          ...(conflicts.complete
            ? {}
            : { conflictCancelIncomplete: true as const }),
        },
      };
    } catch (err) {
      const settled = await finalizeFailedOrder(pending.id, err, userId, {
        client,
        ref,
        clientOrderId,
        replay: () =>
          replayPerpClose(userId, clientOrderId, req, account.simulated, {
            requestDigest,
            marginMode: held.marginMode ?? 'cross',
          }),
      });
      return settled.ok ? settled : withConflicts(settled);
    }
  } catch (e) {
    if (e instanceof PermissionError) {
      return withConflicts(fail(422, 'trade_permission_missing'));
    }
    if (e instanceof AuthError)
      return withConflicts(fail(422, authFailureCode(e)));
    if (e instanceof InvalidOrderError) {
      return withConflicts(fail(422, e.reason));
    }
    return withConflicts(fail(502, upstreamMsg(e)));
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Idempotency key replay for closes: reads back the first close order's ack.
 * Semantics same as replayPerpOrder (digest mismatch → 409; already
 * explicitly rejected → return the reason as is; still in flight →
 * ack_unknown), only the ack shape follows the close basis (reduceOnly always
 * true, carrying the re-checked fill size).
 */
async function replayPerpClose(
  userId: string,
  clientOrderId: string,
  req: ClosePerpPositionRequest,
  simulated: boolean,
  ctx: {
    requestDigest?: string;
    marginMode: 'cross' | 'isolated';
    /**
     * Answer when the ledger has no such order; defaults to "store failed"
     * (the unique constraint was just hit, so the row must exist)
     */
    missing?: Fail;
  },
): Promise<ClosePerpResult> {
  const existing = await db.query.orders.findFirst({
    where: and(
      eq(orders.clientOrderId, clientOrderId),
      eq(orders.userId, userId),
    ),
  });
  if (!existing) return ctx.missing ?? fail(502, 'order_persist_failed');
  if (
    ctx.requestDigest &&
    existing.requestDigest &&
    existing.requestDigest !== ctx.requestDigest
  ) {
    console.warn(
      `[perp] close idempotency conflict user=${userId} clOrdId=${clientOrderId} order=${existing.id}`,
    );
    return fail(409, 'idempotency_conflict');
  }
  console.log(
    `[audit] perp close idempotent replay user=${userId} order=${existing.id} clOrdId=${clientOrderId}`,
  );
  // The clearing trace must be restored too (audit R11-7): the first close
  // already canceled a few opposite resting orders for the user, and cancels
  // are irreversible and won't be redone. Without this section, the ack the
  // user gets in flows like "retry after timeout" looks like "nothing was
  // touched", while their resting orders are long gone from the book.
  const replayed = replayCloseConflicts(existing.raw);

  // Failure acks carry only "count + list" per the Fail basis (the route layer
  // passes through only these two too)
  const failConflicts: Pick<
    Fail,
    'canceledConflicts' | 'canceledConflictOrders'
  > = replayed.canceledConflictOrders
    ? {
        canceledConflicts: replayed.canceledConflicts,
        canceledConflictOrders: replayed.canceledConflictOrders,
      }
    : {};

  if (existing.status === 'rejected') {
    return {
      ...fail(
        rejectedReplayStatus(existing.rejectReason),
        existing.rejectReason ?? 'order_rejected',
      ),
      ...failConflicts,
    };
  }
  if (!existing.exchangeOrderId) {
    return {
      ...fail(502, 'ack_unknown'),
      ackUnknown: true,
      ...failConflicts,
    };
  }
  return {
    ok: true,
    result: {
      orderId: existing.id,
      clientOrderId,
      exchangeOrderId: existing.exchangeOrderId,
      exchange: req.exchange,
      symbol: req.symbol,
      side: existing.side as 'buy' | 'sell',
      type: existing.type as 'market' | 'limit',
      ...(existing.price ? { price: existing.price } : {}),
      quantity: existing.quantity,
      status: existing.status,
      ...(existing.filledQuantity
        ? { filledQuantity: existing.filledQuantity }
        : {}),
      ...(existing.avgFillPrice ? { avgFillPrice: existing.avgFillPrice } : {}),
      reduceOnly: true,
      // On a positionless replay the position can't be fetched, so restore
      // from the snapshot frozen when the first order was stored
      marginMode:
        (existing.raw as { marginMode?: 'cross' | 'isolated' } | null)
          ?.marginMode ?? ctx.marginMode,
      simulated,
      ...replayed,
    },
  };
}

/**
 * Restores the self-trade clearing trace from the close order's frozen `raw`
 * (pure function, exported for unit tests).
 *
 * At storage `raw.canceledConflicts` holds the **per-order list**, while the
 * ack basis is two fields "count + list" (see doClosePerp's withConflicts) —
 * same name, different shape, so it must be reshaped on read, never passed
 * through as is.
 */
export function replayCloseConflicts(raw: unknown): {
  canceledConflicts?: number;
  canceledConflictOrders?: ConflictOrderRef[];
  conflictCancelIncomplete?: true;
} {
  const r = raw as {
    canceledConflicts?: unknown;
    conflictCancelIncomplete?: unknown;
  } | null;
  if (!r || typeof r !== 'object') return {};
  const list = Array.isArray(r.canceledConflicts)
    ? (r.canceledConflicts as ConflictOrderRef[])
    : [];
  return {
    ...(list.length
      ? { canceledConflicts: list.length, canceledConflictOrders: list }
      : {}),
    ...(r.conflictCancelIncomplete === true
      ? { conflictCancelIncomplete: true as const }
      : {}),
  };
}

/**
 * Final-state re-check of IOC orders: matching is synchronous, so querying
 * right after acceptance yields the final state (filled/voided).
 * Occasionally the exchange briefly reports in flight; retry twice in small
 * steps; if still uncertain or the query fails, give up (return null), and
 * the ack falls back to the "accepted" basis.
 *
 * Same semantics as the option path's `confirmIocOutcome` (which runs on
 * PrivateOptionClient); deliberately kept as two copies rather than a shared
 * layer: the two paths' client types differ, and forcing an extraction would
 * blur option/perp client capabilities into an intersection type. **Changing
 * one means checking the other**.
 *
 * Give up (null) rather than throw: not finding the fill size only means
 * "don't know"; the close order itself has already gone out, and turning it
 * into a failure ack would make the user think it didn't close.
 */
export async function confirmPerpIocOutcome(
  client: PrivateTradingClient,
  ref: InstrumentRef,
  exchangeOrderId: string,
): Promise<Order | null> {
  let lastPartial: Order | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400));
    try {
      const o = await withTimeout(
        client.getOrder(ref, { orderId: exchangeOrderId }),
        READ_TIMEOUT_MS,
      );
      if (isTerminalOrderStatus(o.status)) return o;
      // partiallyFilled is only accepted **after retries are exhausted** (see
      // lastPartial below): in this repo it's an "in flight" status, and
      // accepting a mid-matching snapshot as final would under-report fills
      if (o.status === 'partiallyFilled') lastPartial = o;
    } catch (err) {
      console.warn(
        `[perp] ioc outcome check failed exOrdId=${exchangeOrderId}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }
  /**
   * Still at partiallyFilled after retries are exhausted: this isn't "still
   * matching" — the IOC's remainder was voided the moment it was accepted;
   * it's the exchange recording "remainder canceled after partial fill" as
   * this final state (exchanges differ: some return canceled, some just stop
   * at partially_filled). Dropping it as unknown would mean **no
   * filledQuantity** in the ack — the user sees "an order that actually
   * closed part of the position, with an empty fill quantity" — and the
   * reverse path could only fall back to close_outcome_unknown instead of the
   * more accurate close_partially_filled.
   */
  if (lastPartial) {
    console.warn(
      `[perp] ioc settled as partiallyFilled exOrdId=${exchangeOrderId} filled=${lastPartial.filledQuantity}`,
    );
  }
  return lastPartial;
}

/**
 * Order statuses that won't change on the exchange side anymore
 * (partiallyFilled is deliberately excluded; see the call site)
 */
function isTerminalOrderStatus(status: Order['status']): boolean {
  return (
    status === 'filled' ||
    status === 'canceled' ||
    status === 'rejected' ||
    status === 'expired'
  );
}

// ---------- Reverse ----------

export type ReversePerpResult = { ok: true; result: PerpReverseResult } | Fail;

/**
 * Whether to open the reverse leg, and if not, why — extracted as a pure
 * function so it can be unit-tested directly; these checks are the only place
 * on the whole reverse path that "decides whether to open a new position out
 * of thin air".
 *
 * The check trusts only the **actual fill size**, not "whether the position
 * went to zero": in net mode zero can be caused by a close elsewhere, and that
 * size isn't what we should open the reverse position with.
 *
 * @param attempted size the close leg actually sent (= position size after
 *   live clamping)
 * @param filled    fill size from the final-state re-check; undefined = not
 *   found (unknown)
 */
export function planReverseLeg(leg: {
  attempted: string;
  filled: string | undefined;
}): { open: true } | { open: false; reason: PerpReverseSkipReason } {
  if (leg.filled === undefined) {
    return { open: false, reason: 'close_outcome_unknown' };
  }
  const filled = Number(leg.filled);
  const attempted = Number(leg.attempted);
  if (!Number.isFinite(filled) || !Number.isFinite(attempted)) {
    return { open: false, reason: 'close_outcome_unknown' };
  }
  if (!(attempted > 0)) return { open: false, reason: 'close_outcome_unknown' };
  if (!(filled > 0)) return { open: false, reason: 'close_not_filled' };
  // The relative tolerance only absorbs last-digit error from decimal
  // formatting (contracts → base conversion), not "close enough counts as
  // flat" — opening the full reverse with a sliver left over yields a netted
  // position nobody can explain
  if (filled < attempted * (1 - 1e-9)) {
    return { open: false, reason: 'close_partially_filled' };
  }
  return { open: true };
}

/**
 * Reverse: close the current position + open the same size in the opposite
 * direction, **within one request**.
 *
 * Why not let the frontend send two (close endpoint + order endpoint):
 * 1. A close ack only means the exchange accepted. With zero fill (typical
 *    cause: the IOC hitting our own opposite resting order and triggering
 *    self-trade prevention) or partial fill, reversing the full snapshot size
 *    leaves a residual position + a new opposite position — in hedge mode
 *    that's two real exposures and two margins;
 * 2. There's no lock across two requests, and no way to learn "how much
 *    actually filled".
 *
 * So this function chains, **under the same close lock**: live position read
 * → reduceOnly IOC full close → IOC final-state re-check → open the reverse by
 * the actual fill size. If any step doesn't confirm a full close, it only
 * reports the intermediate state and never opens the reverse (see
 * planReverseLeg).
 *
 * `onSideFlat` is required here (optional for a close, which scripts also
 * call): the close leg flattens the old side like any full close, and without
 * the hook its exchange-side TP / SL plan orders rested until the reaper's 90s
 * confirmation — reopening that side meanwhile would be closed by them (demo
 * 2026-12-24, #2536). It runs beside the open leg and only takes the old
 * side's orders, so the new position's own aren't touched.
 */
export async function reversePerpPosition(
  userId: string,
  req: ReversePerpPositionRequest,
  opts: Required<Pick<ClosePerpOpts, 'onSideFlat'>>,
): Promise<ReversePerpResult> {
  const { exchange, symbol } = req;
  if (!isPerpTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  // Reverse includes an **open**, so it's subject to the market data circuit
  // breaker too, and must be checked before the close: finding out it can't
  // open after closing would liquidate one side unilaterally for the user —
  // not the button they pressed
  if (await marketCircuitOpen(exchange)) {
    return fail(422, 'exchange_market_unavailable');
  }
  const resolved = await resolveAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  const outcome = await withLock(
    closeLockKey(account.id, symbol),
    CLOSE_LOCK_TTL_MS,
    async (): Promise<ReversePerpResult> => {
      // The close leg uses exactly the same implementation as a manual close
      // (live position clamp + reduceOnly + IOC + final-state re-check). Note
      // it calls doClosePerp, not closePerpPosition: the latter would grab the
      // same lock again and lock itself out
      const closed = await doClosePerp(
        userId,
        {
          exchange,
          symbol,
          positionSide: req.positionSide,
          // With same-side cross/isolated positions coexisting, locates the one
          // to reverse; the open leg reuses close.marginMode (the mode of the
          // position actually closed), so both legs land in the same bucket
          marginMode: req.marginMode,
          execution: 'market',
        },
        account,
        credentials,
        // Reverse carries no idempotency key: its own replay guard is the
        // required positionSide — after a successful reverse the position side
        // has flipped, so resending the same request is rejected with
        // no_position (see the schema comment)
        { onSideFlat: opts.onSideFlat },
      );
      if (!closed.ok) return closed;
      const close = closed.result;

      const decision = planReverseLeg({
        attempted: close.quantity,
        filled: close.filledQuantity,
      });
      if (!decision.open) {
        console.log(
          `[audit] perp reverse stopped after close user=${userId} exchange=${exchange} order=${close.orderId} symbol=${symbol} attempted=${close.quantity} filled=${close.filledQuantity ?? '?'} reason=${decision.reason}`,
        );
        return { ok: true, result: { close, skipped: decision.reason } };
      }

      // The reverse leg is the **same side** as the close leg (closing a long
      // = sell; reversing into a short is also a sell), with the size the close
      // leg actually sent (by now confirmed fully filled).
      // leverage is deliberately omitted: per-contract leverage doesn't change
      // due to a close, and setting it again just adds one more path that can
      // fail — and if it fails, the position is already closed.
      // The open leg likewise raises the watermark before sending (same basis
      // as the close leg in doClosePerp, #522)
      markMirrorPatched('positions', account.id);
      const opened = await placePerpOrder(userId, {
        exchange,
        // The reverse leg opens on the account just closed (#829)
        accountId: account.id,
        symbol,
        side: close.side,
        type: 'market',
        quantity: close.quantity,
        marginMode: close.marginMode,
      });
      if (!opened.ok) {
        // Close done, reverse not opened = the user is now flat. That's not as
        // simple as "reverse failed"; the reason must be returned honestly to
        // the frontend for the user to decide whether to reopen or leave it
        console.warn(
          `[perp] reverse open failed user=${userId} exchange=${exchange} symbol=${symbol} qty=${close.quantity} error=${opened.error} ackUnknown=${opened.ackUnknown ?? false}`,
        );
        return {
          ok: true,
          result: {
            close,
            skipped: 'open_failed',
            openError: opened.error,
            ...(opened.ackUnknown ? { openAckUnknown: true } : {}),
          },
        };
      }
      console.log(
        `[audit] perp position reversed user=${userId} exchange=${exchange} symbol=${symbol} from=${req.positionSide} qty=${close.quantity} closeOrder=${close.orderId} openOrder=${opened.result.orderId} simulated=${account.simulated}`,
      );
      return { ok: true, result: { close, open: opened.result } };
    },
  );
  if (!outcome.acquired) return fail(422, 'close_in_progress');
  // Both legs' mirror watermarks were raised before each was sent (#522); not
  // raised again here
  return outcome.value;
}

// ---------- Leverage ----------

/**
 * **Which side's** leverage this order touches.
 *
 * Under "isolated + hedge mode" long and short have independent settings
 * (see PerpLeverageSetting); without naming a side both get written — the
 * user just set the short to 10x in the dialog, and an open-long order would
 * change it back to 20x. For opening orders the side is the order direction;
 * reduce-only orders touch the position on the **opposite** side (a buy
 * closes a short). In other modes the adapter ignores this parameter (the
 * exchange has only one multiplier anyway).
 */
export function leveragePosSide(req: {
  side: 'buy' | 'sell';
  reduceOnly?: boolean;
}): 'long' | 'short' {
  const long = req.reduceOnly ? req.side === 'sell' : req.side === 'buy';
  return long ? 'long' : 'short';
}

/**
 * The user pressed confirm in the "调整杠杆" (Adjust leverage) dialog: write
 * both long and short multipliers to the exchange.
 *
 * When the two values are equal (always so under cross or net mode),
 * **write once, without posSide**: in those modes the exchange stores just one
 * multiplier, and writing per side is one extra request that may even be
 * rejected outright.
 *
 * When they differ, first confirm this account really can separate sides in
 * this margin mode (isolated + hedge); otherwise the two writes end up as "the
 * later overwrites the earlier" — the user thinks it's set to 20/10 while
 * both sides are actually 10. If it can't separate, say so; don't write a
 * fake success.
 */
export async function setPerpLeverage(
  userId: string,
  req: SetPerpLeverageRequest,
): Promise<PerpMutationResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const resolved = await resolveAccount(userId, req.exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;
  try {
    const meta = await perpInstrumentMeta(
      req.exchange,
      req.symbol,
      account.simulated,
    );
    if (isInversePerp(meta)) {
      return fail(422, 'inverse_contract_not_supported');
    }
    if (
      meta.maxLeverage > 0 &&
      Math.max(req.long, req.short) > meta.maxLeverage
    ) {
      return fail(422, 'LEVERAGE_EXCEEDED');
    }
  } catch (e) {
    if (e instanceof InstrumentNotFound) return fail(422, 'contract_not_found');
    return fail(502, upstreamMsg(e));
  }
  const client = privateClient(req.exchange, credentials);
  const ref = perpRef(req.exchange, req.symbol);
  try {
    if (req.long === req.short) {
      await withTimeout(
        client.setLeverage(ref, req.long, req.marginMode),
        READ_TIMEOUT_MS,
      );
      return { ok: true };
    }
    const current = client.getLeverage
      ? await withTimeout(
          client.getLeverage(ref, req.marginMode),
          READ_TIMEOUT_MS,
        )
      : undefined;
    if (!current?.perSide) return fail(422, 'per_side_leverage_unsupported');
    // Serialized: concurrent writes of two settings on the same contract
    // occasionally get 51000 from OKX.
    await withTimeout(
      client.setLeverage(ref, req.long, req.marginMode, 'long'),
      READ_TIMEOUT_MS,
    );
    /**
     * Long applied, short failed: return a **dedicated code** rather than
     * treating the underlying error as an ordinary upstream fault (#572).
     *
     * These are two independent adapter writes chained at the api layer, each
     * with its own pre-write read deadline (#555) — the `RequestTimeoutError`
     * thrown by the second one's pre-read timeout means, per the adapter
     * contract, "not a single byte was written to the exchange", which holds
     * for **that call**, not for this endpoint: the long write already went
     * in. It used to always be `502 + upstream copy`; the frontend only
     * toasted without re-reading `perp-leverage`, so the panel kept computing
     * margin and liquidation price at the old multiplier while the long side
     * in the exchange app already had the new value. No rollback here: the
     * rollback itself can fail, and the long value the user entered is what
     * they wanted anyway; a dedicated code makes the frontend re-read the
     * exchange's actual state, more honest than inventing "didn't take
     * effect".
     * The raw rejection goes only to logs and reporting (same basis as
     * leverageFailure: exchange codes stay out of user-facing copy).
     */
    try {
      await withTimeout(
        client.setLeverage(ref, req.short, req.marginMode, 'short'),
        READ_TIMEOUT_MS,
      );
    } catch (e) {
      console.warn(
        `[perp] set leverage partially applied user=${userId} exchange=${req.exchange} symbol=${req.symbol} long=${req.long} applied, short=${req.short} failed: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`,
      );
      captureLeverageFailure(e, {
        reason: 'leverage_partially_applied',
        exchange: req.exchange,
        symbol: req.symbol,
        marginMode: req.marginMode,
        leverage: req.short,
      });
      return fail(422, 'leverage_partially_applied');
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    // Insufficient permission and invalid Key must be kept apart: for the
    // former, rebinding a Key with the same permissions does nothing
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    return fail(502, upstreamMsg(e));
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Reads back this contract's current leverage on the exchange side (for
 * defaults when the order panel mounts / switches contract / switches margin
 * mode).
 *
 * The opposite direction of setPerpLeverage, and it doesn't share output
 * types: this is a read endpoint, always returning 200 with failures in the
 * error field — when the panel can't get a value it carries on with its own
 * default multiplier, and shouldn't turn red wholesale because reading a
 * default failed (same basis as getPerpAccountSummary).
 */
export async function getPerpLeverage(
  userId: string,
  req: PerpLeverageQuery,
): Promise<PerpLeverageInfo> {
  if (!isPerpTradeExchange(req.exchange)) {
    return { error: 'exchange_not_supported' };
  }
  const resolved = await resolveAccount(userId, req.exchange, req.accountId);
  if ('ok' in resolved) return { error: resolved.error };
  const { row: account, credentials } = resolved;
  const client = privateClient(req.exchange, credentials);
  try {
    // The exchange doesn't support this read (Deribit has no per-contract
    // leverage): not an error; return an empty response and the panel uses
    // its default
    if (!client.getLeverage) return { marginMode: req.marginMode };
    const setting = await withTimeout(
      client.getLeverage(perpRef(req.exchange, req.symbol), req.marginMode),
      READ_TIMEOUT_MS,
    );
    // Round and pass through the same bounds as placing: the exchange returns
    // decimal strings ("7.5"), and out-of-range or non-integer values handed
    // back to the panel as is would only be rejected with 422 when open-long
    // is pressed.
    // Round down rather than to nearest — the default multiplier may only be
    // lower than the exchange side, never higher
    const clean = (lever: number | undefined) => {
      if (lever === undefined) return undefined;
      const parsed = perpLeverage.safeParse(Math.floor(lever));
      return parsed.success ? parsed.data : undefined;
    };
    const long = clean(setting.long);
    const short = clean(setting.short);
    return {
      marginMode: req.marginMode,
      // perSide and the multiplier are each absent when this contract was
      // never set individually (neither long nor short), which doesn't mean
      // this account can't separate sides — the dialog still shows two blocks
      // (see PerpLeverageSetting)
      perSide: setting.perSide,
      // Reduce-only eligibility: if the adapter can't read it, omit it
      // entirely, and the panel then doesn't show that checkbox
      ...(setting.reduceOnlySupported !== undefined
        ? { reduceOnlySupported: setting.reduceOnlySupported }
        : {}),
      // Eligibility for reduce-only **plan orders** (#718): the plan order tab
      // on the panel hides that checkbox on this basis, and the attach preview
      // describes the carrier as platform monitoring (the server switches
      // carrier on the same check)
      ...(setting.planReduceOnlySupported !== undefined
        ? { planReduceOnlySupported: setting.planReduceOnlySupported }
        : {}),
      ...(long !== undefined ? { long } : {}),
      ...(short !== undefined ? { short } : {}),
    };
  } catch (e) {
    console.warn(
      `[perp] leverage-info unavailable account=${account.id} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
    );
    return { marginMode: req.marginMode, error: readErrorCode(e) };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * How long one account's taker rate is reused (#2225). Fee tiers move on
 * the exchange's schedule (OKX/Bitget re-rate VIP levels daily at most) and
 * the web caches it for as long again, so an hour keeps the exchange call to
 * one per account × contract per hour while a tier change still shows up
 * the same day
 */
const FEE_RATE_TTL_MS = 60 * 60_000;

/**
 * One taker-rate read for GET /perps/fee-rate: `null` = the exchange has no
 * such read (cacheable: it won't change), a number = the rate; anything
 * unreadable **throws** (undefined, non-finite, negative, upstream error,
 * timeout) so the caller's cache doesn't keep it and the field stays absent
 * rather than 0
 */
export async function readTakerFeeRate(
  client: Pick<PrivateTradingClient, 'getTakerFeeRate'>,
  ref: InstrumentRef,
  timeoutMs = READ_TIMEOUT_MS,
): Promise<number | null> {
  if (!client.getTakerFeeRate) return null;
  const r = await withTimeout(client.getTakerFeeRate(ref), timeoutMs);
  if (r === undefined || !Number.isFinite(r) || r < 0) {
    throw new Error(`taker fee rate unreadable: ${r}`);
  }
  return r;
}

/**
 * This account's taker fee rate on a perp (implementation of GET
 * /perps/fee-rate, #2225): `getTakerFeeRate` as the breakeven line reads it
 * (#697), for the web's fee estimates.
 *
 * Always 200 and empty when unreadable (exchange not wired up, upstream
 * error, timeout): the web then estimates at the default tier and says so.
 * A failure is thrown **inside** `cached` so it isn't cached — an hour of
 * "unknown" after one flaky read would pin the default rate for no reason —
 * and an `undefined` from the adapter likewise; never turned into 0.
 */
export async function getPerpFeeRate(
  userId: string,
  req: PerpFeeRateQuery,
): Promise<PerpFeeRateInfo> {
  const { exchange } = req;
  if (!isPerpTradeExchange(exchange)) return {};
  const resolved = await resolveAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return {};
  const { row: account, credentials } = resolved;
  try {
    const rate = await cached(
      ['perp:fee-rate', account.id, req.symbol].join(':'),
      FEE_RATE_TTL_MS,
      async () => {
        const client = privateClient(exchange, credentials);
        try {
          return await readTakerFeeRate(client, perpRef(exchange, req.symbol));
        } finally {
          await client.close().catch(() => {});
        }
      },
    );
    return rate === null ? {} : { takerFeeRate: rate };
  } catch (e) {
    console.warn(
      `[perp] fee-rate unavailable account=${account.id} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
    );
    return {};
  }
}

/**
 * Max openable size by the exchange's basis (implementation of GET
 * /perps/max-open, #460).
 *
 * The panel's 100% button uses it; when unavailable the panel falls back to
 * a local estimate. Why it's worth an extra exchange call: the local formula
 * misses the fee reserve for both open and close, risk limit tiers, and
 * market orders' usage computed at the limit price band — the three combined
 * make 100% return "保证金不足" (Insufficient margin) (measured overestimate
 * 0.3%–75%; see PerpMaxOpenSize).
 *
 * **Failures always return empty instead of erroring** (same basis as
 * optionMaxAvailable): this only replaces an approximation with an exact
 * number; when it can't be fetched the local estimate still works, so there's
 * no point making the panel error over one failed read.
 */
export async function getPerpMaxOpen(
  userId: string,
  req: PerpMaxOpenRequest,
): Promise<PerpMaxOpenInfo> {
  // Take it into a local constant before checking: narrowing of req.exchange
  // doesn't carry into the cached closure below
  const { exchange } = req;
  if (!isPerpTradeExchange(exchange)) return {};
  const resolved = await resolveAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return {};
  const { row: account, credentials } = resolved;
  // The panel asks repeatedly as price/multiplier change; the same set of
  // conditions converges into one exchange request (cached has built-in
  // single-flight); 3s is short enough that the next round catches up after
  // the balance changes from fills/cancels
  const key = [
    'perp:max-open',
    account.id,
    req.symbol,
    req.marginMode,
    req.orderType,
    req.price ?? '',
    req.longLeverage,
    req.shortLeverage,
  ].join(':');
  return await cached(key, 3_000, async () => {
    const client = privateClient(exchange, credentials);
    try {
      if (!client.getPerpMaxOpen) return {};
      const r = await withTimeout(
        client.getPerpMaxOpen(perpRef(exchange, req.symbol), {
          marginMode: req.marginMode,
          orderType: req.orderType,
          ...(req.price !== undefined ? { price: req.price } : {}),
          leverage: { long: req.longLeverage, short: req.shortLeverage },
        }),
        READ_TIMEOUT_MS,
      );
      return {
        ...(r?.buy !== undefined ? { buy: r.buy } : {}),
        ...(r?.sell !== undefined ? { sell: r.sell } : {}),
      };
    } catch (e) {
      console.warn(
        `[perp] max-open unavailable account=${account.id} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
      );
      return {};
    } finally {
      await client.close().catch(() => {});
    }
  });
}

// ---------- Isolated margin ----------

/**
 * The user pressed confirm in the "增加/减少保证金" (Add/Reduce margin)
 * dialog: move an amount of margin into/out of this isolated position.
 *
 * Same path shape as setting leverage (per-contract write, failures return a
 * business code, no local ledger): margin balance is an exchange-side fact,
 * the panel sees the new number on the next position pull, and there's
 * nothing local to write.
 *
 * **No "all" semantics**: the frontend converts "全部" (All) into a concrete
 * number before submitting (available balance / estimated max reducible).
 * The server doesn't compute "how much can be reduced at most" for the user —
 * the exchange computes that by tiered risk control, and when the platform's
 * estimate is too high the exchange rejects with MARGIN_ADJUST_EXCEEDED, and
 * the frontend prompts to lower it.
 *
 * No "query the position first to confirm it exists": the exchange has an
 * explicit rejection for nonexistent positions (POSITION_NOT_FOUND), and an
 * extra query would only tell the user the same answer half a second later,
 * at the cost of one more rate-limit unit.
 */
export async function adjustPerpMargin(
  userId: string,
  req: AdjustPerpMarginRequest,
): Promise<PerpMutationResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const resolved = await resolveAccount(userId, req.exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;
  try {
    const meta = await perpInstrumentMeta(
      req.exchange,
      req.symbol,
      account.simulated,
    );
    if (isInversePerp(meta)) {
      return fail(422, 'inverse_contract_not_supported');
    }
  } catch (e) {
    if (e instanceof InstrumentNotFound) return fail(422, 'contract_not_found');
    return fail(502, upstreamMsg(e));
  }
  const client = privateClient(req.exchange, credentials);
  try {
    if (!client.adjustPositionMargin) {
      return fail(501, 'margin_adjust_not_supported');
    }
    await withTimeout(
      client.adjustPositionMargin(perpRef(req.exchange, req.symbol), {
        positionSide: req.positionSide,
        type: req.type,
        amount: req.amount,
      }),
      READ_TIMEOUT_MS,
    );
    console.info(
      `[audit] perp margin adjusted user=${userId} exchange=${req.exchange} symbol=${req.symbol} side=${req.positionSide} type=${req.type} amount=${req.amount} simulated=${account.simulated}`,
    );
    // Same reason as close: readings earlier than this may no longer write the
    // position snapshot (#509)
    markMirrorPatched('positions', account.id);
    return { ok: true };
  } catch (e) {
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    // Same as setting leverage: insufficient permission and invalid Key are
    // kept apart; for the former, rebinding a Key with the same permissions
    // does nothing
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    return fail(502, upstreamMsg(e));
  } finally {
    await client.close().catch(() => {});
  }
}

export { InstrumentNotFound };
