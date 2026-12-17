import type {
  ConflictOrderRef,
  ExchangeId,
  NoviceOrderRequest,
  NoviceOrderResult,
  NoviceOrderTpslDeferred,
  OptionSettle,
  OptionUnderlying,
  ProOrderRequest,
  ProOrderScheduledResult,
} from '@hoko/schemas';
import { isPremiumAxisSource, isTpslLegProtected } from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useState } from 'react';
import { toast } from 'react-toastify';
import { ModalSheet } from '@/components/modal-sheet';
import { joinSep, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { syncActivityAfterMutation } from '@/lib/activity-sync';
import { api, queryInit, requestTraceId } from '@/lib/api';
import { skippedStageText } from '@/lib/tpsl-skipped-stages';
import { type AccountScoped, useTradeAccountId } from '@/lib/trade-account';
import { labelOf } from '@/lib/trigger-source-labels';
import { truncTo } from '@/lib/truncate';
import { fmtDateMinute } from './display-time';

/**
 * Shared layer for option orders (novice POST /options/orders and pro
 * /options/pro-orders): rejection-code copy, order status copy, the order
 * mutation and the success receipt view.
 * Both versions' ack shapes are identical (both are buyer limit orders);
 * each implements its own confirm dialog.
 */

/**
 * Server rejection code → user-readable copy. Audit codes (audit_x /
 * card_not_in_audit, novice only) all point to the same thing: the card in
 * the dialog no longer comes from the latest match, and the way out is to
 * match again; contract codes (contract_x, mainly pro) point to picking a
 * contract again; account codes point to the binding page.
 */
const ORDER_ERROR_TEXT: Record<string, string> = {
  audit_not_found: t('option-match-has-expired-run-again-before'),
  audit_not_matched: t('option-match-has-expired-run-again-before'),
  audit_mismatch: t('option-order-parameters-do-not-match-matched'),
  card_not_in_audit: t('option-candidates-have-changed-pick-again-before'),
  audit_expired: t('option-quote-over-15-minutes-old-run'),
  contract_expired: t('option-contract-has-expired-pick-another-expiry'),
  contract_not_found: t('perp-contract-has-delisted-not-tradable-pick'),
  invalid_quantity: t('perp-invalid-order-size-please-enter'),
  custom_price_required: t('option-enter-valid-custom-order-price'),
  exchange_not_supported: t('option-orders-not-supported-exchange-yet-okx'),
  no_exchange_account: t(
    'option-no-tradable-account-connected-connect-exchange',
  ),
  trade_permission_missing: t('perp-connected-api-key-lacks-trade-permission'),
  invalid_key: t('perp-api-key-no-longer-valid-connect'),
  // The key is fine and rebinding won't help (Issue #410); same message as
  // the option panel, with the egress IPs in the workspace's top banner
  ip_rejected: t('option-exchange-rejected-hokos-server-ip-add'),
  internal_error: t('perp-service-error-please-try-again-shortly'),
  no_liquidity: t('option-no-tradable-quote-book-please-try'),
  // Audit T3: not that our price is miscomputed — the exchange's limit band
  // right now lies entirely above (sell) / below (buy) the opponent price, so
  // no legal order can be filled; the only option is to wait for the band to
  // move back with the mark price
  price_band_blocked: t('option-exchanges-price-band-opposing-quote-do'),
  stp_conflict: t('option-have-sell-order-contract-priced-fill'),
  no_position: t('option-no-matching-position-found-may-closed'),
  no_closable_quantity: t('option-not-enough-closable-size-close-orders'),
  close_in_progress: t('option-previous-close-contract-still-processing-wait'),
  template_not_found: t('perp-tp-sl-strategy-no-longer-exists'),
  template_scope_mismatch: t('tpsl-selected-strategy-does-not-apply-options'),
  template_mode_mismatch: t('option-selected-strategy-does-not-apply-view'),
  template_invalid: t('perp-selected-strategys-rules-unavailable-pick-another'),
  INSUFFICIENT_BALANCE: t('option-insufficient-balance-exchange-account'),
  MIN_SIZE_NOT_MET: t('perp-size-below-contracts-minimum-order-size'),
  MAX_SIZE_EXCEEDED: t('perp-size-exceeds-contracts-per-order-cap'),
  QTY_NOT_REPRESENTABLE: t('perp-size-does-not-match-contracts-step'),
  PRICE_OUT_OF_RANGE: t('perp-order-price-outside-exchanges-price-band'),
  INSTRUMENT_SUSPENDED: t('option-option-contract-halted'),
  INSTRUMENT_NOT_FOUND: t(
    'option-option-contract-doesnt-exist-current-trading',
  ),
  // A one-time account-level gate (OKX 51198), not a fault in our path and
  // unrelated to key permissions: the copy must say "where to click",
  // otherwise all the user can do is keep retrying real orders
  OPTION_TRADING_NOT_ACTIVATED: t(
    'option-options-trading-not-activated-exchange-account-yet',
  ),
  AMEND_NO_CHANGE: t('perp-new-price-size-matches-current-order'),
  // Audit T5: reject early when it's visible locally that "nothing changed"
  // (same rule as perp amend); changes smaller than one step still get
  // AMEND_NO_CHANGE from the exchange
  no_changes: t('option-neither-price-nor-size-changed-adjust'),
  DUPLICATE_CLIENT_ORDER_ID: t('perp-order-may-already-have-submitted-do'),
  // Pre-write read timed out (#560): definitely not placed; same message as
  // perp-orders
  pre_write_timeout: t('tpsl-exchange-timed-out-nothing-sent-safe'),
  REDUCE_ONLY_CONFLICT: t('option-close-size-exceeds-what-closable-close'),
  close_at_in_past: t('option-scheduled-close-time-has-passed-pick'),
  close_at_after_expiry: t(
    'option-scheduled-close-cannot-later-than-contracts',
  ),
  exchange_market_unavailable: t(
    'option-exchange-market-data-connection-unhealthy-so',
  ),
  not_cancelable: t('order-conditional-order-has-already-triggered-has'),
  // —— New codes introduced with the four order types ——
  idempotency_conflict: t(
    'option-submission-reuses-earlier-order-token-different',
  ),
  protective_order_pending: t('option-tp-sl-order-hoko-just-placed'),
  // The copy branches on "was anything actually cancelled", see
  // OrderError.stpNotice: "nothing cancelled" and "N cancelled" are two
  // different things to the user and can't share one sentence
  self_cross_unresolved: t('option-sell-orders-would-fill-against-one'),
  // The reference price for the "期权标记价" (option mark price) trigger
  // source (the chain's mark price) is unavailable: retrying later usually
  // works
  premium_reference_unavailable: t(
    'option-no-usable-mark-price-reference-contract',
  ),
  /**
   * The reference price for the "期权最新价" (option last price) trigger
   * source being unavailable = this contract has **never traded** (common
   * for illiquid strikes). **Deliberately not sharing the previous
   * message**: its "try again later" is wrong advice here — waiting won't
   * produce a trade; the way to place the order is to switch to the option
   * mark price.
   */
  premium_last_reference_unavailable: t(
    'option-contract-has-never-traded-so-cannot',
  ),
  price_option_required: t('option-pick-order-price-mode'),
  POST_ONLY_WOULD_TAKE: t('option-post-only-failed-order-would-have'),
};

function orderErrorMessage(
  status: number,
  code: string | undefined,
  /**
   * Field-level explanation the server sends with `validation_failed` (see
   * the api's lib/validation-error)
   */
  detail?: string,
): string {
  /**
   * Request body validation failed (#317): this failure **never left our
   * site**, so it must never fall through to "交易所暂时不可用，请稍后重试"
   * (Exchange temporarily unavailable, please retry later) below — following
   * that advice would just mean retrying forever. The server's message
   * names the failing field; show it as is.
   */
  if (code === 'validation_failed') {
    return detail
      ? t('option-invalid-request-v0', { v0: detail })
      : t('option-invalid-request-check-form-try-again');
  }
  if (code && ORDER_ERROR_TEXT[code]) return ORDER_ERROR_TEXT[code];
  if (status === 429) return t('perp-too-many-requests-please-try-again');
  if (status === 422)
    return t('option-order-rejected-v0', { v0: code ?? 'unknown' });
  return t('perp-exchange-temporarily-unavailable-v0-please-try', {
    v0: code ? t('option-code', { code }) : '',
  });
}

type OrderResponse = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
};

