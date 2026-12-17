/**
 * Live public WS smoke test (read-only, no credentials involved):
 *   bun packages/exchange-adapters/conformance/ws-smoke.ts
 *
 * Subscribes a set of channels on each of OKX / Deribit / Bitget production
 * public WS; the first message received counts as a pass, exiting once all
 * pass or on timeout (45s). Checks: connection/subscription protocol,
 * message routing, unified model mapping (Ticker / OrderBook / IndexPrice /
 * OptionQuote).
 * Note: needs a network that can reach the exchange domains directly (when a
 * proxy intercepts wss, everything times out).
 */
import type { Subscription } from '../src';
import { bitgetAdapter, deribitAdapter, okxAdapter } from '../src';

const TIMEOUT_MS = 45_000;

interface Check {
  name: string;
  subscribe: () => Subscription<unknown>;
}

const okx = okxAdapter.createPublicClient();
const deribit = deribitAdapter.createPublicClient();
const bitget = bitgetAdapter.createPublicClient();

async function nearestExpiry(
  client: typeof okx,
  label: string,
): Promise<number | undefined> {
  try {
    const expiries = await client.getOptionExpiries('BTC', 'coin');
    return expiries.find((ts) => ts > Date.now());
  } catch (e) {
    console.warn(
      `[smoke] ${label} expiries fetch failed: ${e instanceof Error ? e.message : e}`,
    );
    return undefined;
  }
}

const okxExpiry = await nearestExpiry(okx, 'okx');
const deribitExpiry = await nearestExpiry(deribit, 'deribit');

const checks: Check[] = [
  {
    name: 'okx watchTickers(BTC-USDT-PERP)',
    subscribe: () =>
      okx.watchTickers([
        { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      ]),
  },
  {
    name: 'okx watchIndexPrices(BTC)',
    subscribe: () => okx.watchIndexPrices(['BTC']),
  },
  {
    name: 'okx watchOrderBook(BTC-USDT-PERP)',
    subscribe: () =>
      okx.watchOrderBook({
        exchange: 'okx',
        marketType: 'perp',
        symbol: 'BTC-USDT-PERP',
      }),
  },
  ...(okxExpiry
    ? [
        {
          name: `okx watchOptionQuotes(BTC @${new Date(okxExpiry).toISOString().slice(0, 10)})`,
          subscribe: () => okx.watchOptionQuotes('BTC', okxExpiry),
        },
      ]
    : []),
  {
    name: 'deribit watchTickers(BTC-USD-PERP)',
    subscribe: () =>
      deribit.watchTickers([
        { exchange: 'deribit', marketType: 'perp', symbol: 'BTC-USD-PERP' },
      ]),
  },
  {
    name: 'deribit watchIndexPrices(BTC)',
    subscribe: () => deribit.watchIndexPrices(['BTC']),
  },
  ...(deribitExpiry
    ? [
        {
          name: `deribit watchOptionQuotes(BTC @${new Date(deribitExpiry).toISOString().slice(0, 10)})`,
          subscribe: () => deribit.watchOptionQuotes('BTC', deribitExpiry),
        },
      ]
    : []),
  {
    name: 'bitget watchTickers(BTC-USDT-PERP)',
    subscribe: () =>
      bitget.watchTickers([
        { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      ]),
  },
  {
    // books is an incremental channel: the first message proves "snapshot in
    // place + local book can produce levels"
    name: 'bitget watchOrderBook(BTC-USDT-PERP)',
    subscribe: () =>
      bitget.watchOrderBook({
        exchange: 'bitget',
        marketType: 'perp',
        symbol: 'BTC-USDT-PERP',
      }),
  },
];

const results = new Map<string, 'pass' | 'timeout'>();
const subs: Subscription<unknown>[] = [];

await Promise.all(
  checks.map(async (check) => {
    const sub = check.subscribe();
    subs.push(sub);
    const timer = setTimeout(() => sub.unsubscribe(), TIMEOUT_MS);
    try {
      for await (const first of sub) {
        clearTimeout(timer);
        results.set(check.name, 'pass');
        console.log(
          `✓ ${check.name}\n  ${JSON.stringify(first).slice(0, 200)}`,
        );
        sub.unsubscribe();
        break;
      }
    } catch (e) {
      console.log(`✗ ${check.name}: ${e instanceof Error ? e.message : e}`);
    }
    if (!results.has(check.name)) {
      results.set(check.name, 'timeout');
      console.log(`✗ ${check.name}: 超时（${TIMEOUT_MS / 1000}s 无消息）`);
    }
  }),
);

for (const sub of subs) sub.unsubscribe();
await okx.close();
await deribit.close();
await bitget.close();

const failed = [...results.values()].filter((r) => r !== 'pass').length;
console.log(
  `\n[smoke] ${results.size - failed}/${results.size} 通过${failed ? '，存在失败项' : ''}`,
);
process.exit(failed ? 1 : 0);
