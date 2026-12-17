import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  AuthError,
  authFailureCode,
  ExchangeUnavailableError,
} from '../../core/errors';
import {
  OKX_POSITIONS_SUBSCRIBE,
  OkxPositionStream,
  okxPrivateStreamError,
  okxWsLoginFrame,
  parseOkxPositionFrame,
} from './ws-private';

/**
 * OKX private WS positions stream (Issue #353).
 *
 * The login frame is checked verbatim against overview.md › WebSocket › "登录"
 * (Login): timestamp in **seconds** (the REST signature uses an ISO
 * millisecond string — the two differ, and mixing them gives 60006/60009),
 * prehash string `timestamp + 'GET' + '/users/self/verify'`, base64.
 * The connection flow uses a fake exchange on Bun: login → subscribe → push
 * frames → a rejected login ends the subscription.
 */
const CREDS = { apiKey: 'key', apiSecret: 'secret', passphrase: 'pp' };

describe('login frame', () => {
  test('timestamp in seconds; sign is base64 of hmac256 over the documented prehash string', () => {
    const frame = JSON.parse(okxWsLoginFrame(CREDS, 1_704_876_947_999));
    const arg = frame.args[0];
    expect(frame.op).toBe('login');
    expect(arg.timestamp).toBe('1704876947');
    expect(arg.apiKey).toBe('key');
    expect(arg.passphrase).toBe('pp');
    expect(arg.sign).toBe(
      createHmac('sha256', 'secret')
        .update('1704876947GET/users/self/verify')
        .digest('base64'),
    );
  });

  test('subscribes to SWAP only and turns off the 5s periodic snapshot (event pushes only)', () => {
    const sub = JSON.parse(OKX_POSITIONS_SUBSCRIBE);
    expect(sub.args).toEqual([
      {
        channel: 'positions',
        instType: 'SWAP',
        extraParams: '{"updateInterval":"0"}',
      },
    ]);
  });
});

describe('position frame parsing', () => {
  test('SWAP rows → update (pos passed through as is, 0 = closed); OPTION rows produce nothing', () => {
    const out = parseOkxPositionFrame({
      arg: { channel: 'positions', instType: 'ANY' },
      eventType: 'event_update',
      data: [
        {
          instType: 'SWAP',
          instId: 'BTC-USDT-SWAP',
          pos: '0',
          uTime: '1700000000123',
        },
        {
          instType: 'OPTION',
          instId: 'BTC-USD-250926-60000-C',
          pos: '1',
          uTime: '1',
        },
      ],
    });
    expect(out).toEqual([
      {
        kind: 'update',
        ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
        ts: 1700000000123,
        quantity: '0',
      },
    ]);
  });

  test('non-positions frames produce nothing', () => {
    expect(
      parseOkxPositionFrame({ arg: { channel: 'account' }, data: [{}] }),
    ).toEqual([]);
    expect(parseOkxPositionFrame({ event: 'subscribe' })).toEqual([]);
  });
});

/** Fake exchange: records received frames and replies per script */
function fakeExchange(opts: {
  /**
   * Error frame returned on rejected login (code as is; Bitget's was measured
   * to be a number)
   */
  rejectLogin?: { code: string | number; msg: string };
  /** Login succeeds but the subscribe gets no ack (or an error) */
  onSubscribe?: 'silent' | 'error';
}) {
  const received: string[] = [];
  let sock: { send(s: string): void } | undefined;
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      return srv.upgrade(req)
        ? undefined
        : new Response('nope', { status: 400 });
    },
    websocket: {
      open(ws) {
        sock = ws;
      },
      message(ws, raw) {
        const text = String(raw);
        received.push(text);
        if (text === 'ping') return void ws.send('pong');
        const msg = JSON.parse(text);
        if (msg.op === 'login') {
          ws.send(
            opts.rejectLogin
              ? JSON.stringify({ event: 'error', ...opts.rejectLogin })
              : JSON.stringify({ event: 'login', code: '0', msg: '' }),
          );
        } else if (msg.op === 'subscribe') {
          if (opts.onSubscribe === 'silent') return;
          if (opts.onSubscribe === 'error') {
            ws.send(
              JSON.stringify({
                event: 'error',
                code: '60012',
                msg: 'Invalid request',
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ event: 'subscribe', arg: msg.args[0] }));
        }
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    received,
    push: (frame: unknown) => sock?.send(JSON.stringify(frame)),
    stop: () => server.stop(true),
  };
}

async function next<T>(
  it: AsyncIterator<T>,
  ms = 3_000,
): Promise<IteratorResult<T>> {
  return Promise.race([
    it.next(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('timeout waiting for frame')), ms),
    ),
  ]);
}

/** Expect the subscription to end with an error (#420); returns that error */
async function endError<T>(it: AsyncIterator<T>, ms = 3_000): Promise<unknown> {
  return next(it, ms).then(
    (r) => {
      throw new Error(`expected the stream to fail, got ${JSON.stringify(r)}`);
    },
    (e: unknown) => e,
  );
}

