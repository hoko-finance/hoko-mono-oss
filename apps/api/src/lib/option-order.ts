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
  type PriceLimit,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import type {
  ApiKeyCheckResult,
  ConflictOrderRef,
  ExchangeId,
  InstrumentRef,
  NoviceMatchCard,
  NoviceMatchRequest,
  NoviceOrderRequest,
  NoviceOrderResult,
  OptionQuote,
  Order,
  OrderTpslSnapshot,
  Position,
  ProOrderRequest,
  ProOrderScheduledResult,
  TpslSkippedStage,
} from '@hoko/schemas';
import {
  canonicalJson,
  effectiveTtlMinutes,
  isRetiredSingleLegStrategy,
  optionStrategyOfTemplateRow,
  optionTickStepIndex,
  proOrderDigestInput,
  warnRetiredStrategy,
} from '@hoko/schemas';
import { captureError, trackEvent } from '@hoko/telemetry';
import { childOrdersForSymbol } from '@hoko/tpsl-domain';
import { and, eq, inArray, ne, notInArray } from 'drizzle-orm';
import { lockUserBinding } from './account-bind-guard';
import { pickAccountRow } from './account-pick';
import { authFailureCode } from './auth-failure';
import {
  cancelLegsAfterPositionClosed,
  createDeferredTpslConditionals,
  createEntryConditional,
  createTimedCloseConditional,
  replayEntryConditional,
} from './conditional-orders';
import { decryptCredentials, encryptCredentials } from './crypto';
import { db } from './db';
import { decimalString, gridDecimalString, PRICE_DP } from './decimal';
import {
  DUPLICATE_REASON,
  isDuplicateClientOrderId,
  reconcileDuplicateOrder,
} from './duplicate-clordid';
import { devFallbacksEnabled, env } from './env';
import { closeLockKey, withLock } from './lock';
import {
  cached,
  getPublicClient,
  marketEnvTag,
  optionChainCacheKey,
} from './market';
import { notifyInlineFill } from './notify-events';
import { auditCandidateAsk } from './option-match';
import { settleOrdersWithFillNotify } from './order-settle';
import { amendAckUnknown } from './perp-tpsl-amendments';
import { envCredentialsFor } from './platform-credentials';
import {
  isPreWriteTimeout,
  PRE_WRITE_TIMEOUT,
  PRE_WRITE_TIMEOUT_STATUS,
  rejectedReplayStatus,
} from './pre-write-timeout';
import { redis } from './redis';
import { markMirrorPatched } from './snapshot-watermark';
import { planOptionTpsl, type TpslPlan } from './tpsl-attach';

const { exchangeAccounts, optionMatchRecords, orders, tpslTemplates } = schema;

/**
 * Option order orchestration (OKX / Deribit; novice and pro share the
 * execution chain): per-version validation (novice by match audit, pro by
 * the on-chain contract) → account/credential resolution → pricing →
 * template-to-TP/SL conversion → persist pending → submit via the adapter
 * (broker attribution injected per each exchange's mechanism) → write back
 * the final state. The route layer only does auth and input/output mapping;
 * business failures are returned as { status, error } rather than thrown, so
 * every failure path has definite HTTP semantics.
 */

/**
 * Option exchanges whose private trading path is wired up; all other
 * exchanges get 501 exchange_not_supported
 */
export const OPTION_TRADE_EXCHANGES = ['okx', 'deribit'] as const;
export type OptionTradeExchange = (typeof OPTION_TRADE_EXCHANGES)[number];

/**
 * All exchanges whose private trading path is wired up (the two option
 * exchanges + Bitget on the perp side). The account resolution / adapter
 * config primitives are product-agnostic, so their signatures widen to this
 * union; each product's supported range is still bounded by its own
 * *_TRADE_EXCHANGES.
 */
export type PrivateTradeExchange = OptionTradeExchange | 'bitget';

export function isOptionTradeExchange(
  exchange: ExchangeId,
): exchange is OptionTradeExchange {
  return (OPTION_TRADE_EXCHANGES as readonly ExchangeId[]).includes(exchange);
}

/**
 * "In-flight" statuses in the local orders table: order/close closable-qty
 * calculation, option-activity's sync reconciliation and local reads share
 * one definition (sourced here to avoid drift between copies).
 */
export const OPEN_STATUSES = ['pending', 'open', 'partiallyFilled'] as const;

/**
 * Adapter config shared by orders and sync: the broker code is injected per
 * each exchange's mechanism (OKX = clOrdId prefix + tag, Bitget =
 * X-CHANNEL-API-CODE request header); Deribit attribution is an
 * account-level mechanism (registration channel binding), with no
 * per-request injection.
 * An empty code means no injection, rather than an empty tag. OKX / Bitget
 * codes already fall back to the Hoko default code when env gives no value
 * (#892), so in practice only Deribit (account-level attribution, empty by
 * default) reaches this branch.
 */
export function optionAdapterConfig(
  exchange: PrivateTradeExchange,
): { broker: { code: string } } | undefined {
  const code =
    exchange === 'okx'
      ? env.BROKER_CODE_OKX
      : exchange === 'bitget'
        ? env.BROKER_CODE_BITGET
        : '';
  return code ? { broker: { code } } : undefined;
}

/**
 * Wait cap for reading the circuit-breaker flag, same definition as the
 * same-named function in engine's `executor.ts`.
 *
 * Required (#1100): when Redis is down ioredis queues commands in the
 * offline queue and only rejects after 20 reconnects (~10.5s) — every new
 * open would be stuck an extra 11s for nothing, then fail open anyway.
 */
const MARKET_STATUS_TIMEOUT_MS = 2_000;

/**
 * engine market-data circuit-breaker flag (written by the market-data
 * publisher, auto-expires with EX 30s): while an exchange's public WS stays
 * disconnected, that exchange's order entry is paused (cancel/close aren't
 * restricted — exit paths always stay open). Flag absent = engine offline or
 * link healthy; no circuit break (the REST path works as usual).
 */
export async function marketCircuitOpen(
  exchange: ExchangeId,
): Promise<boolean> {
  try {
    const raw = await withTimeout(
      redis.get(`engine:market-status:${exchange}`),
      MARKET_STATUS_TIMEOUT_MS,
    );
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { state?: string };
    return parsed.state === 'disconnected';
  } catch {
    // Redis unavailable / timeout doesn't block orders (degradable dependency)
    return false;
  }
}

export type Fail = {
  ok: false;
  /**
   * 409: idempotency key with a changed payload / STP clearing not converged,
   * etc. — "the request itself conflicts with existing state"
   */
  status: 409 | 422 | 500 | 501 | 502;
  error: string;
  /**
   * Audit M2: exchange-side outcome unknown (timeout/network/rate limit) —
   * the order may have been accepted; kept locally as pending for
   * reconciliation to close out. The frontend shows "已提交，结果稍后确认"
   * (Submitted; result to be confirmed) from it, and must not treat it as
   * "not placed".
   */
  ackUnknown?: boolean;
  /**
   * Audit L15: number of the user's own opposite in-flight orders actually
   * cancelled before a market close failed. The close didn't happen, but the
   * user's existing orders really are gone, and the ack must say so.
   */
  canceledConflicts?: number;
  /**
   * Per-order list of own resting orders **actually cancelled** on a failure
   * path (always included when STP clearing returns 409). "Protection torn
   * down and the order not placed either" must not be covered up by a
   * generic "下单失败，请重试" (Order failed, please retry) — the user wouldn't
   * know their resting orders are gone.
   */
  canceledConflictOrders?: ConflictOrderRef[];
  /**
   * Protective child orders blocking pricing that were deliberately skipped,
   * not cancelled (explains self_cross_unresolved)
   */
  skippedProtective?: ConflictOrderRef[];
  /**
   * Audit M3: old and new total premium for price_moved (USD, same definition
   * as the audit card's estPremium); the frontend shows "报价已变动，请重新匹配"
   * (Quote changed, please re-match) from it.
   */
  premium?: { previous: string; current: string };
};
export type PlaceOptionOrderResult =
  | { ok: true; result: NoviceOrderResult }
  | Fail;
/**
 * Pro: immediate order ack, or the acceptance ack of a "place when price is
 * reached" order (scheduled)
 */
export type PlaceProOptionOrderResult =
  | PlaceOptionOrderResult
  | { ok: true; scheduled: ProOrderScheduledResult };

const fail = (status: Fail['status'], error: string): Fail => ({
  ok: false,
  status,
  error,
});

/**
 * Audit record validity: after the confirmation dialog stays open too long
 * the quote is long stale; force a re-match rather than ordering on the old
 * card
 */
const AUDIT_MAX_AGE_MS = 15 * 60_000;

/**
 * Quantity floor (audit L2): the minimum contract multiplier across active
 * exchanges is 0.01, and minimum order sizes are far above this; inputs below
 * it can only come from forgery or floating-point residue — blocked before
 * ordering, which also avoids tripping the underflow guard during decimal
 * formatting (lib/decimal.ts).
 */
export const MIN_LOTS = 1e-6;
const MIN_BASE_QTY = 1e-9;

/**
 * Default TTL (minutes) for non-chasing orders, matching the "有效 30min"
 * (Valid 30min) shown in the confirmation dialog
 */
const DEFAULT_TTL_MINUTES = 30;

/**
 * Unique constraint violation (Postgres 23505): the basis for detecting
 * idempotency-key replay. The driver may throw PostgresError directly or
 * wrapped (cause); both are recognized, with the error text as a final
 * fallback so a driver upgrade changing the wrapping doesn't silently miss
 * it.
 */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as {
    code?: string;
    message?: string;
    cause?: { code?: string };
  } | null;
  if (e?.code === '23505' || e?.cause?.code === '23505') return true;
  return (
    typeof e?.message === 'string' &&
    e.message.includes('duplicate key value violates unique constraint')
  );
}

/**
 * Name of the "one card, one order" DB fallback constraint (a partial unique
 * index in packages/db):
 * `ON orders(match_record_id) WHERE match_record_id IS NOT NULL AND
 *  status NOT IN ('rejected','canceled')`, with the same condition as the
 * audit_already_used pre-check.
 */
export const MATCH_RECORD_PENDING_UQ = 'orders_match_record_pending_uq';

/**
 * Extract the **constraint name** of a unique violation: the orders table
 * has two unique constraints that can collide — clientOrderId (idempotent
 * replay, read back the old order's ack) and the "one card, one order"
 * partial index (concurrent second order, 422 reject) — with completely
 * different semantics that isUniqueViolation alone can't tell apart.
 * Recognizes two layers of source like it does: the driver may put the
 * constraint name on the error object (postgres.js's constraint_name), or
 * wrap it (cause); if neither yields it, dig it out of the standard text
 * `unique constraint "…"`. Exported for unit tests.
 */
export function uniqueViolationConstraint(err: unknown): string | undefined {
  const e = err as {
    constraint_name?: string;
    constraint?: string;
    message?: string;
    cause?: {
      constraint_name?: string;
      constraint?: string;
      message?: string;
    };
  } | null;
  const direct =
    e?.constraint_name ??
    e?.constraint ??
    e?.cause?.constraint_name ??
    e?.cause?.constraint;
  if (direct) return direct;
  for (const msg of [e?.message, e?.cause?.message]) {
    const m =
      typeof msg === 'string' ? msg.match(/unique constraint "([^"]+)"/) : null;
    if (m?.[1]) return m[1];
  }
  return undefined;
}

/**
 * Resolve the exchange account to trade with. The user's bound account
 * first; in local dev without a binding, auto-host an account row from the
 * .env platform credentials (orders.exchangeAccountId's NOT NULL constraint
 * needs a real row, and the workbench/binding page can then see the same
 * account) — only in local dev with ALLOW_DEV_FALLBACKS=1 (see lib/env.ts);
 * production always uses the user's binding.
 * option-activity's sync path reuses the same resolution (including dev
 * auto-hosting), hence exported.
 *
 * `accountId` is **required** (the value may be undefined): once one
 * exchange can bind multiple accounts (epic #833), "take the exchange's first
 * row" would land orders / cancels / closes on a random account (it used to
 * be `findFirst` with no orderBy). The signature forces every caller to take
 * a stance; omitting it goes red at compile time.
 * - Given: fetch by id; the ownership filter (userId + exchange + active) is
 *   **not loosened by it**; no hit (unbound / not this user's / wrong
 *   exchange) always 422 `no_exchange_account`, not distinguishing "doesn't
 *   exist" from "not yours", and not falling back to auto-hosting a new one
 *   (#683: the reconciliation scheduler is looking for **a specific row**;
 *   hosting a row would only reconcile that batch of orders against an
 *   unrelated account).
 * - Not given: allowed only when the exchange has **exactly one** active
 *   row; more than one → 422 `account_required` — **never fall back to the
 *   first row** (#829). Single-key users and old frontends behave unchanged.
 *
 * Why 422 and not 400 / 404: this function's failure channel has always been
 * 422 ("account can't be resolved"), declared by every trading route;
 * switching to a new status code would mean changing the OpenAPI
 * declarations of dozens of routes, while the frontend branches on the error
 * code, not the status code.
 */
export async function resolveOptionAccount(
  userId: string,
  exchange: PrivateTradeExchange,
  accountId: string | undefined,
): Promise<
  | {
      row: typeof exchangeAccounts.$inferSelect;
      credentials: ExchangeCredentials;
    }
  | Fail
> {
  const rows = await db.query.exchangeAccounts.findMany({
    where: and(
      eq(exchangeAccounts.userId, userId),
      eq(exchangeAccounts.exchange, exchange),
      eq(exchangeAccounts.status, 'active'),
      ...(accountId ? [eq(exchangeAccounts.id, accountId)] : []),
    ),
    // Only need to tell "0 / 1 / more than 1"
    limit: 2,
  });
  const row = pickAccountRow(rows, accountId);
  if (row === 'account_required') return fail(422, row);
  if (row) {
    if (row.lastCheck && !row.lastCheck.permissions.trade) {
      return fail(422, 'trade_permission_missing');
    }
    try {
      return { row, credentials: decryptCredentials<ExchangeCredentials>(row) };
    } catch (err) {
      // An undecryptable ciphertext is a server-side problem (master key
      // rotation/mismatch), not the user's key being invalid: report only a
      // generic 5xx externally; locating info (account/exchange) only goes to
      // logs
      console.error(
        `[option-order] credentials undecryptable account=${row.id} exchange=${row.exchange}: ${err instanceof Error ? err.message : err}`,
      );
      return fail(500, 'internal_error');
    }
  }

  // An account was specified but not matched (unbound / not this user's): the
  // caller is looking for **a specific row**; falling back to hosting a new
  // row would only apply the operation to an unrelated account (#683)
  if (accountId) return fail(422, 'no_exchange_account');

  const fromEnv = devFallbacksEnabled ? envCredentialsFor(exchange) : null;
  if (!fromEnv) return fail(422, 'no_exchange_account');
  // Live platform key + no master key configured = encrypt and persist with a
  // derived key publicly derivable from the source (#683). The binding entry
  // has long blocked this combination (audit M-4's master_key_required); the
  // hosting path used to just warn once at startup and write anyway.
  // Externally reuse the existing error code; the reason only goes to logs
  if (!fromEnv.simulated && !env.CREDENTIALS_MASTER_KEY) {
    console.error(
      `[option-order] dev 托管拒绝：${exchange} 平台 Key 是实盘，而 CREDENTIALS_MASTER_KEY 未配置——` +
        '派生主密钥公开可推导，实盘 Key 不许用它落库（配一把真实主密钥，或把平台 Key 换成模拟盘）',
    );
    return fail(422, 'no_exchange_account');
  }

  const lastCheck: ApiKeyCheckResult = {
    valid: true,
    permissions: { read: true, trade: true, withdraw: false },
    ipWhitelisted: 'unknown',
  };
  /**
   * Inserting a hosted row takes the same per-user lock as binding, with a
   * re-check inside the lock (#831): once the unique index dedupes by account
   * uid, hosted rows with an empty ref no longer exclude each other, so two
   * concurrent first orders would each insert a row and every later order of
   * this user would hit account_required. Re-check finds an existing active
   * row → another concurrent request just hosted one; resolve again.
   */
  const outcome = await db.transaction(async (tx) => {
    await lockUserBinding(tx, userId);
    const already = await tx.query.exchangeAccounts.findFirst({
      columns: { id: true, status: true },
      where: and(
        eq(exchangeAccounts.userId, userId),
        eq(exchangeAccounts.exchange, exchange),
        ne(exchangeAccounts.status, 'unbound'),
      ),
    });
    if (already) return already.status === 'active' ? 'raced' : 'blocked';
    // The row id is generated before encryption and inserted explicitly: AAD
    // v4 is bound to it (#828); relying on the DB default wouldn't match
    const newId = crypto.randomUUID();
    const [provisioned] = await tx
      .insert(exchangeAccounts)
      .values({
        id: newId,
        userId,
        exchange,
        label: 'dev-env 托管',
        simulated: fromEnv.simulated,
        ...encryptCredentials(fromEnv.credentials, {
          userId,
          exchange,
          accountId: newId,
        }),
        apiKeyMasked: `${fromEnv.credentials.apiKey.slice(0, 5)}*****`,
        lastCheck,
      })
      .returning();
    return provisioned;
  });
  if (outcome === 'raced')
    return resolveOptionAccount(userId, exchange, undefined);
  if (outcome === 'blocked') return fail(422, 'no_exchange_account');
  const inserted = outcome;
  if (!inserted) return fail(422, 'no_exchange_account');
  console.log(
    `[audit] ${exchange} dev account provisioned from env user=${userId} simulated=${fromEnv.simulated}`,
  );
  return { row: inserted, credentials: fromEnv.credentials };
}

/**
 * The user's market-data environment on this exchange (true = demo). Same
 * account-selection rule as resolveOptionAccount, but read-only — a market
 * data query shouldn't create an account in passing; dev auto-hosted
 * accounts are still created by the order path. When unbound, follows the
 * environment of the dev-hosted credentials (only with dev fallback on;
 * otherwise always live).
 *
 * With `accountId`, look at that row (#829: one exchange can have one live
 * and one demo). Without it and with multiple rows, take the earliest bound —
 * this only decides which book to match against; at order time
 * resolveOptionAccount still rejects for no account selected
 * (account_required), so it can't place on the wrong account.
 */
export async function resolveMarketSimulated(
  userId: string,
  exchange: ExchangeId,
  accountId: string | undefined,
): Promise<boolean> {
  if (!isOptionTradeExchange(exchange)) return false;
  const row = await db.query.exchangeAccounts.findFirst({
    where: and(
      eq(exchangeAccounts.userId, userId),
      eq(exchangeAccounts.exchange, exchange),
      eq(exchangeAccounts.status, 'active'),
      ...(accountId ? [eq(exchangeAccounts.id, accountId)] : []),
    ),
    orderBy: (t, { asc }) => asc(t.createdAt),
  });
  if (row) return row.simulated;
  return devFallbacksEnabled
    ? (envCredentialsFor(exchange)?.simulated ?? false)
    : false;
}

/**
 * Order price: same basis as the exchange quote (coin-margined as a coin
 * ratio). Novice defaults to best ask = pay what you see
 */
function pickLimitPrice(
  req: NoviceOrderRequest,
  book: { bids: [string, string][]; asks: [string, string][] },
): string | Fail {
  switch (req.priceOption) {
    case 'custom': {
      const px = req.customPrice;
      if (!px || !(Number(px) > 0)) return fail(422, 'custom_price_required');
      return px;
    }
    case 'bid': {
      const bid = book.bids[0]?.[0];
      return bid && Number(bid) > 0 ? bid : fail(422, 'no_liquidity');
    }
    // ask_chase first rests at the current best ask; chase amends are taken
    // over by engine's order-chasing/chaser.ts sweep (raw.priceOption); web
    // doesn't send this tier for now, but the engine consumer is still live
    case 'best':
    case 'ask_chase': {
      const ask = book.asks[0]?.[0];
      return ask && Number(ask) > 0 ? ask : fail(422, 'no_liquidity');
    }
  }
}

/**
 * Book depth: the pro book panel shows 10 levels each of bids/asks. Order /
 * close pricing only uses the top level, but takes the same depth because
 * both share the `opt:book:` cache key — whoever populates the cache first
 * decides the depth, and taking 5 would randomly give the panel only 5
 * levels.
 */
export const OPTION_BOOK_DEPTH = 10;

/**
 * Executable book (for order/close pricing): demo accounts read the demo
 * environment's book — both exchanges' demo environments are independent
 * matching books, and pricing demo with the live book would hit
 * nonexistent counter prices. OKX demo option books are often empty, in which
 * case pricing rejects with no_liquidity (better than resting at a live price
 * in an empty book). Cache keys are bucketed by environment; in the live case
 * it shares the cache key with GET /options/book, so rapid panel clicks
 * converge to low-frequency exchange requests.
 */
function execBook(
  exchange: OptionTradeExchange,
  simulated: boolean,
  ref: InstrumentRef,
): Promise<{ bids: [string, string][]; asks: [string, string][] }> {
  const tag = marketEnvTag(exchange, simulated);
  return cached(`opt:book:${exchange}${tag}:${ref.symbol}`, 1_500, () =>
    getPublicClient(exchange, { simulated }).getOrderBook(
      ref,
      OPTION_BOOK_DEPTH,
    ),
  );
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms),
    ),
  ]);
}

/**
 * Number → decimal string (no scientific notation, trailing zeros removed); 8
 * decimals suffice at premium/quantity magnitudes.
 * Audit L1/L2: the implementation is unified in lib/decimal.ts (out of
 * range/underflow always throws RangeError); only an alias remains here;
 * price-type calls always pass PRICE_DP (12 digits), see sweepPrice.
 */
const decStr = decimalString;

/**
 * Take "who called upstreamMsg" from the call stack and report it as the
 * call_site property.
 *
 * Done this way rather than passing a string label from each of 20 call
 * sites: sooner or later someone copy-pastes a label and forgets to change
 * it, while stack frames don't lie. The index isn't hardcoded (Bun optimizes
 * away tail-call frames); instead frames of this function and upstreamMsg
 * itself are filtered out by name, and the first remaining frame is the real
 * call site.
 */
function upstreamCallSite(): string | undefined {
  const frames = (new Error().stack ?? '').split('\n').slice(1);
  const frame = frames.find(
    (f) => !f.includes('upstreamCallSite') && !f.includes('upstreamMsg'),
  );
  // Keep only function name + file basename:line:col. The absolute path
  // **must** be cut here, and not for looks: before sending, scrubMeta masks
  // 24+ char "token-shaped" strings, and the `/` in paths is in exactly that
  // character class — `/Users/…/option-order.ts` would be masked whole into
  // `***.ts` (observed). The basename is short and passes; full paths in
  // stacks are handled separately, see telemetry/client.ts.
  return frame
    ?.trim()
    .replace(/\(?(?:\/[^\s()]*\/)([^\s()]+)\)?$/, '($1)')
    .slice(0, 200);
}

