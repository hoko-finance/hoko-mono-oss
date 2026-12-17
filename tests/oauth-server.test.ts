/**
 * The remote MCP's OAuth 2.1 authorization server (#2201): **real-database
 * integration** through the mounted app — DCR / CIMD registration, the
 * authorize → consent → code → token flow with PKCE, refresh rotation and
 * replay, revocation, and the resource side (`verifyAgentToken`). The DB group
 * skips when the database is unreachable; red outright under
 * `REQUIRE_TEST_INFRA=1`.
 *
 * Why a real database: single use of codes and refresh tokens rests on row
 * locks and column states, revocation on a join to the grant at every check
 * — a fake store would test none of it.
 *
 * The consent API needs a Privy login, which a test can't mint, so it is
 * mounted here through its factory behind a stand-in that sets the DID from a
 * header; every protocol endpoint goes through the real app. CIMD fetches go
 * through a substituted transport (no test may depend on what a real domain
 * resolves to).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { AuthEnv } from '../apps/api/src/middleware/auth';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'oauth-server',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'OAuth 授权服务器（#2201）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000022010';
const OTHER = '00000000-0000-4000-8000-000000022011';
const USER_DID = 'test:oauth-2201';
const OTHER_DID = 'test:oauth-2201-other';

type AppModule = typeof import('../apps/api/src/app');
type Urls = typeof import('../apps/api/src/lib/public-urls');
type AgentToken = typeof import('../apps/api/src/lib/agent-token');
type Cimd = typeof import('../apps/api/src/lib/oauth/cimd');
let app: AppModule['app'];
let consent: Hono;
let urls: Urls;
let verifyAgentToken: AgentToken['verifyAgentToken'];
let cimd: Cimd;

/** Every client_id this file created, for cleanup (cascades to the rest) */
const clientIds = new Set<string>();

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const id of clientIds) {
    await db.execute(
      sql`delete from hoko.oauth_clients where client_id = ${id}`,
    );
  }
  await db.execute(
    sql`delete from hoko.oauth_clients where client_id like 'https://%.cimd-test.example/%'`,
  );
  for (const user of [USER, OTHER]) {
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert(
      { id: USER, privyDid: USER_DID },
      { id: OTHER, privyDid: OTHER_DID },
    ),
  );
  ({ app } = await import('../apps/api/src/app'));
  urls = await import('../apps/api/src/lib/public-urls');
  ({ verifyAgentToken } = await import('../apps/api/src/lib/agent-token'));
  cimd = await import('../apps/api/src/lib/oauth/cimd');
  const { oauthConsentRouter } = await import(
    '../apps/api/src/routes/oauth-consent'
  );
  const fakeAuth = createMiddleware<AuthEnv>(async (c, next) => {
    const did = c.req.header('x-test-did');
    if (!did) return c.json({ error: 'unauthorized' }, 401);
    c.set('privyDid', did);
    await next();
  });
  consent = new Hono().route('/oauth', oauthConsentRouter(fakeAuth));
  ({ redis } = await import('../apps/api/src/lib/redis'));
});

/**
 * Every request here comes from the "unknown" IP (no socket under
 * app.request), so the per-IP OAuth limits (authorize: 30 / min) would trip
 * partway through the file, as would the consent API's per-user ones; clear
 * those buckets before each test. Only those keys:
 * `rl:<quota>:unknown:<method>:/oauth/…` and `rl:<quota>:test:oauth-2201…`
 */
let redis: typeof import('../apps/api/src/lib/redis')['redis'] | undefined;
beforeEach(async () => {
  if (!redis) return;
  try {
    if (redis.status === 'wait') await redis.connect();
    const keys = [
      ...(await redis.keys('rl:*:unknown:*:/oauth/*')),
      // The consent API's per-user limits, for this file's two test users
      ...(await redis.keys(`rl:*:${USER_DID}*`)),
    ];
    if (keys.length) await redis.del(...keys);
  } catch {
    // No Redis: the limiter counts in memory (then a long run may 429)
  }
});

afterAll(async () => {
  cimd?.setCimdTransportForTests();
  await cleanup();
});

// ---- helpers ---------------------------------------------------------------

const b64url = (b: Buffer) => b.toString('base64url');
function pkce() {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

async function register(body: unknown) {
  const res = await app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'test/2201' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (typeof json.client_id === 'string') clientIds.add(json.client_id);
  return { status: res.status, json, headers: res.headers };
}

async function authorize(params: Record<string, string | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
  return app.request(`/oauth/authorize?${q}`, { redirect: 'manual' });
}

async function token(params: Record<string, string | undefined>) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) body.set(k, v);
  }
  const res = await app.request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
    headers: res.headers,
  };
}

