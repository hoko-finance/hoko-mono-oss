import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';

/**
 * The per-account connection cap, told to the web (#2497). In a child
 * process with the local owner identity and a cap of 2: the env is read once
 * per process (same reason as middleware/auth-mode.test.ts)
 */
const CHILD = `
const { Hono } = await import('hono');
const hub = await import('${import.meta.dir}/hub.ts');
const app = new Hono().get('/ws', hub.wsUpgradeGuard, hub.upgradeWebSocket(hub.createWsHandlers));
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch, websocket: hub.websocket });
// Waits for what the server did, not for a while: a fixed pause goes red on
// a busy machine
const until = async (ok) => {
  for (const end = Date.now() + 10_000; !ok(); ) {
    if (Date.now() > end) throw new Error('timed out: ' + ok);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const counts = (c) => c.got.map((f) => f.count).join();
const open = async () => {
  const ws = new WebSocket('ws://127.0.0.1:' + server.port + '/ws');
  const c = { got: [], close: null, ws };
  ws.onmessage = (e) => c.got.push(JSON.parse(e.data));
  ws.onclose = (e) => { c.close = [e.code, e.reason]; };
  await until(() => c.got.length > 0);
  return c;
};
const a = await open();
const b = await open();
await until(() => counts(a) === '1,2');
const refused = await open();
await until(() => refused.close);
b.ws.close();
await until(() => counts(a) === '1,2,1');
const again = await open();
await until(() => counts(a) === '1,2,1,2');
console.log('OUT=' + JSON.stringify({ a: a.got, b: b.got, refused: [refused.got, refused.close], again: again.got }));
process.exit(0);
`;

test('every connection hears the count; one over the cap hears why and is closed', async () => {
  const child = Bun.spawn(['bun', '-e', CHILD], {
    cwd: import.meta.dir,
    env: {
      ...process.env,
      AUTH_MODE: 'local',
      NODE_ENV: 'production',
      WS_MAX_CONNECTIONS_PER_USER: '2',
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
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const out = /OUT=(.*)/.exec(stdout)?.[1];
  if (!out) throw new Error(stderr || stdout);
  const n = (count: number) => ({ op: 'connections', count, max: 2 });
  expect(JSON.parse(out)).toEqual({
    // 1, then 2 with b, 1 when b leaves, 2 again; the refused one never counts
    a: [n(1), n(2), n(1), n(2)],
    b: [n(2)],
    refused: [
      [{ op: 'error', error: 'connection limit reached', max: 2 }],
      [1008, 'connection limit reached'],
    ],
    again: [n(2)],
  });
}, 20_000);