/**
 * Upstream (exchange) failure → public message, and also **report** it.
 *
 * This is the single funnel for all `fail(502, …)` (20 call sites across
 * option-order / perp-order / perp-plan), and the only place still holding
 * the exception object — one layer out there's only a folded string. These
 * paths used to mostly `return fail(502, upstreamMsg(e))` without any log, so
 * PostHog only showed the frontend's "交易所暂时不可用（exchange_unavailable）"
 * (Exchange temporarily unavailable), with not a word on whether upstream
 * timed out, rate-limited or got a signature error — exactly the only useful
 * part of such alerts.
 *
 * What's reported is the **raw exception** (the NormalizedError the adapter
 * threw), whose stack points at the adapter code that actually failed;
 * call_site adds "which business path hit it".
 *
 * A few call sites also console.warn once themselves (e.g. switching account
 * mode, setting leverage), so one failure produces two events: that one
 * carries account/symbol business context, this one the exception object and
 * stack — different granularity, both useful, not merged.
 *
 * Pre-write read timeouts (#560) return the structured code
 * `pre_write_timeout` rather than the adapter's English sentence: there's a
 * definite thing to say ("not submitted to the exchange this time, safe to
 * retry directly"), so the paths that only return 502 — cancel, amend, set
 * leverage, adjust margin — can all say it without checking again each.
 * The order path has its own funnel (persist final state + 409) and doesn't
 * reach here.
 */
export function upstreamMsg(e: unknown): string {
  captureError(e, { source: 'upstream', call_site: upstreamCallSite() });
  if (isPreWriteTimeout(e)) return PRE_WRITE_TIMEOUT;
  return e instanceof NormalizedError ? e.message : 'exchange upstream error';
}

/**
 * Audit R4: idempotency digest plaintext for novice orders. The same two
 * iron rules as pro (@hoko/schemas proOrderDigestInput) — **apply server
 * defaults before canonicalizing** (pass the normalized ttlMinutes), and
 * **exclude the server-resolved order price** (best/bid px is recomputed from
 * the book each time; including it turns idempotency into random 409s).
 * Audit parameters (exchange/underlying/settle/direction/expiryTs) are pinned
 * uniquely by auditId and not repeated in the digest. Exported for unit
 * tests.
 */
export function noviceOrderDigestInput(
  req: NoviceOrderRequest,
  /**
   * TTL after server normalization; undefined for ask_chase (no TTL)
   */
  ttlMinutes: number | undefined,
): string {
  return canonicalJson({
    kind: 'option.noviceOrder',
    // Audit parameters are pinned by auditId, but which account is chosen
    // isn't in the audit (#829, see @hoko/schemas idempotency)
    accountId: req.match.accountId,
    auditId: req.auditId,
    symbol: req.symbol,
    priceOption: req.priceOption,
    // Only the custom tier has a user price; other tiers ignore it even if
    // passed, so it's left out of the digest to avoid inventing differences
    customPrice: req.priceOption === 'custom' ? req.customPrice : undefined,
    templateId: req.templateId,
    ttlMinutes,
  });
}

/**
 * Audit R4: idempotency digest plaintext for close requests. `contracts` is
 * deliberately excluded (audit L24: the server doesn't trust the field;
 * including it would misjudge a retry differing only in contracts as 409);
 * the market path's price likewise (ignored fields stay out of the digest).
 * Quantity/price use key names canonicalJson recognizes (quantity/price), so
 * decimals are normalized ('0.10' and '0.1' digest the same). Exported for
 * unit tests.
 */
export function closeOrderDigestInput(req: CloseOptionRequest): string {
  const market = req.execution === 'market';
  return canonicalJson({
    kind: 'option.close',
    exchange: req.exchange,
    accountId: req.accountId,
    symbol: req.symbol,
    positionSide: req.positionSide,
    quantity: req.baseQty,
    marginMode: req.marginMode,
    price: market ? undefined : req.price,
    execution: req.execution ?? 'limit',
  });
}

type TemplateRow = typeof tpslTemplates.$inferSelect;

/**
 * TP/SL strategy resolution (shared by novice/pro): only a strategy
 * explicitly included in the request takes effect, with no silent server
 * fallback — rules the confirmation dialog never showed must not be placed on
 * the exchange (default strategy preselection happens on the frontend; the
 * server ignores isDefault). Strategy mode and order version are mutually
 * exclusive: novice/pro each exclusive, all shared.
 */
async function resolveTemplatePlan(
  userId: string,
  templateId: string | undefined,
  forbiddenMode: 'novice' | 'pro',
  entryPx: string,
): Promise<{ template?: TemplateRow; plan?: TpslPlan } | Fail> {
  if (!templateId) return {};
  const resolved = await resolveTemplateRow(userId, templateId, forbiddenMode);
  if ('ok' in resolved) return resolved;
  const template = resolved.template;
  try {
    // The carrier reasons read the stored rule list; its breakeven rule
    // hands both legs to engine (audit M6)
    return {
      template,
      plan: planOptionTpsl(optionStrategyOfTemplateRow(template), entryPx),
    };
  } catch (e) {
    console.warn(
      `[order] template ${template.id} v${template.version} unusable: ${e instanceof Error ? e.message : e}`,
    );
    return fail(422, 'template_invalid');
  }
}

/**
 * Template row resolution (no rule conversion): the template snapshot for
 * entry triggers goes this way (the anchor premium only exists at trigger
 * time)
 */
async function resolveTemplateRow(
  userId: string,
  templateId: string,
  forbiddenMode: 'novice' | 'pro',
): Promise<{ template: TemplateRow } | Fail> {
  const template = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.id, templateId),
      eq(tpslTemplates.userId, userId),
    ),
  });
  if (!template || template.deletedAt) return fail(422, 'template_not_found');
  if (template.scope !== 'option') return fail(422, 'template_scope_mismatch');
  if (template.mode === forbiddenMode) {
    return fail(422, 'template_mode_mismatch');
  }
  /**
   * Legs but no rule list = a body in the retired single-leg format (#1491
   * phase ④; every write since phase ② stores a list). Readers plan it as
   * empty, so placing with it would leave the order silently unprotected:
   * refuse, the same code as a template the planner can't use.
   */
  if (isRetiredSingleLegStrategy(template)) {
    warnRetiredStrategy(`template ${template.id}`);
    return fail(422, 'template_invalid');
  }
  return { template };
}

interface OptionOrderExec {
  account: typeof exchangeAccounts.$inferSelect;
  credentials: ExchangeCredentials;
  ref: InstrumentRef;
  /**
   * Order side: always buy for novice/pro; the opposite side of the position
   * for position closes
   */
  side: 'buy' | 'sell';
  price: string;
  // Contracts (ack/log definition)
  quantity: string;
  // Submitted quantity (base coin units, the adapter's quantity argument)
  baseQty: string;
  /**
   * Closes must match the position's tdMode (close long cash, close short
   * isolated); opens use the adapter default
   */
  marginMode?: 'cross' | 'isolated' | 'cash';
  /**
   * Default gtc (rests until filled/cancelled); ioc is for market closes and
   * advanced limit; fok/postOnly only for pro advanced limit (the adapter
   * layer supports all four values).
   */
  timeInForce?: 'gtc' | 'ioc' | 'fok' | 'postOnly';
  /**
   * Whether the order price was **typed by the user** (audit R4-11). When
   * true the adapter aligns to tick with buy floor / sell ceil, so the fill
   * never goes past the number the user wrote; counter/mark prices the
   * platform picks keep the default nearest rounding (pushing in the
   * conservative direction would rest without filling; see
   * PlaceOrderRequest.priceRounding).
   */
  userPricedLimit?: boolean;
  /**
   * Product-level order shape (the tab the user chose), persisted to
   * `orders.order_intent`. The exchange-level `orders.type` is always
   * 'limit' — a marketable limit is also a limit order on the exchange, and
   * panel badges can only tell them apart by this column
   * (listLocalOpenOptionOrders doesn't return raw).
   */
  orderIntent?: 'limit' | 'market';
  /**
   * Idempotency request digest, persisted to its own `orders.request_digest`
   * column (**not in raw**: raw is overwritten wholesale on both the success
   * and failure write-back paths, so a digest put there would vanish a second
   * later, and the loss silently fails open — back to "same key with a
   * different payload gets the old order's ack").
   */
  requestDigest?: string;
  /**
   * Final-state read-back **within this function** after ioc/fok orders (pro
   * advanced limit). The close path reads back on its own in doClose (it also
   * converts contracts and carries the cancel list), so it doesn't repeat
   * this part.
   */
  confirmTerminal?: boolean;
  /**
   * Reduce-only (close path only): the exchange guarantees the order can only
   * reduce the position, never open the opposite side.
   * capability-gated (orders.optionReduceOnly): the parameter doesn't apply to
   * OKX options and passing it risks rejection; only passed through to
   * exchanges declaring support (Deribit).
   */
  reduceOnly?: boolean;
  template?: TemplateRow;
  plan?: TpslPlan;
  ttlMinutes?: number;
  /**
   * Match audit id carried by novice orders (for replay/complaint
   * attribution); pro has no audit, not persisted
   */
  matchRecordId?: string;
  /**
   * Persisted to raw as is: ask_chase chasing / TTL-expiry cancel are consumed
   * by engine
   */
  priceOption: string;
  /**
   * Contract expiry time: the automatic close-out deadline for deferred TP/SL
   * conditional orders
   */
  expiryTs?: number;
  /**
   * Audit M1: client idempotency key (Idempotency-Key request header). When
   * given, clientOrderId is deterministically derived from (key, userId), and
   * a replayed request hitting the unique constraint reads back the existing
   * order row and returns the same ack.
   */
  idempotencyKey?: string;
}

/**
 * Strategy snapshot (orders.tpsl column): rule text + where both legs
 * finally landed.
 *
 * Rules are frozen whole on the order row because templates are versioned in
 * place (an edit is version + 1, with no history table) — looking up
 * templateId@version later gets the template's **current** rules, and after a
 * rename/soft delete nothing at all. Attribution, complaints and replay need
 * "which rules this order's protection was placed with at the time".
 *
 * legs passed as undefined means "not a single leg landed" (order rejected /
 * outcome unknown): keeping the planned attached/deferred would read as
 * protection being in place.
 */
function tpslSnapshot(
  template: TemplateRow,
  anchorPremium: string,
  origin: OrderTpslSnapshot['origin'],
  legs?: Pick<OrderTpslSnapshot, 'attached' | 'deferred'>,
): OrderTpslSnapshot {
  return {
    templateId: template.id,
    templateVersion: template.version,
    name: template.name,
    mode: template.mode,
    // Frozen as stored: the rule list (#1491)
    rules: optionStrategyOfTemplateRow(template),
    anchorPremium,
    origin,
    /**
     * Audit R4-8: write `order_price` **explicitly**, no longer relying on
     * anchorSourceOf's fallback inference.
     *
     * At order time there's no fill average price yet, and exchange-native
     * legs attached with the parent (attachAlgoOrds) can only be converted
     * from the order price — when a limit order fills better than its price,
     * the ratio a "TP +30%" actually realizes drifts from what the user set,
     * and once attached with the parent a native leg can't enter the
     * platform-side re-anchor-to-fill flow (rescaleSpecByFill only applies to
     * engine-managed conditional legs).
     *
     * This limitation can't be removed at order time (legs must be attached
     * atomically with the parent); what can be done is **not to call it
     * something else**: the panel truthfully labels "以委托价为基准" (based on
     * order price) from anchorSource, and re-anchor decisions branch on it.
     * Previously this was left empty and inference filled in the same value —
     * it looks the same, except "really the order price" and "not recorded,
     * guessed as order price" become indistinguishable in the data; if we ever
     * do post-fill re-anchoring, the first step is picking out all
     * order_price legs, and the guessed batch couldn't be touched.
     */
    anchorSource: 'order_price',
    attached: legs?.attached ?? [],
    deferred: legs?.deferred ?? [],
  };
}

/**
 * Shared execution chain (novice/pro): persist pending → submit via adapter
 * (broker code attribution injected) → persist TP/SL platform legs → write
 * back the final state. Persist pending before submitting: if the process dies
 * between exchange acceptance and write-back, a reconcilable evidence row
 * remains.
 */
