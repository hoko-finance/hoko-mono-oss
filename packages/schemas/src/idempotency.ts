import { effectiveTtlMinutes, type ProOrderRequest } from './option-match';

/**
 * **Input construction** of idempotency digests (`orders.request_digest` /
 * `conditional_orders.request_digest`): the same Idempotency-Key with a
 * different payload must return 409, not silently return the old order's
 * ack — with the wrong digest input, this protection is either toothless or
 * kills legitimate retries.
 *
 * Two iron rules:
 * 1. **Build effectiveRequest first (all server defaults applied), then
 *    canonicalize**. In the reverse order, "no ttl passed" and "3 passed
 *    explicitly" compute two digests yet produce the same order, and
 *    legitimate retries are bound to be misjudged as 409.
 * 2. **Exclude server-resolved prices**. The order price for
 *    `ask`/`mark`/`market` is recomputed every time; including it would turn
 *    idempotency into random rejection. Only the `customPrice` the user typed
 *    goes into the digest.
 *
 * `null` and omitted stay distinguishable: canonical only drops `undefined`,
 * **not `null`** (`ttlMinutes: null` = the user explicitly wants no TTL,
 * which differs from omitted being filled with 3).
 *
 * **`accountId` always goes into the digest** (#829): once one exchange can
 * have several bound accounts, the same Idempotency-Key with a different
 * account is two orders — if excluded, the second account's attempt would
 * silently get back the first account's order ack. The value taken is the
 * one **carried in the request**, not the server-resolved one: replay
 * detection on both option order chains comes before account resolution
 * (see replayIfAlreadyPlaced in option-order), when no resolved value exists
 * yet; and when omitted, canonical drops undefined, so digests of old
 * requests without accountId stay byte-identical and in-flight keys don't
 * all 409 at release. When the server itself calls order functions, it can
 * likewise only pass the request value through (see the native attach in
 * perp-position-tpsl).
 *
 * The four perp chains and option close **resolve the account first, then
 * check replay**: a retry without accountId, after the user binds a second
 * account on the same exchange, first hits `account_required` rather than
 * getting back the first ack. So the frontend must carry accountId on every
 * trading request (#830) before multi-account is enabled (#832).
 */

/**
 * Uniform decimal representation of numeric fields: '1.50' and '1.5' must
 * compute the same digest.
 *
 * **Pure string normalization, never through `Number`**: the original was
 * `Number(v).toFixed(12)`, and toFixed(12) flattens every difference past
 * the 12th digit — `1.0000000000001` and `1.0000000000002` got the same
 * digest, so "same Idempotency-Key + different payload" went from "must
 * 409" to "silently return the previous order's ack". That is exactly what
 * the idempotency key exists to prevent. A decimal string here only needs
 * leading zeros, trailing zeros and redundant signs removed; converting to a
 * double buys nothing but lost precision.
 */
function normalizeDecimal(v: string): string {
  const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?\s*$/.exec(v);
  // Anything that isn't a "pure decimal string" (scientific notation, empty
  // string, with units) participates as is: the schema already gates it;
  // don't guess here, and certainly don't let Number turn it into another
  // value
  if (!m || (!m[2] && !m[3])) return v;
  const int = (m[2] ?? '').replace(/^0+/, '');
  const frac = (m[3] ?? '').replace(/0+$/, '');
  if (!int && !frac) return '0'; // '0' / '-0' / '0.000' normalize to one value
  return `${m[1] === '-' ? '-' : ''}${int || '0'}${frac ? `.${frac}` : ''}`;
}

const DECIMAL_KEYS = new Set([
  'customPrice',
  'quantity',
  'price',
  'triggerPrice',
]);

/**
 * Canonical serialization: objects sorted by key, `undefined` keys dropped
 * (`null` kept), known numeric fields with a uniform decimal representation.
 * **Everything included** by default — no allowlist picking fields, since an
 * allowlist inevitably misses fields as they grow (the same key with a
 * switched TP/SL template returning the old order's ack was exactly the
 * consequence of a missed field).
 */
export function canonicalJson(value: unknown, key?: string): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') {
    return JSON.stringify(
      key && DECIMAL_KEYS.has(key) ? normalizeDecimal(value) : value,
    );
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, k)}`)
    .join(',')}}`;
}

/**
 * Pro-mode order request with server defaults applied (the digest's direct
 * input). The trigger source takes only `source`: the `basis` form that once
 * coexisted has been removed at the request layer (#308), and it **never
 * entered the digest plaintext** (it was normalized to `source` before going
 * in back then), so removing it leaves existing idempotency keys
 * byte-identical.
 */
