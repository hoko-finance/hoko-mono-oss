/**
 * Probe: how TradingView defines the regular / extended sessions of the
 * instruments behind our TradFi perps (#1916). Read-only, public data, not
 * part of `bun test`.
 *
 * Asks TradingView's public chart WebSocket (`resolve_symbol`, the same call
 * its own chart makes, anonymous token) for each symbol's `timezone`,
 * `session`, `session_regular`, `session_extended` and `subsessions`, and
 * prints them. The table in packages/market-hours (trading-sessions.ts) is transcribed from this
 * output; rerun when TradingView changes a definition.
 *
 *   bun apps/web/scripts/probe-tv-sessions.ts            # the default set
 *   bun apps/web/scripts/probe-tv-sessions.ts COMEX:GC1! # any symbols
 */

const DEFAULT_SYMBOLS = [
  'NASDAQ:AAPL',
  'NASDAQ:IBIT',
  'COMEX:GC1!',
  'COMEX:SI1!',
  'NYMEX:PL1!',
  'NYMEX:PA1!',
  'COMEX:HG1!',
  'NYMEX:CL1!',
  'NYMEX:BB1!',
  'ICEEUR:BRN1!',
  'NYMEX:NG1!',
  'OSE:NK2251!',
  'CME:NKD1!',
  'TVC:NI225',
  'KRX:000660',
  'NASDAQ:SKHY',
  'TVC:GOLD',
];

const symbols = process.argv.slice(2).length
  ? process.argv.slice(2)
  : DEFAULT_SYMBOLS;

const frame = (msg: unknown) => {
  const s = JSON.stringify(msg);
  return `~m~${s.length}~m~${s}`;
};

function parseFrames(data: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < data.length) {
    const m = /^~m~(\d+)~m~/.exec(data.slice(i));
    if (!m) break;
    const len = Number(m[1]);
    const start = i + m[0].length;
    out.push(data.slice(start, start + len));
    i = start + len;
  }
  return out;
}

// Bun's WebSocket ignores HTTPS_PROXY (fetch reads it): behind a local
// proxy the socket never opened and the probe only timed out (2026-12-09)
const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
const ws = new WebSocket(
  'wss://data.tradingview.com/socket.io/websocket?type=chart',
  {
    headers: { Origin: 'https://www.tradingview.com' },
    ...(proxy ? { proxy } : {}),
  } as never,
);
const send = (m: string, p: unknown[]) => ws.send(frame({ m, p }));
const session = 'cs_probe';
const pending = new Set(symbols.map((_, i) => `sds_sym_${i + 1}`));
const ids = new Map(symbols.map((s, i) => [`sds_sym_${i + 1}`, s]));

const done = () => {
  ws.close();
  process.exit(0);
};
setTimeout(() => {
  console.error(
    'timeout; unresolved:',
    [...pending].map((k) => ids.get(k)),
  );
  done();
}, 20_000);

ws.onmessage = (ev) => {
  for (const f of parseFrames(String(ev.data))) {
    if (f.startsWith('~h~')) {
      ws.send(`~m~${f.length}~m~${f}`);
      continue;
    }
    let msg: { m?: string; p?: unknown[] };
    try {
      msg = JSON.parse(f);
    } catch {
      continue;
    }
    if (msg.m === 'symbol_resolved' || msg.m === 'symbol_error') {
      const key = String(msg.p?.[1]);
      const info = msg.p?.[2] as Record<string, unknown> | string;
      const name = ids.get(key);
      if (typeof info === 'object' && info) {
        console.log(
          JSON.stringify(
            {
              symbol: name,
              description: info.description,
              type: info.type,
              timezone: info.timezone,
              session: info.session,
              session_display: info.session_display,
              session_regular: info.session_regular,
              session_extended: info.session_extended,
              session_holidays: info.session_holidays,
              corrections: info.corrections,
              subsessions: info.subsessions,
            },
            null,
            1,
          ),
        );
      } else {
        console.log(name, 'error', info);
      }
      pending.delete(key);
      if (pending.size === 0) done();
    }
  }
};

ws.onopen = () => {
  send('set_auth_token', ['unauthorized_user_token']);
  send('chart_create_session', [session, '']);
  for (const [key, sym] of ids) {
    send('resolve_symbol', [
      session,
      key,
      `=${JSON.stringify({ symbol: sym, adjustment: 'splits', session: 'extended' })}`,
    ]);
  }
};
