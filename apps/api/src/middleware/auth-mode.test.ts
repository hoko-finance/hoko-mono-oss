import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';

/**
 * AUTH_MODE wiring (#895): whether HTTP requireAuth and the /ws handshake
 * land on the same identity.
 *
 * The mode is fixed when env.ts loads, and a whole `bun test` run shares one
 * module registry, so changing process.env in the same process has no
 * effect — only a child process works. The child starts a minimal Hono app
 * (mounting only requireAuth and the one /ws route) and hits it with real
 * fetch / WebSocket; Redis points to a nonexistent port (subscription acks
 * don't depend on it, so no demand keys get written to the local Redis), and
 * the DB isn't touched either: the channel used, `acct:{did}:orders`,
 * doesn't check account ownership.
 */
const CHILD = `
const { Hono } = await import('hono');
const { requireAuth } = await import('${import.meta.dir}/auth.ts');
const hub = await import('${import.meta.dir}/../ws/hub.ts');
const app = new Hono()
  .get('/me', requireAuth, (c) => c.text(c.var.privyDid))
  .get('/ws', hub.wsUpgradeGuard, hub.upgradeWebSocket(hub.createWsHandlers));
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch, websocket: hub.websocket });
const http = 'http://127.0.0.1:' + server.port;
const get = async (headers = {}) => {
  const r = await fetch(http + '/me', { headers });
  return [r.status, await r.text()];
};
const probe = (headers, frames) => new Promise((resolve) => {
  const ws = new WebSocket(http.replace('http', 'ws') + '/ws', { headers });
  const got = [];
  ws.onopen = () => { for (const f of frames) ws.send(JSON.stringify(f)); };
  ws.onmessage = (e) => {
    const frame = JSON.parse(e.data);
    // Sent unasked on every change (ws/hub.ts announceConnections)
    if (frame.op === 'connections') return;
    got.push(frame);
    if (got.length === frames.length) { resolve(got); ws.close(); }
  };
  ws.onerror = () => resolve('error');
  ws.onclose = (e) => resolve(got.length ? got : 'closed:' + e.code);
  setTimeout(() => resolve('timeout'), 5000);
});
const frames = [
  { op: 'subscribe', channel: 'acct:did:local:owner:orders' },
  { op: 'subscribe', channel: 'acct:did:privy:someone:orders' },
];
const out = {
  plain: await get(),
  evilOrigin: (await get({ Origin: 'https://evil.example' }))[0],
  proxied: (await get({ 'X-Forwarded-For': '203.0.113.9' }))[0],
  ws: await probe({}, frames),
  wsProxied: await probe({ 'X-Forwarded-For': '203.0.113.9' }, frames),
};
console.log('OUT=' + JSON.stringify(out));
process.exit(0);
`;

type Out = {
  plain: [number, string];
  evilOrigin: number;
  proxied: number;
  ws: unknown;
  wsProxied: unknown;
};

async function runChild(env: Record<string, string>): Promise<Out> {
  const proc = Bun.spawn(['bun', '-e', CHILD], {
    cwd: import.meta.dir,
    env: {
      ...process.env,
      TELEMETRY_DISABLED: '1',
      HOST: '127.0.0.1',
      TRUST_PROXY: '',
      ALLOW_DEV_FALLBACKS: '',
      DEV_AUTH_DID: '',
      PRIVY_APP_ID: '',
      PRIVY_APP_SECRET: '',
      PRIVY_VERIFICATION_KEY: '',
      VITE_PRIVY_APP_ID: '',
      KMS_KEY_ID: '',
      CREDENTIALS_RETIRED_KEYS: '',
      CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
      REDIS_URL: 'redis://127.0.0.1:1',
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const line = stdout.split('\n').find((l) => l.startsWith('OUT='));
  if (!line) throw new Error(`子进程没有输出结果：\n${stdout}\n${stderr}`);
  return JSON.parse(line.slice(4)) as Out;
}

describe('AUTH_MODE wiring: HTTP and /ws share one basis (#895)', () => {
  test('local (production): no token means the local owner; cross-site / proxied requests are rejected', async () => {
    const out = await runChild({ AUTH_MODE: 'local', NODE_ENV: 'production' });
    expect(out.plain).toEqual([200, 'did:local:owner']);
    expect(out.evilOrigin).toBe(403);
    expect(out.proxied).toBe(403);
    // No first auth message needed: subscribing to one's own acct channel
    // succeeds and someone else's is rejected — the identity is
    // did:local:owner
    expect(out.ws).toEqual([
      {
        op: 'subscribe',
        channel: 'acct:did:local:owner:orders',
        ok: true,
      },
      { op: 'error', error: 'channel not allowed' },
    ]);
    // Rejected before upgrade (403); the connection is never established
    expect(out.wsProxied).not.toBeArray();
  }, 30_000);

  test('privy: behavior unchanged; no token → 401, unauthenticated /ws may not subscribe', async () => {
    const out = await runChild({
      AUTH_MODE: '',
      NODE_ENV: 'development',
      PRIVY_APP_ID: 'test-app',
      PRIVY_APP_SECRET: 'test-secret',
    });
    expect(out.plain[0]).toBe(401);
    expect(out.ws).toEqual([
      { op: 'error', error: 'unauthenticated' },
      { op: 'error', error: 'unauthenticated' },
    ]);
  }, 30_000);
});
