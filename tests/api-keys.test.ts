/**
 * Hoko API Keys (#2182): **real-database integration** for api's storage and
 * the `requireApiKey` middleware — create → authenticate → revoke, expiry,
 * scopes, ownership, the per-user cap, and that neither the plaintext nor
 * the hash ever comes back out. The DB group skips when the database is
 * unreachable; red outright under `REQUIRE_TEST_INFRA=1`.
 *
 * Why a real database: the key is looked up by its hash through a unique
 * index, revocation and expiry are column states, and the cap rests on a
 * row lock — a fake store would test none of it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  API_KEY_MAX_PER_USER,
  API_KEY_RE,
  apiKeyCreateRequest,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'api-keys',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'Hoko API Key（#2182）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000002182';
const OTHER = '00000000-0000-4000-8000-000000012182';
const FULL = '00000000-0000-4000-8000-000000022182';
const GONE = '00000000-0000-4000-8000-000000032182';

type Lib = typeof import('../apps/api/src/lib/api-keys');
type Mw = typeof import('../apps/api/src/middleware/api-key');
let lib: Lib;
let app: Hono;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const user of [USER, OTHER, FULL, GONE]) {
    await db.execute(sql`delete from hoko.api_keys where user_id = ${user}`);
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:api-keys-2182' },
      { id: OTHER, privyDid: 'test:api-keys-2182-other' },
      { id: FULL, privyDid: 'test:api-keys-2182-full' },
      { id: GONE, privyDid: 'test:api-keys-2182-gone' },
    ),
  );
  lib = await import('../apps/api/src/lib/api-keys');
  const { requireApiKey }: Mw = await import(
    '../apps/api/src/middleware/api-key'
  );
  const echo = (c: {
    var: { userId: string; apiKeyId: string; scopes: readonly string[] };
    json: (v: unknown) => Response;
  }) =>
    c.json({
      userId: c.var.userId,
      apiKeyId: c.var.apiKeyId,
      scopes: c.var.scopes,
      privyDid: (c.var as { privyDid?: string }).privyDid ?? null,
    });
  // The shape #2183 mounts: router-wide `read`, `read:notes` on top for
  // one route (stacked — must authenticate and count once)
  const agent = new Hono()
    .use('*', requireApiKey('read'))
    .get('/me', echo)
    .get('/notes', requireApiKey('read:notes'), echo);
  app = new Hono().route('/agent/v1', agent);
});

afterAll(async () => {
  await cleanup();
});

async function mustCreate(user: string, req: unknown, now?: Date) {
  // Through the request schema, as the route does (trimming, scope enum)
  const r = await lib.createApiKey(user, apiKeyCreateRequest.parse(req), now);
  if (!r.ok) throw new Error(`create failed: ${r.error}`);
  return r.key;
}

async function call(path: string, auth?: string) {
  const res = await app.request(`/agent/v1${path}`, {
    headers: auth ? { Authorization: auth } : {},
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

describe.skipIf(!DB_UP)('Hoko API Keys (#2182)', () => {
  test('create → the key passes the middleware → revoke → 401 api_key_revoked', async () => {
    const k = await mustCreate(USER, { name: '  Claude  ' });
    expect(k.key).toMatch(API_KEY_RE);
    expect(k.prefix).toBe(k.key.slice(0, 12));
    expect(k.name).toBe('Claude');
    expect(k.scopes).toEqual(['read']);
    // Default lifetime 90 days
    expect(k.expiresAt).toBe(k.createdAt + 90 * 86_400_000);
    expect(k.lastUsedAt).toBeNull();

    const ok = await call('/me', `Bearer ${k.key}`);
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({
      userId: USER,
      apiKeyId: k.id,
      scopes: ['read'],
      // Never a Privy identity: existing routes can't be reached with it
      privyDid: null,
    });

    expect(await lib.revokeApiKey(USER, k.id)).toBe(true);
    const revoked = await call('/me', `Bearer ${k.key}`);
    expect(revoked).toEqual({
      status: 401,
      json: { error: 'api_key_revoked' },
    });
    // Revoked keys leave the list but the row stays
    expect((await lib.listApiKeys(USER)).map((v) => v.id)).not.toContain(k.id);
    const [row] = (await conn().execute(
      sql`select revoked_at from hoko.api_keys where id = ${k.id}`,
    )) as unknown as { revoked_at: Date | null }[];
    expect(row?.revoked_at).not.toBeNull();
    // A second revoke finds nothing to revoke
    expect(await lib.revokeApiKey(USER, k.id)).toBe(false);
  });

  test('missing, malformed and unknown keys are 401 invalid_api_key', async () => {
    const unknown = `hk_${'B'.repeat(43)}`;
    for (const auth of [
      undefined,
      'Bearer ',
      'Bearer hk_short',
      `Basic ${unknown}`,
      `Bearer ${unknown}`,
    ]) {
      expect(await call('/me', auth)).toEqual({
        status: 401,
        json: { error: 'invalid_api_key' },
      });
    }
  });

  test('an expired key is 401 api_key_expired; never-expiring keys have no expiresAt', async () => {
    const longAgo = new Date(Date.now() - 400 * 86_400_000);
    const k = await mustCreate(
      USER,
      { name: 'old', expiresInDays: 365 },
      longAgo,
    );
    expect(await call('/me', `Bearer ${k.key}`)).toEqual({
      status: 401,
      json: { error: 'api_key_expired' },
    });
    // Expired but un-revoked keys stay listed (and count toward the cap)
    expect((await lib.listApiKeys(USER)).map((v) => v.id)).toContain(k.id);

    const forever = await mustCreate(USER, {
      name: 'forever',
      expiresInDays: null,
    });
    expect(forever.expiresAt).toBeNull();
    expect((await call('/me', `Bearer ${forever.key}`)).status).toBe(200);
  });

  test('a key without read:notes is 403 insufficient_scope on a notes route; with it, 200', async () => {
    const plain = await mustCreate(USER, { name: 'no-notes' });
    expect(await call('/notes', `Bearer ${plain.key}`)).toEqual({
      status: 403,
      json: { error: 'insufficient_scope', required: 'read:notes' },
    });
    // `read` is added even when not asked for; duplicates collapse
    const notes = await mustCreate(USER, {
      name: 'notes',
      scopes: ['read:notes', 'read:notes'],
    });
    expect(notes.scopes).toEqual(['read', 'read:notes']);
    const r = await call('/notes', `Bearer ${notes.key}`);
    expect(r.status).toBe(200);
    expect(r.json.scopes).toEqual(['read', 'read:notes']);
  });

  test("someone else's key can't be revoked (and stays valid)", async () => {
    const theirs = await mustCreate(OTHER, { name: 'theirs' });
    expect(await lib.revokeApiKey(USER, theirs.id)).toBe(false);
    expect(await lib.revokeApiKey(USER, crypto.randomUUID())).toBe(false);
    expect((await call('/me', `Bearer ${theirs.key}`)).status).toBe(200);
    expect((await lib.listApiKeys(USER)).map((v) => v.id)).not.toContain(
      theirs.id,
    );
  });

  test(`the ${API_KEY_MAX_PER_USER + 1}th un-revoked key is 409 api_key_limit; revoking frees a slot`, async () => {
    const made = await Promise.all(
      Array.from({ length: API_KEY_MAX_PER_USER + 2 }, (_, i) =>
        lib.createApiKey(FULL, { name: `k${i}` }),
      ),
    );
    // Concurrent creates: the row lock holds the cap exactly
    const ok = made.filter((r) => r.ok);
    expect(ok).toHaveLength(API_KEY_MAX_PER_USER);
    expect(made.filter((r) => !r.ok)).toEqual([
      { ok: false, status: 409, error: 'api_key_limit', limit: 10 },
      { ok: false, status: 409, error: 'api_key_limit', limit: 10 },
    ]);
    const first = ok[0];
    if (!first?.ok) throw new Error('unreachable');
    expect(await lib.revokeApiKey(FULL, first.key.id)).toBe(true);
    expect((await lib.createApiKey(FULL, { name: 'again' })).ok).toBe(true);
    expect((await lib.createApiKey(FULL, { name: 'over' })).ok).toBe(false);
  });

  test('the plaintext is never stored; only its sha256 is, and lists carry neither', async () => {
    const k = await mustCreate(USER, { name: 'secret' });
    const [row] = (await conn().execute(
      sql`select * from hoko.api_keys where id = ${k.id}`,
    )) as unknown as Record<string, unknown>[];
    expect(row?.key_hash).toBe(
      new Bun.CryptoHasher('sha256').update(k.key).digest('hex'),
    );
    // No column holds the plaintext (or anything past the display prefix)
    for (const v of Object.values(row ?? {})) {
      expect(JSON.stringify(v) ?? '').not.toContain(k.key);
      expect(JSON.stringify(v) ?? '').not.toContain(k.key.slice(12));
    }
    const [hits] = (await conn().execute(
      sql`select count(*)::int as n from hoko.api_keys
           where name = ${k.key} or prefix = ${k.key}
              or key_hash = ${k.key} or ${k.key} = any(scopes)`,
    )) as unknown as { n: number }[];
    expect(hits?.n).toBe(0);

    const listed = (await lib.listApiKeys(USER)).find((v) => v.id === k.id);
    expect(listed).toBeDefined();
    expect(Object.keys(listed ?? {}).sort()).toEqual([
      'createdAt',
      'expiresAt',
      'id',
      'lastUsedAt',
      'name',
      'prefix',
      'scopes',
    ]);
    expect(JSON.stringify(listed)).not.toContain(String(row?.key_hash));
    expect(JSON.stringify(listed)).not.toContain(k.key);
  });

  test('last_used_at is written on use, at most once a minute per key', async () => {
    const k = await mustCreate(USER, { name: 'touch' });
    const t0 = Date.now() + 10 * 60_000; // clear of the middleware's writes
    expect(await lib.touchApiKeyLastUsed(k.id, t0)).toBe(true);
    expect(await lib.touchApiKeyLastUsed(k.id, t0 + 59_000)).toBe(false);
    const read = async () =>
      (await lib.listApiKeys(USER)).find((v) => v.id === k.id)?.lastUsedAt;
    expect(await read()).toBe(t0);
    expect(await lib.touchApiKeyLastUsed(k.id, t0 + 60_000)).toBe(true);
    expect(await read()).toBe(t0 + 60_000);
  });

  test('a request through the middleware records last_used_at', async () => {
    const k = await mustCreate(USER, { name: 'used' });
    expect((await call('/me', `Bearer ${k.key}`)).status).toBe(200);
    // The write is fire-and-forget; give it a moment
    let used: number | null | undefined = null;
    for (let i = 0; i < 50 && !used; i++) {
      await Bun.sleep(20);
      used = (await lib.listApiKeys(USER)).find(
        (v) => v.id === k.id,
      )?.lastUsedAt;
    }
    expect(used).toBeGreaterThan(k.createdAt - 1);
  });

  test('each key is limited to 60 requests a minute (429 with Retry-After), counted once on stacked routes', async () => {
    const k = await mustCreate(USER, { name: 'busy', scopes: ['read:notes'] });
    const other = await mustCreate(USER, { name: 'idle' });
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 70; i++) {
      // Alternating routes share the key's one bucket; /notes stacks two
      // requireApiKey instances and must still count as one request
      const res = await app.request(`/agent/v1/${i % 2 ? 'notes' : 'me'}`, {
        headers: { Authorization: `Bearer ${k.key}` },
      });
      statuses.push(res.status);
      if (res.status === 429) retryAfter ??= res.headers.get('Retry-After');
    }
    // The first request may be counted in memory while Redis connects
    // (rate-limit.ts falls back), so the boundary is 60 or 61
    const allowed = statuses.filter((s) => s === 200).length;
    expect(allowed).toBeGreaterThanOrEqual(60);
    expect(allowed).toBeLessThanOrEqual(61);
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect(Number(retryAfter)).toBeGreaterThan(0);
    // Another key of the same user has its own quota
    expect((await call('/me', `Bearer ${other.key}`)).status).toBe(200);
  });

  test("a user's keys go with the user (cascade)", async () => {
    const k = await mustCreate(GONE, { name: 'orphan' });
    await conn().execute(sql`delete from hoko.users where id = ${GONE}`);
    expect(await call('/me', `Bearer ${k.key}`)).toEqual({
      status: 401,
      json: { error: 'invalid_api_key' },
    });
  });
});
