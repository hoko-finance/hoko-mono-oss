import type { Lock, QueueEntry, StateAdapter } from 'chat';

/**
 * In-process state adapter for Chat SDK.
 *
 * Why not the official `@chat-adapter/state-redis`: that package depends on
 * `redis` (node-redis v5), while this repo uses `ioredis` throughout. Pulling
 * in a second Redis client for this little state isn't worth it — the only
 * SDK state this bot actually uses is "don't process the same update twice",
 * and our inbound handling is idempotent by nature:
 * - the `/start <code>` code is redeemed once in **Redis** (that's the truly
 *   cross-process state), so a duplicate delivery can't get the code and
 *   just replies "link expired";
 * - `/stop` sets `enabled` to false; repeating it yields the same result;
 * - we use no thread subscriptions, no streaming, no SDK locks.
 *
 * Also, long-polling runs only on a **single leader instance** (see
 * apps/api's telegram-bot.ts), so inbound never spreads across processes and
 * in-process state is self-consistent.
 *
 * If the bot ever grows cross-instance conversation state (multi-turn
 * dialogs, approval flows), this should be replaced by a real shared
 * implementation rather than growing this in-memory one.
 */
export function createMemoryState(): StateAdapter {
  const values = new Map<string, { value: unknown; expiresAt: number }>();
  const lists = new Map<string, { value: unknown; expiresAt: number }[]>();
  const locks = new Map<string, Lock>();
  const queues = new Map<string, QueueEntry[]>();
  const subscriptions = new Set<string>();

  const alive = (expiresAt: number): boolean =>
    expiresAt === 0 || expiresAt > Date.now();

  const expiry = (ttlMs?: number): number =>
    ttlMs && ttlMs > 0 ? Date.now() + ttlMs : 0;

  const read = (key: string): unknown => {
    const hit = values.get(key);
    if (!hit) return null;
    if (!alive(hit.expiresAt)) {
      values.delete(key);
      return null;
    }
    return hit.value;
  };

  return {
    async connect() {},
    async disconnect() {
      values.clear();
      lists.clear();
      locks.clear();
      queues.clear();
      subscriptions.clear();
    },

    async get<T>(key: string) {
      return read(key) as T | null;
    },
    async set<T>(key: string, value: T, ttlMs?: number) {
      values.set(key, { value, expiresAt: expiry(ttlMs) });
    },
    async delete(key: string) {
      values.delete(key);
    },
    async setIfNotExists(key: string, value: unknown, ttlMs?: number) {
      if (read(key) !== null) return false;
      values.set(key, { value, expiresAt: expiry(ttlMs) });
      return true;
    },

    async appendToList(key, value, options) {
      const list = lists.get(key) ?? [];
      list.push({ value, expiresAt: expiry(options?.ttlMs) });
      const max = options?.maxLength;
      lists.set(key, max && max > 0 ? list.slice(-max) : list);
    },
    async getList<T>(key: string) {
      const list = (lists.get(key) ?? []).filter((e) => alive(e.expiresAt));
      lists.set(key, list);
      return list.map((e) => e.value) as T[];
    },

    async acquireLock(threadId, ttlMs) {
      const held = locks.get(threadId);
      if (held && held.expiresAt > Date.now()) return null;
      const lock: Lock = {
        threadId,
        token: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        expiresAt: Date.now() + ttlMs,
      };
      locks.set(threadId, lock);
      return lock;
    },
    async extendLock(lock, ttlMs) {
      const held = locks.get(lock.threadId);
      // Token mismatch = the lock has changed hands; renewal must fail, or
      // we'd renew someone else's lock
      if (!held || held.token !== lock.token) return false;
      held.expiresAt = Date.now() + ttlMs;
      return true;
    },
    async releaseLock(lock) {
      const held = locks.get(lock.threadId);
      if (held?.token === lock.token) locks.delete(lock.threadId);
    },
    async forceReleaseLock(threadId) {
      locks.delete(threadId);
    },

    async enqueue(threadId, entry, maxSize) {
      const queue = queues.get(threadId) ?? [];
      if (queue.length >= maxSize) return queue.length;
      queue.push(entry);
      queues.set(threadId, queue);
      return queue.length;
    },
    async dequeue(threadId) {
      const queue = queues.get(threadId);
      if (!queue?.length) return null;
      const entry = queue.shift() ?? null;
      if (!queue.length) queues.delete(threadId);
      return entry;
    },
    async queueDepth(threadId) {
      return queues.get(threadId)?.length ?? 0;
    },

    async subscribe(threadId) {
      subscriptions.add(threadId);
    },
    async unsubscribe(threadId) {
      subscriptions.delete(threadId);
    },
    async isSubscribed(threadId) {
      return subscriptions.has(threadId);
    },
  };
}
