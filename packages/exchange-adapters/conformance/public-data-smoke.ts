/**
 * Live smoke of the public-data catalogs (#2188) — read-only, public
 * endpoints only, no credentials, never part of `bun test`:
 *
 *   bun packages/exchange-adapters/conformance/public-data-smoke.ts
 *     [--exchange okx|bitget|deribit] [--skip-docs]
 *
 * What it proves, against production:
 * 1. every REST endpoint in every catalog answers its documented example
 *    with a success envelope, and every `responseFields` path is there;
 * 2. `resolve` of a set of unified symbols (incl. live options picked from
 *    the instrument list) yields URLs that answer with the same fields —
 *    the "curl the returned URL" acceptance criterion of #2188;
 * 3. every `docsUrl` exists (OKX: the anchor is on the page; others: not a
 *    404). Skip with --skip-docs when offline from those hosts.
 *
 * A field path is PASS when present on every row, FAIL when missing on any,
 * EMPTY when an array on the way had no rows (couldn't be checked — reported,
 * not counted as failure). Exit code 1 on any FAIL.
 *
 * Load: ~100 requests spread over a minute or so, one at a time with a pause
 * between them — far inside every limit in the catalogs (Deribit
 * get_instruments, 1 / s, is called a handful of times).
 */
import type {
  ExchangePublicDataCatalog,
  PublicRestEndpoint,
} from '@hoko/schemas';
import {
  catalogEndpoints,
  probeResponsePath,
  publicDataCatalogs,
  publicDataProvider,
} from '../src';
import { deribitOptionNameToSymbol } from '../src/adapters/deribit/map';
import { okxOptionInstIdToSymbol } from '../src/adapters/okx/map';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'bun packages/exchange-adapters/conformance/public-data-smoke.ts [--exchange okx|bitget|deribit] [--skip-docs]',
  );
  process.exit(0);
}
const only = args.includes('--exchange')
  ? args[args.indexOf('--exchange') + 1]
  : undefined;
const skipDocs = args.includes('--skip-docs');

const PAUSE_MS = 300;
const TIMEOUT_MS = 40_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
let passes = 0;
let empties = 0;

async function getJson(
  url: string,
): Promise<{ status: number; body: unknown }> {
  await sleep(PAUSE_MS);
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text.slice(0, 200) };
  }
}

/** The exchange-level error in a body, or undefined for success */
function envelopeError(exchange: string, body: unknown): string | undefined {
  const b = body as Record<string, unknown> | null;
  if (typeof b !== 'object' || b === null) return `non-JSON: ${String(body)}`;
  switch (exchange) {
    case 'okx':
      return b.code === '0' ? undefined : `code ${b.code}: ${b.msg}`;
    case 'bitget':
      return b.code === '00000' ? undefined : `code ${b.code}: ${b.msg}`;
    case 'deribit':
      return 'result' in b && !('error' in b)
        ? undefined
        : `error ${JSON.stringify(b.error)}`;
    default:
      return `no envelope rule for ${exchange}`;
  }
}

async function check(
  exchange: string,
  label: string,
  url: string,
  endpoint: PublicRestEndpoint,
): Promise<void> {
  let res: { status: number; body: unknown };
  try {
    res = await getJson(url);
  } catch (e) {
    failures++;
    console.log(
      `FAIL ${label}  ${url}\n     fetch: ${e instanceof Error ? e.message : e}`,
    );
    return;
  }
  const err = envelopeError(exchange, res.body);
  if (err || res.status !== 200) {
    failures++;
    console.log(`FAIL ${label}  ${url}\n     HTTP ${res.status} ${err ?? ''}`);
    return;
  }
  const missing: string[] = [];
  const empty: string[] = [];
  for (const f of endpoint.responseFields) {
    const r = probeResponsePath(res.body, f.path);
    if (r === 'missing') missing.push(f.path);
    if (r === 'empty') empty.push(f.path);
  }
  if (missing.length > 0) {
    failures++;
    console.log(`FAIL ${label}  ${url}\n     missing: ${missing.join(', ')}`);
    return;
  }
  if (empty.length > 0) {
    empties++;
    console.log(
      `EMPTY ${label}  ${url}\n     no rows to check: ${empty.join(', ')}`,
    );
    return;
  }
  passes++;
  console.log(
    `PASS ${label}  (${endpoint.responseFields.length} fields)  ${url}`,
  );
}

function urlOf(
  catalog: ExchangePublicDataCatalog,
  endpoint: PublicRestEndpoint,
  query: Record<string, string>,
): string {
  return `${catalog.rest.production}${endpoint.path}?${new URLSearchParams(query)}`;
}

// ---------- live instruments for options and time windows ----------

const HOUR = 3_600_000;
const windowEnd = Math.floor(Date.now() / HOUR) * HOUR;
const window4h = {
  start_timestamp: String(windowEnd - 4 * HOUR),
  end_timestamp: String(windowEnd),
};

/** A live OKX option of a family, the middle strike of the second expiry */
async function okxLiveOption(instFamily: string): Promise<string | undefined> {
  const { body } = await getJson(
    `https://openapi.okx.com/api/v5/public/instruments?instType=OPTION&instFamily=${instFamily}`,
  );
  const rows = (
    (body as { data?: { instId: string; expTime: string; state: string }[] })
      .data ?? []
  ).filter((r) => r.state === 'live');
  return pickMiddle(
    rows.map((r) => ({ name: r.instId, exp: Number(r.expTime) })),
  );
}

