import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  AuthError,
  authFailureCode,
  ExchangeUnavailableError,
} from '../../core/errors';
import {
  BITGET_POSITIONS_SUBSCRIBE,
  BitgetPositionStream,
  bitgetPrivateStreamError,
  bitgetWsLoginFrame,
  parseBitgetPositionFrame,
} from './ws-private';

/**
 * Bitget private WS positions stream (Issue #353). Login string to sign:
 * `timestamp + 'GET' + '/user/verify'` (overview.md › WebSocket › login);
 * timestamp in seconds per the two docs samples — the text's "Unix
 * milliseconds" contradicts the samples; demo trading testing is
 * authoritative (see the ws-private.ts file header).
 */
const CREDS = { apiKey: 'key', apiSecret: 'secret', passphrase: 'pp' };

describe('login frame', () => {
  test('sign uses the documented prehash string; timestamp in seconds', () => {
    const arg = JSON.parse(bitgetWsLoginFrame(CREDS, 1_538_054_050_500))
      .args[0];
    expect(arg.timestamp).toBe('1538054050');
    expect(arg.sign).toBe(
      createHmac('sha256', 'secret')
        .update('1538054050GET/user/verify')
        .digest('base64'),
    );
  });

  test('subscribes to the UTA position channel', () => {
    expect(JSON.parse(BITGET_POSITIONS_SUBSCRIBE).args).toEqual([
      { instType: 'UTA', topic: 'position' },
    ]);
  });
});

describe('position frame parsing (push sample from websocket-private.md)', () => {
  test('symbol + marginCoin → unified symbol; size passed through as is', () => {
    const out = parseBitgetPositionFrame({
      arg: { instType: 'UTA', topic: 'position' },
      action: 'update',
      ts: 1736378720624,
      data: [
        {
          symbol: 'BTCUSDT',
          marginCoin: 'USDT',
          size: '0',
          updatedTime: '1736378720620',
        },
      ],
    });
    expect(out).toEqual([
      {
        kind: 'update',
        ref: {
          exchange: 'bitget',
          marketType: 'perp',
          symbol: 'BTC-USDT-PERP',
        },
        ts: 1736378720620,
        quantity: '0',
      },
    ]);
  });

  test('a USDC position (BTCPERP) maps to BTC-USDC-PERP, not BTCPERP-USDC-PERP (#2194)', () => {
    const out = parseBitgetPositionFrame({
      arg: { instType: 'UTA', topic: 'position' },
      action: 'update',
      ts: 1736378720624,
      data: [
        {
          symbol: 'BTCPERP',
          marginCoin: 'USDC',
          size: '0.01',
          updatedTime: '1736378720620',
        },
      ],
    });
    expect(
      out.map((c) => (c.kind === 'update' ? c.ref.symbol : c.kind)),
    ).toEqual(['BTC-USDC-PERP']);
  });

  test('non-position topics produce nothing', () => {
    expect(
      parseBitgetPositionFrame({
        arg: { instType: 'UTA', topic: 'order' },
        data: [{ symbol: 'BTCUSDT' }],
      }),
    ).toEqual([]);
  });
});

