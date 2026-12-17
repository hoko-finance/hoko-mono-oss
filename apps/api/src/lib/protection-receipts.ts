import { createHash } from 'node:crypto';
import { redis } from './redis';

/**
 * Idempotent receipts of the protection-set editors (#957 position set,
 * #1674 in-flight set): one store, one digest rule, one TTL, so the two
 * endpoints can't drift on what "the same request" means.
 *
 * - **same key, same content** → the stored receipt, as is (partial results
 *   such as `migrate_unknown` included: a replay never re-orchestrates);
 * - **same key, different content** → 409 `idempotency_conflict`, never the
 *   old receipt silently (same basis as order idempotency);
 * - only receipts are stored (an `ok: true` answer, whatever its items say);
 *   a rejection isn't, so a replay of one re-runs and gets its own answer.
 *
 * Each endpoint has its own key namespace: a key reused across the two would
 * otherwise read the other's receipt as a digest mismatch.
 */

/**
 * Receipt retention: much longer than any frontend retry window; once
 * expired, the same key is handled as a new request
 */
export const PROTECTION_RECEIPT_TTL_S = 24 * 3600;

type StoredReceipt<R> = { digest: string; receipt: R };

export type ReceiptReplay<R> =
  | { ok: true; receipt: R }
  | { ok: false; status: 409; error: 'idempotency_conflict' };

export interface ProtectionReceiptStore<
  Req extends { idempotencyKey?: string | undefined },
  R,
> {
  /** Redis key of one (user, idempotency key) */
  key(userId: string, idempotencyKey: string): string;
  /**
   * Whether a stored receipt can be replayed for this request (pure; unit
   * tests pin "same key returns the same receipt without re-running")
   */
  replayFromStored(raw: string | null, req: Req): ReceiptReplay<R> | undefined;
  /** Storage shape of a receipt (exported for test fixtures) */
  storedReceiptOf(req: Req, receipt: R): string;
  /** No key on the request → nothing to replay. Redis errors propagate */
  read(userId: string, req: Req): Promise<ReceiptReplay<R> | undefined>;
  /**
   * Best effort: a failed write only means a replay re-runs (and meets the
   * endpoint's own downstream guards), it doesn't change this answer
   */
  store(userId: string, req: Req, receipt: R): Promise<void>;
}

export function protectionReceiptStore<
  Req extends { idempotencyKey?: string | undefined },
  R,
>(namespace: string, logTag: string): ProtectionReceiptStore<Req, R> {
  const key = (userId: string, idempotencyKey: string) =>
    `${namespace}:${userId}:${idempotencyKey}`;
  const digest = (req: Req) => {
    const { idempotencyKey: _k, ...rest } = req;
    return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
  };
  const replayFromStored = (
    raw: string | null,
    req: Req,
  ): ReceiptReplay<R> | undefined => {
    if (!raw) return undefined;
    const stored = JSON.parse(raw) as StoredReceipt<R>;
    if (stored.digest !== digest(req)) {
      return { ok: false, status: 409, error: 'idempotency_conflict' };
    }
    return { ok: true, receipt: stored.receipt };
  };
  const storedReceiptOf = (req: Req, receipt: R) => {
    const value: StoredReceipt<R> = { digest: digest(req), receipt };
    return JSON.stringify(value);
  };
  return {
    key,
    replayFromStored,
    storedReceiptOf,
    async read(userId, req) {
      if (!req.idempotencyKey) return undefined;
      return replayFromStored(
        await redis.get(key(userId, req.idempotencyKey)),
        req,
      );
    },
    async store(userId, req, receipt) {
      if (!req.idempotencyKey) return;
      await redis
        .set(
          key(userId, req.idempotencyKey),
          storedReceiptOf(req, receipt),
          'EX',
          PROTECTION_RECEIPT_TTL_S,
        )
        .catch((e) => {
          console.warn(
            `[${logTag}] receipt store failed user=${userId}: ${e instanceof Error ? e.message : e}`,
          );
        });
    },
  };
}
