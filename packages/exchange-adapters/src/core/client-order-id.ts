import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_EDITION, type HokoEdition } from '@hoko/schemas';

/**
 * Version prefix of the business clientOrderId (#893).
 *
 * Orders placed by the open-source edition must be distinguishable from the
 * hosted edition's (fee-share reconciliation, after-the-fact troubleshooting).
 * OKX's `tag` is taken by the broker code, Bitget's attribution goes in a
 * request header, and Deribit's `label` is the clientOrderId — none of the
 * three has a common "memo" slot, so **the prefix is the memo**.
 *
 * - `cloud` = `hk`: the prefix used all along; existing orders and past
 *   troubleshooting records all carry it, so it can't change.
 * - `oss` = `ho`: also two lowercase letters, so length and charset are
 *   unchanged — OKX `stripBrokerPrefix` strips only by broker code, and the
 *   length budgets of Deribit label and Bitget clientOid are unaffected.
 *   `ho` rather than two letters unrelated to `hk`: the leading `h` lets you
 *   spot "a Hoko-family order" at a glance in the exchange's order list, and
 *   the second letter `o` (open) looks nothing like `k`, so they won't be
 *   misread. It doesn't clash with other prefixes in the codebase either:
 *   plan orders' local idempotency key is `ce` (conditional-orders.ts).
 */
export const CLIENT_ORDER_ID_PREFIXES = {
  cloud: 'hk',
  oss: 'ho',
} as const satisfies Record<HokoEdition, string>;

/**
 * This process's prefix. Defaults to the seam file's default edition, so
 * entry points that never call {@link setClientOrderIdEdition} (one-off
 * scripts, unit tests) still get the prefix this build should have; api /
 * engine inject it once after parsing `HOKO_EDITION` in their `env.ts` — no
 * scattered env reads at call sites.
 */
let prefix: string = CLIENT_ORDER_ID_PREFIXES[DEFAULT_EDITION];

export function setClientOrderIdEdition(edition: HokoEdition): void {
  prefix = CLIENT_ORDER_ID_PREFIXES[edition];
}

export function clientOrderIdPrefix(): string {
  return prefix;
}

/**
 * Business clientOrderId: 2-char prefix + base36 ms timestamp (8 chars; no
 * carry until 2059) + 4 hex = **14 alphanumeric chars**. OKX clOrdId is
 * capped at 32 and the broker prefix (≤16; see broker-code.ts) takes a slice:
 * 14 + 16 = 30 leaves 2 chars of headroom; Deribit label is capped at 64.
 *
 * Only this one definition is allowed repo-wide (scanned by
 * `tests/client-order-id-single-source.test.ts`): previously api had two,
 * engine one, and propagation-worker inlined another — the prefix was
 * hard-coded in four places.
 */
