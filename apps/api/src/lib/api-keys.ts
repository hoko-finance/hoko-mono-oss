import { createHash, randomBytes } from 'node:crypto';
import { schema } from '@hoko/db';
import {
  API_KEY_DEFAULT_EXPIRY_DAYS,
  API_KEY_DISPLAY_PREFIX_LEN,
  API_KEY_MAX_PER_USER,
  API_KEY_PREFIX,
  API_KEY_RANDOM_BYTES,
  API_KEY_RE,
  type ApiKeyAuthErrorCode,
  type ApiKeyCreated,
  type ApiKeyCreateRequest,
  type ApiKeyScope,
  type ApiKeyView,
  normalizeApiKeyScopes,
} from '@hoko/schemas';
import { and, count, desc, eq, isNull } from 'drizzle-orm';
import { db } from './db';

const { apiKeys, users } = schema;

/**
 * Hoko API Keys (#2182): storage and verification. Routes are in
 * routes/api-keys.ts (management, Privy login) and the check every agent
 * request passes is middleware/api-key.ts.
 *
 * ## The plaintext
 * Generated here, returned by `createApiKey` once, and never stored, logged
 * or reported: only `sha256(key)` reaches the database. A lost key can't be
 * shown again — the user revokes it and creates another.
 *
 * ## Ownership
 * Every management read and write filters by `user_id`; someone else's key
 * is reported exactly like one that doesn't exist (404), so ids can't be
 * probed.
 */

type Row = typeof apiKeys.$inferSelect;

const DAY_MS = 86_400_000;

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** A fresh key: `hk_` + 32 random bytes as base64url (unpadded) */
export function generateApiKey(): string {
  return (
    API_KEY_PREFIX + randomBytes(API_KEY_RANDOM_BYTES).toString('base64url')
  );
}

function toView(row: Row): ApiKeyView {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes,
    createdAt: row.createdAt.getTime(),
    lastUsedAt: row.lastUsedAt?.getTime() ?? null,
    expiresAt: row.expiresAt?.getTime() ?? null,
  };
}

/**
 * The user's un-revoked keys, newest first. Expired ones stay listed (with
 * their `expiresAt`) until revoked: they still count toward the cap, and the
 * user should see why.
 */
export async function listApiKeys(userId: string): Promise<ApiKeyView[]> {
  const rows = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)))
    .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
  return rows.map(toView);
}

export type CreateApiKeyResult =
  | { ok: true; key: ApiKeyCreated }
  | { ok: false; status: 409; error: 'api_key_limit'; limit: number };

/**
 * Create a key; past `API_KEY_MAX_PER_USER` un-revoked keys it's refused.
 * The count and the insert run under a lock on the user's row: two creates
 * sent at once would otherwise both count 9 and both insert.
 *
 * `now` is a parameter only so tests can mint an already-expired key.
 */
export async function createApiKey(
  userId: string,
  req: ApiKeyCreateRequest,
  now: Date = new Date(),
): Promise<CreateApiKeyResult> {
  const days =
    req.expiresInDays === undefined
      ? API_KEY_DEFAULT_EXPIRY_DAYS
      : req.expiresInDays;
  const plaintext = generateApiKey();
  return db.transaction(async (tx): Promise<CreateApiKeyResult> => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    const [held] = await tx
      .select({ n: count() })
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)));
    if ((held?.n ?? 0) >= API_KEY_MAX_PER_USER) {
      return {
        ok: false,
        status: 409,
        error: 'api_key_limit',
        limit: API_KEY_MAX_PER_USER,
      };
    }
    const [row] = await tx
      .insert(apiKeys)
      .values({
        userId,
        name: req.name,
        prefix: plaintext.slice(0, API_KEY_DISPLAY_PREFIX_LEN),
        keyHash: hashApiKey(plaintext),
        scopes: normalizeApiKeyScopes(req.scopes),
        createdAt: now,
        expiresAt:
          days === null ? null : new Date(now.getTime() + days * DAY_MS),
      })
      .returning();
    if (!row) throw new Error('api_keys insert returned no row');
    return { ok: true, key: { ...toView(row), key: plaintext } };
  });
}

/**
 * Revoke (soft: `revoked_at` is written, the row stays for the record).
 * false = no such un-revoked key of this user — someone else's, unknown or
 * already revoked, all answered alike.
 */
