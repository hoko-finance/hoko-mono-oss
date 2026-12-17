/**
 * The market-data proxy's own TTL cache (#2283), apart from lib/market.ts'
 * `cached`: entries here are **per user** (a vendor's free tier licenses the
 * key holder alone, so one user's answer is never served to another) and
 * some are large (Alpaca's equity list is ~14k rows) — in the shared store
 * they would push out the perps page's hot entries.
 *
 * Same single-flight rule as `cached`: concurrent misses on one key make one
 * upstream call — which matters doubly here, since each Massive call spends
 * one of the key's 5 a minute. Failures are not cached.
 */

const MAX_ENTRIES = 500;
const store = new Map<string, { exp: number; value: unknown }>();
const inflight = new Map<string, Promise<unknown>>();

function evictForInsert(now: number): void {
  if (store.size < MAX_ENTRIES) return;
  for (const [k, v] of store) if (v.exp <= now) store.delete(k);
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export async function cachedPerUser<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const hit = store.get(key);
  if (hit && hit.exp > Date.now()) return hit.value as T;
  const pending = inflight.get(key);
  if (pending !== undefined) return (await pending) as T;
  const task = fn()
    .then((value) => {
      const now = Date.now();
      if (store.delete(key) === false) evictForInsert(now);
      store.set(key, { exp: now + ttlMs, value });
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, task);
  return (await task) as T;
}

/**
 * Drops every entry of one user (a key saved, deleted or re-routed: what was
 * fetched with the old key or from the old source must not be served on)
 */
export function forgetUser(userId: string): void {
  const prefix = `${userId}:`;
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
}