function fakeExchange(opts: {
  /**
   * Error frame returned on login rejection (code as is; Bitget was tested
   * to send a number)
   */
  rejectLogin?: { code: string | number; msg: string };
  /** Login succeeds but the subscription gets no ack (or an error) */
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
          ws.send(
            JSON.stringify({
              event: 'subscribe',
              arg: msg.args[0],
              code: '',
              msg: '',
            }),
          );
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

/** Expect the subscription to end with an error (#420), and return it */
async function endError<T>(it: AsyncIterator<T>, ms = 3_000): Promise<unknown> {
  return next(it, ms).then(
    (r) => {
      throw new Error(`expected the stream to fail, got ${JSON.stringify(r)}`);
    },
    (e: unknown) => e,
  );
}

describe('connection flow (fake exchange)', () => {
  test('login → subscribe → resync → event frames', async () => {
    const ex = fakeExchange({});
    const stream = new BitgetPositionStream(
      { exchange: 'bitget', ...CREDS },
      { url: ex.url, label: 'test' },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      expect((await next(it)).value).toMatchObject({ kind: 'resync' });
      expect(JSON.parse(ex.received[0] as string).op).toBe('login');
      expect(ex.received[1]).toBe(BITGET_POSITIONS_SUBSCRIBE);
      ex.push({
        arg: { instType: 'UTA', topic: 'position' },
        action: 'update',
        data: [
          {
            symbol: 'ETHUSDT',
            marginCoin: 'USDT',
            size: '1.5',
            updatedTime: '9',
          },
        ],
      });
      expect((await next(it)).value).toMatchObject({
        kind: 'update',
        ref: { symbol: 'ETH-USDT-PERP' },
        quantity: '1.5',
      });
    } finally {
      stream.subscription.unsubscribe();
      ex.stop();
    }
  });

  test('login rejected (generic code, cause unknown): ends with ExchangeUnavailableError, no repeated re-login', async () => {
    const ex = fakeExchange({
      rejectLogin: { code: '30005', msg: 'login fail' },
    });
    const stream = new BitgetPositionStream(
      { exchange: 'bitget', ...CREDS },
      { url: ex.url, label: 'test-reject' },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      const err = await endError(it);
      // Not AuthError: we can't tell whether the IP was rejected, and judging
      // it invalid_key would send the user off to re-sign the key
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(err).not.toBeInstanceOf(AuthError);
      // After the error is handed over once it's a normal end; no repeated
      // throws
      expect((await it.next()).done).toBe(true);
      // No second login attempt after the connection is closed
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ex.received.filter((t) => t.includes('"login"')).length).toBe(1);
    } finally {
      ex.stop();
    }
  });

  test('login rejected (key does not exist): ends with AuthError, classified invalid_key', async () => {
    // The ack verbatim from testing (2026-09-24, demo / live, random fake
    // key) — code is a **number**
    const ex = fakeExchange({
      rejectLogin: { code: 30011, msg: 'Invalid ACCESS_KEY' },
    });
    const stream = new BitgetPositionStream(
      { exchange: 'bitget', ...CREDS },
      { url: ex.url, label: 'test-reject-key' },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      const err = await endError(it);
      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).raw?.code).toBe('30011');
      expect(authFailureCode(err as AuthError)).toBe('invalid_key');
    } finally {
      ex.stop();
    }
  });
});

describe('login succeeds but the subscription is never confirmed → treated as dead (falls into the backoff path, not silent)', () => {
  test('no subscription ack: the subscription ends on timeout', async () => {
    const ex = fakeExchange({ onSubscribe: 'silent' });
    const stream = new BitgetPositionStream(
      { exchange: 'bitget', ...CREDS },
      { url: ex.url, label: 'test-silent', subscribeAckTimeoutMs: 300 },
    );
    const it = stream.subscription[Symbol.asyncIterator]();
    try {
      // Ack timeout is a connection-level matter, not a key problem
      expect(await endError(it, 2_000)).toBeInstanceOf(
        ExchangeUnavailableError,
      );
      // The subscribe frame was sent once (not unsent); the ack never came
      expect(ex.received).toContain(BITGET_POSITIONS_SUBSCRIBE);
    } finally {
      ex.stop();
    }
  });

  test('subscription rejected (error after login): the subscription also ends', async () => {
    const ex = fakeExchange({ onSubscribe: 'error' });
    const stream = new BitgetPositionStream(
      { exchange: 'bitget', ...CREDS },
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
 * Classification of error frames in the login / subscribe phase (#420).
 * Only codes really about the key itself are AuthError — engine records the
 * account fault window from it; timestamps (our clock) and the generic
 * "login failed" (possibly IP) don't count.
 */
describe('bitgetPrivateStreamError: error frame → error that ends the subscription', () => {
  test.each(['30011', '30012', '30015'])(
    '%s is genuinely about the key → AuthError (invalid_key)',
    (code) => {
      const err = bitgetPrivateStreamError(code, 'x');
      expect(err).toBeInstanceOf(AuthError);
      expect(authFailureCode(err as AuthError)).toBe('invalid_key');
    },
  );

  test('REST IP-whitelist code appearing in a WS frame → AuthError, recognized as ip_rejected', () => {
    const err = bitgetPrivateStreamError('40018', 'ip not in whitelist');
    expect(err).toBeInstanceOf(AuthError);
    expect(authFailureCode(err as AuthError)).toBe('ip_rejected');
  });

  test.each(['30005', '30013', '30014', '30001'])(
    '%s is not a key problem → ExchangeUnavailableError',
    (code) => {
      const err = bitgetPrivateStreamError(code, 'x');
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(err).not.toBeInstanceOf(AuthError);
    },
  );

  test('numeric code normalized to a string (the raw code is kept for isIpRejection and reporting)', () => {
    expect(bitgetPrivateStreamError(30015, 'x').raw?.code).toBe('30015');
    expect(bitgetPrivateStreamError(undefined, 'x')).toBeInstanceOf(
      ExchangeUnavailableError,
    );
  });
});