export function effectiveProOrderRequest(
  req: ProOrderRequest,
): Record<string, unknown> {
  const entry = req.entryTrigger;
  return {
    exchange: req.exchange,
    accountId: req.accountId,
    underlying: req.underlying,
    settle: req.settle,
    expiryTs: req.expiryTs,
    symbol: req.symbol,
    quantity: req.quantity,
    orderType: req.orderType ?? 'limit',
    // Plan orders are always GTC (the snapshot has no such field); no default
    // filled in, so as not to invent a difference
    timeInForce: entry ? undefined : (req.timeInForce ?? 'gtc'),
    priceOption: req.priceOption,
    customPrice: req.customPrice,
    ttlMinutes: effectiveTtlMinutes(req),
    templateId: req.templateId,
    closeAt: req.closeAt,
    cancelConflicts: req.cancelConflicts ?? false,
    entryTrigger: entry
      ? {
          source: entry.source,
          price: entry.price,
          execution: entry.execution ?? 'limit',
        }
      : undefined,
  };
}

/**
 * Digest plaintext (api sha256-hashes it into `request_digest`)
 */
export function proOrderDigestInput(req: ProOrderRequest): string {
  return canonicalJson(effectiveProOrderRequest(req));
}

// ---------- Perps ----------

/**
 * Digest plaintext of the three perp write chains. The same two iron rules as
 * options: **apply server defaults first, then canonicalize**, and **exclude
 * server-resolved prices** (perps have no ask/mark resolution; what the user
 * passes is what's used, so all fields go straight in).
 *
 * Why perps need a digest too: clientOrderId is derived from (userId,
 * Idempotency-Key), and hitting the unique constraint is treated as a replay
 * — without comparing request content, the same key with a different
 * contract/side/quantity/leverage would silently get back the previous
 * order's ack; users think the new parameters took effect while nothing was
 * sent.
 */
export function perpOrderDigestInput(req: {
  exchange: string;
  accountId?: string | undefined;
  symbol: string;
  side: string;
  type: string;
  price?: string;
  quantity: string;
  timeInForce?: string;
  marginMode: string;
  leverage?: number;
  reduceOnly?: boolean;
  templateId?: string;
  ttlMinutes?: number;
}): string {
  return canonicalJson({
    kind: 'perp.order',
    exchange: req.exchange,
    accountId: req.accountId,
    symbol: req.symbol,
    side: req.side,
    type: req.type,
    // A market order's price is ignored even if passed; kept out of the
    // digest so as not to invent a difference
    price: req.type === 'limit' ? req.price : undefined,
    quantity: req.quantity,
    // Same for timeInForce: **only limit orders send it to the exchange** (see
    // perp-order's placement branch), so a market order with 'ioc' and without
    // it is the same order. Follow the pass-through basis; otherwise `market`
    // and `market+ioc` differ in digest but behave the same, and legitimate
    // retries are misjudged as 409.
    timeInForce: req.type === 'limit' ? (req.timeInForce ?? 'gtc') : undefined,
    marginMode: req.marginMode,
    // Omitted = keep the exchange's existing setting, which differs from
    // passing an explicit value, so no default is filled in
    leverage: req.leverage,
    reduceOnly: req.reduceOnly ?? false,
    templateId: req.templateId,
    // TTL follows the same pass-through basis as price/timeInForce: **only
    // limit orders persist it** (the schema's refine already rejects the other
    // combinations), so for market orders this is always undefined. Without
    // following the pass-through basis, `market` and `market+ttl` would compute
    // two digests for the same order, and legitimate retries would be misjudged
    // as 409. Perps fill no server defaults, so there's no "normalize then
    // canonicalize" step here — what the user passes is what's used (omitted =
    // no TTL).
    ttlMinutes: req.type === 'limit' ? req.ttlMinutes : undefined,
  });
}