async function deribitLiveOption(
  currency: string,
  prefix: string,
): Promise<string | undefined> {
  const { body } = await getJson(
    `https://www.deribit.com/api/v2/public/get_instruments?currency=${currency}&kind=option`,
  );
  const rows = (
    (
      body as {
        result?: { instrument_name: string; expiration_timestamp: number }[];
      }
    ).result ?? []
  ).filter((r) => r.instrument_name.startsWith(prefix));
  return pickMiddle(
    rows.map((r) => ({ name: r.instrument_name, exp: r.expiration_timestamp })),
  );
}

function pickMiddle(rows: { name: string; exp: number }[]): string | undefined {
  const expiries = [...new Set(rows.map((r) => r.exp))].sort((a, b) => a - b);
  const exp = expiries[1] ?? expiries[0];
  const same = rows.filter((r) => r.exp === exp);
  return same[Math.floor(same.length / 2)]?.name;
}

// ---------- 1. every catalog endpoint, with its example ----------

const catalogs = publicDataCatalogs().filter(
  (c) => !only || c.exchange === only,
);

const deribitOption = await deribitLiveOption('BTC', 'BTC-');
const overrides: Record<string, Record<string, Record<string, string>>> = {
  // Examples are documentation: dated instruments expire and fixed windows
  // age out, so the smoke swaps in live ones
  deribit: {
    chartData: window4h,
    lastTradesByInstrumentAndTime: window4h,
    fundingRateValue: window4h,
    fundingRateHistory: window4h,
    volatilityIndexData: window4h,
    markPriceHistory: {
      ...window4h,
      ...(deribitOption ? { instrument_name: deribitOption } : {}),
    },
    optionTicker: deribitOption ? { instrument_name: deribitOption } : {},
  },
};

console.log('== catalog endpoints (documented examples) ==');
for (const catalog of catalogs) {
  for (const { category, endpoint } of catalogEndpoints(catalog)) {
    const query = {
      ...endpoint.example,
      ...overrides[catalog.exchange]?.[endpoint.id],
    };
    await check(
      catalog.exchange,
      `${catalog.exchange}.${category}.${endpoint.id}`,
      urlOf(catalog, endpoint, query),
      endpoint,
    );
  }
}

// ---------- 2. resolve → curl the returned URLs ----------

const okxCoinOption = await okxLiveOption('BTC-USD');
const okxUsdOption = await okxLiveOption('BTC-USD_UM');
const deribitUsdcOption = await deribitLiveOption('USDC', 'SOL_USDC-');

const symbols: Record<string, string[]> = {
  okx: [
    'BTC-USDT',
    'BTC-USDT-PERP',
    'BTC-USD-PERP',
    ...(okxCoinOption ? [okxOptionInstIdToSymbol(okxCoinOption)] : []),
    ...(okxUsdOption ? [okxOptionInstIdToSymbol(okxUsdOption)] : []),
  ],
  bitget: ['BTC-USDT-PERP', 'ETH-USDT-PERP', 'BTC-USDC-PERP'],
  deribit: [
    'BTC-USD-PERP',
    'ETH-USDC-PERP',
    ...(deribitOption ? [deribitOptionNameToSymbol(deribitOption)] : []),
    ...(deribitUsdcOption
      ? [deribitOptionNameToSymbol(deribitUsdcOption)]
      : []),
  ],
};

console.log('\n== resolve → returned URLs ==');
for (const catalog of catalogs) {
  const provider = publicDataProvider(catalog.exchange);
  if (!provider) continue;
  const endpoints = new Map(
    catalogEndpoints(catalog).map((e) => [e.endpoint.id, e.endpoint]),
  );
  for (const symbol of symbols[catalog.exchange] ?? []) {
    const resolved = provider.resolve(symbol, Date.now());
    console.log(`-- ${catalog.exchange} ${symbol} → ${resolved.nativeId}`);
    for (const link of resolved.links) {
      const endpoint = endpoints.get(link.endpointId);
      if (!endpoint) {
        failures++;
        console.log(`FAIL ${link.endpointId}: not in the catalog`);
        continue;
      }
      await check(
        catalog.exchange,
        `${catalog.exchange} ${symbol} ${link.endpointId}`,
        link.url,
        endpoint,
      );
    }
  }
}

// ---------- 3. docs URLs ----------

if (!skipDocs) {
  console.log('\n== docs URLs ==');
  const urls = new Set<string>();
  for (const catalog of catalogs) {
    urls.add(catalog.docsUrl);
    for (const { endpoint } of catalogEndpoints(catalog))
      urls.add(endpoint.docsUrl);
  }
  const pages = new Map<string, Promise<{ status: number; text: string }>>();
  const page = (u: string) => {
    let p = pages.get(u);
    if (!p) {
      p = sleep(PAUSE_MS)
        .then(() =>
          fetch(u, {
            signal: AbortSignal.timeout(30_000),
            headers: { 'user-agent': 'Mozilla/5.0' },
          }),
        )
        .then(async (r) => ({ status: r.status, text: await r.text() }));
      pages.set(u, p);
    }
    return p;
  };
  for (const url of urls) {
    const [base = url, anchor] = url.split('#');
    try {
      const { status, text } = await page(base);
      const anchorOk =
        !anchor ||
        text.includes(`id='${anchor}'`) ||
        text.includes(`id="${anchor}"`);
      if (status === 200 && anchorOk) {
        passes++;
        console.log(`PASS docs ${url}`);
      } else {
        failures++;
        console.log(
          `FAIL docs ${url}  HTTP ${status}${anchorOk ? '' : ', anchor not on page'}`,
        );
      }
    } catch (e) {
      failures++;
      console.log(`FAIL docs ${url}  ${e instanceof Error ? e.message : e}`);
    }
  }
}

console.log(
  `\n${passes} passed, ${empties} empty (unverifiable), ${failures} failed`,
);
process.exit(failures > 0 ? 1 : 0);