/**
 * Extracts the success branch's body from **the whole RPC response union**.
 *
 * Once the route declares 400 (`validation_failed`, #317), `$post()`
 * returns `ClientResponse<success body,200> | ClientResponse<error
 * body,400>`. Previously `unwrapOrder<T>(res: OrderResponse<T>)` inferred
 * `T` from the success body, but TS would grab the union's **first** member
 * — the error body — so the whole path's return type became
 * `{error,message}`, and reading `exchangeOrderId` on the calling page was
 * an immediate type error.
 *
 * Picking by `ok: true` (hono's `ClientResponse` narrows `ok` to the
 * literal `true` for success codes) means adding any further error status
 * codes to the route won't derail the return type.
 */
type OrderSuccessBody<R> = R extends { ok: true; json(): Promise<infer B> }
  ? B
  : never;

/**
 * Error object for a failed order: **carries the per-order list from the
 * response body**.
 *
 * `self_cross_unresolved` is a **failure with side effects** — the server
 * may already have cancelled several sell orders for the user (most likely
 * TP/close orders), and this order still wasn't placed. Throwing only a
 * generic message would hide "your resting orders are gone"; the user would
 * discover some missing only back on the panel, by which point there's no
 * way to reconcile. So unwrap **must not drop the list**.
 */
export class OrderError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly body: {
      canceledConflictOrders?: ConflictOrderRef[];
      skippedProtective?: ConflictOrderRef[];
    },
    /**
     * HTTP status code. Used only for routing error reports (see
     * isExpectedFailure in providers.tsx): 422 is a deterministic business
     * rejection by the server — insufficient balance, below the minimum
     * order size, unsupported contract — a normal outcome of user actions,
     * not a fault, and sending it to Error tracking would only drown real
     * faults. Optional so as not to break existing call sites.
     */
    readonly status?: number,
    /**
     * Trace id (`X-Request-Id`; for order requests, the idempotency key).
     * Only for error reporting: with it, the frontend event matches the
     * server's.
     */
    readonly traceId?: string,
  ) {
    super(message);
    this.name = 'OrderError';
  }

  /**
   * Branching copy for STP failures: whether something was cancelled or not
   * means completely different next steps for the user. Nothing cancelled →
   * deal with your own resting orders and place again; N cancelled → first
   * confirm those protections are gone.
   *
   * Returns a **structure** rather than a string with `**`: it renders in a
   * plain div that doesn't parse Markdown, so asterisks would show to the
   * user verbatim. To emphasize, hand the half-sentence to emphasize to the
   * caller to bold separately.
   */
  get stpNotice(): { highlight: string; text: string } | undefined {
    if (this.code !== 'self_cross_unresolved') return undefined;
    const canceled = this.body.canceledConflictOrders ?? [];
    return canceled.length
      ? {
          highlight: t('option-canceled-length-sell-order-crossed-one', {
            length: canceled.length,
          }),
          text: t('option-but-order-still-not-placed-best'),
        }
      : {
          highlight: t('option-nothing-canceled'),
          text: t('option-nothing-placed-clearing-pass-did-not'),
        };
  }
}

/**
 * Unified error semantics: on non-2xx, throw a user-readable Error (for the
 * confirm dialog to display directly)
 */
async function unwrapOrder<R extends OrderResponse>(
  res: R,
): Promise<OrderSuccessBody<R>> {
  const body = (await res.json().catch(() => undefined)) as
    | Record<string, unknown>
    | undefined;
  if (!res.ok || !body || 'error' in body) {
    const err = body as
      | {
          error?: unknown;
          message?: unknown;
          canceledConflictOrders?: ConflictOrderRef[];
          skippedProtective?: ConflictOrderRef[];
        }
      | undefined;
    /**
     * **Check the type before taking the code**: routes without a
     * defaultHook return the framework default body
     * `{success:false,error:<ZodError>}`, where `error` is an object. Using
     * it directly as a code looks up `"[object Object]"` (always a miss),
     * ending up printed as "交易所暂时不可用（[object Object]）" (Exchange
     * temporarily unavailable ([object Object])), and carries that
     * non-string all the way into error reports (#317). The api already
     * hooks the order routes; this extra guard exists because once the two
     * sides drift apart, the result is a sentence users can't understand.
     */
    const code = typeof err?.error === 'string' ? err.error : undefined;
    const detail = typeof err?.message === 'string' ? err.message : undefined;
    throw new OrderError(
      orderErrorMessage(res.status, code, detail),
      code,
      {
        ...(err?.canceledConflictOrders?.length
          ? { canceledConflictOrders: err.canceledConflictOrders }
          : {}),
        ...(err?.skippedProtective?.length
          ? { skippedProtective: err.skippedProtective }
          : {}),
      },
      res.status,
      // OrderResponse is hono RPC's structured response type (declaring only
      // the parts used); at runtime it's the Response returned by fetch,
      // exactly what lib/api.ts's WeakMap keys on
      requestTraceId(res as unknown as Response),
    );
  }
  return body as OrderSuccessBody<R>;
}

