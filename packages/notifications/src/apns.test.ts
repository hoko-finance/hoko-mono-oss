import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { generateKeyPairSync, type KeyObject, verify } from 'node:crypto';
import http2 from 'node:http2';
import type { NotificationPayload } from '@hoko/schemas';
import { forgetSecrets, scrubSecrets } from '@hoko/telemetry';
import {
  APNS_HOSTS,
  APNS_JWT_TTL_MS,
  APNS_MAX_PAYLOAD_BYTES,
  type ApnsRequest,
  type ApnsResponse,
  apnsCollapseId,
  apnsJwt,
  apnsPayloadOf,
  createHttp2Transport,
  resetApnsJwt,
  sendApns,
  signApnsJwt,
} from './apns';
import {
  normalizeP8,
  notificationConfig,
  resetNotificationConfig,
} from './config';
import { PUSH_TTL_SECONDS, pushMessageOf } from './push';

/**
 * The APNs channel (#2342) without Apple: an injected transport for the
 * request shape and the outcome rules, and a local HTTP/2 server for the
 * real `node:http2` transport (it does work under Bun — h2c here; TLS was
 * checked by hand on 1.4.4).
 */

const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
});
const PEM = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
const TOKEN = 'a1'.repeat(32);

const snapshot = { ...process.env };

function configure(extra: Record<string, string> = {}): void {
  process.env.APNS_KEY_ID = 'KEYID12345';
  process.env.APNS_TEAM_ID = 'TEAMID1234';
  process.env.APNS_BUNDLE_ID = 'finance.hoko.terminal';
  process.env.APNS_KEY_P8 = PEM;
  delete process.env.APNS_KEY_PATH;
  delete process.env.APNS_ENV;
  Object.assign(process.env, extra);
  resetNotificationConfig();
  resetApnsJwt();
}

function restore(): void {
  process.env = { ...snapshot };
  resetNotificationConfig();
  resetApnsJwt();
  forgetSecrets();
}

function decodePart(part: string | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'));
}

function verifyJwt(jwt: string, key: KeyObject): boolean {
  const [h, c, s] = jwt.split('.');
  return verify(
    'sha256',
    Buffer.from(`${h}.${c}`),
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(s ?? '', 'base64url'),
  );
}

/** A transport that records the request and answers as told */
function scripted(...answers: (ApnsResponse | Error)[]) {
  const requests: ApnsRequest[] = [];
  const transport = async (request: ApnsRequest) => {
    requests.push(request);
    const next = answers.shift() ?? { status: 200, body: '' };
    if (next instanceof Error) throw next;
    return next;
  };
  return { requests, transport };
}

const PAYLOAD: NotificationPayload = {
  title: '已成交 · BTC-USDT-PERP',
  body: '永续买入 1 @ 100000\nOKX · abcd*****',
  category: 'fill',
  url: '/perps?symbol=BTC-USDT-PERP',
  tag: 'fill:order-1:1',
  timestamp: 1_797_000_000_000,
};

describe('config', () => {
  afterEach(restore);

  test('unset = channel off, no error', () => {
    for (const k of [
      'APNS_KEY_ID',
      'APNS_TEAM_ID',
      'APNS_BUNDLE_ID',
      'APNS_KEY_P8',
      'APNS_KEY_PATH',
    ]) {
      delete process.env[k];
    }
    resetNotificationConfig();
    expect(notificationConfig().apns).toBeNull();
  });

  test('all four set = on; APNS_ENV only picks the fallback host', () => {
    configure();
    expect(notificationConfig().apns).toMatchObject({
      keyId: 'KEYID12345',
      teamId: 'TEAMID1234',
      bundleId: 'finance.hoko.terminal',
      defaultEnvironment: 'production',
    });
    configure({ APNS_ENV: 'sandbox' });
    expect(notificationConfig().apns?.defaultEnvironment).toBe('sandbox');
  });

  test('half a config or a bad key = off, never a throw', () => {
    configure({ APNS_TEAM_ID: '' });
    expect(notificationConfig().apns).toBeNull();
    configure({ APNS_KEY_P8: 'not a key at all' });
    expect(notificationConfig().apns).toBeNull();
  });

  test('the key is registered for redaction the moment it is read', () => {
    configure();
    forgetSecrets();
    resetNotificationConfig();
    notificationConfig();
    const body = PEM.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    expect(scrubSecrets(`oops ${PEM.trim()} end`)).toBe('oops *** end');
    expect(scrubSecrets(`k=${body}`)).toBe('k=***');
  });

  test('.p8 accepted with real newlines, literal \\n, or the bare body', () => {
    const body = PEM.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    for (const raw of [PEM, PEM.replace(/\n/g, '\\n'), body]) {
      configure({ APNS_KEY_P8: raw });
      expect(notificationConfig().apns).not.toBeNull();
    }
    expect(normalizeP8(body)).toContain('-----BEGIN PRIVATE KEY-----\n');
  });
});

