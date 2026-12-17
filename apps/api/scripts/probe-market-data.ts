/**
 * Read-only probe of the Alpaca and Massive free tiers (#2281, epic #2287):
 * what the keys actually get — auth shape, wrong-key status, how recent and
 * how deep the bars go, which asset classes the plan opens, how the symbol
 * lists mark ETFs, what the rate limit looks like. The answers decide how
 * #2283's proxy is written.
 *
 * Only GETs, no orders, no account changes. Keys come from the local root
 * `.env` (`ALPACA_API_KEY` or `ALPACA_KEY_ID`, `ALPACA_SECRET_KEY`,
 * `MASSIVE_API_KEY`) and are only ever sent to the two vendors — never
 * printed: every line printed has the keys masked out.
 *
 * Massive's free tier allows 5 requests / min, so its calls are spaced 13s
 * apart; the last section bursts on purpose to see the 429. About 4 minutes.
 *
 * Usage (from the repo root):
 *   bun apps/api/scripts/probe-market-data.ts            # both
 *   bun apps/api/scripts/probe-market-data.ts --alpaca   # one
 *   bun apps/api/scripts/probe-market-data.ts --massive
 */

const env = process.env;
const ALPACA_ID = env.ALPACA_API_KEY || env.ALPACA_KEY_ID || '';
const ALPACA_SECRET = env.ALPACA_SECRET_KEY || '';
const MASSIVE_KEY = env.MASSIVE_API_KEY || '';
const SECRETS = [ALPACA_ID, ALPACA_SECRET, MASSIVE_KEY].filter(
  (s) => s.length >= 6,
);

const only = new Set(process.argv.slice(2));
const runAlpaca = !only.has('--massive');
const runMassive = !only.has('--alpaca');

/** Any key that slips into a printed line becomes `***` */
function mask(text: string): string {
  let out = text;
  for (const s of SECRETS) out = out.split(s).join('***');
  return out;
}
const log = (...parts: unknown[]) =>
  console.log(
    mask(
      parts
        .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
        .join(' '),
    ),
  );

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();
const ago = (ms: number) => `${Math.round((Date.now() - ms) / 60_000)} 分钟前`;

interface Got {
  status: number;
  json: unknown;
  headers: Headers;
}

/**
 * A timeout reads as status 0, not a crash: Massive answers requests past
 * its rate limit by holding them (seen 12-15), not with an immediate 429
 */
async function get(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 20_000,
): Promise<Got> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { ...headers, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { status: 0, json: (err as Error).name, headers: new Headers() };
  }
  const text = await res.text();
  let json: unknown = text.slice(0, 300);
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, headers: res.headers };
}

/** A short, key-free view of an error body */
function errOf(g: Got): string {
  const j = g.json as Record<string, unknown> | string;
  if (typeof j === 'string') return j.slice(0, 200);
  return JSON.stringify({
    status: j.status,
    message: j.message ?? j.error,
    code: j.code,
  });
}

// ───────────────────────────── Alpaca ─────────────────────────────