export function perpPlanOrderDigestInput(req: {
  exchange: string;
  accountId?: string | undefined;
  symbol: string;
  side: string;
  quantity: string;
  triggerPrice: string;
  triggerSource: string;
  execution: string;
  price?: string;
  marginMode: string;
  leverage?: number;
  reduceOnly?: boolean;
  templateId?: string;
  ttlMinutes?: number;
}): string {
  return canonicalJson({
    kind: 'perp.plan',
    exchange: req.exchange,
    accountId: req.accountId,
    symbol: req.symbol,
    side: req.side,
    quantity: req.quantity,
    triggerPrice: req.triggerPrice,
    triggerSource: req.triggerSource,
    execution: req.execution,
    price: req.execution === 'limit' ? req.price : undefined,
    marginMode: req.marginMode,
    leverage: req.leverage,
    reduceOnly: req.reduceOnly ?? false,
    templateId: req.templateId,
    // Omitted is dropped by canonicalJson: digests from before the field stay
    ttlMinutes: req.ttlMinutes,
  });
}

/**
 * Close digest. Omitted `quantity` (close all) and an explicit quantity must
 * be distinguishable: the former's actual quantity is computed by the server
 * from the live position, and two replays can compute different amounts —
 * exactly why it needs its own digest value.
 */
export function perpCloseDigestInput(req: {
  exchange: string;
  accountId?: string | undefined;
  symbol: string;
  positionSide?: string;
  marginMode?: string;
  execution: string;
  price?: string;
  quantity?: string;
}): string {
  return canonicalJson({
    kind: 'perp.close',
    exchange: req.exchange,
    accountId: req.accountId,
    symbol: req.symbol,
    positionSide: req.positionSide,
    // The same key switched between "close the cross one / close the isolated
    // one" is two different orders and must 409, not silently replay the old
    // ack. When omitted, canonicalJson drops the undefined key, so existing
    // digests are unaffected
    marginMode: req.marginMode,
    execution: req.execution,
    price: req.execution === 'limit' ? req.price : undefined,
    quantity: req.quantity ?? null,
  });
}

/**
 * Idempotency digest of standalone trailing orders. Omitted and explicit
 * `quantity`/`activationPrice` must be distinguishable (omitted values are
 * computed by the server from the live position/price, and two replays can
 * differ — same reasoning as perpCloseDigestInput's quantity).
 *
 * ⚠️ **The leg type goes in `legKind`, not the `kind` below**: the latter is
 * the digest's type discriminator (`'perp.trail'`, keeping the three chains
 * from crossing), and both named kind would collide on the same object key.
 * That's exactly how `kind` was missed when first added to the request — it
 * wasn't in the digest, so the same Idempotency-Key changing only tp/sl
 * computed an identical string, no 409 was raised, it went to replay, and
 * **returned the previous leg's ack**: the user thought they created a TP
 * leg while nothing was created, and the ack has no kind field, so they
 * couldn't notice.
 *
 * The **raw value** is sent, not `?? 'sl'`: `canonicalJson` drops undefined,
 * so old callers not passing kind compute byte-identical strings and
 * in-flight idempotency keys don't all 409 at release. The cost is that
 * "explicitly passing 'sl'" and "not passing" compute two digests — same
 * semantics but a false conflict once; clients either always pass it or
 * never do, so it can't really be hit.
 */
export function perpTrailOrderDigestInput(req: {
  exchange: string;
  accountId?: string | undefined;
  symbol: string;
  /** Whether the leg is TP or SL (omitted = server persists as 'sl') */
  kind?: string;
  positionSide?: string;
  marginMode?: string;
  quantity?: string;
  triggerSource: string;
  activationPrice?: string;
  /**
   * Hard stop line (#225). Must go into the digest: otherwise the same
   * Idempotency-Key changing only the floor computes an identical string,
   * goes to replay and returns the previous leg's ack — the user thinks the
   * floor is set while it isn't (the same failure as legKind missing from the
   * digest above). When omitted canonicalJson drops it, so old callers'
   * strings are unchanged.
   */
  hardStopPrice?: string;
  callback: { type: string; value: string };
  execution: string;
  limitOffsetPct?: string;
  limitOffsetAbs?: string;
}): string {
  return canonicalJson({
    kind: 'perp.trail',
    exchange: req.exchange,
    accountId: req.accountId,
    symbol: req.symbol,
    legKind: req.kind,
    positionSide: req.positionSide,
    marginMode: req.marginMode,
    quantity: req.quantity,
    triggerSource: req.triggerSource,
    activationPrice: req.activationPrice,
    hardStopPrice: req.hardStopPrice,
    callback: { type: req.callback.type, value: req.callback.value },
    execution: req.execution,
    limitOffsetPct: req.execution === 'limit' ? req.limitOffsetPct : undefined,
    limitOffsetAbs: req.execution === 'limit' ? req.limitOffsetAbs : undefined,
  });
}
