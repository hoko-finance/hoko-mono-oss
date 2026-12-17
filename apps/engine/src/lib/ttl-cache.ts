/**
 * In-process short-TTL read cache (Issue #745; first caller is the template
 * propagation worker).
 *
 * Caches **successful** values only: when `load` throws, the error propagates
 * as is and nothing is cached — the next call simply retries. Caching a
 * failure would amplify one market-data blip into every order failing for the
 * whole TTL, exactly what a cache should avoid.
 *
 * Entry count is capped: on write, expired entries are swept first; if still
 * over the cap, the oldest by insertion order is dropped (Map iteration order
 * is insertion order). The propagation worker is long-running and keys are an
 * open set like "exchange + env + instrument", so no cap means a slow leak.
 *
 * No in-flight dedupe: callers process items serially, so there is no
 * same-key concurrency.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; at: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 500,
    private readonly now: () => number = Date.now,
  ) {}

  async get(key: string, load: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value;
    const value = await load();
    this.set(key, value);
    return value;
  }

  private set(key: string, value: V): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const t = this.now();
      for (const [k, e] of this.entries) {
        if (t - e.at >= this.ttlMs) this.entries.delete(k);
      }
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { value, at: this.now() });
  }
}
