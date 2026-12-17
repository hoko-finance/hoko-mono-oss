/**
 * **Mechanized review checks** for the Bitget public WS integration (static
 * source reads, no exchange connection).
 *
 * What these share: "delete it and the code still runs, unit tests stay
 * green"; they only show up as wrong prices on real market data: subscribing
 * to the wrong environment reads another matching book, quoting on ghost
 * levels after a disconnect, or quietly dragging a tradable exchange into the
 * circuit-breaker gate. Protocol correctness itself is covered live by
 * conformance/ws-smoke.ts.
 */
import { describe, expect, test } from 'bun:test';

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

const MARKET_ENV = 'packages/exchange-adapters/src/core/market-env.ts';
const BITGET_REST = 'packages/exchange-adapters/src/adapters/bitget/rest.ts';
const BITGET_WS = 'packages/exchange-adapters/src/adapters/bitget/ws-public.ts';
const PUBLISHER = 'apps/engine/src/market-data/publisher.ts';
const PERPS_PAGE = 'apps/web/src/pages/perps.tsx';
const MARKET_LIVE = 'apps/web/src/lib/market-live.ts';

describe('demo public market data must use the demo environment', () => {
  test('DEMO_PUBLIC includes bitget: WS switches to the wspap host, REST sends the paptrading header', async () => {
    const src = await read(MARKET_ENV);
    const entry = src.slice(src.indexOf('bitget: {'), src.indexOf('};'));
    expect(entry).toContain('wss://wspap.bitget.com/v3/ws/public');
    // Public REST honors this header too (measured: with and without give two
    // different quote sets); without it demo trading reads the live book
    expect(entry).toContain("paptrading: '1'");
  });
});

describe('disconnect handling for the books incremental order book', () => {
  test('a gap always resubscribes for a fresh snapshot instead of dropping frames and continuing', async () => {
    const src = await read(BITGET_REST);
    const body = src.slice(src.indexOf('watchOrderBook('));
    const gap = body.indexOf("=== 'gap'");
    expect(gap).toBeGreaterThan(-1);
    const branch = body.slice(gap, gap + 600);
    // Unsubscribe + drop the local book + resubscribe; all three are required:
    // without unsubscribe it subscribes twice; without rebuilding state the
    // old book takes the new snapshot; without resubscribe the stream goes
    // silent for good
    expect(branch).toContain('cleanup?.()');
    expect(branch).toContain('createBitgetBookState()');
    expect(branch).toContain('connect');
  });

  test('subscription args use lowercase instType (not the same literal set as the uppercase category in REST)', async () => {
    const src = await read(BITGET_REST);
    expect(src).toContain('perpSymbolToBitgetInstType(ref.symbol)');
    // wsArg must not use REST's uppercase category derivation
    const wsArg = src.slice(
      src.indexOf('private wsArg('),
      src.indexOf('watchTickers('),
    );
    expect(wsArg).not.toContain('perpSymbolToBitgetCategory');
  });
});

describe('engine fanout list', () => {
  test('demand keys allow bitget', async () => {
    const src = await read(PUBLISHER);
    const line = src
      .split('\n')
      .find((l) => l.includes('const DEMAND_EXCHANGES'));
    expect(line).toContain('bitget');
  });

  test('circuit-breaker marker covers bitget', async () => {
    const src = await read(PUBLISHER);
    const line = src
      .split('\n')
      .find((l) => l.includes('const STATUS_EXCHANGES'));
    expect(line).toContain('bitget');
  });

  /**
   * Prerequisite for being in STATUS_EXCHANGES: there must really be a
   * standing connection behind watchStatus. Bitget's connections open per
   * subscription; subscribing only to status and no topic opens no socket at
   * all, so status stays at the constructor's `connecting` forever — the
   * circuit-breaker flag then never becomes `disconnected`, and one more
   * exchange on the list is just a fake layer of protection. okx relies on
   * CORE_TICKERS and deribit connects on construction; only bitget needs this
   * step.
   */
  test('watchStatus of bitget brings up the connection itself (otherwise the circuit-breaker marker is decoration)', async () => {
    const src = await read(BITGET_REST);
    const body = src.slice(src.indexOf('watchStatus('));
    const ensure = body.indexOf('ensureConnected()');
    const onStatus = body.indexOf('onStatus(');
    expect(ensure).toBeGreaterThan(-1);
    // Connect before attaching the listener: the other way round misses the
    // first status change at connect time
    expect(ensure).toBeLessThan(onStatus);
  });

  test('order book depth per exchange: bitget books can give 10 levels, do not fall back to the common 5 levels', async () => {
    const src = await read(PUBLISHER);
    expect(src).toContain('bitget: 10');
    expect(src).toContain('bookDepthFor(ref.exchange)');
  });
});

describe('frontend subscription list is aligned with engine', () => {
  /**
   * There is only one list, in lib/market-live (shared by the perp page and
   * the position panel since #351): if the perp page and the panel each kept
   * their own copy, adding an exchange would inevitably miss one side — the
   * panel subscribes to a channel engine never publishes, and the row values
   * silently freeze on the snapshot.
   */
  test('exchanges on public WS have a single list, and the perp page imports from it', async () => {
    const src = await read(MARKET_LIVE);
    const block = /export const WS_TICKER_EXCHANGES[\s\S]*?\]\)/.exec(src)?.[0];
    expect(block).toContain('okx');
    expect(block).toContain('bitget');
    const page = await read(PERPS_PAGE);
    expect(page).not.toContain('const WS_TICKER_EXCHANGES');
    expect(page).toContain('WS_TICKER_EXCHANGES');
  });
});

describe('connection-layer rate-limit conventions', () => {
  test('per-connection topic cap stays within the officially recommended 50 channels', async () => {
    const src = await read(BITGET_WS);
    const cap = Number(
      /const MAX_TOPICS_PER_CONN = (\d+)/.exec(src)?.[1] ?? Number.NaN,
    );
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(50);
  });

  /**
   * Official: 10 messages/second per connection, **`"ping"` counts toward
   * those 10**, exceeding it disconnects immediately (and "IPs repeatedly
   * disconnected may be blocked by the server"). So the subscription rate
   * must be **strictly below** 10 — at exactly 10, a heartbeat in the same
   * second is the 11th.
   */
  test('subscription message send rate leaves headroom for heartbeats (strictly < 10 per second per connection)', async () => {
    const src = await read(BITGET_WS);
    const perFlush = Number(
      /const MSGS_PER_FLUSH = (\d+)/.exec(src)?.[1] ?? Number.NaN,
    );
    const intervalMs = Number(
      /const FLUSH_INTERVAL_MS = (\d+)/.exec(src)?.[1] ?? Number.NaN,
    );
    expect((perFlush * 1000) / intervalMs).toBeLessThan(10);
  });
});
