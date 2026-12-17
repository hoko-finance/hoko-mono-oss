import { afterAll, describe, expect, test } from 'bun:test';
import type { PublicMarketClient } from './clients';
import {
  ExchangeUnavailableError,
  NetworkError,
  RequestTimeoutError,
} from './errors';
import { getAdapter } from './registry';
import '../index';

/**
 * Per-request timeout for public REST (Issue #546).
 *
 * The peer is simulated over **raw TCP**, not `Bun.serve`: the latter's
 * default 10s idleTimeout cuts the connection from the server side, so what
 * gets measured is the server's timeout, and a client with no timeout still
 * "returns" — the first version of the #546 probe was fooled by exactly
 * this. Neither peer here ever disconnects on its own:
 *
 * - blackhole: accepts the connection and never sends a byte (hangs waiting
 *   for headers);
 * - stall: sends complete headers + half a body, then stops writing (hangs
 *   reading the body). Listed separately because if the timeout only wraps
 *   `fetch()` itself, it completes as soon as headers arrive and
 *   `res.json()` still hangs forever.
 *
 * Before the fix this group was red: the adapter ignored
 * publicRestTimeoutMs and fetch carried no signal, so requests hung until
 * GUARD_MS and were judged hung.
 */

const TIMEOUT_MS = 300;
/**
 * Upper bound for "hung": far above TIMEOUT_MS, yet below bun test's 5s
 * per-test limit
 */
const GUARD_MS = 3_000;

type Peer = { stop(): void; port: number };
const peers: Peer[] = [];

function rawPeer(onData?: (sock: { write(s: string): number }) => void): Peer {
  const socks: { end(): void }[] = [];
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(sock) {
        socks.push(sock);
      },
      data(sock) {
        onData?.(sock);
      },
      close() {},
      error() {},
    },
  });
  const peer = {
    port: server.port,
    stop() {
      for (const s of socks) s.end();
      server.stop(true);
    },
  };
  peers.push(peer);
  return peer;
}

afterAll(() => {
  for (const p of peers) p.stop();
});

const blackhole = rawPeer();
const stall = rawPeer((sock) => {
  sock.write(
    'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{"code":"0","data":[',
  );
});

async function outcome(p: Promise<unknown>) {
  const t0 = Date.now();
  const r = await Promise.race([
    p.then(
      () => ({ kind: 'returned' as const }),
      (error: unknown) => ({ kind: 'threw' as const, error }),
    ),
    new Promise<{ kind: 'hung' }>((res) =>
      setTimeout(() => res({ kind: 'hung' }), GUARD_MS),
    ),
  ]);
  return { ...r, ms: Date.now() - t0 };
}

function client(
  exchange: 'okx' | 'bitget' | 'deribit',
  port: number,
): PublicMarketClient {
  return getAdapter(exchange).createPublicClient({
    endpoints: { rest: `http://127.0.0.1:${port}` },
    publicRestTimeoutMs: TIMEOUT_MS,
  });
}

const perpRef = (exchange: 'okx' | 'bitget') => ({
  exchange,
  marketType: 'perp' as const,
  symbol: 'ETH-USDT-PERP',
});

/**
 * Per exchange, the two reads the re-attach lock really goes through
 * (instruments + ticker); Deribit only has options wired
 */
const CALLS: [string, (c: PublicMarketClient) => Promise<unknown>][] = [
  ['okx.getTicker', (c) => c.getTicker(perpRef('okx'))],
  ['okx.getInstruments', (c) => c.getInstruments('perp')],
  ['bitget.getTicker', (c) => c.getTicker(perpRef('bitget'))],
  ['bitget.getInstruments', (c) => c.getInstruments('perp')],
  ['deribit.getInstruments', (c) => c.getInstruments('option')],
];

describe('per-request deadline for public REST (#546)', () => {
  for (const [peerName, peer] of [
    ['blackhole（不回响应头）', blackhole],
    ['stall（响应头已回、body 卡住）', stall],
  ] as const) {
    describe(peerName, () => {
      for (const [name, call] of CALLS) {
        test(`${name} throws RequestTimeoutError near the deadline`, async () => {
          const exchange = name.split('.')[0] as 'okx' | 'bitget' | 'deribit';
          const r = await outcome(call(client(exchange, peer.port)));
          expect(r.kind).toBe('threw');
          if (r.kind !== 'threw') return;
          expect(r.error).toBeInstanceOf(RequestTimeoutError);
          // Still a NetworkError: existing instanceof NetworkError branches
          // still hold
          expect(r.error).toBeInstanceOf(NetworkError);
          // Must not be read as "the exchange says it's unavailable" — the
          // exchange returned not a single byte
          expect(r.error).not.toBeInstanceOf(ExchangeUnavailableError);
          const e = r.error as RequestTimeoutError;
          expect(e.exchange).toBe(exchange);
          expect(e.timeoutMs).toBe(TIMEOUT_MS);
          expect(e.raw).toBeUndefined();
          expect(r.ms).toBeGreaterThanOrEqual(TIMEOUT_MS - 20);
          expect(r.ms).toBeLessThan(TIMEOUT_MS + 1_500);
        });
      }
    });
  }

  test('connection refused is still a plain NetworkError (not misreported as a timeout)', async () => {
    // Grab a port and then close it, to get a port nobody is listening on
    const tmp = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: { data() {} },
    });
    const port = tmp.port;
    tmp.stop(true);
    const r = await outcome(client('okx', port).getInstruments('perp'));
    expect(r.kind).toBe('threw');
    if (r.kind !== 'threw') return;
    expect(r.error).toBeInstanceOf(NetworkError);
    expect(r.error).not.toBeInstanceOf(RequestTimeoutError);
  });
});