describe('provider token (ES256 JWT)', () => {
  beforeEach(() => configure());
  afterAll(restore);

  test('header {alg: ES256, kid}, claims {iss: team, iat: seconds}, verifiable with the public key', () => {
    const config = notificationConfig().apns;
    if (!config) throw new Error('apns not configured');
    const jwt = signApnsJwt(config, 1_797_000_000_123);
    const [h, c] = jwt.split('.');
    expect(decodePart(h)).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(decodePart(c)).toEqual({ iss: 'TEAMID1234', iat: 1_797_000_000 });
    expect(verifyJwt(jwt, publicKey)).toBe(true);
  });

  test('cached for 50 minutes (Apple: refresh between 20 and 60), then re-minted', () => {
    const config = notificationConfig().apns;
    if (!config) throw new Error('apns not configured');
    const t0 = 1_797_000_000_000;
    const first = apnsJwt(config, t0);
    expect(apnsJwt(config, t0 + APNS_JWT_TTL_MS - 1)).toBe(first);
    const second = apnsJwt(config, t0 + APNS_JWT_TTL_MS);
    expect(second).not.toBe(first);
    expect(decodePart(second.split('.')[1]).iat).toBe(
      Math.floor((t0 + APNS_JWT_TTL_MS) / 1000),
    );
  });

  test('a rotated key id never reuses the old token', () => {
    const config = notificationConfig().apns;
    if (!config) throw new Error('apns not configured');
    const first = apnsJwt(config, 1_797_000_000_000);
    const rotated = apnsJwt(
      { ...config, keyId: 'NEWKEY0000' },
      1_797_000_001_000,
    );
    expect(rotated).not.toBe(first);
    expect(decodePart(rotated.split('.')[0]).kid).toBe('NEWKEY0000');
  });

  test('ExpiredProviderToken drops the cache only past the 20-minute floor', async () => {
    const t0 = 1_797_000_000_000;
    const expired = { status: 403, body: '{"reason":"ExpiredProviderToken"}' };
    const { requests, transport } = scripted(expired, expired, {
      status: 200,
      body: '',
    });
    const auth = (i: number) => requests[i]?.headers.authorization;
    await sendApns({ token: TOKEN, environment: 'production' }, PAYLOAD, {
      transport,
      now: () => t0,
    });
    // 5 minutes later: too fresh to re-mint (would be TooManyProviderTokenUpdates)
    await sendApns({ token: TOKEN, environment: 'production' }, PAYLOAD, {
      transport,
      now: () => t0 + 5 * 60_000,
    });
    expect(auth(1)).toBe(auth(0));
    // 25 minutes: the 403 at minute 5 didn't drop it, so still the same…
    await sendApns({ token: TOKEN, environment: 'production' }, PAYLOAD, {
      transport,
      now: () => t0 + 25 * 60_000,
    });
    expect(auth(2)).toBe(auth(0));
    // …but a 403 past the floor does
    const again = scripted(expired, { status: 200, body: '' });
    await sendApns({ token: TOKEN, environment: 'production' }, PAYLOAD, {
      transport: again.transport,
      now: () => t0 + 25 * 60_000,
    });
    await sendApns({ token: TOKEN, environment: 'production' }, PAYLOAD, {
      transport: again.transport,
      now: () => t0 + 26 * 60_000,
    });
    expect(again.requests[1]?.headers.authorization).not.toBe(auth(0));
  });
});