async function alpaca() {
  log('\n════ Alpaca ════');
  if (!ALPACA_ID || !ALPACA_SECRET) {
    log('缺 ALPACA_API_KEY / ALPACA_SECRET_KEY，跳过');
    return;
  }
  const H = {
    'APCA-API-KEY-ID': ALPACA_ID,
    'APCA-API-SECRET-KEY': ALPACA_SECRET,
  };
  const D = 'https://data.alpaca.markets';

  // A1 the verify call #2282 uses
  const a1 = await get(
    `${D}/v2/stocks/SPY/bars?timeframe=1Day&limit=1&feed=iex`,
    H,
  );
  log('A1 验证调用（SPY IEX 日线 1 根）:', a1.status);
  log(
    '   限速头:',
    ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset']
      .map((h) => `${h}=${a1.headers.get(h)}`)
      .join(' '),
  );

  // A2 wrong secret
  const a2 = await get(
    `${D}/v2/stocks/SPY/bars?timeframe=1Day&limit=1&feed=iex`,
    {
      'APCA-API-KEY-ID': ALPACA_ID,
      'APCA-API-SECRET-KEY': 'wrong-secret-0000',
    },
  );
  log('A2 错 secret:', a2.status, errOf(a2));
  const a2b = await get(
    `${D}/v2/stocks/SPY/bars?timeframe=1Day&limit=1&feed=iex`,
    {
      'APCA-API-KEY-ID': 'PKNOTAREALKEY0000000',
      'APCA-API-SECRET-KEY': 'x0000000',
    },
  );
  log('A2b 不存在的 key id:', a2b.status, errOf(a2b));

  // A3 SIP including the last 15 minutes (end omitted = now)
  const start = iso(Date.now() - 5 * 86_400_000);
  const a3 = await get(
    `${D}/v2/stocks/AAPL/bars?timeframe=5Min&start=${start}&feed=sip&limit=10000`,
    H,
  );
  log(
    'A3 SIP 5 分钟线、不给 end:',
    a3.status,
    a3.status === 200 ? '' : errOf(a3),
  );

  // A4 SIP with end = now - 16 min
  const end = iso(Date.now() - 16 * 60_000);
  const a4 = await get(
    `${D}/v2/stocks/AAPL/bars?timeframe=5Min&start=${start}&end=${end}&feed=sip&limit=10000`,
    H,
  );
  const bars4 = (a4.json as { bars?: { t: string }[] }).bars ?? [];
  const last4 = bars4.at(-1)?.t;
  log(
    'A4 SIP 5 分钟线、end=now-16m:',
    a4.status,
    `${bars4.length} 根`,
    last4 ? `最后一根 ${last4}（${ago(Date.parse(last4))}）` : '',
    'next_page_token:',
    Boolean((a4.json as { next_page_token?: string }).next_page_token),
  );

  // A5 IEX including now
  const a5 = await get(
    `${D}/v2/stocks/AAPL/bars?timeframe=1Min&start=${iso(Date.now() - 2 * 86_400_000)}&feed=iex&limit=10000`,
    H,
  );
  const bars5 = (a5.json as { bars?: { t: string; v: number }[] }).bars ?? [];
  log(
    'A5 IEX 1 分钟线到现在:',
    a5.status,
    `${bars5.length} 根`,
    bars5.at(-1)
      ? `最后一根 ${bars5.at(-1)?.t}（${ago(Date.parse(bars5.at(-1)?.t ?? ''))}）`
      : '',
  );

  // A6 depth: daily and 1-minute, oldest first
  for (const [tf, from] of [
    ['1Day', '2000-01-01'],
    ['1Min', '2010-01-01'],
  ] as const) {
    const g = await get(
      `${D}/v2/stocks/AAPL/bars?timeframe=${tf}&start=${from}T00:00:00Z&feed=sip&limit=2&sort=asc`,
      H,
    );
    const b = ((g.json as { bars?: { t: string }[] }).bars ?? [])[0];
    log(`A6 ${tf} 最早一根:`, g.status, b?.t ?? errOf(g));
  }

  // A7 adjustment and the timeframes accepted
  for (const tf of [
    '1Min',
    '5Min',
    '15Min',
    '30Min',
    '1Hour',
    '4Hour',
    '1Day',
    '1Week',
    '1Month',
  ]) {
    const g = await get(
      `${D}/v2/stocks/SPY/bars?timeframe=${tf}&limit=1&feed=iex&adjustment=all`,
      H,
    );
    log(`A7 timeframe=${tf}:`, g.status, g.status === 200 ? '' : errOf(g));
  }

  // A8 snapshots
  for (const feed of ['iex', 'sip']) {
    const g = await get(
      `${D}/v2/stocks/snapshots?symbols=AAPL,SPY&feed=${feed}`,
      H,
    );
    const snap = (g.json as Record<string, Record<string, unknown>>).AAPL;
    log(
      `A8 snapshot feed=${feed}:`,
      g.status,
      snap ? `字段 ${Object.keys(snap).join(',')}` : errOf(g),
      snap ? `latestTrade.t=${(snap.latestTrade as { t?: string })?.t}` : '',
    );
  }

  // A9 the asset list: paper host first (free accounts are paper)
  for (const host of [
    'https://paper-api.alpaca.markets',
    'https://api.alpaca.markets',
  ]) {
    const g = await get(
      `${host}/v2/assets?status=active&asset_class=us_equity`,
      H,
    );
    if (g.status !== 200) {
      log(`A9 assets @ ${host}:`, g.status, errOf(g));
      continue;
    }
    const rows = g.json as {
      symbol: string;
      exchange: string;
      name: string;
      tradable: boolean;
      attributes?: string[];
      class: string;
    }[];
    const byEx = new Map<string, number>();
    const attrs = new Map<string, number>();
    for (const r of rows) {
      byEx.set(r.exchange, (byEx.get(r.exchange) ?? 0) + 1);
      for (const a of r.attributes ?? []) attrs.set(a, (attrs.get(a) ?? 0) + 1);
    }
    log(`A9 assets @ ${host}:`, `${rows.length} 行`);
    log('   按 exchange:', Object.fromEntries(byEx));
    log('   attributes 取值:', Object.fromEntries(attrs));
    log('   一行的字段:', Object.keys(rows[0] ?? {}).join(','));
    for (const sym of [
      'AAPL',
      'IBM',
      'SPY',
      'QQQ',
      'GLD',
      'TQQQ',
      'ARKK',
      'BRK.B',
    ]) {
      const r = rows.find((x) => x.symbol === sym);
      log(
        `   ${sym}:`,
        r
          ? { exchange: r.exchange, name: r.name, attributes: r.attributes }
          : '无',
      );
    }
    const etfByName = rows.filter((r) => /\bETF\b/i.test(r.name)).length;
    log(`   名称含 ETF 的: ${etfByName} 行`);
    break;
  }
}

