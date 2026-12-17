import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { useMarketStore } from '@/stores/market';
import { MarketWsClient } from './use-market-ws';

/**
 * The hidden tab held awake for price alerts (#2255) keeps only the
 * holders' channels subscribed on the server (#2257); the rest are cut and
 * resent on return, and an unheld hidden tab still drops the socket
 */

const HIDDEN_DISCONNECT_MS = 5 * 60_000;
const ALERTS = 'acct:me:events';
const TICKER = 'md:ticker:bitget:demo:BTC-USDT-PERP';
const BOOK = 'md:book:bitget:demo:BTC-USDT-PERP';

type Frame = { op: string; channel?: string };

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readyState = 1;
  sent: Frame[] = [];
  closed = false;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: () => void;
  constructor(readonly url: string) {
    FakeSocket.sockets.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Frame);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  /** Opens and authenticates, as the server would */
  ready() {
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ op: 'auth', ok: true }) });
  }
  ops(op: string): string[] {
    return this.sent.filter((f) => f.op === op).map((f) => f.channel ?? '');
  }
}

const g = globalThis as unknown as Record<string, unknown>;
const saved = {
  WebSocket: g.WebSocket,
  document: g.document,
  location: g.location,
  setTimeout: g.setTimeout,
  clearTimeout: g.clearTimeout,
};

let visibility: 'visible' | 'hidden';
let onVisibility: (() => void) | undefined;
/** Timers the client set, keyed by delay; run by hand */
let timers: Map<number, { delay: number; fn: () => void }>;
let nextTimer: number;

function setVisibility(v: 'visible' | 'hidden') {
  visibility = v;
  onVisibility?.();
}

/** Runs the hidden-tab countdown, if one is armed */
function hiddenTimeout() {
  for (const [id, t] of timers) {
    if (t.delay === HIDDEN_DISCONNECT_MS) {
      timers.delete(id);
      t.fn();
    }
  }
}

beforeEach(() => {
  FakeSocket.sockets = [];
  visibility = 'visible';
  onVisibility = undefined;
  timers = new Map();
  nextTimer = 1;
  g.WebSocket = FakeSocket;
  g.location = { protocol: 'http:', host: 'test' };
  g.document = {
    get visibilityState() {
      return visibility;
    },
    addEventListener: (_: string, fn: () => void) => {
      onVisibility = fn;
    },
    removeEventListener: () => {
      onVisibility = undefined;
    },
  };
  g.setTimeout = (fn: () => void, delay = 0) => {
    const id = nextTimer++;
    timers.set(id, { delay, fn });
    return id;
  };
  g.clearTimeout = (id: number) => {
    timers.delete(id);
  };
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) g[k] = v;
  // The store is the app's singleton: leave it as a fresh page has it
  useMarketStore.setState({
    wsStatus: 'disconnected',
    wsConnectedAt: undefined,
  });
});

/** A started client with a page's market streams and the alert channel */
function pageClient() {
  const ws = new MarketWsClient();
  ws.start();
  ws.subscribe(TICKER);
  ws.subscribe(BOOK);
  ws.subscribe(ALERTS);
  const socket = FakeSocket.sockets[0];
  if (!socket) throw new Error('no socket');
  socket.ready();
  return { ws, socket };
}

