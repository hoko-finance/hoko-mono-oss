import { createHash } from 'node:crypto';

/**
 * How private clients hold plaintext credentials (Issue #682). Three
 * measures, all defense in depth — no call site actually prints them like
 * this today, but credentials always end up in logs via some line written
 * "in passing":
 */

/**
 * ① Credential fields on the instance: invisible to serialization and
 * printing.
 *
 * TS's constructor parameter property `private readonly credentials` is a
 * plain own property at runtime: `JSON.stringify(client)`,
 * `console.log(client)`, or putting the client into logger meta sends
 * apiSecret / passphrase / token out wholesale (`private` is compile-time
 * only). Two layers:
 * - **non-enumerable**: blocks `JSON.stringify` and `Object.keys` / spread;
 * - **custom inspect** (`Symbol.for('nodejs.util.inspect.custom')`, i.e.
 *   `Bun.inspect.custom`): Bun.inspect / console.log **print even
 *   non-enumerable own properties** (tested), so changing the descriptor
 *   alone doesn't stop it; when printing, swap in a view with only the
 *   enumerable fields, showing hidden fields as `[redacted]`.
 * Inside the instance `this.credentials` reads and writes as usual. A field
 * that has no value yet (e.g. Deribit's `accessToken` before the first token
 * exchange) is also defined non-enumerable up front: later assignments keep
 * that descriptor and don't turn enumerable again.
 */
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');
/** Accumulates hidden field names across repeated calls on one instance */
const HIDDEN = Symbol('hoko.hiddenSecretFields');

export function hideSecretFields(target: object, ...keys: string[]): void {
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, {
      value: desc?.value,
      writable: desc?.writable ?? true,
      configurable: true,
      enumerable: false,
    });
  }
  const hidden = new Set([
    ...keys,
    ...(((target as Record<symbol, unknown>)[HIDDEN] as string[]) ?? []),
  ]);
  Object.defineProperty(target, HIDDEN, {
    value: [...hidden],
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(target, INSPECT_CUSTOM, {
    value(this: Record<string, unknown>) {
      const view: Record<string, unknown> = {};
      for (const k of Object.keys(this)) view[k] = this[k];
      for (const k of hidden) view[k] = '[redacted]';
      return view;
    },
    configurable: true,
    enumerable: false,
  });
}
/**
 * ② Module-level cache keys use a hash prefix of the apiKey, not the
 * plaintext apiKey.
 *
 * Caches like account mode are bucketed per key (different users must not
 * mix), and used to build keys straight from the apiKey: engine is a
 * long-running process, so every key ever used stayed in plaintext in the
 * Map's keys until process exit, one search away in a heap dump. OKX's apiKey
 * is itself treated as a credential (it's uuid-shaped; redaction relies on
 * registration, not shape). A 96-bit prefix is enough to bucket without
 * collisions, and is irreversible.
 */
export function credentialCacheId(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 24);
}

/**
 * Max entries per key-bucketed cache (far more than the number of active
 * accounts)
 */
export const CREDENTIAL_CACHE_MAX = 4096;

/**
 * ③ Expiring per-key caches are bounded on write: over the cap, first purge
 * expired entries, then if still over, drop the oldest in insertion order.
 * These Maps used to only set and never delete, growing without bound in
 * long-running processes with "every key ever used".
 */
export function setBounded<V extends { exp: number }>(
  cache: Map<string, V>,
  key: string,
  value: V,
  max = CREDENTIAL_CACHE_MAX,
): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size <= max) return;
  const now = Date.now();
  for (const [k, v] of cache) if (v.exp <= now) cache.delete(k);
  for (const k of cache.keys()) {
    if (cache.size <= max) break;
    cache.delete(k);
  }
}