// ───────────────────────────── Massive ─────────────────────────────

async function massive() {
  log('\n════ Massive ════');
  if (!MASSIVE_KEY) {
    log('缺 MASSIVE_API_KEY，跳过');
    return;
  }
  const bearer = { Authorization: `Bearer ${MASSIVE_KEY}` };
  const gap = () => sleep(13_000);
  const day = (offset: number) =>
    new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);

  const aggs = (g: Got) =>
    (g.json as { results?: { t: number }[]; resultsCount?: number }).results ??
    [];
  const aggLine = (g: Got) => {
    const r = aggs(g);
    if (g.status !== 200) return errOf(g);
    const last = r.at(-1)?.t;
    return `${r.length} 根${last ? `，最后一根 ${iso(last)}（${ago(last)}）` : ''}`;
  };

  // M1 / M2 host × auth
  const m1 = await get(
    'https://api.massive.com/v3/reference/tickers?limit=1',
    bearer,
  );
  log(
    'M1 api.massive.com + Bearer:',
    m1.status,
    m1.status === 200 ? '' : errOf(m1),
  );
  await gap();
  const m2 = await get(
    'https://api.polygon.io/v3/reference/tickers?limit=1',
    bearer,
  );
  log(
    'M2 api.polygon.io + Bearer:',
    m2.status,
    m2.status === 200 ? '' : errOf(m2),
  );
  await gap();
  const m3 = await get('https://api.massive.com/v3/reference/tickers?limit=1', {
    Authorization: 'Bearer notarealkey0000000000000000000000',
  });
  log('M3 错 Key:', m3.status, errOf(m3));
  await gap();

  const B =
    m1.status === 200 ? 'https://api.massive.com' : 'https://api.polygon.io';

  // M4 stocks intraday: is today there, or only up to yesterday's close?
  const m4 = await get(
    `${B}/v2/aggs/ticker/AAPL/range/5/minute/${day(4)}/${day(0)}?adjusted=true&sort=asc&limit=50000`,
    bearer,
  );
  log('M4 股票 AAPL 5 分钟线（近 4 天）:', m4.status, aggLine(m4));
  await gap();

  // M5 stocks depth (2 years per the plan page)
  const m5 = await get(
    `${B}/v2/aggs/ticker/AAPL/range/1/day/2015-01-01/${day(0)}?adjusted=true&sort=asc&limit=3`,
    bearer,
  );
  const first5 = aggs(m5)[0]?.t;
  log('M5 股票日线最早:', m5.status, first5 ? iso(first5) : errOf(m5));
  await gap();

  // M6 forex
  const m6 = await get(
    `${B}/v2/aggs/ticker/C:EURUSD/range/1/minute/${day(2)}/${day(0)}?sort=asc&limit=50000`,
    bearer,
  );
  log('M6 外汇 C:EURUSD 1 分钟线（近 2 天）:', m6.status, aggLine(m6));
  await gap();

  // M7 indices
  const m7 = await get(
    `${B}/v2/aggs/ticker/I:SPX/range/1/day/${day(30)}/${day(0)}?sort=asc`,
    bearer,
  );
  log('M7 指数 I:SPX 日线（近 30 天）:', m7.status, aggLine(m7));
  await gap();

  // M8 ETF in the ticker reference
  const m8 = await get(
    `${B}/v3/reference/tickers?market=stocks&type=ETF&active=true&limit=3`,
    bearer,
  );
  log(
    'M8 tickers type=ETF:',
    m8.status,
    m8.status === 200
      ? (
          m8.json as {
            results?: {
              ticker: string;
              primary_exchange: string;
              name: string;
            }[];
          }
        ).results?.map((r) => `${r.ticker}@${r.primary_exchange}`)
      : errOf(m8),
  );
  await gap();

  // M9 futures: products and contracts (two version spellings in the docs)
  for (const v of ['v1', 'vX']) {
    const g = await get(
      `${B}/futures/${v}/contracts?product_code=ES&active=true&limit=5`,
      bearer,
    );
    log(
      `M9 期货 contracts ${v}:`,
      g.status,
      g.status === 200
        ? JSON.stringify(
            (g.json as { results?: unknown[] }).results?.slice(0, 3),
          )
        : errOf(g),
    );
    await gap();
    if (g.status === 200) break;
  }
  const front = 'ESH7';
  const m10 = await get(
    `${B}/futures/v1/aggs/${front}?resolution=1day&window_start.gte=${day(20)}&limit=50`,
    bearer,
  );
  log(
    `M10 期货 ${front} 日线:`,
    m10.status,
    m10.status === 200 ? JSON.stringify(m10.json).slice(0, 300) : errOf(m10),
  );
  await gap();

  // M11 snapshot and previous close (what the dialog's price column could use)
  const m11 = await get(`${B}/v2/aggs/ticker/AAPL/prev`, bearer);
  log(
    'M11 前收 /prev:',
    m11.status,
    m11.status === 200
      ? JSON.stringify((m11.json as { results?: unknown[] }).results?.[0])
      : errOf(m11),
  );
  await gap();
  const m12 = await get(
    `${B}/v2/snapshot/locale/us/markets/stocks/tickers?tickers=AAPL`,
    bearer,
  );
  log('M12 股票快照:', m12.status, m12.status === 200 ? '' : errOf(m12));
  await gap();

  // M13 burst: what the 6th request in a minute looks like
  log('M13 连发 6 次看限速形态…');
  for (let i = 0; i < 6; i++) {
    const t0 = Date.now();
    const g = await get(`${B}/v3/reference/tickers?limit=1`, bearer, 120_000);
    log(
      `   #${i + 1}:`,
      g.status,
      `${Date.now() - t0}ms`,
      g.status === 200 ? '' : errOf(g),
      `retry-after=${g.headers.get('retry-after')}`,
    );
  }
}

if (runAlpaca) await alpaca();
if (runMassive) await massive();
log('\n完成');
