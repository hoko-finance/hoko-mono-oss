/**
 * `PAPER_ALLOWED_EMAILS` (#2350) is enforced **before** `/paper/ensure`
 * creates anything: on an app wired the way app.ts wires the paper api
 * (`installPaperRouteGuards` + `mountEditionRoutes(app, true)`), with the
 * real requireAuth and the real gate, someone off the list gets 403
 * `paper_not_allowed` from ensure and the database has no user row (hence no
 * wallet, no paper accounts) for them afterwards.
 *
 * Privy is stubbed at the client's prototype (token verification → a fixed
 * test DID, email lookup → a chosen email) and restored after; nothing
 * leaves the machine. Needs:
 * - Privy configured (PRIVY_APP_ID): without it requireAuth never reaches
 *   token verification — it 401s, or under the dev bypass uses a fixed
 *   identity every allowlist admits — so there is no outsider to refuse.
 *   The gate's own rules are covered without Privy in access.test.ts;
 * - the database, for the "no rows" half. Skipped when unreachable; red
 *   under `REQUIRE_TEST_INFRA=1`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { PrivyClient } from '@privy-io/server-auth';
import { sql } from 'drizzle-orm';
import { db } from '../lib/db';
import { env, localAuthMode } from '../lib/env';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { installAuthGate } from '../middleware/auth-gate';
import { exchangeAccountsRoutes } from '../routes/exchange-accounts';
import { PAPER_ALLOWED_EMAILS_ENV, paperAccessGate } from './access';
import { installPaperRouteGuards, mountEditionRoutes } from './mount';

const PRIVY_BRANCH = Boolean(env.PRIVY_APP_ID) && !localAuthMode;

async function dbReachable(): Promise<boolean> {
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch (e) {
    if (process.env.REQUIRE_TEST_INFRA === '1') throw e;
    console.warn(
      `[paper-access-ensure] DATABASE_URL 不可达，跳过 ensure 前拦截的真库用例：${e instanceof Error ? e.message.split('\n')[0] : e}`,
    );
    return false;
  }
}

const DB_UP = PRIVY_BRANCH ? await dbReachable() : false;

const OUTSIDER = 'did:privy:test-2350-outsider';
const INSIDER = 'did:privy:test-2350-insider';
const EMAILS: Record<string, string> = {
  [OUTSIDER]: 'outsider-2350@example.test',
  [INSIDER]: 'insider-2350@example.test',
};

const ORIGINAL_LIST = process.env[PAPER_ALLOWED_EMAILS_ENV];
let currentDid = OUTSIDER;
const restores: Array<() => void> = [];

async function userRows(did: string): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from hoko.users where privy_did = ${did}`,
  );
  return Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
}

function paperApi(): OpenAPIHono {
  const app = new OpenAPIHono();
  installPaperRouteGuards(app);
  app.route('/exchange-accounts', exchangeAccountsRoutes);
  // A plain authenticated route: the positive control, without creating
  // anything
  app.route(
    '/probe',
    new OpenAPIHono<AuthEnv>()
      .use('*', requireAuth)
      .get('/', (c) => c.json({ did: c.get('privyDid') })),
  );
  mountEditionRoutes(app, true);
  return app;
}

describe.skipIf(!DB_UP)('paper allowlist runs before /paper/ensure', () => {
  let app: OpenAPIHono;

  beforeAll(async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = EMAILS[INSIDER];
    const verify = spyOn(PrivyClient.prototype, 'verifyAuthToken');
    verify.mockImplementation(
      async () =>
        ({ userId: currentDid }) as Awaited<
          ReturnType<PrivyClient['verifyAuthToken']>
        >,
    );
    const lookup = spyOn(PrivyClient.prototype, 'getUserById');
    lookup.mockImplementation(
      async (did: string) =>
        ({ email: { address: EMAILS[did] } }) as unknown as Awaited<
          ReturnType<PrivyClient['getUserById']>
        >,
    );
    restores.push(
      () => verify.mockRestore(),
      () => lookup.mockRestore(),
      // installPaperRouteGuards installed the process-wide gate; take it
      // back out so other files in this run see a plain requireAuth
      installAuthGate(paperAccessGate),
    );
    app = paperApi();
    // Leftovers from an earlier failed run would make "no rows" meaningless
    expect(await userRows(OUTSIDER)).toBe(0);
  });

  afterAll(() => {
    for (const restore of restores) restore();
    if (ORIGINAL_LIST === undefined)
      delete process.env[PAPER_ALLOWED_EMAILS_ENV];
    else process.env[PAPER_ALLOWED_EMAILS_ENV] = ORIGINAL_LIST;
  });

  const post = (path: string) =>
    app.request(path, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token-2350' },
    });

  test('off the list: ensure is 403 paper_not_allowed and creates nothing', async () => {
    currentDid = OUTSIDER;
    const res = await post('/paper/ensure');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'paper_not_allowed' });
    // ensureUser is the handler's first step and the wallet hangs off the
    // user row: no user row = the handler never ran
    expect(await userRows(OUTSIDER)).toBe(0);
  });

  test('off the list: the other paper routes are refused the same way', async () => {
    currentDid = OUTSIDER;
    for (const [method, path] of [
      ['GET', '/paper/status'],
      ['POST', '/paper/reset'],
      ['GET', '/exchange-accounts'],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: { Authorization: 'Bearer test-token-2350' },
      });
      expect(res.status).toBe(403);
    }
    expect(await userRows(OUTSIDER)).toBe(0);
  });

  test('on the list: requireAuth lets the request through', async () => {
    currentDid = INSIDER;
    const res = await app.request('/probe', {
      headers: { Authorization: 'Bearer test-token-2350' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ did: INSIDER });
  });
});