describe('connection flow (fake exchange)', () => {
  test('login → subscribe → resync → event frames; unsubscribing closes the connection', async () => {
    const ex = fakeExchange({});
    const stream = new OkxPositionStream(
      { exchange: 'okx', ...CREDS },
      { url: ex.url, label: 'test' },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      const first = await next(it);
      expect(first.done).toBe(false);
      expect(first.value).toMatchObject({ kind: 'resync' });
      // Order: login before subscribe, and the subscribe frame is exactly that
      // one
      expect(JSON.parse(ex.received[0] as string).op).toBe('login');
      expect(ex.received[1]).toBe(OKX_POSITIONS_SUBSCRIBE);

      ex.push({
        arg: { channel: 'positions', instType: 'ANY' },
        eventType: 'event_update',
        data: [
          { instType: 'SWAP', instId: 'ETH-USDT-SWAP', pos: '3', uTime: '5' },
        ],
      });
      const second = await next(it);
      expect(second.value).toMatchObject({
        kind: 'update',
        ref: { symbol: 'ETH-USDT-PERP' },
        quantity: '3',
      });
    } finally {
      stream.subscription.unsubscribe();
      ex.stop();
    }
    expect((await it.next()).done).toBe(true);
  });

  test('login rejected (generic code, cause unknown): ends with ExchangeUnavailableError, no repeated re-login', async () => {
    const ex = fakeExchange({
      rejectLogin: { code: '60009', msg: 'Login failed.' },
    });
    const stream = new OkxPositionStream(
      { exchange: 'okx', ...CREDS },
      { url: ex.url, label: 'test-reject' },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      const err = await endError(it);
      // Not AuthError: can't tell whether it's an IP rejection, and
      // classifying it as invalid_key would send the user off to re-create the
      // key
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(err).not.toBeInstanceOf(AuthError);
      // After the error is handed over once, it ends normally and doesn't
      // throw again
      expect((await it.next()).done).toBe(true);
      // No second login attempt after the connection is closed
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ex.received.filter((t) => t.includes('"login"')).length).toBe(1);
    } finally {
      ex.stop();
    }
  });

  test('login rejected (key does not exist): ends with AuthError, classified invalid_key', async () => {
    // The ack verbatim as measured (2026-09-24, demo / live, random fake key)
    const ex = fakeExchange({
      rejectLogin: { code: '60032', msg: "API key doesn't exist" },
    });
    const stream = new OkxPositionStream(
      { exchange: 'okx', ...CREDS },
      { url: ex.url, label: 'test-reject-key' },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      const err = await endError(it);
      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).raw?.code).toBe('60032');
      expect(authFailureCode(err as AuthError)).toBe('invalid_key');
    } finally {
      ex.stop();
    }
  });
});

describe('login succeeds but the subscription is never confirmed → treated as dead (falls into the backoff path, not silent)', () => {
  test('no subscription ack: the subscription ends on timeout', async () => {
    const ex = fakeExchange({ onSubscribe: 'silent' });
    const stream = new OkxPositionStream(
      { exchange: 'okx', ...CREDS },
      { url: ex.url, label: 'test-silent', subscribeAckTimeoutMs: 300 },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      // An ack timeout is a connection-level matter, not a key problem
      expect(await endError(it, 2_000)).toBeInstanceOf(
        ExchangeUnavailableError,
      );
      // The subscribe frame was sent once (it wasn't skipped); the ack never
      // came
      expect(ex.received).toContain(OKX_POSITIONS_SUBSCRIBE);
    } finally {
      ex.stop();
    }
  });

  test('subscription rejected (error after login): the subscription also ends', async () => {
    const ex = fakeExchange({ onSubscribe: 'error' });
    const stream = new OkxPositionStream(
      { exchange: 'okx', ...CREDS },
      { url: ex.url, label: 'test-sub-error', subscribeAckTimeoutMs: 5_000 },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      expect(await endError(it, 2_000)).toBeInstanceOf(
        ExchangeUnavailableError,
      );
    } finally {
      ex.stop();
    }
  });
});

/**
 * Classification of error frames during login / subscribe (#420). Only codes
 * that really are about the key itself are AuthError — engine records an
 * account outage period based on it; timestamp (our clock) and the generic
 * "login failed" (possibly IP) don't count.
 */
describe('okxPrivateStreamError: error frame → error that ends the subscription', () => {
  test.each(['60005', '60007', '60024', '60032'])(
    '%s is genuinely about the key → AuthError (invalid_key)',
    (code) => {
      const err = okxPrivateStreamError(code, 'x');
      expect(err).toBeInstanceOf(AuthError);
      expect(authFailureCode(err as AuthError)).toBe('invalid_key');
    },
  );

  test('REST IP-whitelist code appearing in a WS frame → AuthError, recognized as ip_rejected', () => {
    const err = okxPrivateStreamError('50110', 'ip not in whitelist');
    expect(err).toBeInstanceOf(AuthError);
    expect(authFailureCode(err as AuthError)).toBe('ip_rejected');
  });

  test.each(['60009', '60004', '60006', '60012'])(
    '%s is not a key problem → ExchangeUnavailableError',
    (code) => {
      const err = okxPrivateStreamError(code, 'x');
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(err).not.toBeInstanceOf(AuthError);
    },
  );

  test('numeric code normalized to a string (the raw code is kept for isIpRejection and reporting)', () => {
    expect(okxPrivateStreamError(60032, 'x').raw?.code).toBe('60032');
    expect(okxPrivateStreamError(undefined, 'x')).toBeInstanceOf(
      ExchangeUnavailableError,
    );
  });
});