async function executeOptionOrder(
  userId: string,
  exec: OptionOrderExec,
): Promise<PlaceOptionOrderResult> {
  const { account, credentials, ref, price: px, template, plan } = exec;
  const exchange = ref.exchange as OptionTradeExchange;
  // Audit M1: with an idempotency key clientOrderId is derived
  // deterministically, and replays converge via the unique constraint
  const clientOrderId = exec.idempotencyKey
    ? derivedClientOrderId(userId, exec.idempotencyKey)
    : generateClientOrderId();

  /**
   * Options have one TP/SL carrier: platform legs (every option adapter
   * declares `attachedTpSl.option: false`; the native half was deleted in
   * #1481, see tpsl-attach.ts). `plan.deferred` is every leg, persisted as
   * engine conditional orders right after placing.
   */
  let pending: typeof orders.$inferSelect | undefined;
  try {
    [pending] = await db
      .insert(orders)
      .values({
        userId,
        exchangeAccountId: account.id,
        exchange,
        simulated: account.simulated,
        marketType: 'option',
        symbol: ref.symbol,
        clientOrderId,
        side: exec.side,
        // Always limit at the exchange layer (OKX options have no market
        // parent order; a marketable limit is a limit on the exchange too);
        // the user's tab goes to the order_intent column, see the
        // OptionOrderExec.orderIntent comment
        type: 'limit',
        timeInForce: exec.timeInForce ?? null,
        orderIntent: exec.orderIntent ?? null,
        requestDigest: exec.requestDigest ?? null,
        price: px,
        quantity: exec.baseQty,
        // Audit H1: persist the reduce-only flag so later audits can tell
        // which orders are closes (passing it to the exchange is still
        // capability-gated, see placeOrder below)
        reduceOnly: exec.reduceOnly ?? false,
        templateId: template?.id,
        templateVersion: template?.version,
        // At this point it's the "planned landing" (attached orders not yet
        // read back, conditional orders not yet persisted), rewritten below
        // from real results; if submission fails it's all cleared (see the
        // catch branch)
        tpsl: template
          ? tpslSnapshot(template, px, 'direct', {
              attached: [],
              deferred: plan?.deferred ?? [],
            })
          : undefined,
        matchRecordId: exec.matchRecordId,
        ttlMinutes: exec.ttlMinutes,
        // lots (contracts) frozen with the row: the quantity column is in base
        // units, and the ack's contract count can only be read back **from the
        // row** on idempotent replay if stored here (audit R4, see
        // replayReceipt)
        raw: { priceOption: exec.priceOption, lots: exec.quantity },
      })
      .returning();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Audit R1: hitting the "one card, one order" partial unique index = a
    // **concurrent** second order on the same audit card. The
    // audit_already_used pre-check is check-then-act (several I/Os for book,
    // template etc. between query and insert); both requests of a double
    // click / two tabs can pass the pre-check, and only this DB constraint
    // stops it. Return the same code as the pre-check (frontend copy
    // unchanged); the pre-check stays as the fast path.
    if (uniqueViolationConstraint(err) === MATCH_RECORD_PENDING_UQ) {
      return fail(422, 'audit_already_used');
    }
    // Audit M1: hitting the clientOrderId unique constraint = a replay of the
    // same idempotency key; read back the existing order row and return the
    // same ack, rather than treating the retry as a new order (or erroring)
    return replayExistingOrder(userId, clientOrderId, exec.requestDigest);
  }
  if (!pending) return fail(502, 'order_persist_failed');

  const client = getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
  try {
    const placed = await withTimeout(
      client.placeOrder({
        ref,
        side: exec.side,
        type: 'limit',
        quantity: exec.baseQty,
        price: px,
        timeInForce: exec.timeInForce ?? 'gtc',
        clientOrderId,
        ...(exec.userPricedLimit
          ? {
              priceRounding: (exec.side === 'buy' ? 'down' : 'up') as
                | 'down'
                | 'up',
            }
          : {}),
        ...(exec.marginMode ? { marginMode: exec.marginMode } : {}),
        ...(exec.reduceOnly &&
        getAdapter(exchange).capabilities.orders.optionReduceOnly
          ? { reduceOnly: true }
          : {}),
      }),
      10_000,
    );

    // —— deferred TP/SL legs → platform-side conditional orders (monitored and
    // executed by engine) ——
    // Failure doesn't roll back the parent order (it's already on the
    // exchange), but must alert loudly: the user was told in the confirmation
    // dialog that these legs are taken over by the platform side, and
    // conditional orders not landing means missing protection.
    // Audit A1: persistence results are written back into plan.deferred before
    // updating raw — legs that couldn't be converted to a spec or failed to
    // persist are re-judged as "protection missing", so orders.raw and the ack
    // both truthfully reflect which legs are really being monitored.
    // #1479: single stages skipped while the rest of their leg was stored go
    // back on the ack too (only on the live ack, not into orders.tpsl).
    let skippedStages: TpslSkippedStage[] = [];
    if (template && plan?.deferred.length) {
      try {
        const created = await createDeferredTpslConditionals({
          userId,
          account,
          ref,
          orderId: pending.id,
          template: optionStrategyOfTemplateRow(template),
          deferred: plan.deferred,
          anchorPremium: px,
          expiryTs: exec.expiryTs,
        });
        const { unusable } = created;
        skippedStages = created.skippedStages;
        plan.deferred = plan.deferred.map((d) =>
          unusable.includes(d.leg)
            ? { leg: d.leg, reason: 'rule_unusable' }
            : d,
        );
      } catch (e) {
        console.error(
          `[ALERT][conditional] deferred tpsl create FAILED order=${pending.id}: ${e instanceof Error ? e.message : e}`,
        );
        // sl_beyond_max_loss never lands a conditional order anyway (a
        // deliberate no-op); not re-judged
        plan.deferred = plan.deferred.map((d) =>
          d.reason === 'sl_beyond_max_loss'
            ? d
            : { leg: d.leg, reason: 'platform_create_failed' },
        );
      }
    }

    await db
      .update(orders)
      .set({
        exchangeOrderId: placed.orderId,
        status: placed.status,
        // —— Fill progress carried by the order ack must be persisted ——
        // OKX's ack only confirms acceptance (always status=open, filled=0),
        // with fill progress written back by the 60s reconciliation; **Deribit
        // isn't like that**: private/buy's ack is a complete order state, and
        // a limit order sweeping the book returns `order_state=filled` +
        // `filled_amount` on the spot. Writing only status without filled qty
        // leaves the row forever in the self-contradictory "filled but filled
        // qty 0":
        //   · reconcileOrders only fetches in-flight rows → nobody ever comes
        //     back to fix the final row;
        //   · isProtectable judges it "nothing to protect" → this order can't
        //     get TP/SL, coverage marks the whole contract as "position not
        //     opened on this platform", and the batch entry returns 422;
        //   · templated orders are worse: legs get built, but monitor
        //     activation needs filled>0 and never happens.
        // Written only when the ack reports fills, so an "acceptance ack" 0
        // isn't taken as fact overwriting write-backs from elsewhere.
        ...(Number(placed.filledQuantity) > 0
          ? {
              filledQuantity: placed.filledQuantity,
              ...(placed.avgFillPrice
                ? { avgFillPrice: placed.avgFillPrice }
                : {}),
            }
          : {}),
        updatedAt: new Date(),
        // Where both legs really landed (conditional order persistence results
        // are settled)
        ...(template
          ? {
              tpsl: tpslSnapshot(template, px, 'direct', {
                attached: [],
                deferred: plan?.deferred ?? [],
              }),
            }
          : {}),
        raw: {
          priceOption: exec.priceOption,
          // raw is overwritten wholesale; contracts must be included every
          // time (audit R4)
          lots: exec.quantity,
          exchangeOrder: placed,
        },
      })
      .where(eq(orders.id, pending.id));
    if (template) {
      await db
        .update(tpslTemplates)
        .set({ lastUsedAt: new Date() })
        .where(eq(tpslTemplates.id, template.id));
    }
    console.log(
      `[audit] option order placed user=${userId} exchange=${exchange} order=${pending.id} clOrdId=${clientOrderId} exOrdId=${placed.orderId} symbol=${ref.symbol} px=${px} qty=${exec.quantity} simulated=${account.simulated} template=${template ? `${template.id}@v${template.version}` : '-'}`,
    );

    // —— IOC/FOK final-state read-back: these two match and finish instantly,
    // and "accepted" ≠ "filled". The ack must give the real filled qty, or the
    // frontend shows a zero-fill voided order as resting.
    // **postOnly is read back too** (audit O-L2, 2026-09-02): it used to skip
    // the check on "resting = goal achieved", but OKX **accepts then
    // cancels** a post_only that would fill immediately — ack sCode=0, local
    // row written open, while on the exchange it's already canceled; until
    // the 60s reconciliation closes it out the user sees a "resting" order,
    // and cancelling it gets order_gone. postOnly read-back only accepts final
    // states: reading back open is normal resting, kept as is (see the
    // postOnly branch of confirmIocOutcome).
    // Read-back failure (returns null) falls back to the "submitted"
    // definition, converged by reconciliation.
    let terminal: Order | null = null;
    if (
      exec.confirmTerminal &&
      (exec.timeInForce === 'ioc' ||
        exec.timeInForce === 'fok' ||
        exec.timeInForce === 'postOnly')
    ) {
      terminal = await confirmIocOutcome(
        client,
        ref,
        placed.orderId,
        exec.timeInForce,
      );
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
              `[order] ${exec.timeInForce} outcome sync failed order=${pending.id}: ${e instanceof Error ? e.message : e}`,
            );
          });
        console.log(
          `[audit] ${exec.timeInForce} outcome order=${pending.id} status=${terminal.status} filled=${terminal.filledQuantity}/${exec.baseQty} avg=${terminal.avgFillPrice ?? '-'}`,
        );
      }
    }
    // Fill notification (#428): the two DB writes above fix the filled qty
    // once, and reconciliation only scans in-flight rows and never sees
    // "0 → N", so if not sent here it's never sent. Sent once, using the final
    // version — when both the ack's own fill (Deribit) and the IOC final-state
    // read-back exist, the read-back wins, to avoid reporting partial then
    // full
    const seenFill =
      terminal ?? (Number(placed.filledQuantity) > 0 ? placed : null);
    if (seenFill) {
      notifyInlineFill(pending, {
        filledQuantity: seenFill.filledQuantity,
        avgFillPrice: seenFill.avgFillPrice,
        status: seenFill.status,
        filledAt: seenFill.updatedTs,
      });
    }
    // Convert filled qty to the ack's definition: filledQuantity (base) → same
    // unit as quantity (contracts)
    const filledLots = terminal
      ? Number(exec.baseQty) > 0 && Number(exec.quantity) > 0
        ? decStr(
            (Number(terminal.filledQuantity) * Number(exec.quantity)) /
              Number(exec.baseQty),
          )
        : terminal.filledQuantity
      : undefined;

    return {
      ok: true,
      result: {
        orderId: pending.id,
        clientOrderId,
        exchangeOrderId: placed.orderId,
        ref,
        side: exec.side,
        // Always limit at the exchange layer (a marketable limit is a limit on
        // the exchange too); the user's tab is echoed by orderType below and
        // persisted to the order_intent column
        type: 'limit',
        price: px,
        quantity: exec.quantity,
        baseQty: exec.baseQty,
        status: terminal?.status ?? placed.status,
        ...(filledLots !== undefined ? { filledQuantity: filledLots } : {}),
        ...(terminal?.avgFillPrice
          ? { avgFillPrice: terminal.avgFillPrice }
          : {}),
        // The demo flag follows the account row (persisted at binding); the UI
        // labels it explicitly from this
        simulated: account.simulated,
        ...(exec.orderIntent ? { orderType: exec.orderIntent } : {}),
        ...(exec.timeInForce ? { timeInForce: exec.timeInForce } : {}),
        ttlMinutes: exec.ttlMinutes,
        ...(template && plan
          ? {
              tpsl: {
                templateId: template.id,
                templateVersion: template.version,
                // Kept on the ack for the frontend; options never attach
                // natively (#1481)
                attached: [],
                deferred: plan.deferred,
                ...(skippedStages.length ? { skippedStages } : {}),
              },
            }
          : {}),
      },
    };
  } catch (err) {
    // —— Audit M2: only "the exchange explicitly rejected" lands the final
    // state rejected ——
    // InvalidOrderError (parameter/risk rejection), AuthError (invalid key),
    // PermissionError (no trading permission) are deterministic rejections;
    // timeouts (plain Error thrown by withTimeout), NetworkError /
    // ExchangeUnavailableError / RateLimitError etc. are outcome unknown —
    // the order may have been accepted by the exchange, and writing rejected
    // would make it forever invisible locally (and no longer reconciled),
    // with the user seeing "failed" while holding a real position. Unknown
    // always stays pending (in OPEN_STATUSES), with rejectReason ack_unknown,
    // closed out by option-activity's reconcileOrders looking it up by
    // clientOrderId.
    //
    // Pre-write read timeout (#560) is the only non-rejection final state: the
    // POST never went out and the order definitely wasn't placed, so it also
    // lands rejected (reason pre_write_timeout) and returns 409, retryable
    // directly. Only this one error class is recognized.
    //
    // A duplicate clientOrderId (#568) isn't a rejection: the exchange is
    // saying this order already exists (first send accepted, second hit the
    // key). Same as engine, look it up by clientOrderId first: found → fill
    // in the order id on the row and answer with an idempotent-replay ack;
    // gone → canceled; unclear → pending + ack_unknown for reconciliation.
    // Protection legs are handled as on the ack_unknown path — the snapshot
    // keeps only strategy and rules, attached/deferred cleared, and the
    // ack_unknown protection hook rebuilds after reconciliation closes it out
    // (it picks rows by rejectReason).
    if (isDuplicateClientOrderId(err)) {
      if (template) {
        await db
          .update(orders)
          .set({ tpsl: tpslSnapshot(template, px, 'direct') })
          .where(eq(orders.id, pending.id))
          .catch(() => {});
      }
      const lookup = await reconcileDuplicateOrder({
        client,
        ref,
        localOrderId: pending.id,
        clientOrderId,
        err,
        withTimeout: (p) => withTimeout(p, 8_000),
        tag: 'order',
      });
      trackEvent('order_duplicate_reconciled', {
        market_type: 'option',
        state: lookup.state,
      });
      if (lookup.state === 'placed') {
        return replayExistingOrder(userId, clientOrderId, exec.requestDigest);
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
    // Order final-state reporting: a rejection and "acceptance outcome
    // unknown" are very different things, sent separately. ack_unknown
    // especially must be visible — the order may already have filled on the
    // exchange without us knowing, the most dangerous kind of failure
    // (re-ordering would double the position).
    // Only non-sensitive dimensions: no quantity, price or account id.
    trackEvent(rejected ? 'order_rejected' : 'order_ack_unknown', {
      market_type: 'option',
      reject_reason: rejectReason,
      error_type: err instanceof Error ? err.name : 'unknown',
    });
    await db
      .update(orders)
      .set({
        ...(rejected ? { status: 'rejected' as const } : {}),
        rejectReason,
        updatedAt: new Date(),
        // The order didn't get through: not a single protection leg landed
        // (attached orders not accepted, conditional orders not persisted); the
        // snapshot keeps only strategy and rules, attached/deferred cleared —
        // keeping planned values would read as protection in place
        ...(template ? { tpsl: tpslSnapshot(template, px, 'direct') } : {}),
        raw: {
          priceOption: exec.priceOption,
          // Same as above: raw is overwritten wholesale; include contracts
          // every time (audit R4)
          lots: exec.quantity,
          error: err instanceof Error ? err.message : String(err),
        },
      })
      .where(eq(orders.id, pending.id))
      // A failed write-back doesn't swallow the order error itself
      .catch(() => {});
    console.warn(
      `[order] place failed user=${userId} order=${pending.id} outcome=${rejected ? 'rejected' : 'ack_unknown'} error=${err instanceof Error ? `${err.name}: ${err.message}` : err}`,
    );

    if (notSubmitted) return fail(PRE_WRITE_TIMEOUT_STATUS, PRE_WRITE_TIMEOUT);
    if (err instanceof InvalidOrderError) return fail(422, err.reason);
    // Insufficient permission must be separated from an invalid key: for the
    // former, rebinding a key with the same permissions does nothing
    if (err instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (err instanceof AuthError) return fail(422, authFailureCode(err));
    // Outcome unknown: HTTP is still 502, but the ack carries ackUnknown, and
    // the frontend says "accepted, status unknown, reconciling shortly" rather
    // than "order failed, you can re-order"
    return {
      ...fail(502, upstreamMsg(err)),
      ...(rejected ? {} : { ackUnknown: true }),
    };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Audit M1: ack recovery on idempotency-key replay — an order row with the
 * same clientOrderId already exists, meaning this is a retry of the same
 * order (network resend / user double click); read back the existing row and
 * return the same ack, without sending a second order to the exchange.
 * While the first is still in flight (the local row has no exchange order id
 * yet) no ack is fabricated: return 502 + ackUnknown as "accepted, outcome
 * unknown", and the frontend shows the reconciliation message.
 */
async function replayExistingOrder(
  userId: string,
  clientOrderId: string,
  requestDigest: string | undefined,
): Promise<PlaceOptionOrderResult> {
  const existing = await db.query.orders.findFirst({
    where: and(
      eq(orders.clientOrderId, clientOrderId),
      eq(orders.userId, userId),
    ),
  });
  if (!existing) return fail(502, 'order_persist_failed');
  // The idempotency key is bound to the request content: same key with a
  // different payload (different contract/quantity/TP/SL template/changed
  // closeAt...) must conflict explicitly, rather than silently returning the
  // old order's ack and letting the user think the new parameters took
  // effect. Old rows with NULL request_digest **explicitly skip** the
  // comparison (backward compatible, see migration 0013).
  if (
    requestDigest &&
    existing.requestDigest &&
    existing.requestDigest !== requestDigest
  ) {
    console.warn(
      `[order] idempotency conflict user=${userId} clOrdId=${clientOrderId} order=${existing.id}`,
    );
    return fail(409, 'idempotency_conflict');
  }
  console.log(
    `[audit] option order idempotent replay user=${userId} order=${existing.id} clOrdId=${clientOrderId}`,
  );
  // Final state written by a pre-write read timeout (#560): definitely not
  // placed; replay returns the first send's 409, not the ackUnknown of "no
  // order id = in flight" below. Other rejected rows keep the existing
  // behavior
  if (
    existing.status === 'rejected' &&
    existing.rejectReason === PRE_WRITE_TIMEOUT
  ) {
    return fail(rejectedReplayStatus(existing.rejectReason), PRE_WRITE_TIMEOUT);
  }
  if (!existing.exchangeOrderId) {
    return { ...fail(502, 'order_ack_pending'), ackUnknown: true };
  }
  return { ok: true, result: replayReceipt(existing) };
}

/**
 * **Idempotent replay first** (shared by the three option order paths; same
 * definition as the same-named precheck in perp-order).
 *
 * Must run before every precondition check that **can fail for external
 * reasons**, and before every **irreversible exchange write**. Each of the
 * two reasons suffices on its own:
 *
 * 1) External checks first = a legitimate retry misjudged as "definitely
 *    failed". These checks easily flip at retry time: the circuit breaker
 *    (strongly correlated with timeout-heavy windows), audit cards expiring
 *    after 15 minutes, contract chain fetching, a template possibly just
 *    deleted — especially novice's "one card, one order" pre-check, where
 *    **the first order itself** is the row that trips it, so a retry with
 *    the same key **always** gets 422 `audit_already_used`, while the first
 *    may already have filled. A caller re-ordering with a new key on that =
 *    double position.
 * 2) Irreversible writes first = a retry cancels the user's resting orders
 *    another round. STP clearing (pro `runStpPreflight`) and the close
 *    path's conflict cancel really cancel exchange orders with no recovery;
 *    with the replay check first, a same-key retry returns the first ack
 *    before touching the exchange.
 *
 * On a miss (the first not yet persisted) return undefined and let the
 * caller proceed: a truly concurrent first order is caught by the insert in
 * `executeOptionOrder` hitting the clientOrderId unique constraint.
 */
async function replayIfAlreadyPlaced(
  userId: string,
  idempotencyKey: string | undefined,
  requestDigest: string | undefined,
): Promise<PlaceOptionOrderResult | undefined> {
  if (!idempotencyKey) return undefined;
  const clientOrderId = derivedClientOrderId(userId, idempotencyKey);
  const existing = await db.query.orders.findFirst({
    where: and(
      eq(orders.clientOrderId, clientOrderId),
      eq(orders.userId, userId),
    ),
    columns: { id: true },
  });
  if (!existing) return undefined;
  return replayExistingOrder(userId, clientOrderId, requestDigest);
}

/**
 * Minimal row subset replayReceipt needs (structural so unit tests can build
 * it directly)
 */
export type ReplayRow = Pick<
  typeof orders.$inferSelect,
  | 'id'
  | 'exchange'
  | 'symbol'
  | 'clientOrderId'
  | 'exchangeOrderId'
  | 'side'
  | 'price'
  | 'quantity'
  | 'status'
  | 'simulated'
  | 'orderIntent'
  | 'timeInForce'
  | 'ttlMinutes'
  | 'tpsl'
  | 'raw'
>;

/**
 * Ack construction for idempotent replay (audit R4): **every field comes
 * from the persisted order row**, none assembled from this request's input.
 * Previously ref/quantity mixed in the new request's values — replaying an
 * old row without a digest (persisted before the migration) would produce a
 * self-contradictory ack of "ref is the new contract, quantity the new
 * request" while the order is actually the old one. Contracts are read back
 * from raw.lots (frozen at persistence by executeOptionOrder); older rows
 * that never stored contracts fall back to base units (quantity=baseQty —
 * self-consistent, just in coarser units, better than fabricating the new
 * request's contract count). Pure function, exported for unit tests.
 */
export function replayReceipt(existing: ReplayRow): NoviceOrderResult {
  const rawLots = (existing.raw as { lots?: unknown } | null)?.lots;
  const lots = typeof rawLots === 'string' ? rawLots : existing.quantity;
  return {
    orderId: existing.id,
    clientOrderId: existing.clientOrderId,
    // The caller has ensured it's non-null (rows without an order id return
    // ack_unknown and don't come here)
    exchangeOrderId: existing.exchangeOrderId as string,
    ref: {
      exchange: existing.exchange,
      marketType: 'option',
      symbol: existing.symbol,
    },
    side: existing.side,
    type: 'limit',
    // The price column is always written at persistence (executeOptionOrder's
    // px); `?? '0'` only satisfies the nullable column type, not a reachable
    // branch
    price: existing.price ?? '0',
    quantity: lots,
    baseQty: existing.quantity,
    status: existing.status,
    // The demo flag takes the snapshot frozen on the row (a rebind flips the
    // account flag, and the account value would rewrite history)
    simulated: existing.simulated,
    ...(existing.orderIntent
      ? { orderType: existing.orderIntent as 'limit' | 'market' }
      : {}),
    ...(existing.timeInForce
      ? {
          timeInForce: existing.timeInForce as
            | 'gtc'
            | 'ioc'
            | 'fok'
            | 'postOnly',
        }
      : {}),
    ...(existing.ttlMinutes ? { ttlMinutes: existing.ttlMinutes } : {}),
    /**
     * The replay ack also includes the strategy part: the first send already
     * wrote the real landing into orders.tpsl; read it back truthfully so the
     * retrying user doesn't think the order has no protection.
     *
     * Returned only **with template attribution**: the order ack's tpsl
     * section is identified by templateId (noviceOrderResult), while orders
     * re-attached with **custom rules** after placement have no template row.
     * Such snapshots always have origin post_attach — this function replays
     * the ack as of "placement", and a re-attach happens afterwards, so it
     * doesn't belong here.
     */
    ...(existing.tpsl?.templateId !== undefined &&
    existing.tpsl.templateVersion !== undefined
      ? {
          tpsl: {
            templateId: existing.tpsl.templateId,
            templateVersion: existing.tpsl.templateVersion,
            attached: existing.tpsl.attached,
            deferred: existing.tpsl.deferred,
          },
        }
      : {}),
  };
}

/**
 * Rounding tolerance for audit M3: the quote's last digit and a recompute
 * inevitably differ slightly; within 0.5% isn't blocked
 */
const PREMIUM_TOLERANCE = 0.005;

/**
 * Total premium re-check for novice orders (audit M3): an audit card stays
 * usable for up to 15 minutes, and with the card's contract count at the
 * "current" live price, the actual total premium may long exceed the budget
 * the user entered — previously not checked at all.
 *
 * Definitions (all reusing the conversions option-match persisted, not
 * inventing new ones):
 * - audit card estPremium = total premium (USD) of "best ask × contracts" at
 *   match time; the candidate pool also kept the best ask `ask` at the time
 *   (same basis as the exchange quote);
 * - from which USD per quote unit: conv = estPremium ÷ (ask × baseQty) —
 *   for coin-margined conv is the spot price at match time (quotes are coin
 *   ratios), for USD-margined always 1;
 * - actual total premium (USD) = live price × baseQty × conv;
 * - budget (USD) = budget when budgetCcy is usd, budget × conv when coin
 *   (only coin-margined chains can convert this way — a USD-margined chain's
 *   conv is 1 with no spot price available, see below).
 *
 * When no baseline is available (early audit rows lack ask) or for a coin
 * budget on a USD-margined chain (no spot price available, and the
 * frontend's settle is derived from the amount unit so that combination
 * can't occur), let it pass: a re-check missing parameters shouldn't block
 * the user's order.
 */
function checkPremiumBudget(
  audit: { candidates: unknown; request: NoviceMatchRequest },
  card: NoviceMatchCard,
  px: string,
): Fail | undefined {
  const askAtMatch = auditCandidateAsk(audit.candidates, card.ref.symbol);
  const estPremium = Number(card.estPremium);
  const baseQty = Number(card.baseQty);
  const priceNow = Number(px);
  if (
    askAtMatch === undefined ||
    !(estPremium > 0) ||
    !(baseQty > 0) ||
    !(priceNow > 0)
  ) {
    return undefined;
  }
  // USD per quote unit
  const conv = estPremium / (askAtMatch * baseQty);
  const budget = Number(audit.request.budget);
  const budgetUsd =
    audit.request.budgetCcy === 'usd'
      ? budget
      : audit.request.settle === 'coin'
        ? budget * conv
        : undefined;
  if (budgetUsd === undefined || !(budgetUsd > 0)) return undefined;

  const premiumUsd = priceNow * baseQty * conv;
  if (premiumUsd <= budgetUsd * (1 + PREMIUM_TOLERANCE)) return undefined;
  // Amounts are display-only: beyond the decimal guard range (audit L1) omit
  // the amount but still reject
  const money = (n: number): string | undefined => {
    const v = Math.round(n * 100) / 100;
    return Number.isFinite(v) && Math.abs(v) < 1e15 ? decStr(v, 2) : undefined;
  };
  const previous = money(estPremium);
  const current = money(premiumUsd);
  return {
    ...fail(422, 'price_moved'),
    ...(previous && current ? { premium: { previous, current } } : {}),
  };
}

export async function placeNoviceOptionOrder(
  userId: string,
  req: NoviceOrderRequest,
  opts?: { idempotencyKey?: string },
): Promise<PlaceOptionOrderResult> {
  const exchange = req.match.exchange;
  if (!isOptionTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  // TTL after server normalization (ask_chase chasing orders have no TTL).
  // **Compute it before the digest**: the reverse order would make "no ttl"
  // and "explicit 3" produce two digests yet generate the same order
  const ttlMinutes =
    req.priceOption === 'ask_chase'
      ? undefined
      : (req.ttlMinutes ?? DEFAULT_TTL_MINUTES);
  // Audit R4: compute the digest only with an idempotency key (same as pro) —
  // persisted to orders.request_digest so replayExistingOrder's comparison
  // applies to novice: same key, different payload → 409
  const requestDigest = opts?.idempotencyKey
    ? createHash('sha256')
        .update(noviceOrderDigestInput(req, ttlMinutes))
        .digest('hex')
    : undefined;
  // —— Idempotent replay first (see replayIfAlreadyPlaced) ——
  // Novice especially must do it first: the "one card, one order" pre-check
  // below (audit_already_used) is tripped by **the first order itself**;
  // without replay first, "a retry with an idempotency key gets 422 100% of
  // the time".
  const replayed = await replayIfAlreadyPlaced(
    userId,
    opts?.idempotencyKey,
    requestDigest,
  );
  if (replayed) return replayed;
  if (await marketCircuitOpen(exchange)) {
    return fail(502, 'exchange_market_unavailable');
  }

  // —— The audit record = the single source of truth for what's ordered: the
  // card is the one the user saw and agreed to in the confirmation dialog ——
  const audit = await db.query.optionMatchRecords.findFirst({
    where: and(
      eq(optionMatchRecords.id, req.auditId),
      eq(optionMatchRecords.userId, userId),
    ),
  });
  if (!audit) return fail(422, 'audit_not_found');
  // The card the user confirmed must come from the candidate set this audit
  // returned (including alternate cards); not in the set means frontend state
  // got crossed (selected card and audit from different sources) — reject to
  // prevent a wrong buy
  const cards = audit.cards ?? (audit.selected ? [audit.selected] : []);
  const card: NoviceMatchCard | undefined = cards.find(
    (c) => c.ref.symbol === req.symbol,
  );
  if (!cards.length) return fail(422, 'audit_not_matched');
  if (!card) return fail(422, 'card_not_in_audit');
  // Request match differing from the audit parameters = frontend state got
  // crossed (parameters changed without re-matching); reject to prevent a
  // wrong buy
  const a = audit.request;
  const m = req.match;
  if (
    a.exchange !== m.exchange ||
    a.underlying !== m.underlying ||
    a.settle !== m.settle ||
    a.direction !== m.direction ||
    a.expiryTs !== m.expiryTs ||
    // The chain used for matching follows the selected account's environment
    // (resolveMarketSimulated): switching accounts after matching (demo →
    // live) then ordering would place real money on live with a card computed
    // from the demo book (#829)
    (a.accountId ?? null) !== (m.accountId ?? null)
  ) {
    return fail(422, 'audit_mismatch');
  }
  if (Date.now() - audit.createdAt.getTime() > AUDIT_MAX_AGE_MS) {
    return fail(422, 'audit_expired');
  }
  if (card.expiryTs <= Date.now()) return fail(422, 'contract_expired');

  // Audit M1: one audit card can place only one order. The audit id is in the
  // frontend's hands, and replaying the same request body (double click /
  // retry / script) used to turn one order into many; an existing non-final
  // (not rejected/canceled) linked order means it's used up — reject outright
  // rather than send another
  const used = await db.query.orders.findFirst({
    where: and(
      eq(orders.userId, userId),
      eq(orders.matchRecordId, audit.id),
      notInArray(orders.status, ['rejected', 'canceled']),
    ),
    columns: { id: true },
  });
  if (used) return fail(422, 'audit_already_used');

  const resolved = await resolveOptionAccount(
    userId,
    exchange,
    req.match.accountId,
  );
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  // —— Book pricing (executable book: Deribit demo uses the test
  // environment) ——
  let book: Awaited<ReturnType<typeof execBook>>;
  try {
    book = await execBook(exchange, account.simulated, card.ref);
  } catch (e) {
    return fail(
      502,
      e instanceof NormalizedError ? e.message : 'exchange upstream error',
    );
  }
  const px = pickLimitPrice(req, book);
  if (typeof px !== 'string') return px;

  // Audit M3: an audit card stays usable for up to 15 minutes, and with the
  // card's contract count at the "current" live price the total premium may
  // long exceed the budget the user confirmed. Recompute total premium at the
  // live price and compare against the card amount, rejecting if over so the
  // frontend guides a re-match (the server doesn't silently change quantity —
  // then it wouldn't be the card the user confirmed)
  const priced = checkPremiumBudget(audit, card, px);
  if (priced) return priced;

  // —— Audit R5: STP pre-check (check only, no cancel) —— a bid crossing our
  // own in-flight sell on the same contract (≥ the sell price) would fill and
  // trigger the exchange's self-trade prevention; OKX was measured to cancel
  // both sides: that sell is most likely an engine-placed TP leg (protection
  // torn down), this order is voided too, and neither side gets an ack.
  // Novice has no "confirm cancel" interaction and doesn't auto-cancel (it
  // may be a protection leg), so return 422 stp_conflict for the user to
  // handle — blocking orders are returned per order via skippedProtective.
  // Scan failure fails open: a pre-check that can't block shouldn't in turn
  // block normal orders (worst case is the status quo: STP fires,
  // reconciliation converges).
  {
    const client = getAdapter(exchange).createPrivateClient(
      credentials,
      optionAdapterConfig(exchange),
    );
    try {
      const open = await withTimeout(client.getOpenOrders('option'), 8_000);
      const crossing = crossingOwnSells(open, card.ref.symbol, Number(px));
      if (crossing.length) {
        console.log(
          `[audit] novice order blocked by stp_conflict user=${userId} symbol=${card.ref.symbol} px=${px} crossing=${crossing.map((o) => o.orderId).join(',')}`,
        );
        return {
          ...fail(422, 'stp_conflict'),
          skippedProtective: crossing.map((o) => conflictRef(o, false)),
        };
      }
    } catch (e) {
      console.warn(
        `[order] novice stp scan failed (fail-open) user=${userId} symbol=${card.ref.symbol}: ${e instanceof Error ? e.message : e}`,
      );
    } finally {
      await client.close().catch(() => {});
    }
  }

  // Template mode forbids pro (pro-exclusive templates can't be ordered via
  // novice)
  const tpl = await resolveTemplatePlan(userId, req.templateId, 'pro', px);
  if ('ok' in tpl) return tpl;

  return executeOptionOrder(userId, {
    account,
    credentials,
    ref: card.ref,
    side: 'buy',
    price: px,
    quantity: card.quantity,
    baseQty: card.baseQty,
    ...tpl,
    ttlMinutes,
    matchRecordId: audit.id,
    priceOption: req.priceOption,
    // Audit R4-11: for novice too, only the custom tier is a user-typed price
    ...(req.priceOption === 'custom' ? { userPricedLimit: true } : {}),
    expiryTs: card.expiryTs,
    // Audit M1
    idempotencyKey: opts?.idempotencyKey,
    ...(requestDigest ? { requestDigest } : {}),
  });
}

/**
 * The two fields of option contract trading rules used for close rounding
 * (base units)
 */
interface OptionCloseMeta {
  lotSize: number;
  minTradeSize: number;
}

/**
 * One price-step tier: at quotes ≥ `abovePrice` the step becomes `tickSize`
 */
export interface OptionTickStep {
  abovePrice: number;
  tickSize: number;
}

/**
 * Option contract trading rules: quantity grid (base units) + price grid
 * (tiered, see optionPriceTick)
 */
interface OptionMeta extends OptionCloseMeta {
  /**
   * **Base** price step: on options it's only the smallest tier; don't use it
   * directly to align order prices
   */
  tickSize: number;
  /** Price-step tiers; empty when upstream isn't tiered (or unavailable) */
  tickSizeSteps: OptionTickStep[];
}

/**
 * Which price-step tier applies at this price.
 *
 * Option minimum price increments are **tiered by price range**, and the
 * contract table's `tickSize` is only the smallest of those tiers (stated in
 * the OKX docs' `tickSz` row; likewise Deribit's `tick_size_steps`).
 * Measured 2026-09-16: OKX `BTC-USD` option contract table reports 0.0001
 * throughout, while the tier table says "premium <0.005 uses 0.0001, ≥0.005
 * uses **0.0005**" — aligning a high-priced contract with 0.0001 earns a
 * 51006.
 *
 * Take the **coarse** tier (the largest step among matching ranges): too fine
 * generates an invalid price outright, too coarse only loses a little price
 * precision. Tier detection itself goes through @hoko/schemas'
 * `optionTickStepIndex` — web / okx / deribit each have a consumer of this
 * too, four places with one source (#180). Pure function, exported for unit
 * tests.
 */
export function optionPriceTick(
  meta: { tickSize: number; tickSizeSteps: readonly OptionTickStep[] },
  price: number,
): number {
  const base = meta.tickSize > 0 ? meta.tickSize : 0;
  const i = optionTickStepIndex(meta.tickSizeSteps, price, base);
  return i < 0 ? base : (meta.tickSizeSteps[i]?.tickSize ?? base);
}

/**
 * Align the order price to the tick grid, rounding **by direction**: buy
 * floor, sell ceil.
 *
 * Why not nearest rounding (the adapter default): half a tick is enough to
 * push a buy **above the ask** — either filling right away at a worse price
 * than expected, or rejected outright by the exchange. "Never past the
 * number the user wrote" is the whole point of a limit order, and amends are
 * exactly where the user hand-edits while watching the price. Same
 * definition as the order side's `userPricedLimit` (see the OptionOrderExec
 * comment).
 *
 * When the tick is unavailable (<=0) return as is: fail-open — better left
 * to the adapter's fallback rounding than block a legitimate amend over an
 * auxiliary table. Pure function, exported for unit tests.
 */
export function alignOptionPrice(
  price: string,
  tick: number,
  side: 'buy' | 'sell',
): string {
  const v = Number(price);
  if (!(tick > 0) || !Number.isFinite(v)) return price;
  // Float glitches (0.3/0.1 = 2.9999999999999996) would make ceil push an
  // extra tick for nothing
  const eps = 1e-9;
  const steps = v / tick;
  const up = side === 'sell';
  const aligned =
    (up ? Math.ceil(steps - eps) : Math.floor(steps + eps)) * tick;
  // Aligned to 0 (buy price below one tick): 0 isn't a valid order price on
  // either exchange, and worse, Deribit treats 0 as dialect for "delete this
  // leg". Return as is and let the exchange give the real reject reason
  if (!(aligned > 0)) return price;
  try {
    // Format by the tick's decimals: `Math.floor(x/0.0005)*0.0005` computes
    // 0.006500000000000001 in floating point, and that tail would flow into
    // the ack, the local row and the "local vs exchange" comparison
    return gridDecimalString(aligned, tick, PRICE_DP);
  } catch {
    // Formatting guard (non-finite / beyond decimal range): alignment is a
    // bonus, not the main path; return as is
    return price;
  }
}

/**
 * Option contract trading rules (quantity grid + price grid). Taken from the
 * full getInstruments('option') table (wired for both OKX / Deribit, with a
 * list cache inside the adapter), wrapped here in another 60s in-process
 * cache — same as perpInstrumentMeta on the perp side. Throws if not found:
 * cached only writes the cache on a successful return, and a miss shouldn't
 * take a slot.
 *
 * ## The cache key can't be `opt:inst:`
 *
 * `cached` is **one process-wide Map**, and on a hit `hit.value as T` is an
 * unchecked cast. And GET /options/instrument in `routes/options.ts` uses
 * exactly `opt:inst-rules:${exchange}${tag}:${symbol}` — the same slot,
 * holding a full `InstrumentMeta` (all numbers as decimal **strings**, plus
 * ref/option/contractMultiplier). Whichever side writes first owns it for
 * 60s, and the other reads back the wrong shape; the single-flight registry
 * also hands concurrent first misses the other side's Promise directly.
 *
 * The symptom is **silent**: when this function gets the string shape, the
 * numbers in `tickSizeSteps` are all strings (`'0.0005' > 0.0001` is always
 * false), tiering fails wholesale, and tick alignment falls back to the base
 * tier; the other way round, /options/instrument returns an object without
 * ref/option/contractMultiplier, and the frontend's contract conversion and
 * IV column break with it.
 *
 * Note: before #180 this side would also throw "undefined is not iterable"
 * when `tickSizeSteps` was missing altogether (caught at the call site, also
 * failing silently). Since converging on optionTickStepIndex, absence is
 * handled explicitly and that exception can't appear anymore — **the only
 * collision alarm left is the test case below**; don't expect the runtime to
 * complain.
 *
 * The perp side doesn't have this problem — its two keys were always
 * separate (`perp:inst:` and `perp:inst-list:`). By the same rule a separate
 * key is used here; `opt:inst:` is left to the route's "one symbol's
 * InstrumentMeta as is". **grep for `cached(` before adding a new key**.
 */
export async function optionInstrumentMeta(
  exchange: OptionTradeExchange,
  symbol: string,
  simulated: boolean,
): Promise<OptionMeta> {
  const tag = marketEnvTag(exchange, simulated);
  return cached(
    `opt:inst-rules:${exchange}${tag}:${symbol}`,
    60_000,
    async () => {
      const found = (
        await getPublicClient(exchange, { simulated }).getInstruments('option')
      ).find((i) => i.ref.symbol === symbol);
      if (!found) throw new Error(`option instrument not found: ${symbol}`);
      return {
        lotSize: Number(found.lotSize),
        minTradeSize: Number(found.minTradeSize),
        tickSize: Number(found.tickSize),
        // Both exchanges' public contract tables already carry tiers (OKX's
        // instrument-tick-bands / Deribit's tick_size_steps); if upstream
        // can't give them it's an empty table, and optionPriceTick falls back
        // to the base tick
        tickSizeSteps: (found.tickSizeSteps ?? []).map((s) => ({
          abovePrice: Number(s.abovePrice),
          tickSize: Number(s.tickSize),
        })),
      };
    },
  );
}

/**
 * The contract's quantity step (base units), for **display**: position
 * protection contract counts are rounded by it (see computeCoverage
 * `lotBaseQty` in @hoko/tpsl-domain). Returns undefined rather than throwing
 * when unavailable — a list endpoint shouldn't fail over one contract's
 * metadata; when absent that side displays linearly.
 */
export async function optionLotBaseQty(
  exchange: ExchangeId,
  symbol: string,
  simulated: boolean,
): Promise<number | undefined> {
  if (!isOptionTradeExchange(exchange)) return undefined;
  try {
    const { lotSize } = await optionInstrumentMeta(exchange, symbol, simulated);
    return lotSize > 0 ? lotSize : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Align close qty to the contract grid (re-review 2026-09-02, same as perp
 * closePerpPosition): floor to the step — close qty only gets a little
 * smaller and never exceeds the position; 0 after rounding counts as
 * "nothing to close", below the minimum returns the exchange reject reason.
 * Pure function, exported for unit tests.
 * When lotSize / minTradeSize in the metadata is 0 or invalid, that step is
 * skipped (fail-open).
 */
export function alignCloseBaseQty(
  qty: number,
  meta: OptionCloseMeta,
):
  | { ok: true; qty: number }
  | { ok: false; code: 'no_closable_quantity' | 'MIN_SIZE_NOT_MET' } {
  let out = qty;
  if (meta.lotSize > 0) {
    // Tolerance is in grid units: step can be as small as 1e-8, and float
    // residue would compute "exactly N steps" as N−1
    out = Math.floor(out / meta.lotSize + 1e-9) * meta.lotSize;
  }
  if (!(out > MIN_BASE_QTY)) return { ok: false, code: 'no_closable_quantity' };
  if (meta.minTradeSize > 0 && out < meta.minTradeSize * (1 - 1e-9)) {
    return { ok: false, code: 'MIN_SIZE_NOT_MET' };
  }
  return { ok: true, qty: out };
}

/**
 * Quantity validation when creating a plan order (audit R4-12): base qty
 * must be no less than the minimum order size and on the quantity-step grid.
 * When the chain quote can't give the parameter, it isn't checked
 * (fail-open: better left to the adapter's validation at trigger time than
 * reject an actually valid order out of nowhere). Pure function, exported
 * for unit tests.
 *
 * Returns an error code string; `undefined` = passed.
 */
export function validateOptionBaseQty(
  baseQty: number,
  meta: { minTradeSize?: string; lotSize?: string },
): 'min_size_not_met' | 'invalid_quantity_step' | undefined {
  const min = Number(meta.minTradeSize ?? 0);
  if (min > 0 && baseQty < min * (1 - 1e-9)) return 'min_size_not_met';
  const step = Number(meta.lotSize ?? 0);
  if (step > 0) {
    const units = baseQty / step;
    // Tolerance is in **grid units** (not absolute qty): step can be as small
    // as 1e-8, and an absolute tolerance on such a step would judge a
    // whole-step deviation as "aligned"
    if (Math.abs(units - Math.round(units)) > 1e-6) {
      return 'invalid_quantity_step';
    }
  }
  return undefined;
}

/**
 * STP crossing check for novice buys (audit R5): own in-flight **sells** on
 * the same contract priced ≤ this buy price (including equal — matching
 * means crossing). Tolerance on the same order as samePrice, so last-digit
 * representation differences in decimal strings don't miss "same price".
 * Pure function, exported for unit tests.
 */
export function crossingOwnSells(
  open: readonly Order[],
  symbol: string,
  buyPrice: number,
): Order[] {
  if (!(buyPrice > 0)) return [];
  return open.filter(
    (o) =>
      o.ref.symbol === symbol &&
      o.side === 'sell' &&
      o.price !== undefined &&
      Number(o.price) > 0 &&
      Number(o.price) <= buyPrice * (1 + 1e-9),
  );
}

/**
 * Pro option order: no match audit — the user picks the contract explicitly,
 * validated against the chain instead (symbol still on that expiry's chain =
 * tradable), with multiplier/mark price also taken from the chain, ruling
 * out forged frontend values. Order price ask/bid takes the latest book,
 * mark takes the chain mark price (following the market on the same basis
 * as the frontend display), custom is the user's limit. Entry trigger price /
 * timed close rely on engine conditional orders; the frontend doesn't enable
 * them yet.
 */
export async function placeProOptionOrder(
  userId: string,
  req: ProOrderRequest,
  opts?: { idempotencyKey?: string },
): Promise<PlaceProOptionOrderResult> {
  const exchange = req.exchange;
  if (!isOptionTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  // Idempotency digest: **apply server defaults fully before canonicalizing**
  // (the reverse order would make "no ttl" and "explicit 3" produce two
  // digests yet generate the same order, so a legitimate retry would always
  // be misjudged as 409), and **exclude the server-resolved order price**
  // (ask/mark/market is recomputed each time; including it turns idempotency
  // into random rejections). The digest goes to its own
  // orders.request_digest column, not raw.
  const requestDigest = opts?.idempotencyKey
    ? createHash('sha256').update(proOrderDigestInput(req)).digest('hex')
    : undefined;
  // —— Idempotent replay first (see replayIfAlreadyPlaced) ——
  // On the pro path "replay not first" has two independent consequences: a
  // circuit break / chain fetch failure turns a legitimate retry into a 502
  // "definite failure" (a caller re-ordering with a new key = double
  // position), and `runStpPreflight`'s clearing **really cancels orders
  // without recovery** — a same-key retry running it a second time would
  // cancel orders the user placed between the two requests once more.
  const replayed = await replayIfAlreadyPlaced(
    userId,
    opts?.idempotencyKey,
    requestDigest,
  );
  if (replayed) return replayed;
  if (req.expiryTs <= Date.now()) return fail(422, 'contract_expired');
  const lots = Number(req.quantity);
  // Audit L2: the floor isn't just "> 0" — quantities like 1e-12 contracts
  // underflow during decimal formatting once converted to baseQty (the
  // minimum contract multiplier across exchanges is now 0.01; above MIN_LOTS
  // nothing can round to 0)
  if (!(lots >= MIN_LOTS)) return fail(422, 'invalid_quantity');
  /**
   * The tab the user chose (default limit); persisted to the order_intent
   * column, always limit at the exchange layer
   */
  const orderType = req.orderType ?? 'limit';
  /**
   * TTL after server normalization: undefined = not set, null = user
   * explicitly unset, number = in effect
   */
  const ttlMinutes = effectiveTtlMinutes(req);
  // A timed close must fall within (now, contract expiry]: after expiry the
  // contract is settled and a timed close is meaningless
  if (req.closeAt !== undefined) {
    if (req.closeAt <= Date.now()) return fail(422, 'close_at_in_past');
    if (req.closeAt > req.expiryTs) return fail(422, 'close_at_after_expiry');
  }

  // Resolve the account first: chain validation and mark pricing both read
  // the chain of the account's environment (a demo account ordering at the
  // live mark price would rest at the wrong level); without the environment
  // the chain can't be fetched
  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  // —— Replay first for plan orders ——
  // Entry triggers don't land an orders row (replayIfAlreadyPlaced above can't
  // find them); their idempotency ledger is conditional_orders.client_ref.
  // `createEntryConditional` has this check internally, but it comes after
  // the circuit breaker / chain validation / premium reference price — all
  // three can fail at retry time, so a legitimate retry gets a 502 "definite
  // failure" while the first plan order was actually created: a caller
  // re-ordering with a new key opens twice when price is reached. So it goes
  // first, like the orders one.
  // Placed after account resolution: the ack renders by the account
  // environment (live/demo).
  if (req.entryTrigger) {
    const replayedEntry = await replayEntryConditional({
      userId,
      idempotencyKey: opts?.idempotencyKey,
      simulated: account.simulated,
      ...(requestDigest ? { requestDigest } : {}),
    });
    if (replayedEntry) return replayedEntry;
  }

  // Market-data circuit breaker: while the exchange's public WS stays
  // disconnected, pause the opening entry (cancel/close unrestricted).
  // **Placed after both replay checks**: the circuit breaker strongly
  // correlates with timeout-heavy windows; running it first would turn "first
  // order filled, retry hits the breaker" into a definite failure for the
  // user (see replayIfAlreadyPlaced)
  if (await marketCircuitOpen(exchange)) {
    return fail(502, 'exchange_market_unavailable');
  }

  // —— Validate the contract against the chain (shares the cache key with
  // GET /chain) ——
  let quote: OptionQuote | undefined;
  try {
    const chain = await cached(
      optionChainCacheKey(
        exchange,
        account.simulated,
        req.underlying,
        req.settle,
        req.expiryTs,
      ),
      3_000,
      () =>
        getPublicClient(exchange, {
          simulated: account.simulated,
        }).getOptionChain(req.underlying, req.expiryTs, req.settle),
    );
    quote = chain.quotes.find((q) => q.ref.symbol === req.symbol);
  } catch (e) {
    return fail(502, upstreamMsg(e));
  }
  if (!quote) return fail(422, 'contract_not_found');
  const multiplier = Number(quote.contractMultiplier ?? 0);
  // Chain quotes always carry a multiplier (OKX 0.01/0.1 per contract, Deribit
  // always 1); missing means incomplete upstream data
  if (!(multiplier > 0)) return fail(502, 'exchange upstream error');

  // —— Entry trigger price: no immediate order, persist a conditional order
  // (engine places it when price is reached) ——
  // Chain validation passed (symbol exists and is tradable); the template
  // only takes a row snapshot, the anchor premium only exists at trigger time
  if (req.entryTrigger) {
    /**
     * Audit R4-12: **validate quantity by exchange rules at creation**.
     *
     * On the immediate-order path, minimum size/quantity step are blocked by
     * the adapter before submission (`MIN_SIZE_NOT_MET` etc.), and the user
     * sees the error right away. Plan orders used to skip these checks and
     * persist directly, so a plan order of "0.005 contracts, below the
     * minimum" would sit quietly for days until rejected by the exchange
     * when price was reached — by then the user neither opened the position
     * nor is still at the order screen.
     * The chain quote happens to carry both parameters (minTradeSize /
     * lotSize, both in base units); use them right away rather than waiting
     * for the trigger.
     * engine re-validates at trigger time: contract parameters change, and
     * valid days ago doesn't mean valid at that moment.
     */
    const invalidQty = validateOptionBaseQty(lots * multiplier, quote);
    if (invalidQty) return fail(422, invalidQty);
    // Audit E3: entry triggers return before the pricing switch, so a custom
    // order missing its price only failed when engine triggered (the user had
    // already received a scheduled ack). Do the same check here first,
    // moving the error up to the order request itself (the schema-level
    // refine is added by @hoko/schemas)
    if (req.priceOption === 'custom' && !(Number(req.customPrice) > 0)) {
      return fail(422, 'custom_price_required');
    }
    let template: TemplateRow | undefined;
    if (req.templateId) {
      const t = await resolveTemplateRow(userId, req.templateId, 'novice');
      if ('ok' in t) return t;
      template = t.template;
    }
    // Plan orders **must enter the same idempotency loop**: this path lands no
    // orders row, so request_digest doesn't apply, and a user double click /
    // client retry = two entry conditional orders = opening twice at the
    // price, with nobody able to see the duplicate before fills. Pass the
    // idempotency key and digest through; the dedupe key lands in client_ref.
    return createEntryConditional({
      userId,
      account,
      req,
      template,
      // Reference price for direction checks on the premium trigger source
      // (avoids refetching the chain inside conditional-orders)
      optionMarkPrice: quote.markPrice,
      ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      ...(requestDigest ? { requestDigest } : {}),
    });
  }

  // —— Pricing ——
  // Market tab = **marketable limit**: take the current best ask and rest a
  // GTC limit; whatever can fill immediately fills, the remainder rests on
  // the book at that price (not an IOC sweep-and-void). Pricing is coupled
  // with STP clearing (our own sell may be the best ask), so it's all handled
  // by runStpPreflight.
  let px: string;
  if (orderType === 'market') {
    // Priced by runStpPreflight (best ask after clearing)
    px = '';
  } else {
    switch (req.priceOption) {
      case 'custom': {
        const p = req.customPrice;
        if (!p || !(Number(p) > 0)) return fail(422, 'custom_price_required');
        px = p;
        break;
      }
      case 'mark': {
        // The raw mark price has a floating-point tail; converge to the same
        // precision as the frontend display (6 decimals)
        const mark = Math.round(Number(quote.markPrice) * 1e6) / 1e6;
        // Audit L2: price formatting always uses PRICE_DP so tiny quotes
        // aren't rounded to 0
        if (!(mark > 0)) return fail(422, 'no_liquidity');
        px = decStr(mark, PRICE_DP);
        break;
      }
      case 'bid':
      case 'ask': {
        let book: Awaited<ReturnType<typeof execBook>>;
        try {
          book = await execBook(exchange, account.simulated, quote.ref);
        } catch (e) {
          return fail(502, upstreamMsg(e));
        }
        const top = (req.priceOption === 'bid' ? book.bids : book.asks)[0]?.[0];
        if (!top || !(Number(top) > 0)) return fail(422, 'no_liquidity');
        px = top;
        break;
      }
      default:
        return fail(422, 'price_option_required');
    }
  }

  // The three static template checks (exists / product type / mode) **come
  // before STP clearing** (review item 8): runStpPreflight really cancels the
  // user's conflicting orders without recovery, and template validation used
  // to come after it — a wrongly chosen template cost the user a batch of
  // resting orders without placing the order. These three don't depend on
  // px, so check them first.
  if (req.templateId) {
    const t = await resolveTemplateRow(userId, req.templateId, 'novice');
    if ('ok' in t) return t;
  }

  // —— Self-trade prevention (STP): opening **cancels nothing by default**
  // (for a buyer opening, the opposite resting orders are the user's own
  // close/reduce limits; silently cancelling them = tearing down
  // protection). Only cancelConflicts=true clears, and only cancels crossing
  // orders, skipping protective child orders placed on the user's behalf.
  const stp = await runStpPreflight({
    userId,
    account,
    credentials,
    ref: quote.ref,
    exchange,
    ...(orderType === 'market' ? {} : { limitPrice: px }),
    cancelConflicts: req.cancelConflicts === true,
  });
  if (!stp.ok) return stp;
  px = stp.outcome.price;
  /**
   * Every failure exit after STP must include "which resting orders were
   * already cancelled for you" (really cancelled, order not placed)
   */
  const withStp = <T extends Fail>(f: T): T =>
    stp.outcome.canceled.length || stp.outcome.skippedProtective.length
      ? {
          ...f,
          canceledConflicts: stp.outcome.canceled.length,
          canceledConflictOrders: stp.outcome.canceled,
          ...(stp.outcome.skippedProtective.length
            ? { skippedProtective: stp.outcome.skippedProtective }
            : {}),
        }
      : f;

  // Template mode forbids novice (novice-exclusive templates can't be ordered
  // via pro)
  const tpl = await resolveTemplatePlan(userId, req.templateId, 'novice', px);
  if ('ok' in tpl) return withStp(tpl);

  const placed = await executeOptionOrder(userId, {
    account,
    credentials,
    ref: quote.ref,
    side: 'buy',
    price: px,
    quantity: req.quantity,
    baseQty: decStr(lots * multiplier),
    ...tpl,
    timeInForce: req.timeInForce ?? 'gtc',
    orderIntent: orderType,
    // Audit R4-11: only custom is a user-typed price (marketable limit / mark
    // / book price are platform-picked)
    ...(orderType !== 'market' && req.priceOption === 'custom'
      ? { userPricedLimit: true }
      : {}),
    // The marketable limit's default TTL is normalized **on the server** (see
    // effectiveTtlMinutes): doing it only on the frontend means any call
    // bypassing the UI rests a never-expiring best-bid order
    ...(ttlMinutes !== null && ttlMinutes !== undefined ? { ttlMinutes } : {}),
    // Request attribution (display doesn't depend on it; badges rely on the
    // order_intent column)
    priceOption: orderType === 'market' ? 'market' : (req.priceOption ?? ''),
    expiryTs: req.expiryTs,
    // Audit M1
    idempotencyKey: opts?.idempotencyKey,
    ...(requestDigest ? { requestDigest } : {}),
    confirmTerminal:
      req.timeInForce === 'ioc' ||
      req.timeInForce === 'fok' ||
      req.timeInForce === 'postOnly',
  });
  if (!placed.ok) return withStp(placed);

  // —— Timed close (immediate order path): a conditional order lands with the
  // parent, and engine closes on time ——
  // Failure doesn't roll back the parent; the alert is visible (the user
  // confirmed the timed close, so a gap must be discoverable)
  //
  // **Not created when IOC/FOK filled zero** (a dangling gap introduced by
  // the new TIFs): timed_close can't be closed out like tp/sl legs via
  // "source order voided → leg canceled" (the monitor's zero-fill close-out
  // only handles tp/sl; entry/timed_close are active on creation), so a leg
  // left behind would live until closeAt triggers, find no position, and only
  // end after soft-retry noise. When read-back failed (filledQuantity absent)
  // create it as is, with the executor's live position check as the
  // fallback.
  const zeroFilled =
    placed.result.filledQuantity !== undefined &&
    !(Number(placed.result.filledQuantity) > 0);
  if (req.closeAt !== undefined && !zeroFilled) {
    try {
      await createTimedCloseConditional({
        userId,
        account,
        ref: quote.ref,
        orderId: placed.result.orderId,
        closeAt: req.closeAt,
        expiryTs: req.expiryTs,
      });
    } catch (e) {
      console.error(
        `[conditional] timed close create FAILED order=${placed.result.orderId}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
  return {
    ok: true,
    result: {
      ...placed.result,
      ...(stp.outcome.canceled.length
        ? {
            canceledConflicts: stp.outcome.canceled.length,
            canceledConflictOrders: stp.outcome.canceled,
          }
        : {}),
      ...(stp.outcome.skippedProtective.length
        ? { skippedProtective: stp.outcome.skippedProtective }
        : {}),
    },
  };
}

export type CancelOptionOrderResult = { ok: true } | Fail;

/**
 * Cancel a current option order (OKX / Deribit). orderId is the
 * exchange-side ordId — panel rows come from getOpenOrders and hold that id
 * naturally. After a successful cancel, write the final state back to the
 * local orders table: before engine's private stream is wired the local
 * table can't see cancellations, so this is the only sync point; no matching
 * row (orders placed elsewhere, e.g. the exchange app) is normal, and
 * updating 0 rows is fine.
 */
export async function cancelOptionOrder(
  userId: string,
  req: {
    exchange: ExchangeId;
    accountId?: string | undefined;
    symbol: string;
    orderId: string;
  },
): Promise<CancelOptionOrderResult> {
  const exchange = req.exchange;
  if (!isOptionTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  const ref: InstrumentRef = {
    exchange,
    marketType: 'option',
    symbol: req.symbol,
  };
  const client = getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
  try {
    await withTimeout(
      client.cancelOrder(ref, { orderId: req.orderId }),
      10_000,
    );
    // Cancel succeeded ≠ zero fills: it may have partially filled before the
    // cancel landed. This used to blindly write status=canceled, so that
    // filled qty never entered filledQuantity (reconciliation only scans
    // in-flight statuses), and engine's deferred legs then closed out by
    // source_unfilled — the user actually held a position, yet protection was
    // removed as "source order didn't fill". Read the final state before
    // writing back, see settleCanceledOrder. Never throws: the cancel itself
    // succeeded; a write-back failure just means one row not closed out
    await settleCanceledOrder(
      userId,
      account.id,
      exchange,
      client,
      ref,
      req.orderId,
    );
  } catch (err) {
    console.warn(
      `[order] cancel failed user=${userId} exchange=${exchange} exOrdId=${req.orderId}: ${err instanceof Error ? `${err.name}: ${err.message}` : err}`,
    );
    // Already filled/cancelled/nonexistent: not a fault for the user; the
    // frontend just refreshes the list on that code. But the local row still
    // sits open and would stay put in the refreshed list — find out the final
    // state and close it out in place
    if (err instanceof OrderGoneError) {
      await settleGoneOrder(
        userId,
        account.id,
        exchange,
        client,
        ref,
        req.orderId,
      );
      return fail(422, 'order_gone');
    }
    // Insufficient permission must be separated from an invalid key: for the
    // former, rebinding a key with the same permissions does nothing
    if (err instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (err instanceof AuthError) return fail(422, authFailureCode(err));
    return fail(502, upstreamMsg(err));
  } finally {
    await client.close().catch(() => {});
  }

  console.log(
    `[audit] option order canceled user=${userId} exchange=${exchange} exOrdId=${req.orderId} symbol=${req.symbol} simulated=${account.simulated}`,
  );
  return { ok: true };
}

/**
 * Exchange final-state set: only a read-back in this set counts as
 * conclusive; otherwise "cancel accepted" stands
 */
const TERMINAL_STATUSES = [
  'filled',
  'canceled',
  'rejected',
  'expired',
] as const;

/**
 * Local close-out after a **successful** cancel (re-review 2026-09-02, same
 * semantics as settleGonePerpOrder on the perp side): look up the order for
 * real fill progress first, then write it back with the final state.
 *
 * **Without a trustworthy final state, write nothing and leave it in the
 * in-flight set for reconciliation** (#438, overturning the earlier choice
 * "the cancel succeeded, so write canceled even if the lookup fails"). A
 * cancel being accepted ≠ zero fills: in prod a perp order was cancelled 3
 * seconds after filling, the exchange accepted, the read-back still said
 * in flight with zero fills, the row was written canceled/0, and engine then
 * cancelled its stop-loss by source_unfilled — a real position left naked,
 * and a final row leaves the in-flight set so reconciliation never comes back
 * to fix it. Staying in flight only costs the panel one extra round.
 *
 * - read-back is final: write what was read (in extreme races possibly
 *   filled — fully filled just before the cancel landed);
 * - read-back still in flight (exchange state propagating slower than the
 *   cancel ack) / both reads failed: don't write, warn;
 * - OrderGoneError (beyond the retention window): write canceled, filled
 *   qty unknown and untouched;
 * - the write-back CASes on the in-flight status set: reconciliation may
 *   have written the real final state during the lookup round trip, which
 *   must not be reverted.
 *   Audit L13: exchangeOrderId is only unique within "exchange × market", so
 *   the condition includes exchange/marketType.
 */
async function settleCanceledOrder(
  userId: string,
  /**
   * Order ids are only unique within "exchange × market"; with multiple
   * accounts on one exchange also narrow by account (#829)
   */
  accountId: string,
  exchange: ExchangeId,
  client: PrivateTradingClient,
  ref: InstrumentRef,
  exchangeOrderId: string,
): Promise<void> {
  const target = and(
    eq(orders.userId, userId),
    eq(orders.exchangeAccountId, accountId),
    eq(orders.exchange, exchange),
    eq(orders.marketType, 'option'),
    eq(orders.exchangeOrderId, exchangeOrderId),
    inArray(orders.status, [...OPEN_STATUSES]),
  );
  let final: Order | undefined;
  let gone = false;
  for (let attempt = 0; attempt < 2 && !final && !gone; attempt++) {
    try {
      final = await withTimeout(
        client.getOrder(ref, { orderId: exchangeOrderId }),
        8_000,
      );
    } catch (err) {
      if (err instanceof OrderGoneError) {
        gone = true;
        break;
      }
      console.warn(
        `[order] cancel read-back failed (attempt ${attempt + 1}/2) exOrdId=${exchangeOrderId}: ${errMsg(err)}`,
      );
    }
  }
  if (
    !gone &&
    !(final && (TERMINAL_STATUSES as readonly string[]).includes(final.status))
  ) {
    console.warn(
      `[order] cancel acked but no terminal read-back exOrdId=${exchangeOrderId} readStatus=${final?.status ?? 'unreadable'}, leaving in flight for reconcile`,
    );
    return;
  }
  const status = final ? final.status : 'canceled';
  const set = {
    status,
    ...(final
      ? {
          filledQuantity: final.filledQuantity,
          avgFillPrice: final.avgFillPrice ?? null,
        }
      : {}),
    updatedAt: new Date(),
  };
  // Fills before the cancel are only seen here (#428): if the lookup returned
  // filled qty, send the notification along
  await (final
    ? settleOrdersWithFillNotify(target, set, {
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice,
        status,
        filledAt: final.updatedTs,
      })
    : db.update(orders).set(set).where(target)
  ).catch((e) => {
    // A write-back failure doesn't swallow the cancel result: the exchange
    // side cancelled successfully, and local state is caught by the next
    // reconciliation
    console.warn(
      `[order] cancel local sync failed exOrdId=${exchangeOrderId}: ${errMsg(e)}`,
    );
  });
  if (final) {
    console.log(
      `[order] canceled order settled exOrdId=${exchangeOrderId} status=${status} filled=${final.filledQuantity}`,
    );
  }
}

/**
 * Local close-out after a cancel/amend hits "no longer in flight" (OKX
 * 51503, Deribit's equivalent code).
 *
 * Why it's needed: the exchange only tells us "this order can't be touched",
 * not whether it was **filled** or **cancelled**. Before this both paths
 * returned order_gone directly with the local row left open — the frontend
 * refreshed the list on that code, but the list is a local read and the row
 * didn't budge; the user saw the order still in place after "已为你刷新列表"
 * (List refreshed for you).
 *
 * The close-out definition is exactly option-activity's reconcileOrders, not
 * a separate one:
 * - **look up the order** before writing back. Only the lookup can say
 *   filled or cancelled; never guess "can't amend = cancelled";
 * - only when not found (beyond the exchange's 7-day retention window /
 *   never accepted) close out as canceled;
 * - both write-backs' WHERE CAS on the **in-flight status set**: during the
 *   lookup round trip reconciliation / IOC final-state read-back may have
 *   written the row's real final state, which must not be reverted;
 * - audit L13: exchangeOrderId is only unique within "exchange × market", so
 *   the condition must include exchange/marketType, or it would change a row
 *   with the same id on another exchange.
 *
 * Never throws: the caller has already decided to return order_gone; a
 * close-out failure just means one row not closed out, which the next
 * reconciliation handles anyway — it must never turn a 422 into a 500.
 */
async function settleGoneOrder(
  userId: string,
  /**
   * Order ids are only unique within "exchange × market"; with multiple
   * accounts on one exchange also narrow by account (#829)
   */
  accountId: string,
  exchange: ExchangeId,
  client: PrivateTradingClient,
  ref: InstrumentRef,
  exchangeOrderId: string,
): Promise<void> {
  const target = and(
    eq(orders.userId, userId),
    eq(orders.exchangeAccountId, accountId),
    eq(orders.exchange, exchange),
    eq(orders.marketType, 'option'),
    eq(orders.exchangeOrderId, exchangeOrderId),
    inArray(orders.status, [...OPEN_STATUSES]),
  );
  try {
    const final = await withTimeout(
      client.getOrder(ref, { orderId: exchangeOrderId }),
      8_000,
    );
    // When a cancel/amend hits "already filled", this fill is only seen here
    // (#428)
    await settleOrdersWithFillNotify(
      target,
      {
        status: final.status,
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice ?? null,
        updatedAt: new Date(),
      },
      {
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice,
        status: final.status,
        filledAt: final.updatedTs,
      },
    );
    console.log(
      `[order] settled gone order exOrdId=${exchangeOrderId} status=${final.status} filled=${final.filledQuantity}`,
    );
  } catch (err) {
    if (err instanceof OrderGoneError) {
      await db
        .update(orders)
        .set({ status: 'canceled', updatedAt: new Date() })
        .where(target)
        .catch((e) => {
          console.warn(
            `[order] settle gone order write failed exOrdId=${exchangeOrderId}: ${errMsg(e)}`,
          );
        });
      return;
    }
    // Lookup or write-back failures only warn: this row is left to the next
    // reconciliation and doesn't affect this ack
    console.warn(
      `[order] settle gone order failed exOrdId=${exchangeOrderId}: ${errMsg(err)}`,
    );
  }
}

/**
 * Error summary for logs, same format as the inline catches elsewhere in
 * this file (name: message)
 */
function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

/**
 * Closable-qty guard for qty-increasing amends (audit R4-4). Returns
 * `undefined` = allow.
 *
 * Blocks only one kind of amend: **known locally as a sell, with the new
 * quantity larger than the old**. Everything else passes — price changes and
 * reductions don't widen exposure, and orders with no local row (placed
 * elsewhere) aren't blocked either: their quantity isn't in our books, so
 * blocking has no basis and stops nothing.
 *
 * The definition is exactly doClose's (a deliberate duplicate; changing
 * either requires checking the other): live position lookup fail-closed →
 * same-side in-flight orders on the exchange count as reserved (**minus the
 * remaining qty of the order being amended itself**, which is about to be
 * replaced) → the new quantity must not exceed the remaining closable qty.
 * The whole thing runs inside the same lock as closing: otherwise "amend to
 * increase" and "another close" would each see the full closable qty, and
 * together oversell.
 */
async function guardAmendCloseQty(
  userId: string,
  account: typeof exchangeAccounts.$inferSelect,
  credentials: ExchangeCredentials,
  req: {
    exchange: OptionTradeExchange;
    symbol: string;
    orderId: string;
    newQuantity?: string;
  },
): Promise<Fail | undefined> {
  const next = Number(req.newQuantity);
  if (!req.newQuantity || !(next > 0)) return undefined;

  const local = await db.query.orders.findFirst({
    where: and(
      eq(orders.userId, userId),
      eq(orders.exchangeAccountId, account.id),
      eq(orders.exchange, req.exchange),
      eq(orders.marketType, 'option'),
      eq(orders.symbol, req.symbol),
      eq(orders.exchangeOrderId, req.orderId),
    ),
    columns: {
      side: true,
      quantity: true,
      filledQuantity: true,
      exchangeOrderId: true,
      clientOrderId: true,
    },
  });
  // Unknown order locally, not a sell, or no increase — all outside the guard
  if (local?.side !== 'sell') return undefined;
  if (!(next > Number(local.quantity))) return undefined;

  const ref: InstrumentRef = {
    exchange: req.exchange,
    marketType: 'option',
    symbol: req.symbol,
  };
  const locked = await withLock(
    closeLockKey(account.id, req.symbol),
    CLOSE_LOCK_TTL_MS,
    async (): Promise<Fail | undefined> => {
      const client = getAdapter(req.exchange).createPrivateClient(
        credentials,
        optionAdapterConfig(req.exchange),
      );
      try {
        let livePositions: Position[];
        try {
          livePositions = await withTimeout(
            client.getPositions('option'),
            8_000,
          );
        } catch (e) {
          // fail-closed, same as doClose: if the position can't be verified,
          // don't allow the increase
          return fail(502, upstreamMsg(e));
        }
        const pos = livePositions.find(
          (p) => p.ref.symbol === ref.symbol && p.side === 'long',
        );
        if (!pos || !(Number(pos.quantity) > 0))
          return fail(422, 'no_position');

        /**
         * In-flight scan failure is **always fail-closed** here (stricter
         * than doClose): doClose's fail-open is to avoid blocking the exit
         * path, while "enlarging a close order" is never an emergency exit —
         * the user can always send another close with the right quantity.
         * If reservation is uncertain the increase isn't approved, and this
         * rule blocks nothing.
         */
        let exchangeOpen: Order[] | undefined;
        try {
          exchangeOpen = await withTimeout(
            client.getOpenOrders('option'),
            8_000,
          );
        } catch (e) {
          console.warn(
            `[order] amend guard open-order scan failed (fail-closed) user=${userId} symbol=${ref.symbol}: ${e instanceof Error ? e.message : e}`,
          );
          return fail(502, 'position_check_unavailable');
        }
        const reservedAll = await reservedCloseQty(
          account.id,
          ref.symbol,
          'sell',
          exchangeOpen,
        );
        // Deduct the remaining qty of the order being amended: it's being
        // replaced wholesale by newQuantity; not deducting would count the
        // same holdings as reserved twice and wrongly reject normal increases
        const own = Math.max(
          0,
          Number(local.quantity) - Number(local.filledQuantity),
        );
        const closable = Number(pos.quantity) - Math.max(0, reservedAll - own);
        if (next > closable + MIN_BASE_QTY) {
          console.log(
            `[audit] amend qty rejected user=${userId} symbol=${ref.symbol} requested=${req.newQuantity} closable=${decStr(closable)} position=${pos.quantity} reserved=${decStr(reservedAll)} own=${decStr(own)}`,
          );
          return fail(422, 'no_closable_quantity');
        }
        return undefined;
      } finally {
        await client.close().catch(() => {});
      }
    },
  );
  // Lock not acquired = another close on the same contract is in flight and
  // closable qty is being consumed: fail fast like closeOptionPosition, no
  // queueing
  if (!locked.acquired) return fail(422, 'close_in_progress');
  return locked.value;
}

/** One reference value: a live exchange order, or a local orders row */
interface AmendRefValue {
  price?: string | null;
  quantity?: string | null;
  side?: string | null;
}

/**
 * **Which fields actually changed** in this amend (per field), and whether
 * the whole thing is a wasted trip.
 *
 * - `noop`: some **single** reference equals the target on both fields. The
 *   definition follows the original implementation — requiring the same
 *   reference to match on both, not a splice of "price from A, qty from B":
 *   a wrong `no_changes` blocks a legitimate amend, while sending one extra
 *   amend at worst gets rejected by the exchange.
 * - `price` / `quantity`: only omitted when **all** references say it's
 *   unchanged (the recurrence criterion: send only fields really changed).
 *   If any reference says it changed, send it — the cost of omitting a field
 *   is the user's change silently not taking effect, much worse than sending
 *   an unchanged field.
 *
 * The passed-in `newPrice` must already be direction-aligned (see the
 * amendRefValues comment).
 * Pure function, exported for unit tests.
 */
export function amendFieldChanges(
  next: { newPrice?: string; newQuantity?: string },
  refs: AmendRefValue[],
): { noop: boolean; price: boolean; quantity: boolean } {
  if (next.newPrice === undefined && next.newQuantity === undefined) {
    return { noop: true, price: false, quantity: false };
  }
  // Compare numbers, not strings: `0.006500000000000001` and `0.0065` are the
  // same price
  const same = (v: string | undefined, cur: string | null | undefined) =>
    v === undefined ||
    (cur !== null && cur !== undefined && Number(v) === Number(cur));
  const samePx = (r: AmendRefValue) => same(next.newPrice, r.price);
  const sameQty = (r: AmendRefValue) => same(next.newQuantity, r.quantity);
  // Not a single reference = no conclusion: send the whole amend, no fields
  // dropped
  if (!refs.length) {
    return {
      noop: false,
      price: next.newPrice !== undefined,
      quantity: next.newQuantity !== undefined,
    };
  }
  return {
    noop: refs.some((r) => samePx(r) && sameQty(r)),
    price: next.newPrice !== undefined && !refs.every(samePx),
    quantity: next.newQuantity !== undefined && !refs.every(sameQty),
  };
}

/**
 * The first reference that can tell the side: live exchange orders first;
 * orders placed elsewhere only get a side from it
 */
function amendSideOf(refs: AmendRefValue[]): 'buy' | 'sell' | undefined {
  for (const r of refs) {
    if (r.side === 'buy' || r.side === 'sell') return r.side;
  }
  return undefined;
}

/**
 * Audit T5: reference values for "what price and quantity this order has
 * now" (for deciding `no_changes`).
 *
 * If unreadable (orders placed elsewhere, upstream blips) return an empty
 * list = **no conclusion**, and hand it to the exchange as before: a wrong
 * `no_changes` blocks a legitimate amend, while sending one extra amend at
 * worst gets rejected by the exchange.
 *
 * ## Conclude only for **in-flight** orders (audit 2026-09-03, measured)
 *
 * This used to compare price only, ignoring status, and the two exchanges
 * answer "look up a cancelled order" differently: Deribit throws
 * `not_open_order` (taking the OrderGone branch below), **OKX returns
 * normally** a historical row with `status=canceled`. So "amend after
 * cancel" on OKX first hit equal prices and returned 422 `no_changes` — the
 * user was told "you changed nothing", while the truth was "this order no
 * longer exists", and the path that should close out as `order_gone` was
 * never reached. A final state returns an empty list, handing the
 * conclusion back to amendOrder to hit OrderGoneError.
 *
 * ## Both reference values count (audit 2026-09-03, measured)
 *
 * The exchange read-back and the value we sent are **not on the same
 * ruler**, for different reasons on each exchange:
 * - OKX's option contract table claims `tickSz=0.0001`, yet actually matches
 *   at **0.0005** and silently rounds (buys down, sells up; measured
 *   0.0064→0.006, 0.0067→0.0065);
 * - on Deribit our own adapter aligns by `tick_size_steps` before
 *   submitting, while the local row keeps the pre-alignment value.
 *
 * Since 2026-09-16 this only holds for **legacy rows**: new amends are
 * aligned on the api side first, and the aligned value is what's written
 * back (see the next section), so the local row and the exchange share a
 * ruler. Two references are still kept — for legacy rows, and for when the
 * user changes the price directly in the exchange app.
 *
 * Comparing only the exchange value, a same-price amend on these two
 * exchanges could **never** be judged no_changes (T5 would be as good as
 * unfixed); comparing only the local row, a real change would be misjudged
 * as "unchanged" when the user just changed the price in the app and sync
 * hasn't run. So both count: equality with either means unchanged — both are
 * legitimate statements of "this order's current price", one stored by the
 * exchange, one sent by us. Only one misjudgment window remains: the user
 * changed the price in the app, the local row is still stale, and this amend
 * happens to change it back to the local row's value — it self-heals once
 * the next `reconcileOrders` overwrites the local row with the exchange
 * value.
 *
 * ## Align to tick first, then compare numbers (2026-09-16)
 *
 * This check compares "would sending it really change anything", and the
 * exchange sees the **aligned** price. Comparing the user's raw typed value
 * goes wrong both ways: a change within half a tick (different raw values,
 * same cell after alignment) is judged "changed" and sent anyway, earning the
 * exchange's AMEND_NO_CHANGE; conversely, if the local row holds a
 * pre-alignment raw value, a real one-tick change could equal it and be
 * misjudged "unchanged". So the caller aligns by direction first (see
 * alignOptionPrice in amendOptionOrder), and the `newPrice` received here is
 * already the number about to be sent.
 *
 * Compare **numbers**, not strings: price strings often carry binary
 * glitches (`0.006500000000000001` and `0.0065` are the same price), and
 * comparing strings would invent a change. Per-field decisions are in
 * amendFieldChanges.
 */
async function amendRefValues(
  userId: string,
  accountId: string,
  exchange: OptionTradeExchange,
  client: PrivateTradingClient,
  ref: InstrumentRef,
  orderId: string,
): Promise<AmendRefValue[]> {
  const localRow = async () =>
    db.query.orders.findFirst({
      where: and(
        eq(orders.userId, userId),
        eq(orders.exchangeAccountId, accountId),
        eq(orders.exchange, exchange),
        eq(orders.marketType, 'option'),
        eq(orders.symbol, ref.symbol),
        eq(orders.exchangeOrderId, orderId),
      ),
      columns: { price: true, quantity: true, side: true },
    });
  /**
   * There can be two references (see the comment above): the live exchange
   * value and the local row's sent value
   */
  const refs: AmendRefValue[] = [];
  try {
    const live = await withTimeout(client.getOrder(ref, { orderId }), 8_000);
    // Order already final: don't conclude here; let amendOrder hit
    // OrderGoneError as usual and take the existing "find out the final state
    // in place + return order_gone" — that's the message the user should see
    if (!(OPEN_STATUSES as readonly string[]).includes(live.status)) {
      return [];
    }
    refs.push(live);
    const local = await localRow();
    if (local) refs.push(local);
  } catch (e) {
    // Order no longer in flight: same as above, leave it to amendOrder to close
    // out as order_gone
    if (e instanceof OrderGoneError) return [];
    // Other read failures leave only the local row as a reference; if there's
    // no local row either = no conclusion
    console.warn(
      `[order] amend no-op check falls back to local snapshot exOrdId=${orderId}: ${e instanceof Error ? e.message : e}`,
    );
    /**
     * This fallback read must not throw: the caller's catch reads anything
     * escaping its try as "the amend call failed, outcome unknown"
     * (amendAckUnknown), and a database error here happens **before** the
     * amend is sent — the user would be told to check an amend that never
     * left. No local row either = no conclusion, same as an empty read.
     */
    const local = await localRow().catch((err) => {
      console.warn(
        `[order] amend no-op check local row unavailable exOrdId=${orderId}: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    });
    if (local) refs.push(local);
  }
  return refs;
}

export type AmendOptionOrderResult = { ok: true } | Fail;

/**
 * Amend the price/quantity of a current option order (OKX / Deribit). The
 * target is identified the same way as cancel: the exchange-side ordId.
 * Amend has ack semantics — success once the exchange accepts. The local
 * orders table is updated with the new price/quantity (newQuantity and the
 * table's quantity are both in base units); fill progress is left to
 * option-activity's reconciliation fallback.
 */
export async function amendOptionOrder(
  userId: string,
  req: {
    exchange: ExchangeId;
    accountId?: string | undefined;
    symbol: string;
    orderId: string;
    newPrice?: string;
    newQuantity?: string;
  },
): Promise<AmendOptionOrderResult> {
  const exchange = req.exchange;
  if (!isOptionTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  const ref: InstrumentRef = {
    exchange,
    marketType: 'option',
    symbol: req.symbol,
  };

  /**
   * Audit R4-4: **qty-increasing amends must have closable qty re-verified
   * on the server**.
   *
   * In this product option sells come from only one source — closing
   * (novice/pro opens are always buy, see OptionOrderExec.side). OKX options
   * have no reliable reduceOnly, so "no overselling" rests entirely on
   * doClose's "live position − in-flight reservations → clamp" plus the
   * close lock. Amend used to bypass this **entire** defense: newQuantity was
   * submitted as received, with the cap computed only by the frontend.
   * Calling the API directly (or a frontend miscalculation) to change a 1 BTC
   * closing sell to 10 BTC is a 9 BTC naked short.
   *
   * So: increasing a sell goes through the same lock and definitions as
   * closing, recomputed; non-increases (price changes, reductions) are
   * unaffected — both only shrink exposure.
   */
  const guard = await guardAmendCloseQty(userId, account, credentials, {
    ...req,
    exchange,
  });
  if (guard) return guard;

  const client = getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
  /**
   * The price and quantity actually sent (price aligned to tick by
   * direction; unchanged fields nulled and not sent). The local write-back
   * uses these too: writing back the user's raw typed value would leave the
   * local row half a tick off the exchange for a long time, and that's one of
   * the two references of the no_changes check (see the amendRefValues
   * comment).
   */
  let sentPrice = req.newPrice;
  let sentQuantity = req.newQuantity;
  try {
    /**
     * Reference values (live exchange order + local row). An empty list has
     * two sources — the order is final / no longer in flight, or neither side
     * is readable — and both mean "no conclusion": send the whole amend, and
     * amendOrder hits OrderGoneError to close out as order_gone.
     */
    const refs = await amendRefValues(
      userId,
      account.id,
      exchange,
      client,
      ref,
      req.orderId,
    );
    /**
     * Align the new order price **by direction** to the tick applicable at
     * that price: buy floor, sell ceil (same as the order side's
     * userPricedLimit).
     *
     * Not aligning isn't "slightly less precise": the adapter defaults to
     * nearest rounding, and half a tick is enough to push a buy **above the
     * ask** — either filling right away at a worse price than expected, or
     * rejected outright by the exchange. Amends are exactly where the user
     * hand-edits while watching the price.
     *
     * Only the order itself knows its side (neither exchange's amend API
     * takes side), taken from the references: live exchange order first,
     * local row as fallback. **No side, or no tick, just means no
     * alignment** (fail-open) — send to the adapter as is for its original
     * nearest-rounding close-out; never block a legitimate amend over an
     * auxiliary table.
     */
    const side = amendSideOf(refs);
    if (req.newPrice !== undefined && side) {
      let tick = 0;
      try {
        tick = optionPriceTick(
          await optionInstrumentMeta(exchange, req.symbol, account.simulated),
          Number(req.newPrice),
        );
      } catch (e) {
        console.warn(
          `[order] amend instrument meta unavailable (skip tick align) exchange=${exchange} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
        );
      }
      sentPrice = alignOptionPrice(req.newPrice, tick, side);
    }
    /**
     * Audit T5: if nothing changed, don't send. Perp amends return 422
     * `no_changes` in this case (see perp-plan), while options used to send
     * anyway — the ack was still ok:true and the user thought it changed,
     * while the exchange either accepted as is or returned its own reject
     * reason (OKX AMEND_NO_CHANGE); neither matched perps. The check compares
     * numbers **after alignment**, see amendFieldChanges.
     */
    const changes = amendFieldChanges(
      { newPrice: sentPrice, newQuantity: req.newQuantity },
      refs,
    );
    if (changes.noop) return fail(422, 'no_changes');
    if (!changes.price) sentPrice = undefined;
    if (!changes.quantity) sentQuantity = undefined;
    await withTimeout(
      client.amendOrder({
        ref,
        orderId: req.orderId,
        ...(sentPrice !== undefined ? { newPrice: sentPrice } : {}),
        ...(sentQuantity !== undefined ? { newQuantity: sentQuantity } : {}),
        // The adapter aligns once more by this direction (what we send is
        // already on the grid, so it's an identity); if the tick is
        // unavailable on the api side, this is the only direction guarantee
        ...(side ? { priceRounding: side === 'buy' ? 'down' : 'up' } : {}),
      }),
      10_000,
    );
  } catch (err) {
    console.warn(
      `[order] amend failed user=${userId} exchange=${exchange} exOrdId=${req.orderId}: ${err instanceof Error ? `${err.name}: ${err.message}` : err}`,
    );
    // Already filled/cancelled/nonexistent: not a fault for the user; the
    // frontend just refreshes the list on that code. Same as cancel: the local
    // row is still open and a refresh won't change it, so find out the final
    // state and close it out in place
    if (err instanceof OrderGoneError) {
      await settleGoneOrder(
        userId,
        account.id,
        exchange,
        client,
        ref,
        req.orderId,
      );
      return fail(422, 'order_gone');
    }
    if (err instanceof InvalidOrderError) return fail(422, err.reason);
    // Insufficient permission must be separated from an invalid key: for the
    // former, rebinding a key with the same permissions does nothing
    if (err instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (err instanceof AuthError) return fail(422, authFailureCode(err));
    // The reads before the call swallow their own errors, so only the amend
    // call lands here: a timeout is "maybe amended", not a failure
    return { ...fail(502, upstreamMsg(err)), ...amendAckUnknown(err) };
  } finally {
    await client.close().catch(() => {});
  }

  if (sentPrice || sentQuantity) {
    // Raise the watermark before writing back: the in-flight reconciliation
    // round holds the pre-amend open-order list, and seeing "price changed"
    // would write the old price back (#512; same as perp-order's
    // amendPerpOrder)
    markMirrorPatched('orders', account.id);
    // A write-back failure doesn't swallow the amend result: the exchange side
    // amended successfully, and local state is caught by the next
    // reconciliation
    await db
      .update(orders)
      .set({
        ...(sentPrice ? { price: sentPrice } : {}),
        ...(sentQuantity ? { quantity: sentQuantity } : {}),
        updatedAt: new Date(),
      })
      // Audit L13: same as cancel, the write-back condition includes the
      // exchange/marketType dimensions
      .where(
        and(
          eq(orders.userId, userId),
          eq(orders.exchangeAccountId, account.id),
          eq(orders.exchange, exchange),
          eq(orders.marketType, 'option'),
          eq(orders.exchangeOrderId, req.orderId),
        ),
      )
      .catch((e) => {
        console.warn(
          `[order] amend local sync failed exOrdId=${req.orderId}: ${e instanceof Error ? e.message : e}`,
        );
      });
  }
  console.log(
    `[audit] option order amended user=${userId} exchange=${exchange} exOrdId=${req.orderId} symbol=${req.symbol} newPx=${sentPrice ?? '-'} newQty=${sentQuantity ?? '-'} reqPx=${req.newPrice ?? '-'} simulated=${account.simulated}`,
  );
  return { ok: true };
}

/**
 * Slippage buffer for market closes: after sweeping the book, leave one more
 * notch in the unfavorable direction. The IOC limit only decides "how deep
 * we're willing to eat" — fills still happen at each book level's own
 * price; the buffer doesn't make existing levels fill worse, it just covers
 * the common case of counter prices being taken/pulled between "fetch the
 * book → submit".
 */
const CLOSE_MARKET_SLIPPAGE = 0.1;

/**
 * Max levels eaten by a market close: the book is fetched at
 * OPTION_BOOK_DEPTH levels (for the panel), but pricing only eats down 5
 * levels — the IOC order price is "the worst we're willing to fill at", and
 * following a deeper book would loosen this price guard too. Whatever can't
 * be filled is cancelled immediately by the IOC; the user can close again.
 */
const SWEEP_DEPTH = 5;

/**
 * Order price for a market close: accumulate the opposite side level by
 * level up to the close quantity, take the level where "enough is eaten" and
 * add the buffer. When book depth (SWEEP_DEPTH levels) isn't enough to fill,
 * price at the worst level; the unfilled part is cancelled immediately by
 * the IOC. Level sizes share the unified model's definition (base units), so
 * they can be added to and compared with baseQty directly.
 */
function sweepPrice(
  levels: [string, string][],
  baseQty: number,
  side: 'buy' | 'sell',
): string {
  let acc = 0;
  let worst = Number(levels[0]?.[0]);
  for (const [px, size] of levels) {
    const p = Number(px);
    if (!(p > 0)) break;
    worst = p;
    acc += Number(size) || 0;
    if (acc >= baseQty) break;
  }
  const slipped =
    side === 'sell'
      ? worst * (1 - CLOSE_MARKET_SLIPPAGE)
      : worst * (1 + CLOSE_MARKET_SLIPPAGE);
  // The buffered price must still be positive (a tiny quote × 0.9 is still
  // > 0; a guard against floating-point surprises)
  // Audit L2: prices are formatted with PRICE_DP (12 digits) — counter
  // prices of deep OTM contracts are tiny to begin with, and after the
  // slippage buffer 8 digits would round them to 0 (which the underflow guard
  // rejects)
  return decStr(slipped > 0 ? slipped : worst, PRICE_DP);
}

/**
 * Audit T3: clamp the order price into the exchange's limit band.
 *
 * The 10% slippage buffer above is something **we** add, while the
 * exchange's limit band is a hard constraint: when the buffer pushes the
 * price outside the band, the whole close is rejected outright with 51006 /
 * 10005 (measured on OKX options: best bid 0.1665, buffered price 0.1498,
 * minimum sell price 0.178 — the order never went out and the position
 * stayed).
 *
 * Clamping **only makes the price more conservative** (sells up, buys down),
 * and the band edge is always on the counter-price side (the caller has
 * already confirmed the counter price is within the band), so after clamping
 * it still crosses and fills, at the book's own prices — the user loses
 * nothing. If the band is missing/unavailable return as is — lacking extra
 * information shouldn't escalate into refusing to close.
 */
export function clampToPriceBand(
  px: string,
  side: 'buy' | 'sell',
  band: PriceLimit | undefined,
): string {
  const p = Number(px);
  if (!(p > 0)) return px;
  const edge = Number(
    (side === 'sell' ? band?.minSell : band?.maxBuy) ?? Number.NaN,
  );
  if (!(edge > 0)) return px;
  if (side === 'sell') return p >= edge ? px : decStr(edge, PRICE_DP);
  return p <= edge ? px : decStr(edge, PRICE_DP);
}

/**
 * Audit T3: the counter price itself outside the band = **no valid,
 * fillable price** right now (when the minimum sell price is above the best
 * bid, no valid sell can be hit). Rather than sending an IOC doomed to zero
 * fills and leaving the user to guess what happened from "accepted, 0
 * filled", reject on the spot with a dedicated code and say so clearly.
 */
function bookTopOutsideBand(
  top: string,
  side: 'buy' | 'sell',
  band: PriceLimit | undefined,
): boolean {
  const t = Number(top);
  const edge = Number(
    (side === 'sell' ? band?.minSell : band?.maxBuy) ?? Number.NaN,
  );
  if (!(t > 0) || !(edge > 0)) return false;
  return side === 'sell' ? t < edge : t > edge;
}

/**
 * Limit band (capability-gated; empty band when unimplemented). Unavailable
 * **doesn't block closing**: this information only clamps the price into
 * validity, and without it behavior reverts to before this change. Cached
 * 3s — asked at most once per close, and rapid clicks won't overwhelm
 * upstream.
 */
async function execPriceBand(
  exchange: OptionTradeExchange,
  simulated: boolean,
  ref: InstrumentRef,
): Promise<PriceLimit | undefined> {
  const tag = marketEnvTag(exchange, simulated);
  try {
    return await cached(
      `opt:band:${exchange}${tag}:${ref.symbol}`,
      3_000,
      () => {
        const client = getPublicClient(exchange, { simulated });
        return client.getPriceLimit
          ? client.getPriceLimit(ref)
          : Promise.resolve({});
      },
    );
  } catch (e) {
    console.warn(
      `[order] price band unavailable ${exchange} ${ref.symbol}: ${e instanceof Error ? e.message : e}`,
    );
    return undefined;
  }
}

/**
 * Close a current option position (OKX / Deribit): order on the opposite
 * side of the position (close long = sell, close short = buy), reusing the
 * shared execution chain (persistence / broker attribution / final-state
 * write-back).
 * - symbol/positionSide/baseQty in the request are all client-side values
 *   and are never used as the basis for ordering: before ordering the live
 *   exchange position is verified (no matching position / wrong side → 422
 *   no_position), and quantity is clamped to "position − same-side in-flight
 *   reservations (local + external, see reservedCloseQty, audit R2)"
 *   (excess silently clamped to closable qty; fully reserved → 422
 *   no_closable_quantity). Position lookup failure is fail-closed (502):
 *   better unable to close than to send orders blindly — under OKX
 *   multi-currency/portfolio margin (with acctLv 3/4 tdMode is overridden to
 *   cross, and sells have no position check) and Deribit's cross-margin
 *   system, overselling becomes a naked short outright, breaking the product
 *   invariant "buyer's max loss = premium".
 * - Belt and braces: exchanges declaring support (orders.optionReduceOnly,
 *   currently Deribit) get reduceOnly on the order, a hard exchange-side
 *   guarantee of reduce-only; the parameter doesn't apply to OKX options
 *   (official docs list only MARGIN / net-mode FUTURES/SWAP), so the clamp
 *   above + the same-contract close serialization lock (withCloseLock) cover
 *   the race window of concurrent rapid clicks.
 * - Three pricing tiers: execution=market sweeps the book (IOC, see
 *   sweepPrice) | price custom limit | default counter price (close long
 *   bid1, close short ask1). Limit orders appear in current orders and can be
 *   cancelled/amended; the unfilled part of a market order is cancelled by
 *   the exchange immediately and doesn't stay in the order list.
 * - OKX options have no market parent order (ordType=market not accepted),
 *   so "market" = an IOC limit that sweeps the book.
 * - Both limit and market first cancel the user's own opposite in-flight
 *   orders on the same contract (cancelCloseConflicts, audit R5: previously
 *   market only — the limit default price is the counter price, and our own
 *   opposite order may be exactly that level, crossing on placement and
 *   triggering STP double-cancel just the same); the market path also does
 *   an IOC final-state read-back (confirmIocOutcome), filling the real
 *   filled qty/avg price into the ack (filledQuantity/avgFillPrice/
 *   canceledConflicts) — accepted ≠ closed.
 * - tdMode must match the position: the caller's explicit value first, then
 *   the live position row's marginMode, defaulting to close long cash (the
 *   buyer position in spot and futures modes), close short isolated (the
 *   short-opening default).
 */
export async function closeOptionPosition(
  userId: string,
  req: CloseOptionRequest,
  opts?: { idempotencyKey?: string },
): Promise<PlaceOptionOrderResult> {
  const exchange = req.exchange;
  if (!isOptionTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  // Audit L2: the floor isn't just "> 0" — tiny quantities underflow to 0
  // during decimal formatting
  if (!(Number(req.baseQty) >= MIN_BASE_QTY)) {
    return fail(422, 'invalid_quantity');
  }
  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;
  // Same-contract close serialization (cross-process): closes the race of
  // "two requests read the same position and each sells it all". Parties
  // include more than this process's concurrent clicks — engine conditional
  // orders (stop-loss / timed close) take the same lock (same key) when
  // triggering, and multiple api instances rely on it too. OKX options'
  // capability `optionReduceOnly` is false, with no exchange-side guarantee,
  // so the clamp + this lock are the only defense.
  // Audit R4: closes also compute an idempotency digest (only with an
  // idempotency key), persisted to orders.request_digest — same key with a
  // different payload (different contract/quantity/limit to market...) is an
  // explicit 409, rather than silently returning the old order's ack
  const requestDigest = opts?.idempotencyKey
    ? createHash('sha256').update(closeOrderDigestInput(req)).digest('hex')
    : undefined;
  // —— Idempotent replay first (see replayIfAlreadyPlaced), **before taking
  // the lock and any exchange write** ——
  // The close path has two points that necessarily go wrong without it:
  // (1) after a successful full close the position is zero, and a retry
  //     reaching doClose gets 422 `no_position` — **the wrong answer**: the
  //     first did fill, and the caller wants its ack (same as the same-named
  //     branch in perp's replayPerpClose).
  // (2) `cancelCloseConflicts` really cancels the user's opposite orders
  //     without recovery; a same-key retry running it again would cancel
  //     orders placed between the two requests once more.
  // With it first, a retry with the same key returns the first ack before
  // touching the lock or the exchange.
  const replayed = await replayIfAlreadyPlaced(
    userId,
    opts?.idempotencyKey,
    requestDigest,
  );
  if (replayed) return replayed;
  const locked = await withLock(
    closeLockKey(account.id, req.symbol),
    CLOSE_LOCK_TTL_MS,
    () =>
      doClose(userId, exchange, req, account, credentials, {
        ...(opts?.idempotencyKey
          ? { idempotencyKey: opts.idempotencyKey }
          : {}),
        ...(requestDigest ? { requestDigest } : {}),
      }),
  );
  if (locked.acquired) {
    // The position changed on the exchange: reconciliation rounds with
    // readings older than now must not rebuild from the old snapshot (#512;
    // same as perp-order's closePerpPosition)
    if (locked.value.ok) markMirrorPatched('positions', account.id);
    return locked.value;
  }
  // User requests fail fast rather than queue: waiting in a queue would most
  // likely end in no_closable_quantity anyway (the previous order already
  // took the closable qty), so tell the user "the previous one is still
  // processing" right away. engine soft-retries when it can't get the lock;
  // the different semantics on the two sides are deliberate
  return fail(422, 'close_in_progress');
}

interface CloseOptionRequest {
  exchange: ExchangeId;
  /**
   * The selected account (#829); when absent the exchange must have exactly
   * one account in use
   */
  accountId?: string | undefined;
  symbol: string;
  /**
   * Position side (not order side); the server orders on the opposite side
   */
  positionSide: 'long' | 'short';
  /**
   * Desired close quantity (base units); the server clamps by live position
   * and in-flight reservations; less than the position means a partial close
   */
  baseQty: string;
  /**
   * Contracts: since audit L24 **no longer trusted by the server** — the
   * filled contract count in the ack is always computed from the live
   * position row (baseQty × position contracts ÷ position base qty). The
   * field is kept only for compatibility with existing clients.
   */
  contracts?: string;
  marginMode?: 'cross' | 'isolated';
  /**
   * Custom close price (same basis as exchange quotes); ignored for market
   */
  price?: string;
  execution?: 'limit' | 'market';
}

/**
 * TTL of the same-contract close lock. **Same value as engine's
 * CLOSE_LOCK_TTL_MS** (conditional-orders/executor.ts, which has the full
 * worst-case path budget) — the key is a cross-process contract and both
 * sides contend for the same lock, so the value must follow **the longest
 * critical section among all holders**, not each side's own path estimate.
 */
const CLOSE_LOCK_TTL_MS = 150_000;

/**
 * Max conflicting same-contract orders cancelled before one close (same
 * meaning and value as the same-named constant in engine executor /
 * perp-order). The cap is a precondition for **a bounded critical section
 * under the lock**: each cancel has a 10s timeout, and without a bound the
 * duration grows linearly with the number of conflicting orders (dozens of
 * same-contract limits are normal), so no CLOSE_LOCK_TTL_MS could cover it —
 * the lock expiring mid-placement = letting a second closer through.
 *
 * Truncation isn't silent degradation: if not all are cancelled
 * complete=false, the ack truthfully carries the cancelled list, and the log
 * gets a warn. Applies only to **the close path holding the lock**; the
 * opening STP path doesn't hold the lock and its targets are already
 * converged by simulation, so it isn't truncated.
 */
const CONFLICT_CANCEL_MAX = 5;

/**
 * Qty already reserved by same-side in-flight close orders (base units):
 * closable qty = live position − this reservation.
 *
 * Audit R2: the reservation **counts both the local orders table and the
 * exchange's in-flight list** (it used to count only local, with a comment
 * excusing external orders because "the panel only shows Hoko orders" —
 * that's a **display** definition and can't be used at a funds boundary):
 * a same-side sell the user placed in the exchange app fills just the same,
 * and OKX options have no reduceOnly (capability
 * `optionReduceOnly=false`); missing it lets "Hoko full close + external
 * sell" fill together, opening a naked short under multi-currency/portfolio
 * margin accounts. Conflict cancellation (cancelCloseConflicts) and this
 * function now both follow the exchange in-flight list, so the two
 * definitions agree. When the exchange list is unavailable fall back to the
 * local definition (fail-open; the caller's comment explains the trade-off).
 * The two sides are deduped by exchangeOrderId / clientOrderId so one order
 * isn't deducted twice.
 */
async function reservedCloseQty(
  accountId: string,
  symbol: string,
  side: 'buy' | 'sell',
  exchangeOpen: Order[] | undefined,
): Promise<number> {
  const rows = await db.query.orders.findMany({
    where: and(
      eq(orders.exchangeAccountId, accountId),
      eq(orders.marketType, 'option'),
      eq(orders.symbol, symbol),
      eq(orders.side, side),
      inArray(orders.status, [...OPEN_STATUSES]),
    ),
    columns: {
      quantity: true,
      filledQuantity: true,
      exchangeOrderId: true,
      clientOrderId: true,
    },
  });
  const local = rows.reduce(
    (acc, r) =>
      acc + Math.max(0, Number(r.quantity) - Number(r.filledQuantity)),
    0,
  );
  if (!exchangeOpen) return local;
  return (
    local +
    foreignReservedQty(exchangeOpen, symbol, side, {
      exchangeOrderIds: new Set(
        rows
          .map((r) => r.exchangeOrderId)
          .filter((id): id is string => Boolean(id)),
      ),
      clientOrderIds: new Set(rows.map((r) => r.clientOrderId)),
    })
  );
}

/**
 * Total remaining qty (base units) of same-contract, same-side resting orders
 * in the exchange's in-flight list **with no matching local row**. Dedupe
 * recognizes two dimensions (same reasoning as the STP protective-order
 * check): during the window "persisted, but no exchange order id yet" a
 * local row only matches by clientOrderId. Pure function, exported for unit
 * tests.
 */
export function foreignReservedQty(
  exchangeOpen: readonly Order[],
  symbol: string,
  side: 'buy' | 'sell',
  known: {
    exchangeOrderIds: ReadonlySet<string>;
    clientOrderIds: ReadonlySet<string>;
  },
): number {
  let sum = 0;
  for (const o of exchangeOpen) {
    if (o.ref.symbol !== symbol || o.side !== side) continue;
    if (
      known.exchangeOrderIds.has(o.orderId) ||
      (o.clientOrderId && known.clientOrderIds.has(o.clientOrderId))
    ) {
      continue;
    }
    sum += Math.max(0, Number(o.quantity) - Number(o.filledQuantity));
  }
  return sum;
}

async function doClose(
  userId: string,
  exchange: OptionTradeExchange,
  req: CloseOptionRequest,
  account: typeof exchangeAccounts.$inferSelect,
  credentials: ExchangeCredentials,
  opts?: { idempotencyKey?: string; requestDigest?: string },
): Promise<PlaceOptionOrderResult> {
  const ref: InstrumentRef = {
    exchange,
    marketType: 'option',
    symbol: req.symbol,
  };
  const closeSide = req.positionSide === 'long' ? 'sell' : 'buy';
  const market = req.execution === 'market';

  // Live position lookup, conflict cancellation (market path) and final-state
  // read-back share one private client
  const client = getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
  try {
    let livePositions: Position[];
    try {
      livePositions = await withTimeout(client.getPositions('option'), 8_000);
    } catch (e) {
      // fail-closed: if the position can't be verified, don't order (blind
      // orders can open a naked short under multi-currency/cross margin)
      return fail(502, upstreamMsg(e));
    }
    const pos = livePositions.find(
      (p) => p.ref.symbol === req.symbol && p.side === req.positionSide,
    );
    if (!pos || !(Number(pos.quantity) > 0)) return fail(422, 'no_position');

    /**
     * Audit R2: both the limit and market paths first scan the exchange's
     * in-flight list — closable qty must count external same-side orders as
     * reserved (see reservedCloseQty), and the market path's conflict
     * cancellation reuses the same snapshot (no second fetch).
     *
     * Audit R4-2: the scan-failure trade-off **branches on the exchange's
     * reduceOnly capability**, no longer always fail-open. The original
     * reasoning, "the exit path must not be blocked by preprocessing", still
     * holds for half of it, but on OKX it bought a real naked-short window:
     * - `optionReduceOnly = true` (Deribit): the exchange itself guarantees
     *   this sell only reduces; missing external orders in the reservation at
     *   most gets this order rejected/partially filled by the exchange, and
     *   can't open an opposite position → stay fail-open, exit path fully
     *   open.
     * - `optionReduceOnly = false` (OKX): no exchange-side guarantee at all;
     *   "position − reservation" is the only defense, and the reservation is
     *   computed exactly from this in-flight list. Sending blindly then misses
     *   "the sell the user has resting in the exchange app" entirely, and both
     *   filling is a naked short — losses on a naked option short are
     *   unbounded; it's not "no worse", it's the worst outcome on this path.
     *   So retry once (usually a transient blip), and if it still fails,
     *   fail closed.
     * The frontend shows "retry later" on `position_check_unavailable`; this
     * path doesn't silently degrade.
     */
    let exchangeOpen: Order[] | undefined;
    try {
      exchangeOpen = await withTimeout(client.getOpenOrders('option'), 8_000);
    } catch (e) {
      console.warn(
        `[order] close open-order scan failed user=${userId} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
      );
      if (!getAdapter(exchange).capabilities.orders.optionReduceOnly) {
        try {
          exchangeOpen = await withTimeout(
            client.getOpenOrders('option'),
            8_000,
          );
        } catch (retry) {
          console.warn(
            `[order] close open-order scan retry failed (fail-closed) user=${userId} symbol=${req.symbol}: ${retry instanceof Error ? retry.message : retry}`,
          );
          return fail(502, 'position_check_unavailable');
        }
      }
    }

    const reserved = await reservedCloseQty(
      account.id,
      req.symbol,
      closeSide,
      exchangeOpen,
    );
    const closable = Number(pos.quantity) - reserved;
    // Audit L2: the floor is MIN_BASE_QTY rather than 0, keeping float residue
    // of "position − reservation" (~1e-16) out; otherwise later formatting
    // trips the underflow guard
    if (!(closable >= MIN_BASE_QTY)) return fail(422, 'no_closable_quantity');
    let baseQty = Math.min(Number(req.baseQty), closable);
    const clamped = baseQty < Number(req.baseQty);
    if (clamped) {
      console.log(
        `[audit] close qty clamped user=${userId} symbol=${req.symbol} requested=${req.baseQty} clamped=${decStr(baseQty)} position=${pos.quantity} reserved=${decStr(reserved)}`,
      );
    }

    /**
     * Quantity grid alignment **must come before self-trade clearing**
     * (re-review 2026-09-02, the same gap as perp-side audit M3). Option
     * closes used to fetch no contract metadata, leaving grid violations for
     * the adapter to throw before submission (`QTY_NOT_REPRESENTABLE` /
     * `MIN_SIZE_NOT_MET`) — but that happened **after** cancelCloseConflicts
     * below **cancelled the user's opposite orders**: when validation failed
     * the close wasn't sent, yet some resting orders were gone (up to
     * CONFLICT_CANCEL_MAX, not restored). Destructive side effects from
     * invalid parameters are avoidable before ordering.
     * "Reject" also becomes "floor": rounding close qty only closes less,
     * never past the position.
     * If metadata is unavailable, skip (keeping pre-change behavior, with the
     * adapter as fallback) — closing is an exit path, and one market-data
     * read blip shouldn't shut it out.
     */
    const closeMeta = await optionInstrumentMeta(
      exchange,
      req.symbol,
      account.simulated,
    ).catch((e) => {
      console.warn(
        `[order] close instrument meta unavailable (skip grid) user=${userId} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
      );
      return undefined;
    });
    if (closeMeta) {
      const aligned = alignCloseBaseQty(baseQty, closeMeta);
      if (!aligned.ok) return fail(422, aligned.code);
      if (aligned.qty < baseQty) {
        console.log(
          `[audit] close qty floored to lot step user=${userId} symbol=${req.symbol} from=${decStr(baseQty)} to=${decStr(aligned.qty)} step=${closeMeta.lotSize}`,
        );
      }
      baseQty = aligned.qty;
    }
    // Audit L24: ack contract count is always computed server-side (live
    // position row's contracts ÷ base qty × actual close qty), no longer
    // trusting req.contracts — client values have no validation, and passing
    // them through on the unclamped path would let the ack's filled contract
    // count be forged (the clamped path already corrects it)
    const contracts =
      pos.contracts && Number(pos.quantity) > 0
        ? decStr((baseQty * Number(pos.contracts)) / Number(pos.quantity))
        : undefined;

    // First cancel the user's own opposite in-flight orders on the same
    // contract, then price (audit R5: the limit path clears too, previously
    // market only): opposite resting orders are in the opening direction,
    // already conflicting with the intent to "close the position"; a market
    // IOC hitting one triggers the exchange's self-trade prevention (measured
    // on OKX: STP cancelled the old order and the IOC voided without a single
    // fill), and the limit default price is the counter price
    // (close_book_top) — our own opposite order may be exactly that level,
    // crossing on placement and triggering STP double-cancel just the same:
    // the close silently fills 0, the resting order is gone too, and neither
    // side has an ack. The per-order cancel list / audit log mechanism stays;
    // the ack carries canceledConflicts.
    // The in-flight list reuses the snapshot above (only passed if fetched: if
    // the prefetch failed, let it try once more itself)
    const conflicts: ConflictCancelOutcome = await cancelCloseConflicts(
      userId,
      account.id,
      client,
      ref,
      closeSide === 'sell' ? 'buy' : 'sell',
      {
        ...(exchangeOpen ? { openOrders: exchangeOpen } : {}),
        // Holding the close lock: the cancel loop must be bounded, see
        // CONFLICT_CANCEL_MAX
        max: CONFLICT_CANCEL_MAX,
      },
    );

    // Audit L15: every failure exit after cancelCloseConflicts must include
    // "how many resting orders were already cancelled for you" — they were
    // really cancelled (no recovery) and the close didn't happen; not telling
    // the user means they silently lost resting orders. Everything goes
    // through this wrapper so no exit is missed
    const withCanceled = (f: Fail): Fail =>
      conflicts.canceled ? { ...f, canceledConflicts: conflicts.canceled } : f;

    let px: string;
    /**
     * Price was clamped against the limit band edge → rounding must point
     * into the band (see the comment at the clamp below)
     */
    let bandClamped = false;
    if (!market && req.price !== undefined) {
      // A custom limit doesn't look at the book: saves an upstream request,
      // and a momentarily empty book can't block the user's price
      if (!(Number(req.price) > 0)) {
        return withCanceled(fail(422, 'custom_price_required'));
      }
      px = req.price;
    } else {
      let book: Awaited<ReturnType<typeof execBook>>;
      try {
        // Same cache key as pro orders (executable book: Deribit demo uses the
        // test environment)
        book = await execBook(exchange, account.simulated, ref);
      } catch (e) {
        return withCanceled(fail(502, upstreamMsg(e)));
      }
      // Our just-cancelled orders may still be in the ≤1.5s book cache:
      // subtract their remainders from the levels, or the sweep would count
      // our own unreachable levels as depth and price too shallow
      const levels = subtractRemnants(
        closeSide === 'sell' ? book.bids : book.asks,
        conflicts.remnants,
      );
      const top = levels[0]?.[0];
      if (!top || !(Number(top) > 0)) {
        return withCanceled(fail(422, 'no_liquidity'));
      }
      // Audit T3: the limit band is a hard constraint, and our own slippage
      // buffer is the likeliest to push the price outside it
      const band = await execPriceBand(exchange, account.simulated, ref);
      /**
       * With the counter price outside the band, **only the market path has
       * no way out** (audit T3 re-review, 2026-09-03).
       *
       * This rejection used to sit in the branch shared by market and
       * "default counter-price limit", blocking both. But their situations
       * differ: market is IOC, and even clamped to the band edge it can't
       * reach (the counter price is out of reach), so sending it only spins
       * as `ioc_partial:0`, and truthfully returning `price_band_blocked` is
       * right; whereas a limit rests GTC — an order resting at the band edge
       * **is the only valid exit in an out-of-band market**, filling once the
       * band widens or the counter price returns. Rejecting it too would tell
       * the user "no valid price" exactly when they most need to exit, when
       * there actually is one.
       */
      if (market && bookTopOutsideBand(top, closeSide, band)) {
        console.log(
          `[audit] close blocked by price band user=${userId} symbol=${ref.symbol} side=${closeSide} top=${top} band=${band?.minSell ?? '-'}/${band?.maxBuy ?? '-'}`,
        );
        return withCanceled(fail(422, 'price_band_blocked'));
      }
      const raw = market
        ? sweepPrice(levels.slice(0, SWEEP_DEPTH), baseQty, closeSide)
        : top;
      px = clampToPriceBand(raw, closeSide, band);
      /**
       * The clamp actually changed the price = this order sits right on the
       * band edge (audit T3 re-review). Handing it to the adapter for
       * **nearest** rounding by tickSize could push it back outside by half a
       * tick, earning a needless 51006. Use the conservative direction
       * instead (sell ceil / buy floor) — for an order on the edge that's
       * exactly "into the band". Switched only when the clamp took effect:
       * normal orders not on the edge keep nearest rounding, since those
       * paths intend "able to fill".
       */
      bandClamped = px !== raw;
    }

    const placed = await executeOptionOrder(userId, {
      account,
      credentials,
      ref,
      side: closeSide,
      price: px,
      // When the ack contract count is absent fall back to the base quantity
      // (display/log only; submission conversion always uses baseQty)
      quantity: contracts ?? decStr(baseQty),
      baseQty: decStr(baseQty),
      // tdMode is OKX-only semantics (bound to account mode); Deribit's cross
      // system has no such parameter. The live position row's marginMode is
      // the server-side value; an explicit value from the caller can still
      // override it
      ...(exchange === 'okx'
        ? {
            marginMode:
              req.marginMode ??
              pos.marginMode ??
              (closeSide === 'sell' ? 'cash' : 'isolated'),
          }
        : {}),
      // Exchange-side reduce-only (capability-gated, effective on Deribit):
      // even if the clamp and serialization lock are pierced by a race, the
      // exchange won't let a close order open the opposite side
      reduceOnly: true,
      timeInForce: market ? 'ioc' : 'gtc',
      priceOption: market
        ? 'close_market_ioc'
        : req.price !== undefined
          ? 'close_custom'
          : 'close_book_top',
      // Audit R4-11: a user-set close price is also aligned conservatively
      // (sell to close long ceil, buy to close short floor). Market IOC and
      // the default counter price are platform-picked and keep nearest
      // rounding — those paths intend "able to fill", and pushing
      // conservatively would deliberately rest without filling
      ...((!market && req.price !== undefined) || bandClamped
        ? { userPricedLimit: true }
        : {}),
      // Audit M1
      idempotencyKey: opts?.idempotencyKey,
      // Audit R4
      ...(opts?.requestDigest ? { requestDigest: opts.requestDigest } : {}),
    });
    // Audit L15: when the order itself fails, also report how many conflicting
    // orders were cancelled
    if (!placed.ok) return withCanceled(placed);
    if (!market) {
      // Audit R5: the limit path's success ack also includes the cancelled
      // conflict count (the resting orders really are gone)
      return conflicts.canceled
        ? {
            ok: true,
            result: {
              ...placed.result,
              canceledConflicts: conflicts.canceled,
            },
          }
        : placed;
    }

    // —— IOC final-state read-back: "accepted" ≠ "closed" (0 fills also
    // returns 200). IOC matching finishes instantly, so looking up the order
    // right after acceptance gives the real filled qty, letting the frontend
    // truthfully say full/partial/unfilled
    const final = await confirmIocOutcome(
      client,
      ref,
      placed.result.exchangeOrderId,
    );
    const withConflicts = conflicts.canceled
      ? { canceledConflicts: conflicts.canceled }
      : {};
    if (!final) {
      // A failed read-back isn't an order failure: the order was accepted; the
      // fill result converges via option-activity reconciliation
      return { ok: true, result: { ...placed.result, ...withConflicts } };
    }

    // Write the final state back to the local row right away: the panel's
    // next read (10s polling) sees the real state without waiting for
    // reconciliation. Also send the fill notification (#428): reconciliation
    // only scans in-flight rows, so this close fill is only seen here.
    // "Before" is the row read before the DB write — when Deribit's ack
    // carries fills, executeOptionOrder already wrote and notified once, so
    // the same qty isn't sent again
    await settleOrdersWithFillNotify(
      eq(orders.id, placed.result.orderId),
      {
        status: final.status,
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice ?? null,
        updatedAt: new Date(),
      },
      {
        filledQuantity: final.filledQuantity,
        avgFillPrice: final.avgFillPrice,
        status: final.status,
        filledAt: final.updatedTs,
      },
    ).catch((e) => {
      console.warn(
        `[order] market close local sync failed order=${placed.result.orderId}: ${e instanceof Error ? e.message : e}`,
      );
    });

    /**
     * Fully closed (the request was the whole position, and the IOC read-back
     * filled it all) → cancel the platform legs still managed on this
     * contract (review item 16; reasoning in cancelLegsAfterPositionClosed).
     * The check compares the **read-back** filled qty against position qty,
     * not the ack; partial closes leave legs alone — engine clamps by the
     * live position at trigger time. Leg cancellation failure doesn't affect
     * the close ack (the position is already closed); only an alert is
     * logged.
     */
    if (
      final.status === 'filled' &&
      Number(final.filledQuantity) + 1e-9 >= Number(pos.quantity)
    ) {
      await cancelLegsAfterPositionClosed({
        exchangeAccountId: account.id,
        marketType: 'option',
        symbol: req.symbol,
      }).catch((e) => {
        console.error(
          `[ALERT][order] cancel legs after full close failed account=${account.id} symbol=${req.symbol}: ${e instanceof Error ? e.message : e}`,
        );
      });
    }

    // Convert filled qty to the ack's definition: filledQuantity (base) → same
    // unit as quantity (contracts)
    const lots = Number(placed.result.quantity);
    const base = Number(placed.result.baseQty);
    const filledLots =
      base > 0 && lots > 0
        ? (Number(final.filledQuantity) * lots) / base
        : Number(final.filledQuantity);
    console.log(
      `[audit] market close outcome user=${userId} order=${placed.result.orderId} status=${final.status} filled=${final.filledQuantity}/${placed.result.baseQty} avg=${final.avgFillPrice ?? '-'} conflictsCanceled=${conflicts.canceled}`,
    );
    return {
      ok: true,
      result: {
        ...placed.result,
        status: final.status,
        filledQuantity: decStr(filledLots),
        ...(final.avgFillPrice ? { avgFillPrice: final.avgFillPrice } : {}),
        ...withConflicts,
      },
    };
  } finally {
    await client.close().catch(() => {});
  }
}

type PrivateOptionClient = ReturnType<
  ReturnType<typeof getAdapter>['createPrivateClient']
>;

interface ConflictCancelOutcome {
  /**
   * Whether clearing is **complete**: false if fetching the in-flight list
   * failed, or some order that should be cancelled couldn't be (not
   * OrderGone).
   *
   * The close path ignores it as fail-open (the exit path must not be
   * blocked by preprocessing); **opening STP must honor it** — the user
   * explicitly chose "cancel first, then order", and ordering anyway when not
   * fully cleared lets the exchange's self-trade prevention cancel both the
   * new order and the user's existing sell, while the ack shows success.
   */
  complete: boolean;
  /** Number of conflicting orders successfully cancelled (ack definition) */
  canceled: number;
  /**
   * Remaining level qty cancelled (price + unfilled base qty), for
   * subtracting from the book
   */
  remnants: { price: string; base: number }[];
  /**
   * Per-order list: for an operation like "tearing down user protection", a
   * count alone is too thin — on a complaint you can't tell what was
   * cancelled
   */
  orders: ConflictOrderRef[];
  /**
   * engine-placed protective child orders deliberately skipped, not
   * cancelled
   */
  skippedProtective: ConflictOrderRef[];
}

interface ConflictCancelOpts {
  /**
   * Price cap: only cancel opposite-side orders with `price ≤ maxPrice`.
   *
   * **The opening path must pass it** (= this order's buy price): the
   * confirmation dialog tells the user "only sells that would cross are
   * cancelled"; without the filter the server cancels more than promised,
   * and the user's far-priced TP sells get caught up. The close path
   * (existing caller) doesn't pass it, keeping "cancel all" semantics.
   */
  maxPrice?: number;
  /**
   * The order is an engine-placed protective child order (TP/SL order) →
   * **skip, don't cancel**: cancelling it shovels away protection that has
   * already triggered and taken effect, while the current implementation
   * only sets the orders row canceled, and the conditional leg (most likely
   * done) is neither restored nor traced.
   *
   * The check recognizes both the exchange order id and clientOrderId
   * (before the local exchange_order_id write-back only the latter
   * matches).
   */
  isProtective?: (order: Order) => boolean;
  /**
   * In-flight list the caller already fetched (audit R2: the close path
   * scanned once to compute closable qty); reused when passed, no second
   * fetch. **Only pass a fresh snapshot** — a stale list would miss newly
   * placed conflicting orders.
   */
  openOrders?: Order[];
  /**
   * Max cancels this time (beyond it, truncate and set complete=false).
   *
   * **Callers holding the close lock must pass it** (see
   * CONFLICT_CANCEL_MAX): each cancel has a 10s timeout, and without a bound
   * the critical section grows linearly with conflicting orders, so no
   * CLOSE_LOCK_TTL_MS could cover it — the lock expiring mid-placement means
   * letting a second closer through. The opening STP path doesn't hold the
   * lock and its targets are already converged by maxPrice simulation, so
   * omitting it means no truncation.
   */
  max?: number;
}

/**
 * Cancel the user's own opposite in-flight orders on the same contract
 * (following the exchange's in-flight list, including orders placed
 * elsewhere — STP doesn't care where an order came from). Fail-open
 * throughout: lookup/cancel failures don't block the caller, at worst
 * returning to the status quo (STP fires, reconciliation converges), but
 * preprocessing must never block the user from closing.
 *
 * The two callers have different semantics, distinguished by opts (see
 * ConflictCancelOpts):
 * - **close** (existing): no opts = cancel all opposite in-flight orders on
 *   the same contract;
 * - **opening STP**: pass maxPrice (cancel only crossing ones) +
 *   protectiveExchangeOrderIds (skip protective orders).
 */
async function cancelCloseConflicts(
  userId: string,
  /**
   * The in-flight list comes from this account's client, and local row
   * write-backs only apply to this account (#829)
   */
  accountId: string,
  client: PrivateOptionClient,
  ref: InstrumentRef,
  conflictSide: 'buy' | 'sell',
  opts?: ConflictCancelOpts,
): Promise<ConflictCancelOutcome> {
  let open: Order[];
  if (opts?.openOrders) {
    // Reuse the snapshot the caller just fetched (see ConflictCancelOpts)
    open = opts.openOrders;
  } else {
    try {
      open = await withTimeout(client.getOpenOrders('option'), 8_000);
    } catch (e) {
      console.warn(
        `[order] close conflict scan failed user=${userId} symbol=${ref.symbol}: ${e instanceof Error ? e.message : e}`,
      );
      // Couldn't even read the in-flight list = nothing looked up, let alone
      // cancelled: clearing is **incomplete**
      return {
        complete: false,
        canceled: 0,
        remnants: [],
        orders: [],
        skippedProtective: [],
      };
    }
  }
  const outcome: ConflictCancelOutcome = {
    complete: true,
    canceled: 0,
    remnants: [],
    orders: [],
    skippedProtective: [],
  };
  const candidates: Order[] = [];
  for (const o of open) {
    if (o.ref.symbol !== ref.symbol || o.side !== conflictSide) continue;
    // Price filter: the opening path only cancels orders crossing this one
    // (matching the dialog's promise word for word)
    if (
      opts?.maxPrice !== undefined &&
      !(o.price !== undefined && Number(o.price) <= opts.maxPrice)
    ) {
      continue;
    }
    if (opts?.isProtective?.(o)) {
      // Skipped protective orders aren't cancelled = take no cancel time and
      // don't count toward max
      outcome.skippedProtective.push(conflictRef(o, true));
      continue;
    }
    candidates.push(o);
  }
  // Cancel priority (only matters when truncating; otherwise it only affects
  // ack order): a close IOC sweeps from the best level down, so the first to
  // be hit is our own best-priced order — buys highest price first, sells
  // lowest first. Truncating in the exchange's returned order would pick a
  // random few, and the one left might be exactly the one certain to be hit.
  const ranked = candidates
    .map((o, i) => {
      const px = Number(o.price);
      // Orders without a price (in theory not in the normal in-flight list) go
      // last; equal prices keep their relative order
      const r = !(px > 0)
        ? Number.POSITIVE_INFINITY
        : conflictSide === 'buy'
          ? -px
          : px;
      return { o, i, r };
    })
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.o);
  const limit = opts?.max ?? ranked.length;
  if (ranked.length > limit) {
    // Truncation means clearing is incomplete: remaining orders are still on
    // the book, and the IOC may still be voided by STP. The opening STP path
    // returns 409 directly on complete; the close path's ack has no "clearing
    // incomplete" field yet (an existing gap, also lost on cancel failure),
    // but the IOC final-state read-back returns filledQuantity=0 truthfully to
    // the frontend.
    outcome.complete = false;
    console.warn(
      `[order] close conflicts truncated user=${userId} symbol=${ref.symbol} total=${ranked.length} cancelling=${limit}（临界区必须有界，余量下一次接着清）`,
    );
  }
  for (const o of ranked.slice(0, limit)) {
    try {
      await withTimeout(
        client.cancelOrder(ref, { orderId: o.orderId }),
        10_000,
      );
    } catch (err) {
      // OrderGone = just filled/already cancelled, the conflict is gone on its
      // own; other failures mark clearing incomplete
      if (!(err instanceof OrderGoneError)) {
        outcome.complete = false;
        console.warn(
          `[order] close conflict cancel failed user=${userId} exOrdId=${o.orderId}: ${err instanceof Error ? err.message : err}`,
        );
      }
      continue;
    }
    outcome.canceled += 1;
    const remnant = Math.max(0, Number(o.quantity) - Number(o.filledQuantity));
    if (o.price && remnant > 0) {
      outcome.remnants.push({ price: o.price, base: remnant });
    }
    outcome.orders.push(conflictRef(o, false));
    // Sync the cancelled state to the local row (orders placed elsewhere have
    // no local row; updating 0 rows is normal)
    // Audit L13: same as cancel, the write-back condition includes the
    // exchange/marketType dimensions.
    // Filled qty is written together from the scanned copy, with an in-flight
    // CAS, for the same reason as the perp side's cancelPerpCloseConflicts
    // (#428: writing only status would permanently lose the part filled before
    // the cancel, and the notification with it)
    await settleOrdersWithFillNotify(
      and(
        eq(orders.userId, userId),
        eq(orders.exchangeAccountId, accountId),
        eq(orders.exchange, ref.exchange),
        eq(orders.marketType, 'option'),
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
      `[audit] close conflict canceled user=${userId} exOrdId=${o.orderId} symbol=${ref.symbol} side=${o.side} remnant=${remnant}`,
    );
  }
  return outcome;
}

/** In-flight order → per-order entry in the ack */
function conflictRef(o: Order, protective: boolean): ConflictOrderRef {
  const remnant = Math.max(0, Number(o.quantity) - Number(o.filledQuantity));
  return {
    exchangeOrderId: o.orderId,
    ...(o.price ? { price: o.price } : {}),
    ...(remnant > 0 ? { remnant: decStr(remnant) } : {}),
    ...(protective ? { protective: true } : {}),
  };
}

/**
 * Price equality check (quotes are decimal strings; plain === gets tripped by
 * last-digit representation differences)
 */
function samePrice(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b), 1) * 1e-9;
}

/**
 * Max rounds of STP clearing. After cancelling own sells ≤ best ask, **the
 * next level surfacing may well be our own order again** (it was above the
 * best ask, so the previous round didn't cancel it), so one round of
 * "cancel → refetch" may not converge.
 */
const STP_MAX_ROUNDS = 3;

export interface OwnSell {
  order: Order;
  /**
   * true = engine-placed protective child order (a triggered TP/SL order),
   * deliberately skipped, not cancelled
   */
  protective: boolean;
}

export type StpSimulation =
  | { kind: 'converged'; ask: string; toCancel: OwnSell[]; rounds: number }
  | { kind: 'no_liquidity' }
  /**
   * The top level is a deliberately skipped protective order: can't be
   * cancelled, and we can't order at our own price either
   */
  | { kind: 'blocked_protective'; blocking: OwnSell[] }
  | { kind: 'unconverged' };

/**
 * **Read-only** convergence simulation: level by level on the current book,
 * simulate "where the best ask lands after cancelling own sells ≤ that
 * level", without cancelling anything.
 *
 * Why simulate first: by the time the "still not converged after three
 * rounds" exit is reached, earlier rounds have already cancelled the user's
 * real close/TP limits — the worst outcome is **protection torn down and the
 * new position not opened either**, with the user seeing only an error. The
 * readable information (own in-flight sell list + level prices and sizes) is
 * enough to decide, so the default is "if it won't converge, cancel nothing
 * and return 409 self_cross_unresolved directly".
 */
export function simulateStp(
  asks: [string, string][],
  own: OwnSell[],
  maxRounds = STP_MAX_ROUNDS,
): StpSimulation {
  const removed: { price: string; base: number }[] = [];
  const toCancel: OwnSell[] = [];
  const done = new Set<string>();
  for (let round = 1; round <= maxRounds; round++) {
    const levels = subtractRemnants(asks, removed);
    const top = levels[0]?.[0];
    if (!top || !(Number(top) > 0)) return { kind: 'no_liquidity' };
    const ask = Number(top);
    const mine = own.filter(
      (o) =>
        !done.has(o.order.orderId) &&
        o.order.price !== undefined &&
        samePrice(Number(o.order.price), ask),
    );
    // Fixed point: the best ask isn't our own order
    if (!mine.length)
      return { kind: 'converged', ask: top, toCancel, rounds: round - 1 };
    const cancelable = own.filter(
      (o) =>
        !done.has(o.order.orderId) &&
        !o.protective &&
        o.order.price !== undefined &&
        Number(o.order.price) <= ask * (1 + 1e-9),
    );
    if (!cancelable.length) {
      // Can't cancel any further: what's blocking is all protective orders
      // (deliberately skipped)
      return { kind: 'blocked_protective', blocking: mine };
    }
    for (const c of cancelable) {
      done.add(c.order.orderId);
      toCancel.push(c);
      const remnant = Math.max(
        0,
        Number(c.order.quantity) - Number(c.order.filledQuantity),
      );
      if (c.order.price && remnant > 0) {
        removed.push({ price: c.order.price, base: remnant });
      }
    }
  }
  return { kind: 'unconverged' };
}

interface StpOutcome {
  /**
   * Final order price (market path = best ask after clearing, **not** the
   * level before cancelling)
   */
  price: string;
  canceled: ConflictOrderRef[];
  skippedProtective: ConflictOrderRef[];
  rounds: number;
}

/**
 * Self-trade prevention (STP) clearing + pricing for the opening path.
 * **Cancels only when `cancelConflicts=true`** — `false` means the user
 * explicitly chose in the confirmation dialog "保留平仓单（本单可能 0 成交/被
 * STP 撤）" (Keep close orders; this order may fill 0 / be cancelled by STP),
 * so being cancelled by STP is **a cost the user accepted**, and the server
 * must not overrule it; hence `self_cross_unresolved` can only appear on the
 * `cancelConflicts=true` path.
 *
 * The marketable-limit path must iterate to a fixed point: this order's buy
 * price = best ask, and our own sell may **be** that best ask; after
 * cancelling it, the next level surfacing is often our own order again.
 *
 * Failure-path handling (these are failures with side effects and must not
 * be papered over with generic copy):
 * (1) by default simulate read-only first, and if it won't converge, fail
 *     without **cancelling anything**;
 * (2) failures after actually cancelling (cancel errors, or simulation
 *     disagreeing with the live book) carry the **cancelled per-order list**
 *     in the response + dedicated copy + an ALERT audit log.
 */
async function runStpPreflight(args: {
  userId: string;
  account: typeof exchangeAccounts.$inferSelect;
  credentials: ExchangeCredentials;
  ref: InstrumentRef;
  exchange: OptionTradeExchange;
  /**
   * Marketable limit: price set here from the best ask (after clearing);
   * limit: already set by the caller
   */
  limitPrice?: string;
  cancelConflicts: boolean;
}): Promise<{ ok: true; outcome: StpOutcome } | Fail> {
  const { ref, exchange, account } = args;
  const isMarket = args.limitPrice === undefined;

  const readAsk = async (
    fresh: boolean,
  ): Promise<[string, string][] | Fail> => {
    try {
      // Must re-read after cancelling (not reusing the 1.5s cache), or we'd
      // get the pre-cancel levels
      const book = fresh
        ? await getPublicClient(exchange, {
            simulated: account.simulated,
          }).getOrderBook(ref, OPTION_BOOK_DEPTH)
        : await execBook(exchange, account.simulated, ref);
      return book.asks;
    } catch (e) {
      return fail(502, upstreamMsg(e));
    }
  };

  // No clearing: market prices at the current best ask, limit uses the
  // caller's price as is
  if (!args.cancelConflicts) {
    if (!isMarket) {
      return {
        ok: true,
        outcome: {
          price: args.limitPrice as string,
          canceled: [],
          skippedProtective: [],
          rounds: 0,
        },
      };
    }
    const asks = await readAsk(false);
    if (!Array.isArray(asks)) return asks;
    const top = asks[0]?.[0];
    if (!top || !(Number(top) > 0)) return fail(422, 'no_liquidity');
    return {
      ok: true,
      outcome: { price: top, canceled: [], skippedProtective: [], rounds: 0 },
    };
  }

  // —— Clearing path ——
  const client = getAdapter(exchange).createPrivateClient(
    args.credentials,
    optionAdapterConfig(exchange),
  );
  try {
    let openOrders: Order[];
    try {
      openOrders = await withTimeout(client.getOpenOrders('option'), 8_000);
    } catch (e) {
      return fail(502, upstreamMsg(e));
    }
    // engine-placed protective child orders (any generation): the criterion
    // is orders.conditional_order_id, **not**
    // conditional_orders.triggered_order_id (a single-value column that misses
    // the previous generation)
    const children = await childOrdersForSymbol(db, {
      exchangeAccountId: account.id,
      symbol: ref.symbol,
    });
    // **Both dimensions must count**: the executor does "persist local pending
    // row → send REST → write back exchange_order_id on return"; during the
    // round trip the order is already in the exchange's in-flight list while
    // the local row has no id yet. Exempting only by exchangeOrderId would
    // cancel a TP in this window as an ordinary sell — and the leg is long
    // done, neither restored nor traced; protection silently vanishes.
    const protectiveIds = new Set(
      children
        .map((c) => c.exchangeOrderId)
        .filter((id): id is string => Boolean(id)),
    );
    const protectiveClientIds = new Set(children.map((c) => c.clientOrderId));
    // There's an even narrower window: the local row's clientOrderId doesn't
    // match the exchange report either (the broker prefix is stripped by the
    // adapter, so it normally matches). To be conservative, if any protective
    // child order is "recorded locally as in flight but without an exchange
    // order id yet", **reject clearing entirely** — better make the user retry
    // than risk cancelling the TP we just placed.
    if (children.some((c) => !c.exchangeOrderId)) {
      return fail(409, 'protective_order_pending');
    }
    const isProtective = (o: Order) =>
      protectiveIds.has(o.orderId) || protectiveClientIds.has(o.clientOrderId);
    const own: OwnSell[] = openOrders
      .filter((o) => o.ref.symbol === ref.symbol && o.side === 'sell')
      .map((o) => ({ order: o, protective: isProtective(o) }));

    // —— Limit / advanced limit: only cancel orders crossing this one
    // (price ≤ this buy price), no repricing ——
    if (!isMarket) {
      const px = args.limitPrice as string;
      const outcome = await cancelCloseConflicts(
        args.userId,
        account.id,
        client,
        ref,
        'sell',
        { maxPrice: Number(px), isProtective },
      );
      // **If not fully cleared, don't order** (same as the market branch's
      // blocked_protective / unconverged): in-flight lookup failed, some order
      // couldn't be cancelled, or the blocker is a deliberately skipped
      // protective order — ordering the buy anyway would let the exchange's
      // self-trade prevention cancel the new order along with that sell, while
      // the user chose "cancel first, then order". The per-order list of what
      // was already cancelled must come back with the 409 (those orders really
      // are gone).
      if (!outcome.complete || outcome.skippedProtective.length) {
        console.error(
          `[ALERT][order] stp incomplete on limit path user=${args.userId} symbol=${ref.symbol} complete=${outcome.complete} canceled=${outcome.orders.length} protective=${outcome.skippedProtective.length}`,
        );
        return {
          ...fail(409, 'self_cross_unresolved'),
          canceledConflictOrders: outcome.orders,
          ...(outcome.skippedProtective.length
            ? { skippedProtective: outcome.skippedProtective }
            : {}),
        };
      }
      return {
        ok: true,
        outcome: {
          price: px,
          canceled: outcome.orders,
          skippedProtective: outcome.skippedProtective,
          rounds: outcome.canceled ? 1 : 0,
        },
      };
    }

    // —— Marketable limit: simulate read-only first; if it won't converge,
    // cancel nothing ——
    // **The status is 409, not 422** (the plan said 422; the implementation
    // and route contract here are authoritative): the request itself is
    // perfectly valid, and it's rejected because "the book's current state
    // conflicts with this order" — the same request at another time would
    // succeed, exactly 409's meaning; 422 would make the frontend treat it as
    // a parameter error and guide the user to edit the order, while what they
    // should do is deal with their own resting orders. The three fails match
    // the route's conflictOrderErrorResponse word for word; don't write
    // separate versions.
    const asks = await readAsk(false);
    if (!Array.isArray(asks)) return asks;
    const sim = simulateStp(asks, own);
    if (sim.kind === 'no_liquidity') return fail(422, 'no_liquidity');
    if (sim.kind === 'blocked_protective') {
      return {
        ...fail(409, 'self_cross_unresolved'),
        skippedProtective: sim.blocking.map((o) => conflictRef(o.order, true)),
      };
    }
    if (sim.kind === 'unconverged') {
      // A failure with no side effects: nothing cancelled
      return {
        ...fail(409, 'self_cross_unresolved'),
        canceledConflictOrders: [],
        skippedProtective: own
          .filter((o) => o.protective)
          .map((o) => conflictRef(o.order, true)),
      };
    }
    if (!sim.toCancel.length) {
      return {
        ok: true,
        outcome: {
          price: sim.ask,
          canceled: [],
          skippedProtective: [],
          rounds: 0,
        },
      };
    }

    // Simulation converged → really cancel (the cap is the **last round's**
    // ask; never use any round's maxPrice as the order price)
    const maxPrice = Math.max(
      ...sim.toCancel.map((o) => Number(o.order.price ?? 0)),
    );
    const done = await cancelCloseConflicts(
      args.userId,
      account.id,
      client,
      ref,
      'sell',
      {
        maxPrice,
        isProtective,
      },
    );
    const freshAsks = await readAsk(true);
    if (!Array.isArray(freshAsks)) {
      // Cancels have happened: the failure ack must carry the cancelled list
      return { ...freshAsks, canceledConflictOrders: done.orders };
    }
    // **Don't subtract remainders from the fresh book**: subtractRemnants
    // compensates for "our just-cancelled orders still in the ≤1.5s cache",
    // while readAsk(true) here bypasses the cache and re-reads directly.
    // Subtracting again from a book that no longer has our orders removes
    // **others'** real size — best ask 100 (ours 5 + others 5) still has
    // 5@100 after cancelling ours; subtracting again wipes the whole 100
    // level, so we'd order at 101 or misreport no liquidity.
    const top = freshAsks[0]?.[0];
    if (!top || !(Number(top) > 0)) {
      return {
        ...fail(422, 'no_liquidity'),
        canceledConflictOrders: done.orders,
      };
    }
    const canceledIds = new Set(done.orders.map((o) => o.exchangeOrderId));
    const stillMine = own.filter(
      (o) =>
        !canceledIds.has(o.order.orderId) &&
        o.order.price !== undefined &&
        samePrice(Number(o.order.price), Number(top)),
    );
    if (stillMine.length) {
      // Simulation disagreed with the live book (cancel error / book moved):
      // **a failure with side effects**, reported truthfully
      console.error(
        `[ALERT][order] stp unresolved after cancel user=${args.userId} symbol=${ref.symbol} canceled=${done.orders.length}`,
      );
      return {
        ...fail(409, 'self_cross_unresolved'),
        canceledConflictOrders: done.orders,
        skippedProtective: stillMine.map((o) =>
          conflictRef(o.order, o.protective),
        ),
      };
    }
    return {
      ok: true,
      outcome: {
        price: top,
        canceled: done.orders,
        skippedProtective: done.skippedProtective,
        rounds: sim.rounds + 1,
      },
    };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Subtract just-cancelled own orders' remainders from the book levels (which
 * may still be the pre-cancel cache)
 */
function subtractRemnants(
  levels: [string, string][],
  remnants: { price: string; base: number }[],
): [string, string][] {
  if (!remnants.length) return levels;
  const left = remnants.map((r) => ({ price: Number(r.price), base: r.base }));
  const out: [string, string][] = [];
  for (const [px, size] of levels) {
    let sz = Number(size) || 0;
    for (const r of left) {
      if (r.base > 0 && Number(px) === r.price) {
        const take = Math.min(sz, r.base);
        sz -= take;
        r.base -= take;
      }
    }
    // Audit L2: float residue after subtraction (~1e-16) isn't a level —
    // keeping it is meaningless and trips the underflow guard during decimal
    // formatting
    if (sz >= MIN_BASE_QTY) out.push([px, decStr(sz)]);
  }
  return out;
}

/**
 * Final-state read-back for IOC orders: matching is synchronous, so looking
 * up the order right after acceptance gives the final state (filled/voided).
 * Occasionally the exchange briefly reports in flight; retry twice in small
 * steps, and if still uncertain or the lookup fails give up (return null),
 * with the ack falling back to "accepted", converged by option-activity
 * reconciliation.
 *
 * Same semantics as the perp path's `confirmPerpIocOutcome`; **when changing
 * one, check the other**.
 *
 * `postOnly` mode (audit O-L2) has the opposite meaning: resting (open /
 * partiallyFilled) is **a normal result**, not "not yet settled"; one
 * read-back suffices, no retries, and partiallyFilled isn't taken as final —
 * only when the exchange reports canceled/rejected/expired (post_only
 * cancelled for crossing) does it return for the caller to flip the local
 * row.
 */
async function confirmIocOutcome(
  client: PrivateOptionClient,
  ref: InstrumentRef,
  exchangeOrderId: string,
  mode: 'ioc' | 'fok' | 'postOnly' = 'ioc',
): Promise<Order | null> {
  let lastPartial: Order | null = null;
  const attempts = mode === 'postOnly' ? 1 : 3;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400));
    try {
      const o = await withTimeout(
        client.getOrder(ref, { orderId: exchangeOrderId }),
        8_000,
      );
      if (
        o.status === 'filled' ||
        o.status === 'canceled' ||
        o.status === 'rejected' ||
        o.status === 'expired'
      ) {
        return o;
      }
      if (mode === 'postOnly') return null; // resting = goal achieved
      // partiallyFilled only counts once retries run out: here it's an
      // "in-flight" status, and taking a mid-match snapshot as final would
      // underreport fills
      if (o.status === 'partiallyFilled') lastPartial = o;
    } catch (err) {
      console.warn(
        `[order] ioc outcome check failed exOrdId=${exchangeOrderId}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }
  // Retries exhausted and still partiallyFilled: the IOC remainder was voided
  // at acceptance, and the exchange records "partial fill + remainder
  // cancelled" as this status (varies by exchange). Dropping it as unknown
  // would leave filled qty out of the ack, and the user would see "an order
  // that actually partly filled, with empty filled qty"
  if (lastPartial) {
    console.warn(
      `[order] ioc settled as partiallyFilled exOrdId=${exchangeOrderId} filled=${lastPartial.filledQuantity}`,
    );
  }
  return lastPartial;
}

/**
 * The **exchange's own** max buyable amount for this option contract right
 * now (implementation of GET /options/max-avail).
 *
 * Returns `available` = the settlement-currency amount usable for this
 * contract (BTC/ETH for coin-margined, the exchange's stablecoin for
 * USD-margined), in the same currency as "premium per contract = quote ×
 * contract multiplier", so the caller's `floor(available / premium per
 * contract)` is the buyable contract count. Measured: this formula matches
 * OKX's own contract count (availBuy=0.99596587 ÷ 0.000926 per contract =
 * 1075 contracts; OKX `max-size.maxBuy` reports 1072, the difference being
 * the fee margin it reserves).
 *
 * Why it's worth an extra exchange call: the frontend used to derive it from
 * the "settlement currency balance row", but in a unified account "having
 * this coin" and "this coin can buy this contract" aren't the same — OKX
 * only accepts USDC for USD-margined options, so 4983 USDT in the account
 * can't be used at all, and the cap derived from the balance row was false.
 *
 * **Failures always return `undefined` rather than erroring**: this only
 * upgrades an approximation to an exact value; when the exchange can't
 * answer, the frontend falls back to the balance row and orders as usual (a
 * slightly different definition beats the whole order panel locking up over
 * one failed read). So all exceptions are swallowed here, logged only.
 */
export async function optionMaxAvailable(
  userId: string,
  exchange: PrivateTradeExchange,
  accountId: string | undefined,
  symbol: string,
): Promise<{ available: string } | undefined> {
  const resolved = await resolveOptionAccount(userId, exchange, accountId);
  // Unbound / key without trading permission
  if ('ok' in resolved) return undefined;
  const { row: account, credentials } = resolved;
  // High-frequency polling for the same account and contract converges into
  // low-frequency exchange requests (cached has built-in single-flight)
  return await cached(
    `option:max-avail:${account.id}:${symbol}`,
    3_000,
    async () => {
      const client = getAdapter(exchange).createPrivateClient(
        credentials,
        optionAdapterConfig(exchange),
      );
      try {
        // The exchange doesn't implement this capability (Deribit has no such
        // endpoint) → no network call; the frontend falls back to the balance
        // row
        if (!client.getMaxAvailable) return undefined;
        const r = await withTimeout(
          client.getMaxAvailable({
            exchange,
            marketType: 'option',
            symbol,
          }),
          8_000,
        );
        return r?.buy !== undefined ? { available: r.buy } : undefined;
      } catch (err) {
        console.warn(
          `[option-order] max-avail unavailable account=${account.id} symbol=${symbol}: ${err instanceof Error ? err.message : err}`,
        );
        return undefined;
      } finally {
        await client.close?.().catch(() => {});
      }
    },
  );
}

/**
 * Whether this account can trade options (implementation of
 * GET /options/eligibility).
 *
 * The only criterion comes from the exchange itself: OKX's
 * `account/config.opAuth` — if the account never activated option trading on
 * the options page, every option order is rejected with 51198. That's a
 * one-time threshold the user clears with one click on the option chain in
 * the app or web; finding out only after filling the whole order form and
 * actually sending an order is the most unnecessary kind of failure (it
 * already happened once in live production).
 *
 * **Fail-open throughout**: the exchange doesn't implement the capability
 * (Deribit has no such gate), the account isn't properly bound, the exchange
 * didn't answer this time — all `eligible: true`. This only says things
 * **ahead of time**; a truly ineligible order still gets rejected at the
 * order step (with a more precise reason); conversely, locking the order
 * panel over one failed read would cost far more. So all exceptions are
 * swallowed here, logged only.
 */
export async function optionTradingEligibility(
  userId: string,
  exchange: PrivateTradeExchange,
  accountId: string | undefined,
): Promise<{ eligible: boolean }> {
  const resolved = await resolveOptionAccount(userId, exchange, accountId);
  // Unbound / key without trading permission
  if ('ok' in resolved) return { eligible: true };
  const { row: account, credentials } = resolved;
  // The verdict changes at the rate of "the user tapped something in the
  // exchange app", so minute granularity is enough; the panel polls it per
  // account, and without caching every round would hit the exchange once per
  // user (cached has built-in single-flight)
  return await cached(`option:eligibility:${account.id}`, 60_000, async () => {
    const client = getAdapter(exchange).createPrivateClient(
      credentials,
      optionAdapterConfig(exchange),
    );
    try {
      if (!client.getTradingEligibility) return { eligible: true };
      const e = await withTimeout(
        client.getTradingEligibility('option'),
        8_000,
      );
      return { eligible: e.eligible };
    } catch (err) {
      console.warn(
        `[option-order] eligibility unavailable account=${account.id}: ${err instanceof Error ? err.message : err}`,
      );
      return { eligible: true };
    } finally {
      await client.close?.().catch(() => {});
    }
  });
}