describe('request', () => {
  beforeEach(() => configure());
  afterAll(restore);

  test('host by the token’s environment, path, and the APNs headers', async () => {
    const now = 1_797_000_000_000;
    const { requests, transport } = scripted(
      { status: 200, body: '' },
      { status: 200, body: '' },
    );
    expect(
      await sendApns({ token: TOKEN, environment: 'production' }, PAYLOAD, {
        transport,
        now: () => now,
      }),
    ).toEqual({ ok: true });
    await sendApns({ token: TOKEN, environment: 'sandbox' }, PAYLOAD, {
      transport,
      now: () => now,
    });
    expect(requests[0]?.origin).toBe(APNS_HOSTS.production);
    expect(requests[0]?.origin).toBe('https://api.push.apple.com');
    expect(requests[1]?.origin).toBe('https://api.sandbox.push.apple.com');
    expect(requests[0]?.path).toBe(`/3/device/${TOKEN}`);
    expect(requests[0]?.headers).toMatchObject({
      'apns-topic': 'finance.hoko.terminal',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(now / 1000 + PUSH_TTL_SECONDS),
      'apns-collapse-id': 'fill:order-1:1',
      'content-type': 'application/json',
    });
    expect(requests[0]?.headers.authorization).toMatch(
      /^bearer [\w-]+\.[\w-]+\.[\w-]+$/,
    );
  });

  test('payload: the Web Push message mapped into aps + custom keys', () => {
    const parsed = JSON.parse(apnsPayloadOf(PAYLOAD));
    const message = pushMessageOf(PAYLOAD);
    expect(parsed.aps).toEqual({
      alert: { title: message.title, body: message.body },
      sound: 'default',
    });
    // Everything else rides exactly as Web Push sends it (the app reads url
    // the way the Service Worker does)
    const { title: _t, body: _b, ...custom } = message;
    const { aps: _aps, ...rest } = parsed;
    expect(rest).toEqual(custom);
    expect(rest.url).toBe('/perps?symbol=BTC-USDT-PERP');
  });

  test('no body / no tag: alert has only the title, no collapse id', async () => {
    const { requests, transport } = scripted({ status: 200, body: '' });
    await sendApns(
      { token: TOKEN, environment: 'production' },
      { title: 'Hi' },
      { transport },
    );
    const parsed = JSON.parse(requests[0]?.body ?? '{}');
    expect(parsed.aps.alert).toEqual({ title: 'Hi' });
    expect(requests[0]?.headers['apns-collapse-id']).toBeUndefined();
  });

  test('a tag over 64 bytes is hashed, not cut (cut tags sharing a prefix would replace each other)', () => {
    const a = `fill:${'x'.repeat(80)}:1`;
    const b = `fill:${'x'.repeat(80)}:2`;
    expect(apnsCollapseId('short')).toBe('short');
    expect(apnsCollapseId(a)?.length).toBe(64);
    expect(apnsCollapseId(a)).not.toBe(apnsCollapseId(b));
  });

  test('a body that would exceed 4 KB is clipped, the payload stays under the cap', () => {
    const json = apnsPayloadOf({ ...PAYLOAD, body: '成交'.repeat(2000) });
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    expect(JSON.parse(json).aps.alert.body.endsWith('…')).toBe(true);
  });
});

describe('outcomes', () => {
  beforeEach(() => configure());
  afterAll(restore);

  const send = async (...answers: (ApnsResponse | Error)[]) => {
    const s = scripted(...answers);
    const outcome = await sendApns(
      { token: TOKEN, environment: 'production' },
      PAYLOAD,
      { transport: s.transport },
    );
    return { outcome, calls: s.requests.length };
  };

  test('410 Unregistered and 400 BadDeviceToken = dead (the row is deleted)', async () => {
    expect(
      (await send({ status: 410, body: '{"reason":"Unregistered"}' })).outcome,
    ).toMatchObject({
      ok: false,
      dead: true,
      status: 410,
      reason: 'Unregistered',
    });
    expect(
      (await send({ status: 400, body: '{"reason":"BadDeviceToken"}' }))
        .outcome,
    ).toMatchObject({
      ok: false,
      dead: true,
      reason: 'BadDeviceToken',
    });
  });

  test('our own misconfiguration is not the device’s fault: wrong topic / bad key never delete', async () => {
    for (const [status, reason] of [
      [400, 'DeviceTokenNotForTopic'],
      [400, 'BadTopic'],
      [403, 'InvalidProviderToken'],
    ] as const) {
      expect(
        (await send({ status, body: JSON.stringify({ reason }) })).outcome,
      ).toMatchObject({
        ok: false,
        dead: false,
        reason,
      });
    }
  });

  test('429 / 5xx: reported, not dead, and sent exactly once (no retry)', async () => {
    for (const [status, reason] of [
      [429, 'TooManyRequests'],
      [500, 'InternalServerError'],
      [503, 'ServiceUnavailable'],
    ] as const) {
      const { outcome, calls } = await send(
        { status, body: JSON.stringify({ reason }) },
        { status: 200, body: '' },
      );
      expect(outcome).toMatchObject({ ok: false, dead: false, status, reason });
      expect(calls).toBe(1);
    }
  });

  test('a transport error is a failure, not a throw; a body without reason falls back to the status', async () => {
    expect((await send(new Error('socket hang up'))).outcome).toMatchObject({
      ok: false,
      dead: false,
      status: null,
      reason: 'socket hang up',
    });
    expect((await send({ status: 502, body: '<html>' })).outcome).toMatchObject(
      {
        reason: 'http_502',
      },
    );
  });

  test('timeout: flagged as timedOut, not dead, not resent', async () => {
    let calls = 0;
    const outcome = await sendApns(
      { token: TOKEN, environment: 'production' },
      PAYLOAD,
      {
        transport: () => {
          calls += 1;
          return new Promise<ApnsResponse>(() => undefined);
        },
        timeoutMs: 20,
      },
    );
    expect(outcome).toMatchObject({
      ok: false,
      dead: false,
      timedOut: true,
      reason: 'timeout',
    });
    expect(calls).toBe(1);
  });

  test('not configured: nothing is sent', async () => {
    restore();
    for (const k of ['APNS_KEY_P8', 'APNS_KEY_PATH']) delete process.env[k];
    resetNotificationConfig();
    const { outcome, calls } = await send({ status: 200, body: '' });
    expect(outcome).toMatchObject({ ok: false, reason: 'apns_not_configured' });
    expect(calls).toBe(0);
  });
});