describe('hidden while held awake: only the holders channels stay', () => {
  test('past the countdown the market streams are cut, the socket and the alert channel stay', () => {
    const { ws, socket } = pageClient();
    ws.keepAwake([ALERTS]);
    setVisibility('hidden');
    hiddenTimeout();
    expect(socket.closed).toBe(false);
    expect(socket.ops('unsubscribe').sort()).toEqual([BOOK, TICKER]);
    // nothing to judge as stale while they're cut on purpose
    expect(ws.marketChannels()).toEqual([]);
  });

  test('back in view: the cut channels are resubscribed and the quiet clock restarts', () => {
    const { ws, socket } = pageClient();
    ws.keepAwake([ALERTS]);
    setVisibility('hidden');
    hiddenTimeout();
    useMarketStore.getState().setWsStatus('connected');
    useMarketStore.setState({ wsConnectedAt: 1 });
    const subsBefore = socket.ops('subscribe').length;
    setVisibility('visible');
    expect(socket.ops('subscribe').slice(subsBefore).sort()).toEqual([
      BOOK,
      TICKER,
    ]);
    expect(useMarketStore.getState().wsConnectedAt).toBeGreaterThan(1);
    expect(ws.marketChannels().sort()).toEqual([BOOK, TICKER]);
  });

  test('a page subscribing or leaving while cut is only recorded, and sent on return', () => {
    const { ws, socket } = pageClient();
    ws.keepAwake([ALERTS]);
    setVisibility('hidden');
    hiddenTimeout();
    const sent = socket.sent.length;
    const candle = 'md:candle:bitget:demo:BTC-USDT-PERP:1m';
    ws.subscribe(candle);
    // the ticker's page leaves: it was already cut on the server
    const leave = ws.subscribe(TICKER);
    leave();
    expect(socket.sent.length).toBe(sent);
    setVisibility('visible');
    expect(socket.ops('subscribe').slice(-3).sort()).toEqual(
      [BOOK, TICKER, candle].sort(),
    );
  });

  test('a reconnect while cut sends only the holders channels', () => {
    const { ws, socket } = pageClient();
    ws.keepAwake([ALERTS]);
    setVisibility('hidden');
    hiddenTimeout();
    socket.onclose?.();
    // the backoff timer fires the reconnect
    for (const [id, t] of timers) {
      if (t.delay !== HIDDEN_DISCONNECT_MS) {
        timers.delete(id);
        t.fn();
      }
    }
    const again = FakeSocket.sockets[1];
    if (!again) throw new Error('no reconnect');
    again.ready();
    expect(again.ops('subscribe')).toEqual([ALERTS]);
  });

  test('let go while hidden: the usual countdown, then the socket drops', () => {
    const { ws, socket } = pageClient();
    const release = ws.keepAwake([ALERTS]);
    setVisibility('hidden');
    hiddenTimeout();
    release();
    // the alert channel is no longer needed while cut
    expect(socket.ops('unsubscribe')).toContain(ALERTS);
    hiddenTimeout();
    expect(socket.closed).toBe(true);
  });
});

describe('unchanged without a holder', () => {
  test('hidden past the countdown: the socket drops; back in view: reconnect with everything', () => {
    const { socket } = pageClient();
    setVisibility('hidden');
    hiddenTimeout();
    expect(socket.closed).toBe(true);
    expect(socket.ops('unsubscribe')).toEqual([]);
    setVisibility('visible');
    const again = FakeSocket.sockets[1];
    if (!again) throw new Error('no reconnect');
    again.ready();
    expect(again.ops('subscribe').sort()).toEqual([ALERTS, BOOK, TICKER]);
  });

  test('a holder arriving after the drop reconnects trimmed, not with the page streams', () => {
    const { ws, socket } = pageClient();
    setVisibility('hidden');
    hiddenTimeout();
    expect(socket.closed).toBe(true);
    ws.keepAwake([ALERTS]);
    const again = FakeSocket.sockets[1];
    if (!again) throw new Error('no reconnect');
    again.ready();
    expect(again.ops('subscribe')).toEqual([ALERTS]);
    setVisibility('visible');
    expect(again.ops('subscribe').slice(1).sort()).toEqual([BOOK, TICKER]);
  });

  test('visible all along: holding changes nothing', () => {
    const { ws, socket } = pageClient();
    const release = ws.keepAwake([ALERTS]);
    release();
    expect(socket.ops('unsubscribe')).toEqual([]);
    expect(socket.closed).toBe(false);
  });
});

describe('reconnectNow (the native network came back, #2340)', () => {
  test('a dropped socket waiting out its backoff connects at once, the timer goes', () => {
    const { ws, socket } = pageClient();
    socket.onclose?.();
    expect(timers.size).toBe(1);
    ws.reconnectNow();
    expect(timers.size).toBe(0);
    const again = FakeSocket.sockets[1];
    if (!again) throw new Error('no reconnect');
    again.ready();
    expect(again.ops('subscribe').sort()).toEqual([ALERTS, BOOK, TICKER]);
  });

  test('a live socket is left alone; a stopped client opens nothing', () => {
    const { ws } = pageClient();
    ws.reconnectNow();
    expect(FakeSocket.sockets).toHaveLength(1);
    ws.stop();
    ws.reconnectNow();
    expect(FakeSocket.sockets).toHaveLength(1);
  });

  test('suspended in the background: left for the return to the foreground', () => {
    const { ws } = pageClient();
    setVisibility('hidden');
    hiddenTimeout();
    ws.reconnectNow();
    expect(FakeSocket.sockets).toHaveLength(1);
  });
});