export async function revokeApiKey(
  userId: string,
  id: string,
): Promise<boolean> {
  const rows = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(apiKeys.id, id),
        eq(apiKeys.userId, userId),
        isNull(apiKeys.revokedAt),
      ),
    )
    .returning({ id: apiKeys.id });
  return rows.length > 0;
}

export type ApiKeyPrincipal = {
  apiKeyId: string;
  userId: string;
  scopes: ApiKeyScope[];
  /**
   * The owner's Privy DID, **for error reports only** (#2183): every other
   * report files a person under their DID (requireAuth, engine's
   * telemetry-context), so `/agent/v1` errors go under the same identity
   * rather than a second one keyed by users.id. Never resolve a user from
   * it — the key's routes take `userId`, and `requireApiKey` deliberately
   * puts no `privyDid` on the context
   */
  ownerDid: string;
};

export type AuthenticateApiKeyResult =
  | ({ ok: true } & ApiKeyPrincipal)
  | { ok: false; error: ApiKeyAuthErrorCode };

/**
 * Resolve a presented key. Anything not shaped like a key we issue is
 * rejected before the database is asked. Revocation is checked before
 * expiry: "you revoked this" is the more useful answer when both hold.
 */
export async function authenticateApiKey(
  presented: string | undefined,
  now: Date = new Date(),
): Promise<AuthenticateApiKeyResult> {
  if (!presented || !API_KEY_RE.test(presented)) {
    return { ok: false, error: 'invalid_api_key' };
  }
  const [row] = await db
    .select({
      id: apiKeys.id,
      userId: apiKeys.userId,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      revokedAt: apiKeys.revokedAt,
      // Same lookup, no second query: user_id is the FK, users.id the PK
      ownerDid: users.privyDid,
    })
    .from(apiKeys)
    .innerJoin(users, eq(users.id, apiKeys.userId))
    .where(eq(apiKeys.keyHash, hashApiKey(presented)));
  if (!row) return { ok: false, error: 'invalid_api_key' };
  if (row.revokedAt) return { ok: false, error: 'api_key_revoked' };
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, error: 'api_key_expired' };
  }
  return {
    ok: true,
    apiKeyId: row.id,
    userId: row.userId,
    scopes: row.scopes,
    ownerDid: row.ownerDid,
  };
}

/**
 * One key of the user's, as `/agent/v1/me` shows the key making the request.
 * Revoked keys included: a request that got here was authenticated a moment
 * ago, and a revocation in between is the next request's 401
 */
export async function getApiKeyView(
  userId: string,
  id: string,
): Promise<ApiKeyView | undefined> {
  const [row] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId)));
  return row ? toView(row) : undefined;
}

/**
 * `last_used_at` is for the user's "is someone using this key" glance, so
 * minute resolution is plenty — and writing it on every request would turn
 * each agent read into a write. Remembered per process: with several api
 * instances a key may be written a few extra times a minute, which is
 * harmless.
 */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;
const lastUsedWrites = new Map<string, number>();

/**
 * Record a use of the key, at most once a minute per key. Returns whether a
 * write was issued (resolves after it lands); a failed write is logged and
 * forgotten so the next request retries it — never thrown, a bookkeeping
 * column must not fail the read it rides on.
 */
export async function touchApiKeyLastUsed(
  apiKeyId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const last = lastUsedWrites.get(apiKeyId);
  if (last !== undefined && now - last < LAST_USED_WRITE_INTERVAL_MS) {
    return false;
  }
  lastUsedWrites.set(apiKeyId, now);
  // Bounded: drop entries older than the interval once the map grows (they
  // would write on the next use anyway)
  if (lastUsedWrites.size > 10_000) {
    for (const [k, t] of lastUsedWrites) {
      if (now - t >= LAST_USED_WRITE_INTERVAL_MS) lastUsedWrites.delete(k);
    }
  }
  try {
    await db
      .update(apiKeys)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(apiKeys.id, apiKeyId));
  } catch (e) {
    lastUsedWrites.delete(apiKeyId);
    console.error(
      `[api-keys] last_used_at 写入失败 id=${apiKeyId}：${e instanceof Error ? e.message : e}`,
    );
  }
  return true;
}