/**
 * Order failure notice block (shared by both versions' confirm dialogs).
 *
 * A separate component because STP failures **must list each order**: the
 * server may already have cancelled several sell orders for the user
 * (most likely TP/close orders) while this order still wasn't placed, and
 * with only an error sentence users wouldn't know their protection is
 * gone. Likewise for protective child orders sent on the user's behalf that
 * were skipped rather than cancelled — they explain "why it couldn't be
 * cleared" and are what the user needs to handle next.
 */
export function OrderErrorNotice({ error }: { error: Error }) {
  const stp = error instanceof OrderError ? error : undefined;
  const notice = stp?.stpNotice;
  const canceled = stp?.body.canceledConflictOrders ?? [];
  const skipped = stp?.body.skippedProtective ?? [];
  return (
    <div className='mt-3 rounded-md bg-destructive-muted px-3 py-2 text-destructive text-xs leading-relaxed'>
      {notice ? (
        <span>
          <span className='font-semibold'>{notice.highlight}</span>
          {notice.text}
        </span>
      ) : (
        error.message
      )}
      {canceled.length > 0 && (
        <div className='mt-1.5'>
          <div className='font-semibold'>
            {tNodes('option-canceled-orders-v0', { v0: canceled.length })}
          </div>
          <ul className='mt-0.5 font-mono text-[11px]'>
            {canceled.map((o) => (
              <li key={o.exchangeOrderId}>
                #{o.exchangeOrderId}
                {o.price ? ` @ ${o.price}` : ''}
                {o.remnant
                  ? t('option-remnant-left', { remnant: o.remnant })
                  : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
      {skipped.length > 0 && (
        <div className='mt-1.5'>
          <div className='font-semibold'>
            {tNodes('option-tp-sl-orders-left-place-v0', {
              v0: skipped.length,
            })}
          </div>
          <ul className='mt-0.5 font-mono text-[11px]'>
            {skipped.map((o) => (
              <li key={o.exchangeOrderId}>
                #{o.exchangeOrderId}
                {o.price ? ` @ ${o.price}` : ''}
                {o.remnant
                  ? t('option-remnant-left', { remnant: o.remnant })
                  : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * Pro ack: an immediate order (NoviceOrderResult) or acceptance of "到价才发"
 * (sent when price is reached) (scheduled)
 */
export type ProOrderPlaceResult = NoviceOrderResult | ProOrderScheduledResult;

/**
 * Refresh after order / cancel / amend / close: workspace assets, positions
 * and the bottom panel's open orders/positions all refresh, with one forced
 * sync — **positions come only from the sync snapshot**, and without this
 * push you'd wait for the read endpoint's staleness threshold (20s) plus the
 * panel's 10s polling, so a just-filled position would take half a minute
 * to show up. Dedupe, follow-up and invalidation rules are in
 * lib/activity-sync.ts, shared by perps and options.
 *
 * **No need to call it explicitly on the success path**: after any trading
 * action with a mutationKey succeeds, the MutationCache-level onSuccess in
 * providers.tsx already pushes a round (rules in
 * lib/post-mutation-sync.ts), and both happening in the same tick still send
 * just one sync request. What remains here is the **failure path**
 * (order_gone: that row should disappear anyway).
 */
function useOrderInvalidate() {
  const queryClient = useQueryClient();
  return () => syncActivityAfterMutation(queryClient, ['option']);
}

/**
 * This contract's **max buyable (exchange-defined)**: GET
 * /options/max-avail returns the settlement-currency amount usable for this
 * contract, in the same currency as "premium per contract", so the caller
 * divides to get the buyable contract count.
 *
 * Why not use the account balance row directly: in a unified account "having
 * this coin" and "this coin can buy this contract" aren't the same — OKX's
 * USD-margined options only accept USDC, the account's USDT can't be used
 * at all, and a limit inferred from balance rows is fake. The exchange's
 * number also accounts for cross-currency collateral and margin already in
 * use.
 *
 * `available` absent = couldn't be asked (the exchange isn't wired, or
 * didn't answer this time); the caller **must** fall back to the balance-row
 * approximation and not treat it as 0 — that would lock the whole order
 * panel.
 *
 * The amount changes with fills/transfers; polling matches other read
 * endpoints, and the server's 3s cache + single-flight already collapse
 * concurrency, so the frontend needn't throttle further.
 */
export function useOptionMaxAvail(
  exchange: ExchangeId | undefined,
  symbol: string | undefined,
) {
  // The order panel's max buyable: asks about the exchange's currently
  // selected trading account (#830)
  const accountId = useTradeAccountId(exchange);
  return useQuery({
    queryKey: ['option-max-avail', exchange, accountId, symbol],
    queryFn: async ({ signal }) => {
      const res = await api.options['max-avail'].$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
            symbol: symbol as string,
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('option-failed-load-buying-limit'));
      return res.json();
    },
    enabled: exchange !== undefined && !!symbol,
    staleTime: 5_000,
    refetchInterval: 10_000,
    retry: false,
  });
}

/**
 * Whether this account can trade options (GET /options/eligibility,
 * exchange-defined).
 *
 * Why it's worth asking separately: OKX has a **one-time account-level
 * gate** — if the account never activated options trading on the options
 * page, every option order is rejected (51198). We can't do it on the
 * user's behalf (there's no API to enable options); users must click once
 * on the option chain in the app / website. Letting them fill the whole
 * form and actually send an order to find out is the most needless kind of
 * failure.
 *
 * The server **fails open throughout** (unreadable = true), so here a
 * "query failed" also counts as tradable: this gate only explains things up
 * front and must never lock the order panel because of one failed read.
 *
 * The verdict changes as often as "the user clicked something on the
 * exchange", and the server already collapses it with a 60s cache +
 * single-flight; the frontend only needs an occasional look while the page
 * stays open.
 */
export function useOptionEligibility(exchange: ExchangeId | undefined) {
  const accountId = useTradeAccountId(exchange);
  const q = useQuery({
    queryKey: ['option-eligibility', exchange, accountId],
    queryFn: async ({ signal }) => {
      const res = await api.options.eligibility.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
          },
        },
        queryInit(signal),
      );
      if (!res.ok)
        throw new Error(t('option-failed-load-options-trading-eligibility'));
      return res.json();
    },
    enabled: exchange !== undefined,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
  // Only false when the exchange **explicitly says** it's not enabled
  // (undefined / query failure = allowed)
  return { blocked: q.data?.eligible === false };
}

/**
 * Notice block for "this exchange account hasn't enabled options trading
 * yet" (shared by novice/pro).
 *
 * More than graying out the button with "不可下单" (Cannot place orders):
 * users almost never know this gate exists, and the exchange's 51198 is an
 * English sentence. It must say three things — **it's an account
 * activation issue, how to enable it, and that rebinding the key won't
 * help** (without the last one, users' first instinct is to rebind).
 */
export function OptionEligibilityGate() {
  return (
    <div className='mt-3 rounded-md border border-warning/40 bg-warning/8 px-3 py-2.5 text-[11px] text-warning leading-relaxed'>
      {t('option-options-trading-not-activated-exchange-account')}
    </div>
  );
}

export function usePlaceNoviceOrder() {
  const invalidate = useOrderInvalidate();
  return useMutation({
    mutationKey: ['option_novice_order'],
    // Idempotency key semantics match the pro version (see the
    // usePlaceProOrder comment): a new key per submit, reused by
    // transport-level resends of the same submit (the api client resending
    // after a 401 token refresh), so the server collapses them into one
    // order. The novice confirm dialog has no key state, so it's generated
    // here as "one mutate = one submit" — two mutates from a double click
    // each get their own key, backstopped by the server's "one card, one
    // order" unique constraint (audit_already_used).
    // The account follows req.match.accountId: matching and ordering must use
    // the same account (the server compares it with the one recorded in the
    // audit, #829), so it lives in match and must be written out (#830)
    mutationFn: async (
      req: Omit<NoviceOrderRequest, 'match'> & {
        match: AccountScoped<NoviceOrderRequest['match']>;
      },
    ) =>
      unwrapOrder(
        await api.options.orders.$post(
          { json: req },
          { headers: { 'Idempotency-Key': crypto.randomUUID() } },
        ),
      ),
    onSuccess: invalidate,
  });
}

/**
 * Deterministic rejection = the server's structured answer "this definitely
 * wasn't sent / was rejected", so retrying with a new idempotency key is
 * safe. Same rule as perps' `isDeterministicPerpReject`; better a missed
 * detection than a false one:
 * - not an OrderError (a network error thrown by fetch, no response at
 *   all) → no;
 * - no structured error code (a reverse proxy's 502 page and the like) →
 *   no;
 * - 5xx → no: `order_ack_pending` (acceptance outcome unknown) is a 502, the
 *   order may already be at the exchange, and re-placing with a new key
 *   would make two.
 * The server's convention is that 4xx always means "definitely not placed":
 * explicit exchange rejection 422, pre-write read timeout 409
 * (`pre_write_timeout`, #560), request digest conflict 409.
 */
export function isDeterministicOptionReject(e: unknown): boolean {
  return (
    e instanceof OrderError &&
    e.code !== undefined &&
    e.status !== undefined &&
    e.status < 500
  );
}

/**
 * Idempotency key for the pro confirm dialog (#582).
 *
 * Renewed at two moments: **opening the confirm dialog** (placing another
 * order after changing params must not get the previous order's ack), and
 * **after a deterministic rejection**. The latter used to be missing: the
 * key was renewed only on opening the dialog, so "确认下单" (Confirm order)
 * after an error reused the original key and the server replayed the first
 * attempt's result by idempotency key — `pre_write_timeout`'s copy says "可直接
 * 重试" (safe to retry), yet in the same dialog every click returned the same
 * 409, and only closing and reopening got the order out (measured on OKX
 * demo trading: same key replays 409, a new key places it;
 * `apps/api/scripts/probe-582-*.ts`); ticking "撤掉冲突挂单" (Cancel
 * conflicting orders) in the dialog and retrying was worse — the request
 * digest changed, and the same key returned 409 `idempotency_conflict`.
 * Unknown outcomes (5xx / network errors) **don't renew** — those are
 * exactly the retries the idempotency key exists to collapse.
 */
export function useProOrderIdempotencyKey(): {
  key: string;
  renew: () => void;
  onSubmitError: (e: unknown) => void;
} {
  const [key, setKey] = useState(() => crypto.randomUUID());
  const renew = useCallback(() => setKey(crypto.randomUUID()), []);
  const onSubmitError = useCallback(
    (e: unknown) => {
      if (isDeterministicOptionReject(e)) renew();
    },
    [renew],
  );
  return { key, renew, onSubmitError };
}

/**
 * Pro order placement. **The idempotency key goes in a request header**
 * (`Idempotency-Key`): each opening of the confirm dialog generates a new
 * key, reused by network retries of the same submit — the server collapses
 * retries into one order, while reusing a key with different request
 * content gets a 409 (not a silent replay of the old order's ack).
 */
export function usePlaceProOrder() {
  const invalidate = useOrderInvalidate();
  return useMutation({
    mutationKey: ['option_pro_order'],
    mutationFn: async (args: {
      req: AccountScoped<ProOrderRequest>;
      idempotencyKey?: string;
    }) =>
      // No explicit type argument anymore: the generic takes the whole
      // response union and the success body is inferred from the `ok: true`
      // branch (same shape as ProOrderPlaceResult); hard-coding it would
      // pull the error body in too
      unwrapOrder(
        await api.options['pro-orders'].$post(
          { json: args.req },
          args.idempotencyKey
            ? { headers: { 'Idempotency-Key': args.idempotencyKey } }
            : undefined,
        ),
      ),
    onSuccess: invalidate,
  });
}

function cancelErrorMessage(status: number, code: string | undefined): string {
  if (code === 'order_gone')
    return t('perp-order-already-filled-canceled-list-has');
  if (code && ORDER_ERROR_TEXT[code]) return ORDER_ERROR_TEXT[code];
  if (status === 429) return t('perp-too-many-requests-please-try-again');
  return t('option-cancel-failed-v0-please-try-again', {
    v0: code ? t('option-code', { code }) : '',
  });
}

/**
 * Cancel an open order (POST /options/orders/cancel), refreshing orders /
 * assets / positions on success. Success and failure both use toasts: panel
 * rows disappear/change with the refresh, so the message can't live on the
 * row.
 */
export function useCancelOptionOrder() {
  const invalidate = useOrderInvalidate();
  return useMutation({
    mutationKey: ['option_order_cancel'],
    mutationFn: async (req: {
      exchange: ExchangeId;
      /** Account owning this order (the panel row's accountId, #830) */
      accountId: string | undefined;
      symbol: string;
      orderId: string;
    }) => {
      const res = await api.options.orders.cancel.$post({ json: req });
      if (!res.ok) {
        const body = await res.json().catch(() => undefined);
        const code = body && 'error' in body ? body.error : undefined;
        // Already filled/cancelled: the list is stale; refresh too so the row
        // disappears naturally
        if (code === 'order_gone') invalidate();
        throw new Error(cancelErrorMessage(res.status, code));
      }
      return res.json();
    },
    onSuccess: () => {
      invalidate();
      toast.success(t('perp-order-canceled'));
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

function amendErrorMessage(status: number, code: string | undefined): string {
  if (code === 'order_gone')
    return t('perp-order-already-filled-canceled-list-has');
  if (code && ORDER_ERROR_TEXT[code]) return ORDER_ERROR_TEXT[code];
  if (status === 429) return t('perp-too-many-requests-please-try-again');
  return t('option-amend-failed-v0-please-try-again', {
    v0: code ? t('option-code', { code }) : '',
  });
}

/**
 * Amend an open order's price/quantity (POST /options/orders/amend),
 * refreshing orders / assets / positions on success. newQuantity is in base
 * (same unit as the panel row's quantity); base → contracts conversion
 * happens on the server. Success and failure both use toasts (the editor
 * collapses on success, so the message can't live on the editor).
 */
/** Amend went out, result unknown (server `ackUnknown`) */
class AmendOutcomeUnknownError extends Error {}

export function useAmendOptionOrder() {
  const invalidate = useOrderInvalidate();
  return useMutation({
    mutationKey: ['option_order_amend'],
    mutationFn: async (req: {
      exchange: ExchangeId;
      /** Account owning this order (the panel row's accountId, #830) */
      accountId: string | undefined;
      symbol: string;
      orderId: string;
      newPrice?: string;
      newQuantity?: string;
    }) => {
      const res = await api.options.orders.amend.$post({ json: req });
      if (!res.ok) {
        const body = await res.json().catch(() => undefined);
        const code = body && 'error' in body ? body.error : undefined;
        /**
         * The exchange call timed out after the amend went out: it may
         * already have taken effect (same as perps' isAmendOutcomeUnknown).
         * Refresh and say "check it", never "failed, try again".
         */
        if (body && 'ackUnknown' in body && body.ackUnknown === true) {
          invalidate();
          throw new AmendOutcomeUnknownError(
            t('perp-amend-outcome-unknown-refreshed'),
          );
        }
        // Already filled/cancelled: the list is stale; refresh too so the row
        // disappears naturally
        if (code === 'order_gone') invalidate();
        throw new Error(amendErrorMessage(res.status, code));
      }
      return res.json();
    },
    onSuccess: () => {
      invalidate();
      toast.success(t('option-order-amended'));
    },
    onError: (e: Error) =>
      e instanceof AmendOutcomeUnknownError
        ? toast.warning(e.message)
        : toast.error(e.message),
  });
}

function closeErrorMessage(status: number, code: string | undefined): string {
  if (code && ORDER_ERROR_TEXT[code]) return ORDER_ERROR_TEXT[code];
  if (status === 429) return t('perp-too-many-requests-please-try-again');
  return t('option-close-failed-v0-please-try-again', {
    v0: code ? t('option-code', { code }) : '',
  });
}

export interface CloseOptionPositionRequest {
  exchange: ExchangeId;
  /** Account owning the position (the panel row's accountId, #830) */
  accountId: string | undefined;
  symbol: string;
  positionSide: 'long' | 'short';
  /**
   * Close quantity (in base); may be less than the position size for a
   * partial close
   */
  baseQty: string;
  contracts?: string;
  marginMode?: 'cross' | 'isolated';
  /**
   * Custom close price (same basis as exchange quotes); defaults to the
   * opponent price, ignored for market
   */
  price?: string;
  /**
   * limit (default, rests until filled) | market (IOC sweeping the book,
   * fills immediately, remainder cancelled automatically)
   */
  execution?: 'limit' | 'market';
}

/**
 * Close the current position (POST /options/positions/close): an order on
 * the opposite side of the position, refreshing orders / assets / positions
 * on success. A limit order shows up in open orders once placed
 * (cancellable / amendable); a market order sweeps the book and fills at
 * once, with the unfilled part cancelled by the exchange, so it never stays
 * in the order list — the two need separate success messages, or users go
 * looking for the order in the list with the wrong expectation.
 *
 * A market close's ack carries the IOC final-state lookup (filledQuantity
 * etc.): accepted ≠ closed (with insufficient book depth, 0 fills still
 * return 200), so the message must be tiered by actual filled quantity, not
 * glossed over with "已提交" (Submitted) — users would read it as "closed",
 * then see the position unchanged and think it's a display bug.
 */
export function useCloseOptionPosition() {
  const invalidate = useOrderInvalidate();
  return useMutation({
    mutationKey: ['option_position_close'],
    mutationFn: async (req: CloseOptionPositionRequest) => {
      // Idempotency key: transport-level resends of one close submit collapse
      // into one order (same semantics as usePlaceNoviceOrder)
      const res = await api.options.positions.close.$post(
        { json: req },
        { headers: { 'Idempotency-Key': crypto.randomUUID() } },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => undefined);
        const code = body && 'error' in body ? body.error : undefined;
        throw new Error(closeErrorMessage(res.status, code));
      }
      return res.json();
    },
    onSuccess: (data, req) => {
      invalidate();
      // The user's own opposite resting orders the server cancelled
      // automatically to avoid self-trading (STP would cancel orders on both
      // sides) (audit R5: both the limit and market paths cancel, so both
      // messages must say so truthfully)
      const conflictNote = data.canceledConflicts
        ? t(
            'option-canceledconflicts-opposing-order-contract-canceled-automatically',
            { canceledConflicts: data.canceledConflicts },
          )
        : '';
      if (req.execution !== 'market') {
        // A limit close is "resting", not "closed": the copy must say where
        // the order went, so users don't think it's settled
        toast.success(
          t('option-close-order-placed-view-cancel-under', {
            conflictNote,
          }),
        );
        return;
      }
      if (data.filledQuantity === undefined) {
        // Final-state lookup failed: fill outcome unknown, fall back to
        // "已提交" (Submitted) and let panel sync converge
        toast.success(
          t('option-market-close-submitted-anything-unfilled-canceled', {
            conflictNote,
          }),
        );
        return;
      }
      const unit = req.contracts ? t('option-contract') : '';
      if (data.status === 'filled') {
        toast.success(
          t('option-market-close-filled-completely-filledquantity-unit', {
            filledQuantity: data.filledQuantity,
            unit,
            v2: data.avgFillPrice
              ? t('option-avg-avgfillprice', {
                  avgFillPrice: data.avgFillPrice,
                })
              : '',
            conflictNote,
          }),
        );
      } else if (Number(data.filledQuantity) > 0) {
        toast.warning(
          t('option-market-close-partially-filled-filledquantity-quantity', {
            filledQuantity: data.filledQuantity,
            quantity: data.quantity,
            unit,
            conflictNote,
          }),
        );
      } else {
        toast.error(
          t('option-market-close-did-not-fill-lack', { conflictNote }),
        );
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/**
 * Status labels for the open-orders panel (unfilled / partially filled /
 * fully filled). The open-orders API only returns the first two; the rest
 * are fallback displays for the moment a cancel/fill happens before the list
 * refreshes.
 */
export const OPEN_ORDER_STATUS_TEXT: Record<
  NoviceOrderResult['status'],
  string
> = {
  pending: t('order-open'),
  open: t('order-open'),
  partiallyFilled: t('order-partially-filled'),
  filled: t('order-filled'),
  canceled: t('order-canceled'),
  rejected: t('order-rejected'),
  expired: t('order-expired'),
};

export const ORDER_STATUS_TEXT: Record<NoviceOrderResult['status'], string> = {
  pending: t('option-submitted-waiting-exchange'),
  open: t('option-resting-waiting-fill'),
  partiallyFilled: t('option-partially-filled'),
  filled: t('option-filled'),
  canceled: t('option-canceled'),
  rejected: t('option-rejected-exchange'),
  expired: t('order-expired'),
};

/**
 * Ack subtitle: status + TTL note. TTL only matters for orders "still
 * resting in the book waiting to fill" — for terminal states (filled /
 * cancelled / rejected / expired), saying "unfilled orders will be
 * cancelled automatically" is noise that users would read as "did it fill
 * or not"; on a partial fill only the remainder is cancelled, and the
 * wording must say so.
 */
export function orderStatusLine(placed: NoviceOrderResult): string {
  const status = ORDER_STATUS_TEXT[placed.status];
  const ttl = placed.ttlMinutes;
  if (!ttl) return status;
  switch (placed.status) {
    case 'pending':
    case 'open':
      return t('option-status-canceled-automatically-if-not-filled', {
        status,
        ttl,
      });
    case 'partiallyFilled':
      return t('option-status-unfilled-remainder-canceled-after-ttl', {
        status,
        ttl,
      });
    default:
      return status;
  }
}

export const TPSL_LEG_NAME = {
  takeProfit: t('perp-take-profit'),
  stopLoss: t('perp-stop-loss'),
} as const;
/**
 * Why strategy rules couldn't be placed natively with the main order. All
 * but the last two are taken over by engine's platform-side conditional
 * order monitoring (protection still in place); the last two mean
 * protection is truly missing and must be displayed distinctly from the
 * former (audit A1/A2).
 */
export const TPSL_DEFER_TEXT: Record<
  NoviceOrderTpslDeferred['reason'],
  string
> = {
  cross_instrument_source: t(
    'option-spot-perp-underlying-trigger-source-cannot',
  ),
  /**
   * Option last price (Discussion #294): same axis as the premium, but the
   * exchange's order-attached TP/SL has no "by the option's own trade price"
   * tier, and placing it as mark price would be a silent track switch.
   * **Deliberately not sharing cross_instrument_source's sentence** — that
   * one says "the trigger source is on another contract", untrue for this
   * source, and users reading it would think they picked the wrong
   * underlying.
   */
  premium_last_source: t('option-option-last-price-trigger-source-runs'),
  // A trigger price entered by price goes into the platform-side conditional
  // order as is, neither converted with the main order nor re-anchored on
  // the average fill price
  absolute_trigger_price: t(
    'tpsl-trigger-entered-price-executed-platform-side',
  ),
  staged_execution: t('option-staged-execution-cannot-attached-exchange-order'),
  trailing_execution: t(
    'option-trailing-execution-cannot-attached-exchange-order',
  ),
  sl_beyond_max_loss: t('option-stop-distance-beyond-premium-cap-maximum'),
  native_attach_unsupported: t('option-exchange-did-not-accept-attached-tp'),
  // Audit M2-8: exchanges have no market orders for options, so "市价执行"
  // (market execution) is always handed to a platform-side IOC sweeping the
  // book
  market_execution: t('option-market-execution-monitored-hoko-which-crosses'),
  // Attached after placement: the order is already at the exchange, with no
  // chance to "attach to the main order", so always platform-side
  post_attach: t('option-attached-after-order-placed-executed-under'),
  // Audit M6: the breakeven ratchet requires both tp/sl legs to execute
  // platform-side; half native, half platform would never reach breakeven
  breakeven_requires_platform: t('option-break-even-stop-enabled-so-all'),
  // Audit M2: both legs must share a carrier. With mixed carriers the two
  // sides don't know about each other — one closes the position while the
  // other stays resting, later closing a newly opened position in the same
  // direction
  carrier_exclusive: t('option-both-legs-one-strategy-must-executed'),
  // Entry trigger orders: the main order itself is sent only when the price
  // is reached, so there's no chance to attach orders to it
  entry_trigger_order: t('option-tp-sl-created-under-hoko-monitoring'),
  // Audit A1: the next two mean protection is truly missing, different in
  // nature from the ones above
  rule_unusable: t('option-strategy-rules-could-not-turned-into'),
  platform_create_failed: t('option-hoko-side-conditional-order-could-not'),
};

const fmtUsd = (n: number, dp = 2) =>
  truncTo(n, dp).toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: dp,
  });

/**
 * Order confirmation dialog (shared by novice/pro): shell behavior per
 * ModalSheet — clicking the backdrop doesn't close it, because an accidental
 * tap would lose freshly entered params or an unread success ack. The whole
 * content scrolls together.
 */
export function OrderConfirmShell({
  onClose,
  /**
   * Pass false while submitting: closing now would make users think the
   * order was cancelled when the request is already on its way
   */
  closable,
  children,
}: {
  onClose: () => void;
  closable: boolean;
  children: ReactNode;
}) {
  return (
    <ModalSheet onClose={onClose} closable={closable} className='md:w-105'>
      <div className='overflow-y-auto px-4.5 pt-2.5 pb-[max(1rem,env(safe-area-inset-bottom))] md:pt-4.5 md:pb-4.5'>
        {children}
      </div>
    </ModalSheet>
  );
}

/**
 * Order success view: rendered from the server ack (market data / candidates
 * under the dialog may already have refreshed via polling)
 */
export function OrderPlacedView({
  placed,
  asset,
  settle,
  coinPrice,
  onClose,
  onViewOrders,
}: {
  placed: NoviceOrderResult;
  asset: OptionUnderlying;
  settle: OptionSettle;
  coinPrice: number;
  onClose: () => void;
  /**
   * Close the dialog and jump to the bottom "当前委托" (Open orders) panel;
   * absent where no panel is mounted, in which case the entry isn't rendered
   */
  onViewOrders?: () => void;
}) {
  const qty = Number(placed.quantity);
  const multiplier = qty > 0 ? Number(placed.baseQty) / qty : 0;
  // The order price is shown as USD per contract: coin-margined quotes are
  // "a fraction of the index price", USD-margined are absolute USD prices
  const pxUsd =
    (settle === 'usd'
      ? Number(placed.price)
      : Number(placed.price) * coinPrice) * multiplier;
  const tpsl = placed.tpsl;

  // Audit A2: deferred legs come in two kinds, displayed completely
  // differently — "taken over platform-side" protection is still in place
  // (executed by engine's conditional order monitoring, visible and
  // cancellable in the panel), while only "not in effect" ones really need
  // watching yourself. sl_beyond_max_loss is an intentional no-op and
  // counts as neither.
  const deferredLegs = tpsl?.deferred ?? [];
  const platformLegs = deferredLegs.filter(
    (d) => d.reason !== 'sl_beyond_max_loss' && isTpslLegProtected(d.reason),
  );
  const unprotectedLegs = deferredLegs.filter(
    (d) => !isTpslLegProtected(d.reason),
  );
  // #1479: single tiers skipped while the rest of their leg was placed — the
  // leg is still monitored (so not in unprotectedLegs), but a tier is missing
  const skippedStages = tpsl?.skippedStages ?? [];
  const tpslHeadline = ((): { text: string; className: string } => {
    const live = [
      ...new Set([
        ...(tpsl?.attached ?? []).map((l) => l.leg),
        ...platformLegs.map((d) => d.leg),
      ]),
    ];
    if (!live.length) {
      return unprotectedLegs.length
        ? { text: t('option-inactive'), className: 'text-destructive' }
        : { text: t('option-could-not-attached'), className: 'text-warning' };
    }
    const names = live.map((l) => TPSL_LEG_NAME[l]).join(joinSep());
    const where = !platformLegs.length
      ? t('option-attached-order')
      : (tpsl?.attached.length ?? 0) > 0
        ? t('option-active-exchange-plus-hoko-monitoring')
        : t('option-executed-under-hoko-monitoring');
    return {
      text: `${names}${where}`,
      className:
        unprotectedLegs.length || skippedStages.length
          ? 'text-warning'
          : 'text-primary',
    };
  })();

  return (
    <>
      <div className='mb-1 flex items-center gap-2 font-bold text-base'>
        {tNodes('option-order-submitted-v0', {
          v0: placed.simulated && (
            <span className='rounded bg-secondary px-1.5 py-0.5 font-semibold text-[10px] text-warning'>
              {t('shell-demo')}
            </span>
          ),
        })}
      </div>
      <div className='mb-3.5 text-[11px] text-muted-foreground'>
        {orderStatusLine(placed)}
      </div>
      <div className='flex flex-col gap-2 rounded-[10px] border border-input bg-background p-3.5 text-[13px]'>
        <div className='flex justify-between'>
          <span className='text-muted-foreground'>{t('order-contract')}</span>
          <span className='font-mono font-semibold text-xs'>
            {placed.ref.symbol}
          </span>
        </div>
        <div className='flex justify-between'>
          <span className='text-muted-foreground'>{t('positions-orders')}</span>
          <span className='font-mono'>
            {tNodes('option-limit-v0-contract-v1-contract-v2', {
              v0: pxUsd > 0 ? `$${fmtUsd(pxUsd)}` : placed.price,
              v1: placed.quantity,
              v2: placed.baseQty,
              asset,
            })}
          </span>
        </div>
        {tpsl ? (
          <div className='flex flex-col gap-1'>
            <div className='flex justify-between'>
              <span className='text-muted-foreground'>{t('tpsl-tp-sl')}</span>
              <span className={tpslHeadline.className}>
                {tpslHeadline.text}
              </span>
            </div>
            {tpsl.deferred.length > 0 && (
              <div className='text-right text-[11px] leading-relaxed'>
                {tpsl.deferred.map((d) => (
                  <div
                    key={d.leg}
                    className={
                      isTpslLegProtected(d.reason)
                        ? 'text-faint'
                        : 'text-warning'
                    }
                  >
                    {tNodes('option-v0-v1', {
                      v0: TPSL_LEG_NAME[d.leg],
                      v1: TPSL_DEFER_TEXT[d.reason],
                    })}
                  </div>
                ))}
                {/* Audit A2: these legs are executed by engine's conditional
                    order monitoring, so protection is still in place — the
                    old copy "暂需自行盯仓" (watch it yourself for now) predates
                    engine and says exactly the opposite of the implementation */}
                {platformLegs.length > 0 && (
                  <div className='text-faint'>
                    {t('option-above-executed-under-hoko-monitoring-view')}
                  </div>
                )}
                {unprotectedLegs.length > 0 && (
                  <div className='font-semibold text-destructive'>
                    {tNodes('option-v0-not-active-need-watch-leg', {
                      v0: unprotectedLegs
                        .map((d) => TPSL_LEG_NAME[d.leg])
                        .join(joinSep()),
                    })}
                  </div>
                )}
              </div>
            )}
            {skippedStages.length > 0 && (
              <div className='text-right font-semibold text-[11px] text-warning leading-relaxed'>
                {skippedStages.map((s) => (
                  <div key={`${s.leg}-${s.stage}`}>{skippedStageText(s)}</div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className='flex justify-between'>
            <span className='text-muted-foreground'>{t('tpsl-tp-sl')}</span>
            <span className='text-muted-foreground'>{t('tpsl-not-set')}</span>
          </div>
        )}
      </div>
      <button
        type='button'
        onClick={onClose}
        className='mt-3.5 w-full rounded-lg bg-primary py-3 font-bold text-[15px] text-primary-foreground hover:brightness-108'
      >
        {t('option-done')}
      </button>
      {onViewOrders && (
        <button
          type='button'
          onClick={onViewOrders}
          className='mt-2 w-full py-1 text-center text-muted-foreground text-xs hover:text-foreground'
        >
          {t('option-see-open-orders-below')}
        </button>
      )}
    </>
  );
}

/**
 * Success view for accepting "到价才发" (sent when price is reached): there's
 * no order on the exchange yet, so it must make clear "the order isn't
 * placed yet and buys only when the price is reached", and point to the
 * "当前委托 · 计划委托" (Open orders · Plan orders) column (view/cancel).
 */
export function OrderScheduledView({
  scheduled,
  onClose,
  onViewConditionals,
}: {
  scheduled: ProOrderScheduledResult;
  onClose: () => void;
  /**
   * Close the dialog and scroll to the bottom panel (the order is in the
   * "当前委托 · 计划委托" (Open orders · Plan orders) column); absent where no
   * panel is mounted, in which case the entry isn't rendered
   */
  onViewConditionals?: () => void;
}) {
  const trigger = scheduled.trigger;
  /**
   * The source name comes from `(source, basis)` together (Issue #296). This
   * used to look only at `basis`, while "标的最新价" (Underlying last price)
   * and "期权标记价" (Option mark price) orders are persisted without basis at
   * all, so both were printed as "指数价 ≥ $…" (Index price ≥ $…) — the
   * acceptance dialog is the one screen where users confirm "what did I just
   * place", and a wrong source name tells them they placed on a different
   * price track. Names live only in `lib/trigger-source-labels`.
   */
  const src = labelOf(trigger);
  /**
   * Premium-axis trigger prices share the order price's basis (the
   * contract's settlement currency, not USD): no `$`, and not through
   * `fmtUsd` — it truncates to 2 places, turning 0.0452 into 0.04, a
   * different price.
   */
  const priceText = isPremiumAxisSource(trigger.source)
    ? trigger.price
    : `$${fmtUsd(Number(trigger.price))}`;
  return (
    <>
      <div className='mb-1 flex items-center gap-2 font-bold text-base'>
        {tNodes('option-buy-trigger-set-v0', {
          v0: scheduled.simulated && (
            <span className='rounded bg-secondary px-1.5 py-0.5 font-semibold text-[10px] text-warning'>
              {t('shell-demo')}
            </span>
          ),
        })}
      </div>
      <div className='mb-3.5 text-[11px] text-muted-foreground'>
        {tNodes('option-nothing-has-submitted-exchange-yet-once', {
          basis: src,
          v1:
            trigger.direction === 'risesTo'
              ? t('option-rises')
              : t('option-falls'),
        })}
      </div>
      <div className='flex flex-col gap-2 rounded-[10px] border border-input bg-background p-3.5 text-[13px]'>
        <div className='flex justify-between'>
          <span className='text-muted-foreground'>{t('order-contract')}</span>
          <span className='font-mono font-semibold text-xs'>
            {scheduled.symbol}
          </span>
        </div>
        <div className='flex justify-between'>
          <span className='text-muted-foreground'>{t('option-trigger')}</span>
          <span className='font-mono text-xs'>
            {src} {trigger.direction === 'risesTo' ? '≥' : '≤'} {priceText}
          </span>
        </div>
        <div className='flex justify-between'>
          <span className='text-muted-foreground'>{t('option-buy-size')}</span>
          <span className='font-mono'>
            {tNodes('option-v0-contract', { v0: scheduled.quantity })}
          </span>
        </div>
        {scheduled.closeAt !== undefined && (
          <div className='flex justify-between'>
            <span className='text-muted-foreground'>
              {t('positions-scheduled-close')}
            </span>
            <span className='font-mono text-xs'>
              {fmtDateMinute(scheduled.closeAt)}
            </span>
          </div>
        )}
        <div className='flex justify-between'>
          <span className='text-muted-foreground'>{t('tpsl-tp-sl')}</span>
          <span
            className={
              scheduled.templateId ? 'text-primary' : 'text-muted-foreground'
            }
          >
            {scheduled.templateId
              ? t('option-strategy-takes-effect-once-trigger-fills')
              : t('tpsl-not-set')}
          </span>
        </div>
      </div>
      <button
        type='button'
        onClick={onClose}
        className='mt-3.5 w-full rounded-lg bg-primary py-3 font-bold text-[15px] text-primary-foreground hover:brightness-108'
      >
        {t('option-done')}
      </button>
      {onViewConditionals && (
        <button
          type='button'
          onClick={onViewConditionals}
          className='mt-2 w-full py-1 text-center text-muted-foreground text-xs hover:text-foreground'
        >
          {t('option-view-cancel-under-open-orders-below')}
        </button>
      )}
    </>
  );
}