describe('node:http2 transport against a local HTTP/2 server', () => {
  beforeEach(() => configure());
  afterAll(restore);

  test('headers and body arrive, statuses map, one session carries several requests, a hung stream is cancelled', async () => {
    const seen: {
      path: string;
      headers: http2.IncomingHttpHeaders;
      body: string;
    }[] = [];
    const serverSessions: http2.ServerHttp2Session[] = [];
    const server = http2.createServer();
    server.on('session', (session) => {
      serverSessions.push(session);
    });
    server.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
      let body = '';
      stream.setEncoding('utf8');
      stream.on('data', (c: string) => {
        body += c;
      });
      stream.on('end', () => {
        const path = String(headers[':path']);
        seen.push({ path, headers, body });
        if (path.endsWith('/hang')) return;
        if (path.endsWith(`/${'de'.repeat(32)}`)) {
          stream.respond({
            ':status': 410,
            'content-type': 'application/json',
          });
          stream.end('{"reason":"Unregistered","timestamp":1}');
          return;
        }
        stream.respond({ ':status': 200, 'apns-id': 'x' });
        stream.end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as { port: number };
    const origin = `http://127.0.0.1:${port}`;
    const transport = createHttp2Transport();
    try {
      const ok = await sendApns(
        { token: TOKEN, environment: 'production' },
        PAYLOAD,
        {
          transport,
          origin,
        },
      );
      expect(ok).toEqual({ ok: true });
      const dead = await sendApns(
        { token: 'de'.repeat(32), environment: 'production' },
        PAYLOAD,
        { transport, origin },
      );
      expect(dead).toMatchObject({
        ok: false,
        dead: true,
        status: 410,
        reason: 'Unregistered',
      });

      expect(seen[0]?.path).toBe(`/3/device/${TOKEN}`);
      expect(seen[0]?.headers).toMatchObject({
        ':method': 'POST',
        'apns-topic': 'finance.hoko.terminal',
        'apns-push-type': 'alert',
        'apns-priority': '10',
      });
      expect(JSON.parse(seen[0]?.body ?? '{}').aps.alert.title).toBe(
        PAYLOAD.title,
      );
      // Apple asks for long-lived connections: both went over one session
      expect(serverSessions).toHaveLength(1);

      const hung = await sendApns(
        { token: 'hang', environment: 'production' },
        PAYLOAD,
        { transport, origin, timeoutMs: 100 },
      );
      expect(hung).toMatchObject({ ok: false, timedOut: true });
      // The session survives a cancelled stream
      expect(
        await sendApns({ token: TOKEN, environment: 'production' }, PAYLOAD, {
          transport,
          origin,
        }),
      ).toEqual({ ok: true });
      expect(serverSessions).toHaveLength(1);
    } finally {
      transport.close();
      // server.close() waits for every session to end; don't depend on the
      // client's GOAWAY reaching it
      for (const session of serverSessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('connection refused = a failure, not a throw', async () => {
    const transport = createHttp2Transport();
    try {
      const outcome = await sendApns(
        { token: TOKEN, environment: 'production' },
        PAYLOAD,
        { transport, origin: 'http://127.0.0.1:1', timeoutMs: 2000 },
      );
      expect(outcome).toMatchObject({ ok: false, dead: false });
    } finally {
      transport.close();
    }
  });
});