export function generateClientOrderId(): string {
  return `${prefix}${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
}

/**
 * Audit M1: client idempotency key → deterministic clientOrderId.
 * The same (Idempotency-Key, user) always yields the same id; a replayed
 * request hitting the orders.clientOrderId unique constraint reads back the
 * existing order row and returns the same ack (see api
 * executeOptionOrder), so network retries / double clicks no longer become a
 * second real order.
 * userId is mixed in before hashing: idempotency keys are client-chosen and
 * must not collide with or probe each other across users.
 * Same length as generateClientOrderId (14 alphanumeric chars).
 */
export function derivedClientOrderId(userId: string, key: string): string {
  const digest = createHash('sha256')
    .update(`${key}:${userId}`)
    .digest('hex')
    .slice(0, 12);
  return `${prefix}${digest}`;
}

/**
 * Longest clientOrderId any generation may have: OKX clOrdId is capped at 32
 * and the broker prefix takes up to 16 of it (`OKX_BROKER_CODE_RE`). Bitget
 * clientOid is also capped at 32 (broker goes in a header) and Deribit label
 * at 64, so 16 fits all three.
 */
export const CLIENT_ORDER_ID_MAX = 16;

/** Chars a cut keeps in front: the edition prefix (`CLIENT_ORDER_ID_PREFIXES`) */
const CUT_AFTER = 2;

/**
 * Per-attempt clientOrderId of a conditional order (#1545). Generation 0 is
 * the pre-generated base; later generations append `r` + the generation in
 * base36.
 *
 * Why not the old decimal `r${n}`: the base is 14 chars, so decimal fits only
 * up to `r9`. The generation counter is monotonic for the leg's whole life
 * and survives reactivation (a price-band rejection loop retires 5 per
 * round), so `r10` was reachable — OKX then rejected the clOrdId locally as
 * invalid and the stop leg was written `failed`. Base36 is identical for
 * 1–9 (orders already on exchanges keep matching) and stays at 2 chars up to
 * generation 35.
 *
 * Past that the base gives way, cut so the result stays at
 * {@link CLIENT_ORDER_ID_MAX}. **Where** it is cut matters (#1572): the base
 * is `prefix (2) + base36 ms timestamp (8) + random hex (4)`, and legs of one
 * group are created in the same millisecond, so their bases differ only in
 * the random tail. Cutting from the right (#1545) dropped that tail first —
 * two sibling legs at the same generation then collided whenever their first
 * 3 random chars matched (1 in 4096 a pair), and the generation's lookup
 * (by clientOrderId) could claim the other leg's close. So the cut takes the
 * chars **right after the prefix** instead: the timestamp's high digits,
 * which change once in decades and tell nobody apart; the prefix (the
 * edition's memo) and the random tail stay. A truncated id still can't equal
 * an untruncated one of the same length (the `r` lands where an untruncated
 * id has a base char), so ids stay unique per leg. Truncated ids no longer
 * start with the full base; that only matters to the legacy `LIKE base||'r%'`
 * lineage in tpsl-domain, which serves rows written before
 * `orders.conditional_order_id` existed — every child order placed since
 * carries that column.
 *
 * Only this one definition exists (engine's executors import it); lookups of
 * "this generation's order" go through {@link attemptClientOrderIdAliases}
 * so a row written by an earlier form is still recognized.
 */
export function attemptClientOrderId(base: string, attempt: number): string {
  if (attempt === 0) return base;
  const suffix = `r${attempt.toString(36)}`;
  const over = base.length + suffix.length - CLIENT_ORDER_ID_MAX;
  if (over <= 0) return base + suffix;
  if (base.length - CUT_AFTER < over) {
    return (
      base.slice(0, Math.max(0, CLIENT_ORDER_ID_MAX - suffix.length)) + suffix
    );
  }
  return base.slice(0, CUT_AFTER) + base.slice(CUT_AFTER + over) + suffix;
}

/**
 * Every id generation `attempt` may have been placed under: the current form
 * first, then the earlier ones where they differ —
 * - generation ≥ 36: the #1545 form that cut the random tail (#1572);
 * - generation ≥ 10: the pre-#1545 decimal `r${n}` — Bitget / Deribit
 *   accepted those longer ids.
 * A row written before a deploy can still be this generation's in-flight
 * order; recovery that looked up only the new form would miss it and place
 * a second close.
 */
export function attemptClientOrderIdAliases(
  base: string,
  attempt: number,
): readonly string[] {
  const current = attemptClientOrderId(base, attempt);
  const out = [current];
  if (attempt > 0) {
    const suffix = `r${attempt.toString(36)}`;
    const tailCut =
      base.slice(0, Math.max(0, CLIENT_ORDER_ID_MAX - suffix.length)) + suffix;
    if (base.length + suffix.length > CLIENT_ORDER_ID_MAX) out.push(tailCut);
  }
  const legacy = attempt === 0 ? base : `${base}r${attempt}`;
  if (!out.includes(legacy)) out.push(legacy);
  return out;
}
