/**
 * `/mcp`'s abuse limits (#2187, review of #2212), through the route with a
 * counting verifier (`createMcpRoutes({ verify })`) — no database:
 *
 * - the per-IP limit counts **failed** credential checks only: claude.ai /
 *   ChatGPT call from a few shared egress addresses for all their users, so
 *   authenticated requests from one IP must never add up to a 429 (they're
 *   bounded per credential instead);
 * - once an IP's failures fill the window, its next request is refused
 *   **before** the lookup — whatever token it carries;
 * - a request without any token is not counted (no lookup; every
 *   connector's discovery starts that way);
 * - the request body is capped at `MCP_MAX_BODY_BYTES`, after the token
 *   check.
 *
 * Every test speaks from its own made-up address: the failure window lives
 * in Redis for a minute, and a shared address (the bare `app.request` has
 * no socket, so every test would be "unknown") carries one run's count
 * into the next.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type {
  AgentPrincipal,
  VerifyAgentTokenResult,
} from '../apps/api/src/lib/agent-token';

type Routes = typeof import('../apps/api/src/routes/mcp');
type Limits = typeof import('../apps/api/src/middleware/rate-limit');
let routes: Routes;
let limits: Limits;

beforeAll(async () => {
  routes = await import('../apps/api/src/routes/mcp');
  limits = await import('../apps/api/src/middleware/rate-limit');
  // Count in Redis, as production does (the in-memory fallback would pass
  // the same assertions, but the peek script would go untested)
  const { redis } = await import('../apps/api/src/lib/redis');
  const ready = () => (redis.status as string) === 'ready';
  if (!ready()) await redis.connect().catch(() => {});
  for (let i = 0; i < 20 && !ready(); i++) await Bun.sleep(50);
});

/** A Bun-server stand-in whose `requestIP` is `ip` (what clientIp reads) */
function fromIp(ip: string) {
  return { requestIP: () => ({ address: ip, family: 'IPv4', port: 0 }) };
}
const freshIp = () => `mcp-limits-${crypto.randomUUID()}`;

/**
 * `good-…` tokens resolve, each to its own OAuth grant (so the
 * per-credential quota never interferes); anything else is unknown.
 * `calls` counts lookups.
 */
function countingApp() {
  const state = { calls: 0 };
  const verify = async (token: string | undefined) => {
    state.calls += 1;
    if (!token?.startsWith('good-')) {
      return { ok: false, error: 'invalid_token' } as VerifyAgentTokenResult;
    }
    const principal: AgentPrincipal = {
      kind: 'oauth',
      userId: '00000000-0000-4000-8000-000000a22120',
      scopes: ['read'],
      ownerDid: 'test:mcp-limits',
      grantId: `grant-${token}`,
      expiresAt: Date.now() + 3_600_000,
    };
    return { ok: true, principal } as VerifyAgentTokenResult;
  };
  const app = new Hono().route('/mcp', routes.createMcpRoutes({ verify }));
  return { app, state };
}

function initializeBody(padding = ''): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: `limits-test${padding}`, version: '0.1' },
    },
  });
}

async function post(
  app: Hono,
  ip: string,
  token: string | undefined,
  body = initializeBody(),
) {
  return app.request(
    '/mcp',
    {
      method: 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body,
    },
    fromIp(ip),
  );
}

describe('/mcp per-IP limit counts failed credential checks only', () => {
  test('authenticated requests from one address are never IP-limited', async () => {
    const { app, state } = countingApp();
    const ip = freshIp();
    // Past the failure limit (and the old 180 / min shared bucket), as a
    // hosted connector serving many users from one address would be
    const n = limits.AGENT_AUTH_FAILURE_QUOTA.max + 20;
    const codes = new Set<number>();
    for (let i = 0; i < n; i++) {
      codes.add((await post(app, ip, `good-${crypto.randomUUID()}`)).status);
    }
    expect([...codes]).toEqual([200]);
    expect(state.calls).toBe(n);
  });

  test('bad tokens: 401 until the window is full, then 429 before any lookup — for a good token too', async () => {
    const { app, state } = countingApp();
    const ip = freshIp();
    const { max } = limits.AGENT_AUTH_FAILURE_QUOTA;
    for (let i = 0; i < max; i++) {
      const res = await post(app, ip, `hk_${'x'.repeat(40)}${i}`);
      // The failing request itself still learns why (refresh / re-auth)
      expect(res.status).toBe(401);
    }
    expect(state.calls).toBe(max);

    const refused = await post(app, ip, `hk_${'y'.repeat(40)}`);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: 'rate_limited' });
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    // Can't tell a good token from a guess without the lookup it's being
    // refused: same answer, and still no lookup
    expect((await post(app, ip, 'good-after')).status).toBe(429);
    expect(state.calls).toBe(max);

    // Another address is unaffected
    expect((await post(app, freshIp(), 'good-elsewhere')).status).toBe(200);
  });

  test('requests without a token are not counted', async () => {
    const { app, state } = countingApp();
    const ip = freshIp();
    const n = limits.AGENT_AUTH_FAILURE_QUOTA.max + 20;
    for (let i = 0; i < n; i++) {
      expect((await post(app, ip, undefined)).status).toBe(401);
    }
    expect(state.calls).toBe(0);
    // The window is still empty: a bad token gets its 401, not a 429
    expect((await post(app, ip, 'not-a-token')).status).toBe(401);
    expect((await post(app, ip, 'good-still')).status).toBe(200);
  });
});

describe('/mcp request body limit', () => {
  test('over MCP_MAX_BODY_BYTES → 413 JSON-RPC error, after the token check', async () => {
    const { app } = countingApp();
    const ip = freshIp();
    const max = routes.MCP_MAX_BODY_BYTES;
    const big = initializeBody('x'.repeat(max));
    expect(big.length).toBeGreaterThan(max);

    const res = await post(app, ip, 'good-big', big);
    expect(res.status).toBe(413);
    const body = (await res.json()) as {
      jsonrpc: string;
      error: { code: number; message: string };
      id: null;
    };
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error.code).toBe(-32000);
    expect(body.id).toBeNull();

    // Without a credential the size is never looked at: the 401 comes first
    expect((await post(app, ip, undefined, big)).status).toBe(401);

    // Just under the cap is an ordinary request
    const near = initializeBody('x'.repeat(max - 1024));
    expect(near.length).toBeLessThanOrEqual(max);
    expect((await post(app, ip, 'good-near', near)).status).toBe(200);
  });
});