async function consentCall(
  method: string,
  path: string,
  did = USER_DID,
  body?: unknown,
) {
  const res = await consent.request(`/oauth${path}`, {
    method,
    headers: {
      'x-test-did': did,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

const REDIRECT = 'https://client.example/cb';
const LOOPBACK = 'http://127.0.0.1/callback';

let dcrClientId = '';
async function dcrClient(): Promise<string> {
  if (dcrClientId) return dcrClientId;
  const r = await register({
    client_name: 'Test Agent',
    redirect_uris: [REDIRECT, LOOPBACK],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
  expect(r.status).toBe(201);
  dcrClientId = r.json.client_id as string;
  return dcrClientId;
}

/** authorize → consent approve; returns everything the client holds */
async function approvedCode(
  opts: {
    scope?: string;
    approve?: string[];
    redirectUri?: string;
    state?: string;
  } = {},
) {
  const clientId = await dcrClient();
  const { verifier, challenge } = pkce();
  const redirectUri = opts.redirectUri ?? REDIRECT;
  const res = await authorize({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: opts.scope ?? 'read read:notes offline_access',
    state: opts.state ?? 'st-123',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: urls.mcpResourceUrl(),
  });
  expect(res.status).toBe(302);
  const location = res.headers.get('location') ?? '';
  const reqId = new URL(location).searchParams.get('req') ?? '';
  expect(location).toBe(urls.oauthConsentUrl(reqId));
  const approved = await consentCall(
    'POST',
    `/requests/${reqId}/approve`,
    USER_DID,
    { scopes: opts.approve ?? ['read', 'read:notes', 'offline_access'] },
  );
  expect(approved.status).toBe(200);
  const back = new URL(approved.json.redirectTo as string);
  return {
    clientId,
    verifier,
    redirectUri,
    reqId,
    back,
    code: back.searchParams.get('code') ?? '',
  };
}

async function exchange(c: Awaited<ReturnType<typeof approvedCode>>) {
  return token({
    grant_type: 'authorization_code',
    code: c.code,
    redirect_uri: c.redirectUri,
    client_id: c.clientId,
    code_verifier: c.verifier,
    resource: urls.mcpResourceUrl(),
  });
}

// ---- tests -----------------------------------------------------------------

describe.skipIf(!DB_UP)('OAuth authorization server (#2201)', () => {
  test('metadata: same document at both well-known paths, issuer and endpoints from public-urls, open CORS', async () => {
    const a = await app.request('/.well-known/oauth-authorization-server', {
      headers: { Origin: 'https://inspector.example' },
    });
    const b = await app.request('/.well-known/openid-configuration');
    expect(a.status).toBe(200);
    expect(a.headers.get('access-control-allow-origin')).toBe('*');
    const doc = await a.json();
    expect(await b.json()).toEqual(doc);
    expect(doc).toEqual({
      issuer: urls.oauthIssuer(),
      authorization_endpoint: urls.oauthEndpointUrl('authorize'),
      token_endpoint: urls.oauthEndpointUrl('token'),
      registration_endpoint: urls.oauthEndpointUrl('register'),
      revocation_endpoint: urls.oauthEndpointUrl('revoke'),
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ['read', 'read:notes', 'offline_access'],
    });
    // The issuer is the bare origin; the resource the tokens are bound to is
    // the MCP endpoint under it (what PRM, #2200, publishes)
    expect(doc.issuer).toBe(urls.oauthIssuer());
    expect(urls.mcpResourceUrl().startsWith(`${doc.issuer}/`)).toBe(true);

    // Preflight on the token endpoint from any origin, no credentials
    const pre = await app.request('/oauth/token', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://inspector.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    expect(pre.headers.get('access-control-allow-credentials')).toBeNull();
    // …but not on the Privy consent API mounted in the app
    const pre2 = await app.request('/oauth/grants', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://inspector.example',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(pre2.headers.get('access-control-allow-origin')).not.toBe('*');
    expect(pre2.headers.get('access-control-allow-origin')).not.toBe(
      'https://inspector.example',
    );
    // The iOS app's bundled page (#2339) is on the app's allowlist: its
    // preflight is answered with its own origin, not `*`
    const pre3 = await app.request('/oauth/grants', {
      method: 'OPTIONS',
      headers: {
        Origin: 'capacitor://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    expect(pre3.headers.get('access-control-allow-origin')).toBe(
      'capacitor://localhost',
    );
  });

  test('DCR: public clients with https / loopback redirects only', async () => {
    for (const bad of [
      'cursor://anysphere.cursor-mcp/oauth/callback',
      'http://client.example/cb',
      'https://client.example/cb#frag',
      'javascript:alert(1)',
    ]) {
      const r = await register({ redirect_uris: [REDIRECT, bad] });
      expect(r.status).toBe(400);
      expect(r.json.error).toBe('invalid_redirect_uri');
    }
    const secret = await register({
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(secret.json.error).toBe('invalid_client_metadata');
    const none = await register({});
    expect(none.json.error).toBe('invalid_client_metadata');

    const ok = await register({
      client_name: '  Loopback\nAgent ',
      redirect_uris: [
        'http://localhost:8787/callback',
        'http://[::1]/cb',
        REDIRECT,
      ],
      grant_types: ['authorization_code', 'refresh_token', 'urn:x:other'],
    });
    expect(ok.status).toBe(201);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.json).toMatchObject({
      client_name: 'Loopback Agent',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(ok.json.client_secret).toBeUndefined();
    const [row] = await conn().execute<{ kind: string; ua: string }>(
      sql`select kind, registered_user_agent as ua from hoko.oauth_clients
           where client_id = ${ok.json.client_id as string}`,
    );
    expect(row).toEqual({ kind: 'dcr', ua: 'test/2201' });
  });

  test('full flow: authorize → consent → code (+iss, state) → token → verifyAgentToken → refresh rotation → replay kills the family', async () => {
    const clientId = await dcrClient();
    const { verifier, challenge } = pkce();
    // Loopback redirect with a port the registration didn't name
    const redirectUri = 'http://127.0.0.1:49152/callback';
    const res = await authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'read offline_access',
      state: 'state-xyz',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: urls.mcpResourceUrl(),
    });
    expect(res.status).toBe(302);
    const reqId =
      new URL(res.headers.get('location') ?? '').searchParams.get('req') ?? '';

    // Consent page reads the request
    const view = await consentCall('GET', `/requests/${reqId}`);
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({
      id: reqId,
      client: {
        kind: 'dcr',
        verified: false,
        name: 'Test Agent',
        clientIdHost: null,
      },
      redirectUri,
      redirectHost: '127.0.0.1:49152',
      redirectIsLoopback: true,
      loopbackOnly: false,
      requestedScopes: ['read', 'offline_access'],
      resource: urls.mcpResourceUrl(),
    });

    // Approve with notes ticked too
    const approved = await consentCall(
      'POST',
      `/requests/${reqId}/approve`,
      USER_DID,
      { scopes: ['read:notes', 'offline_access'] },
    );
    expect(approved.status).toBe(200);
    const back = new URL(approved.json.redirectTo as string);
    expect(`${back.origin}${back.pathname}`).toBe(
      'http://127.0.0.1:49152/callback',
    );
    expect(back.searchParams.get('state')).toBe('state-xyz');
    expect(back.searchParams.get('iss')).toBe(urls.oauthIssuer());
    const code = back.searchParams.get('code') ?? '';
    expect(code).toMatch(/^hkoc_[A-Za-z0-9_-]{43}$/);
    // Approving twice is refused
    expect(
      (
        await consentCall('POST', `/requests/${reqId}/approve`, USER_DID, {
          scopes: ['read'],
        })
      ).status,
    ).toBe(409);

    const t = await token({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: urls.mcpResourceUrl(),
    });
    expect(t.status).toBe(200);
    expect(t.headers.get('cache-control')).toBe('no-store');
    expect(t.json).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'read read:notes offline_access',
    });
    const access = t.json.access_token as string;
    const refresh = t.json.refresh_token as string;
    expect(access).toMatch(/^hkoa_[A-Za-z0-9_-]{43}$/);
    expect(refresh).toMatch(/^hkor_[A-Za-z0-9_-]{43}$/);

    const v = await verifyAgentToken(access);
    expect(v.ok).toBe(true);
    if (!v.ok) throw new Error('unreachable');
    expect(v.principal).toMatchObject({
      kind: 'oauth',
      userId: USER,
      scopes: ['read', 'read:notes'],
      ownerDid: USER_DID,
    });
    expect(v.principal.expiresAt).toBeGreaterThan(Date.now() + 3500_000);
    const grantId = v.principal.grantId ?? '';
    // The refresh token is not a bearer token
    expect(await verifyAgentToken(refresh)).toEqual({
      ok: false,
      error: 'invalid_token',
    });
    // Connected apps list shows it, with last use recorded by the check
    const list = await consentCall('GET', '/grants');
    const listed = (
      list.json.grants as { id: string; lastUsedAt: number | null }[]
    ).find((g) => g.id === grantId);
    expect(listed?.lastUsedAt).not.toBeNull();

    // Refresh: rotated, new pair; a narrower scope applies to the new access
    const r1 = await token({
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: clientId,
      scope: 'read',
    });
    expect(r1.status).toBe(200);
    expect(r1.json.refresh_token).not.toBe(refresh);
    expect(r1.json.scope).toBe('read offline_access');
    const v2 = await verifyAgentToken(r1.json.access_token as string);
    expect(v2.ok && v2.principal.scopes).toEqual(['read']);
    // Replay of the rotated refresh token → invalid_grant and the whole
    // family is dead, including tokens issued after it
    const replay = await token({
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: clientId,
    });
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe('invalid_grant');
    expect(await verifyAgentToken(access)).toEqual({
      ok: false,
      error: 'token_revoked',
    });
    expect(await verifyAgentToken(r1.json.access_token as string)).toEqual({
      ok: false,
      error: 'token_revoked',
    });
    expect(
      (
        await token({
          grant_type: 'refresh_token',
          refresh_token: r1.json.refresh_token as string,
          client_id: clientId,
        })
      ).json.error,
    ).toBe('invalid_grant');
    const [g] = await conn().execute<{ reason: string }>(
      sql`select revoked_reason as reason from hoko.oauth_grants where id = ${grantId}`,
    );
    expect(g?.reason).toBe('refresh_reuse');
  });

  test('code exchange: wrong verifier / redirect / resource / client rejected; the code is burned on first presentation', async () => {
    const c1 = await approvedCode();
    const wrongVerifier = await token({
      grant_type: 'authorization_code',
      code: c1.code,
      redirect_uri: c1.redirectUri,
      client_id: c1.clientId,
      code_verifier: pkce().verifier,
    });
    expect(wrongVerifier.json.error).toBe('invalid_grant');
    // Burned: the right verifier no longer helps
    expect((await exchange(c1)).json.error).toBe('invalid_grant');

    const c2 = await approvedCode();
    expect(
      (
        await token({
          grant_type: 'authorization_code',
          code: c2.code,
          redirect_uri: LOOPBACK,
          client_id: c2.clientId,
          code_verifier: c2.verifier,
        })
      ).json.error,
    ).toBe('invalid_grant');

    const c3 = await approvedCode();
    const wrongResource = await token({
      grant_type: 'authorization_code',
      code: c3.code,
      redirect_uri: c3.redirectUri,
      client_id: c3.clientId,
      code_verifier: c3.verifier,
      resource: 'https://elsewhere.example/mcp',
    });
    expect(wrongResource.json.error).toBe('invalid_target');

    const c4 = await approvedCode();
    const other = await register({ redirect_uris: [REDIRECT] });
    expect(
      (
        await token({
          grant_type: 'authorization_code',
          code: c4.code,
          redirect_uri: c4.redirectUri,
          client_id: other.json.client_id as string,
          code_verifier: c4.verifier,
        })
      ).json.error,
    ).toBe('invalid_grant');

    // Missing verifier is a malformed request, not a code failure
    const c5 = await approvedCode();
    expect(
      (
        await token({
          grant_type: 'authorization_code',
          code: c5.code,
          redirect_uri: c5.redirectUri,
          client_id: c5.clientId,
        })
      ).json.error,
    ).toBe('invalid_request');
    // …and didn't burn it
    expect((await exchange(c5)).status).toBe(200);
  });

  test('code reuse after a successful exchange revokes the grant it produced', async () => {
    const c = await approvedCode();
    const first = await exchange(c);
    expect(first.status).toBe(200);
    const access = first.json.access_token as string;
    expect((await verifyAgentToken(access)).ok).toBe(true);
    const again = await exchange(c);
    expect(again.json.error).toBe('invalid_grant');
    expect(await verifyAgentToken(access)).toEqual({
      ok: false,
      error: 'token_revoked',
    });
  });

  test('concurrent redemption of one code: exactly one exchange wins (#2212 review)', async () => {
    // The row lock on the request (FOR UPDATE) is what makes this hold: two
    // presentations racing must not both mint tokens. The loser sees a used
    // code — and, by the reuse rule, revokes what the winner got
    const c = await approvedCode();
    const results = await Promise.all([exchange(c), exchange(c)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 400]);
    const loser = results.find((r) => r.status === 400);
    expect(loser?.json.error).toBe('invalid_grant');
    const winner = results.find((r) => r.status === 200);
    expect(await verifyAgentToken(winner?.json.access_token as string)).toEqual(
      { ok: false, error: 'token_revoked' },
    );
  });

  test('concurrent refresh with one refresh token: one rotation, then the family is revoked (#2212 review)', async () => {
    const c = await approvedCode();
    const first = await exchange(c);
    expect(first.status).toBe(200);
    const refresh = first.json.refresh_token as string;
    const results = await Promise.all(
      [0, 1].map(() =>
        token({
          grant_type: 'refresh_token',
          refresh_token: refresh,
          client_id: c.clientId,
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(results.find((r) => r.status === 400)?.json.error).toBe(
      'invalid_grant',
    );
    // No grace window (a deliberate choice, see issueTokens): the loser's
    // presentation is a replay, so even the winner's new tokens are dead
    const rotated = results.find((r) => r.status === 200);
    expect(
      await verifyAgentToken(rotated?.json.access_token as string),
    ).toEqual({ ok: false, error: 'token_revoked' });
  });

  test('re-connecting the same client to the same redirect supersedes the old grant (#2212 review)', async () => {
    // First connection: read only; then a step-up re-consent with notes
    const a = await approvedCode({ approve: ['read'] });
    const ta = await exchange(a);
    expect(ta.status).toBe(200);
    const b = await approvedCode({ approve: ['read', 'read:notes'] });
    const tb = await exchange(b);
    expect(tb.status).toBe(200);
    expect(await verifyAgentToken(ta.json.access_token as string)).toEqual({
      ok: false,
      error: 'token_revoked',
    });
    const vb = await verifyAgentToken(tb.json.access_token as string);
    expect(vb.ok && vb.principal.scopes).toEqual(['read', 'read:notes']);
    // The old refresh token is dead too
    const oldRefresh = await token({
      grant_type: 'refresh_token',
      refresh_token: ta.json.refresh_token as string,
      client_id: a.clientId,
    });
    expect(oldRefresh.json.error).toBe('invalid_grant');
    const reasons = await conn().execute<{ reason: string | null }>(
      sql`select g.revoked_reason as reason from hoko.oauth_grants g
           join hoko.oauth_auth_requests r on r.grant_id = g.id
          where r.id = ${a.reqId}`,
    );
    expect(reasons[0]?.reason).toBe('superseded');
  });

  test('a different redirect URI (another loopback port = another install) keeps both grants', async () => {
    const a = await approvedCode({
      redirectUri: 'http://127.0.0.1:51001/callback',
    });
    const ta = await exchange(a);
    const b = await approvedCode({
      redirectUri: 'http://127.0.0.1:51002/callback',
    });
    const tb = await exchange(b);
    expect(ta.status).toBe(200);
    expect(tb.status).toBe(200);
    expect((await verifyAgentToken(ta.json.access_token as string)).ok).toBe(
      true,
    );
    expect((await verifyAgentToken(tb.json.access_token as string)).ok).toBe(
      true,
    );
  });

  test("authorize without resource binds this server's MCP resource (#2212 review)", async () => {
    const clientId = await dcrClient();
    const { verifier, challenge } = pkce();
    const res = await authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: 'read',
      state: 'no-resource',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    expect(res.status).toBe(302);
    const reqId =
      new URL(res.headers.get('location') ?? '').searchParams.get('req') ?? '';
    const view = await consentCall('GET', `/requests/${reqId}`);
    expect(view.json.resource).toBe(urls.mcpResourceUrl());
    const approved = await consentCall(
      'POST',
      `/requests/${reqId}/approve`,
      USER_DID,
      {
        scopes: ['read'],
      },
    );
    const code =
      new URL(approved.json.redirectTo as string).searchParams.get('code') ??
      '';
    // …and the token request may omit it too
    const t = await token({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(t.status).toBe(200);
    expect((await verifyAgentToken(t.json.access_token as string)).ok).toBe(
      true,
    );
  });

  test('an expired code is refused', async () => {
    const c = await approvedCode();
    await conn().execute(
      sql`update hoko.oauth_auth_requests set code_expires_at = now() - interval '1 second'
           where id = ${c.reqId}`,
    );
    expect((await exchange(c)).json.error).toBe('invalid_grant');
  });

  test('a refresh token is issued without offline_access; refresh can narrow, never widen', async () => {
    const c = await approvedCode({ scope: 'read', approve: ['read'] });
    const t = await exchange(c);
    expect(t.status).toBe(200);
    expect(t.json.refresh_token).toMatch(/^hkor_[A-Za-z0-9_-]{43}$/);
    expect(t.json.scope).toBe('read offline_access');
    // The grant has only `read`: asking for notes on refresh is refused
    const wider = await token({
      grant_type: 'refresh_token',
      refresh_token: t.json.refresh_token as string,
      client_id: c.clientId,
      scope: 'read read:notes',
    });
    expect(wider.json.error).toBe('invalid_scope');
    // Unknown scopes on refresh are dropped like on authorize
    const r = await token({
      grant_type: 'refresh_token',
      refresh_token: t.json.refresh_token as string,
      client_id: c.clientId,
      scope: 'read openid',
    });
    expect(r.status).toBe(200);
    expect(r.json.scope).toBe('read offline_access');
  });

  test('unknown scopes are dropped, not refused; read is always requested', async () => {
    const clientId = await dcrClient();
    const cases: [string | undefined, string[]][] = [
      ['openid read:notes email', ['read', 'read:notes']],
      ['openid', ['read']],
      ['profile offline_access mcp:tools', ['read', 'offline_access']],
      ['read:notes', ['read', 'read:notes']],
      [undefined, ['read']],
    ];
    for (const [scope, want] of cases) {
      const res = await authorize({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        ...(scope === undefined ? {} : { scope }),
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
        resource: urls.mcpResourceUrl(),
      });
      expect({ scope, status: res.status }).toEqual({ scope, status: 302 });
      const reqId =
        new URL(res.headers.get('location') ?? '').searchParams.get('req') ??
        '';
      const view = await consentCall('GET', `/requests/${reqId}`);
      expect({ scope, got: view.json.requestedScopes }).toEqual({
        scope,
        got: want,
      });
    }
  });

  test('authorize errors never redirect', async () => {
    const clientId = await dcrClient();
    const { challenge } = pkce();
    const good = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: 'read',
      state: 's',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: urls.mcpResourceUrl(),
    };
    const cases: [string, Record<string, string | undefined>][] = [
      ['unknown client', { ...good, client_id: 'dcr_doesnotexist' }],
      ['no client', { ...good, client_id: undefined }],
      [
        'unregistered redirect',
        { ...good, redirect_uri: 'https://evil.example/cb' },
      ],
      [
        'redirect path differs',
        { ...good, redirect_uri: 'https://client.example/cb2' },
      ],
      [
        'loopback path differs',
        { ...good, redirect_uri: 'http://127.0.0.1:5000/other' },
      ],
      [
        'loopback host differs',
        { ...good, redirect_uri: 'http://localhost/callback' },
      ],
      ['implicit', { ...good, response_type: 'token' }],
      ['no PKCE', { ...good, code_challenge: undefined }],
      ['plain PKCE', { ...good, code_challenge_method: 'plain' }],
      ['no method', { ...good, code_challenge_method: undefined }],
      [
        'other resource',
        { ...good, resource: 'https://elsewhere.example/mcp' },
      ],
      [
        'malformed scope (double space)',
        { ...good, scope: 'read  read:notes' },
      ],
      ['malformed scope (quote)', { ...good, scope: 'read "x"' }],
      ['malformed scope (trailing space)', { ...good, scope: 'read ' }],
    ];
    for (const [name, params] of cases) {
      const res = await authorize(params);
      expect({ name, status: res.status }).toEqual({ name, status: 400 });
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'none'",
      );
    }
    // A repeated parameter is malformed too
    const dup = await app.request(
      `/oauth/authorize?${new URLSearchParams({ ...good, client_id: clientId } as Record<string, string>)}&redirect_uri=https%3A%2F%2Fevil.example%2Fcb`,
      { redirect: 'manual' },
    );
    expect(dup.status).toBe(400);
    expect(dup.headers.get('location')).toBeNull();
    // Upper-case scheme / host in resource is the same resource (MCP spec)
    const upper = urls
      .mcpResourceUrl()
      .replace(/^http/, 'HTTP')
      .replace('localhost', 'LOCALHOST');
    expect((await authorize({ ...good, resource: upper })).status).toBe(302);
  });

  test('deny → access_denied with state and iss; an expired request is gone', async () => {
    const clientId = await dcrClient();
    const { challenge } = pkce();
    const res = await authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      state: 'deny-me',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: urls.mcpResourceUrl(),
    });
    const reqId =
      new URL(res.headers.get('location') ?? '').searchParams.get('req') ?? '';
    // No scope sent = read
    expect(
      (await consentCall('GET', `/requests/${reqId}`)).json.requestedScopes,
    ).toEqual(['read']);
    const denied = await consentCall('POST', `/requests/${reqId}/deny`);
    expect(denied.status).toBe(200);
    const back = new URL(denied.json.redirectTo as string);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('deny-me');
    expect(back.searchParams.get('iss')).toBe(urls.oauthIssuer());
    expect(back.searchParams.get('code')).toBeNull();
    expect((await consentCall('GET', `/requests/${reqId}`)).status).toBe(409);

    const res2 = await authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: urls.mcpResourceUrl(),
    });
    const req2 =
      new URL(res2.headers.get('location') ?? '').searchParams.get('req') ?? '';
    await conn().execute(
      sql`update hoko.oauth_auth_requests set expires_at = now() - interval '1 second'
           where id = ${req2}`,
    );
    expect((await consentCall('GET', `/requests/${req2}`)).status).toBe(410);
    expect(
      (
        await consentCall('POST', `/requests/${req2}/approve`, USER_DID, {
          scopes: ['read'],
        })
      ).status,
    ).toBe(410);
    expect(
      (
        await consentCall(
          'GET',
          '/requests/00000000-0000-4000-8000-000000000000',
        )
      ).status,
    ).toBe(404);
  });

  test('revoking a grant in settings kills its tokens on the next check; only the owner can', async () => {
    const t = await exchange(await approvedCode());
    const access = t.json.access_token as string;
    const v = await verifyAgentToken(access);
    if (!v.ok) throw new Error('token should verify');
    const grantId = v.principal.grantId ?? '';

    expect(
      (await consentCall('DELETE', `/grants/${grantId}`, OTHER_DID)).status,
    ).toBe(404);
    expect((await verifyAgentToken(access)).ok).toBe(true);

    expect((await consentCall('DELETE', `/grants/${grantId}`)).json).toEqual({
      ok: true,
    });
    expect(await verifyAgentToken(access)).toEqual({
      ok: false,
      error: 'token_revoked',
    });
    const refresh = await token({
      grant_type: 'refresh_token',
      refresh_token: t.json.refresh_token as string,
      client_id: await dcrClient(),
    });
    expect(refresh.json.error).toBe('invalid_grant');
    const grants = (await consentCall('GET', '/grants')).json.grants as {
      id: string;
    }[];
    expect(grants.map((g) => g.id)).not.toContain(grantId);
  });

  test('RFC 7009 revoke: access token alone; refresh token takes the grant; unknown token is 200', async () => {
    const clientId = await dcrClient();
    const revoke = (tok: string, cid = clientId) =>
      app.request('/oauth/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tok, client_id: cid }).toString(),
      });
    const t = await exchange(await approvedCode());
    const access = t.json.access_token as string;
    const refresh = t.json.refresh_token as string;

    // Another client can't revoke it (silently no-op)
    const other = await register({ redirect_uris: [REDIRECT] });
    expect((await revoke(access, other.json.client_id as string)).status).toBe(
      200,
    );
    expect((await verifyAgentToken(access)).ok).toBe(true);

    expect((await revoke(access)).status).toBe(200);
    expect(await verifyAgentToken(access)).toEqual({
      ok: false,
      error: 'token_revoked',
    });
    // The refresh token still works: only that access token was revoked
    const r = await token({
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: clientId,
    });
    expect(r.status).toBe(200);
    expect((await revoke(r.json.refresh_token as string)).status).toBe(200);
    expect(await verifyAgentToken(r.json.access_token as string)).toEqual({
      ok: false,
      error: 'token_revoked',
    });
    expect((await revoke(`hkoa_${'x'.repeat(43)}`)).status).toBe(200);
    expect((await revoke('garbage')).status).toBe(200);
  });

  test('audience: a token whose grant is bound to another resource is refused', async () => {
    const t = await exchange(await approvedCode());
    const access = t.json.access_token as string;
    const v = await verifyAgentToken(access);
    if (!v.ok) throw new Error('token should verify');
    await conn().execute(
      sql`update hoko.oauth_grants set resource = 'https://paper.example/api/mcp'
           where id = ${v.principal.grantId ?? ''}`,
    );
    expect(await verifyAgentToken(access)).toEqual({
      ok: false,
      error: 'invalid_audience',
    });
  });

  test('token endpoint: form encoding only, unsupported grants, client secrets refused, errors not cacheable', async () => {
    const json = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code' }),
    });
    expect(json.status).toBe(400);
    expect(((await json.json()) as { error: string }).error).toBe(
      'invalid_request',
    );
    const cc = await token({
      grant_type: 'client_credentials',
      client_id: await dcrClient(),
    });
    expect(cc.json.error).toBe('unsupported_grant_type');
    expect(cc.headers.get('cache-control')).toBe('no-store');
    const basic = await app.request('/oauth/token', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from('dcr_x:secret').toString('base64')}`,
      },
      body: 'grant_type=refresh_token&refresh_token=x',
    });
    expect(basic.status).toBe(401);
    expect(((await basic.json()) as { error: string }).error).toBe(
      'invalid_client',
    );
  });

  test('OAuth tokens never log in on Privy routes', async () => {
    const t = await exchange(await approvedCode());
    for (const tok of [t.json.access_token, t.json.refresh_token] as string[]) {
      const res = await app.request('/api-keys', {
        headers: { Authorization: `Bearer ${tok}` },
      });
      expect(res.status).toBe(401);
    }
  });

  test('no plaintext code or token in the database, only sha256', async () => {
    const c = await approvedCode();
    const t = await exchange(c);
    const secrets = [
      c.code,
      t.json.access_token,
      t.json.refresh_token,
    ] as string[];
    const dump = await conn().execute<{ j: string }>(
      sql`select (
            coalesce((select json_agg(r)::text from hoko.oauth_tokens r), '') ||
            coalesce((select json_agg(r)::text from hoko.oauth_auth_requests r), '') ||
            coalesce((select json_agg(r)::text from hoko.oauth_grants r), '')
          ) as j`,
    );
    const all = dump[0]?.j ?? '';
    for (const s of secrets) {
      expect(all.includes(s)).toBe(false);
      // The random part alone neither
      expect(all.includes(s.slice(5))).toBe(false);
    }
    const [codeRow] = await conn().execute<{ h: string }>(
      sql`select code_hash as h from hoko.oauth_auth_requests where id = ${c.reqId}`,
    );
    expect(codeRow?.h).toBe(sha256(c.code));
    const [tokRow] = await conn().execute<{ n: number }>(
      sql`select count(*)::int as n from hoko.oauth_tokens
           where token_hash = ${sha256(t.json.access_token as string)}`,
    );
    expect(tokRow?.n).toBe(1);
  });
});

describe.skipIf(!DB_UP)('CIMD client_id (#2201)', () => {
  /** A transport answering DNS with `addrs` and fetch with `respond` */
  function fakeNet(
    addrs: string[],
    respond: (url: string, init: BunFetchRequestInit) => Response,
  ) {
    const calls: { url: string; init: BunFetchRequestInit }[] = [];
    cimd.setCimdTransportForTests({
      lookup: async () =>
        addrs.map((address) => ({
          address,
          family: address.includes(':') ? 6 : 4,
        })),
      fetch: async (url, init) => {
        calls.push({ url, init });
        return respond(url, init);
      },
    });
    return calls;
  }

  function doc(clientId: string, extra: Record<string, unknown> = {}) {
    return Response.json({
      client_id: clientId,
      client_name: 'Claude Code',
      redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
      token_endpoint_auth_method: 'none',
      ...extra,
    });
  }

  async function authorizeWith(
    clientId: string,
    redirectUri = 'http://localhost:3118/callback',
  ) {
    return authorize({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'read',
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      resource: urls.mcpResourceUrl(),
    });
  }

  test('happy path: fetched pinned to the checked IP, SNI/Host keep the name; consent shows the verified host', async () => {
    const id = 'https://ok.cimd-test.example/oauth/client.json';
    const calls = fakeNet(['93.184.216.34'], () =>
      doc(id, { client_uri: 'https://ok.cimd-test.example' }),
    );
    const res = await authorizeWith(id);
    expect(res.status).toBe(302);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://93.184.216.34/oauth/client.json');
    expect(calls[0]?.init.tls?.serverName).toBe('ok.cimd-test.example');
    expect(new Headers(calls[0]?.init.headers).get('host')).toBe(
      'ok.cimd-test.example',
    );
    expect(calls[0]?.init.redirect).toBe('manual');
    const reqId =
      new URL(res.headers.get('location') ?? '').searchParams.get('req') ?? '';
    const view = await consentCall('GET', `/requests/${reqId}`);
    expect(view.json.client).toEqual({
      kind: 'cimd',
      verified: true,
      name: 'Claude Code',
      clientIdHost: 'ok.cimd-test.example',
      clientUri: 'https://ok.cimd-test.example',
    });
    expect(view.json.loopbackOnly).toBe(true);
    // Cached: a second authorize doesn't fetch again
    expect((await authorizeWith(id)).status).toBe(302);
    expect(calls).toHaveLength(1);
  });

  test('addresses are tried IPv4 first, the next one after a connection failure', async () => {
    const id = 'https://dual.cimd-test.example/c.json';
    const calls = fakeNet(['2606:4700::6810:1', '93.184.216.34'], (url) => {
      if (url.startsWith('https://93.')) throw new Error('ECONNREFUSED');
      return doc(id);
    });
    expect((await authorizeWith(id)).status).toBe(302);
    expect(calls.map((c) => c.url)).toEqual([
      'https://93.184.216.34/c.json',
      'https://[2606:4700::6810:1]/c.json',
    ]);
  });

  test('private, loopback, metadata and mixed addresses are refused before any fetch', async () => {
    for (const addrs of [
      ['10.0.0.5'],
      ['127.0.0.1'],
      ['169.254.169.254'],
      ['100.64.1.1'],
      ['192.168.1.10'],
      ['::1'],
      ['fd00:ec2::254'],
      ['fe80::1'],
      ['::ffff:10.0.0.1'],
      ['93.184.216.34', '10.0.0.5'],
    ]) {
      const host = `p${addrs.join('-').replace(/[^a-z0-9]/gi, '')}.cimd-test.example`;
      const calls = fakeNet(addrs, () => doc(`https://${host}/c.json`));
      const res = await authorizeWith(`https://${host}/c.json`);
      expect({ addrs, status: res.status }).toEqual({ addrs, status: 400 });
      expect(res.headers.get('location')).toBeNull();
      expect(calls).toHaveLength(0);
    }
  });

  test('a mismatched client_id, a redirect, an oversized or secret-bearing document, an unregistered redirect are refused', async () => {
    const id = (n: string) => `https://${n}.cimd-test.example/c.json`;
    const cases: [string, () => Response][] = [
      ['mismatch', () => doc('https://other.example/c.json')],
      [
        'redirect',
        () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://169.254.169.254/' },
          }),
      ],
      ['big', () => doc(id('big'), { pad: 'x'.repeat(6000) })],
      ['secret', () => doc(id('secret'), { client_secret: 's' })],
      ['noname', () => doc(id('noname'), { client_name: '' })],
      ['notjson', () => new Response('<html>', { status: 200 })],
      ['err500', () => new Response('x', { status: 500 })],
      // A valid document served as text/plain (raw file hosts do that):
      // refused for the media type alone (#2212 review)
      [
        'textplain',
        () =>
          new Response(
            JSON.stringify({
              client_id: id('textplain'),
              client_name: 'Claude Code',
              redirect_uris: ['http://localhost/callback'],
            }),
            { status: 200, headers: { 'content-type': 'text/plain' } },
          ),
      ],
    ];
    for (const [name, respond] of cases) {
      fakeNet(['93.184.216.34'], respond);
      const res = await authorizeWith(id(name));
      expect({ name, status: res.status }).toEqual({ name, status: 400 });
    }
    fakeNet(['93.184.216.34'], () => doc(id('unreg')));
    expect(
      (await authorizeWith(id('unreg'), 'https://evil.example/cb')).status,
    ).toBe(400);
    // Malformed client_id URLs never reach the network
    const calls = fakeNet(['93.184.216.34'], () => doc('x'));
    for (const bad of [
      'https://u:p@x.cimd-test.example/c.json',
      'https://x.cimd-test.example/',
      'https://x.cimd-test.example/a/../c.json',
      'https://93.184.216.34/c.json',
      'https://X.cimd-test.example/c.json',
    ]) {
      expect((await authorizeWith(bad)).status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  test('isJsonMediaType: application/json or +json, with or without parameters', () => {
    expect(cimd.isJsonMediaType('application/json')).toBe(true);
    expect(cimd.isJsonMediaType('application/json; charset=utf-8')).toBe(true);
    expect(cimd.isJsonMediaType('Application/JSON')).toBe(true);
    expect(cimd.isJsonMediaType('application/oauth-client+json')).toBe(true);
    expect(cimd.isJsonMediaType('text/plain')).toBe(false);
    expect(cimd.isJsonMediaType('text/plain; charset=utf-8')).toBe(false);
    expect(cimd.isJsonMediaType('text/html')).toBe(false);
    expect(cimd.isJsonMediaType(null)).toBe(false);
    expect(cimd.isJsonMediaType('')).toBe(false);
  });

  test('isPublicAddress', () => {
    expect(cimd.isPublicAddress('93.184.216.34')).toBe(true);
    expect(cimd.isPublicAddress('160.79.104.10')).toBe(true);
    expect(cimd.isPublicAddress('2607:6bc0::10')).toBe(true);
    for (const a of [
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      'fc00::1',
      'fe80::1',
      '64:ff9b::a00:1',
      '2002:a00:1::',
      'not-an-ip',
    ]) {
      expect({ a, ok: cimd.isPublicAddress(a) }).toEqual({ a, ok: false });
    }
  });
});
