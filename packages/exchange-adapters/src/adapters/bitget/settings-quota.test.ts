import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PreWriteTimeoutError, RateLimitError } from '../../core/errors';
import {
  BitgetPrivateTradingClient,
  resetBitgetAccountCaches,
} from './rest-private';

/**
 * #2598: `account/settings` allows 20 requests / s per account. Every private
 * call probes the account mode there and one contract's leverage used to take
 * three, so 18 chart windows opening together ran out of it and the position
 * and TP/SL sync failed with them.
 */
const SETTINGS = '/api/v3/account/settings';
const original = globalThis.fetch;
beforeEach(resetBitgetAccountCaches);
afterEach(() => {
  globalThis.fetch = original;
});

const client = (apiKey = 'k', signal?: AbortSignal) =>
  new BitgetPrivateTradingClient(
    { exchange: 'bitget', apiKey, apiSecret: 'cw==', passphrase: 'p' },
    signal ? { signal } : undefined,
  );
const perp = (symbol: string) => ({
  exchange: 'bitget' as const,
  marketType: 'perp' as const,
  symbol,
});
const row = (symbol: string, leverage: string) => ({
  category: 'USDT-FUTURES',
  symbol,
  marginMode: 'isolated',
  leverage,
});

type Answer = { status?: number; body: unknown };
const ok = (data: unknown): Answer => ({
  body: { code: '00000', msg: 'success', data },
});
const account = (leverage = '7') =>
  ok({
    accountMode: 'unified',
    holdMode: 'one_way_mode',
    symbolConfigList: [row('BTCUSDT', leverage), row('ETHUSDT', '9')],
  });
const limited: Answer = { status: 429, body: {} };

/** Answers by path after a short delay; records what was asked */
function stub(answer: (path: string, method: string) => Answer) {
  const calls: string[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    const { status = 200, body } = answer(path, init?.method ?? 'GET');
    await Bun.sleep(5);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return (path: string) => calls.filter((c) => c === path).length;
}

describe('one settings request for everyone asking at once', () => {
  test('18 charts’ leverage and a sync round: one request, each its own row', async () => {
    const count = stub((p) => (p === SETTINGS ? account() : ok({ list: [] })));
    const sync = client();
    const [levers] = await Promise.all([
      Promise.all(
        Array.from({ length: 18 }, (_, i) =>
          client().getLeverage(
            perp(i % 2 ? 'ETH-USDT-PERP' : 'BTC-USDT-PERP'),
            'isolated',
          ),
        ),
      ),
      sync.getPositions('perp'),
      sync.getOpenOrders('perp'),
      sync.getPositionTpsl('perp'),
    ]);
    expect(count(SETTINGS)).toBe(1);
    expect(levers[0]).toMatchObject({ long: 7, short: 7, perSide: false });
    expect(levers[1]).toMatchObject({ long: 9, short: 9 });
  });

  test('leverage is read anew every time, the account mode isn’t', async () => {
    let leverage = '7';
    const count = stub((p) =>
      p === SETTINGS ? account(leverage) : ok({ list: [] }),
    );
    const read = () => client().getLeverage(perp('BTC-USDT-PERP'), 'isolated');
    expect(await read()).toMatchObject({ long: 7 });
    leverage = '3';
    expect(await read()).toMatchObject({ long: 3 });
    await client().getPositions('perp');
    expect(count(SETTINGS)).toBe(2);
  });

  test('two accounts never share an answer', async () => {
    const count = stub(() => account());
    await Promise.all(
      ['a', 'b'].map((k) =>
        client(k).getLeverage(perp('BTC-USDT-PERP'), 'isolated'),
      ),
    );
    expect(count(SETTINGS)).toBe(2);
  });

  test('a read sent before a leverage change doesn’t answer one after it', async () => {
    let leverage = '7';
    const release: (() => void)[] = [];
    let settings = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      const body = (path === SETTINGS ? account(leverage) : ok(null)).body;
      // The second settings read (after the mode is known) hangs
      if (path === SETTINGS && ++settings === 2)
        await new Promise<void>((r) => release.push(r));
      return new Response(JSON.stringify(body));
    }) as unknown as typeof fetch;
    const read = () => client().getLeverage(perp('BTC-USDT-PERP'), 'isolated');
    await read();
    const before = read();
    await Bun.sleep(1);
    await client().setLeverage(perp('BTC-USDT-PERP'), 3, 'isolated');
    leverage = '3';
    expect(await read()).toMatchObject({ long: 3 });
    for (const r of release) r();
    expect(await before).toMatchObject({ long: 7 });
  });

  test('one caller giving up doesn’t end it for the others', async () => {
    stub(() => account());
    const gone = new AbortController();
    const quit = client('k', gone.signal).getLeverage(
      perp('BTC-USDT-PERP'),
      'isolated',
    );
    const stays = client().getLeverage(perp('BTC-USDT-PERP'), 'isolated');
    gone.abort();
    await expect(quit).rejects.toThrow();
    expect(await stays).toMatchObject({ long: 7 });
  });

  test('switched back to classic: 40084 drops the known mode, the next call probes', async () => {
    let classic = false;
    const no: Answer = { status: 400, body: { code: '40084', msg: 'classic' } };
    const count = stub((p) =>
      classic ? no : p === SETTINGS ? account() : ok({ list: [] }),
    );
    await client().getPositions('perp');
    classic = true;
    await expect(client().getPositions('perp')).rejects.toThrow();
    expect(count(SETTINGS)).toBe(1);
    await expect(client().getPositions('perp')).rejects.toMatchObject({
      reason: 'ACCOUNT_MODE_UNSUPPORTED',
    });
    expect(count(SETTINGS)).toBe(2);
  });

  test('a failure isn’t kept', async () => {
    let busy = true;
    stub(() => (busy ? limited : account()));
    const read = () => client().getLeverage(perp('BTC-USDT-PERP'), 'isolated');
    await expect(read()).rejects.toBeInstanceOf(RateLimitError);
    busy = false;
    expect(await read()).toMatchObject({ long: 7 });
  });
});

describe('a write rate limited before its POST definitely wasn’t sent', () => {
  const place = () =>
    client().placeOrder({
      ref: perp('BTC-USDT-PERP'),
      side: 'buy',
      type: 'market',
      quantity: '1',
      clientOrderId: 'c1',
      marginMode: 'isolated',
    } as Parameters<BitgetPrivateTradingClient['placeOrder']>[0]);

  test('429 to the mode probe: PreWriteTimeoutError, no POST', async () => {
    const count = stub(() => limited);
    await expect(place()).rejects.toBeInstanceOf(PreWriteTimeoutError);
    expect(count('/api/v3/trade/place-order')).toBe(0);
  });

  test('429 to the POST itself stays an unknown outcome', async () => {
    stub((_, method) => (method === 'POST' ? limited : account()));
    const err = await client()
      .setLeverage(perp('BTC-USDT-PERP'), 3, 'isolated')
      .catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err).not.toBeInstanceOf(PreWriteTimeoutError);
  });

  test('changing one side: 429 on reading the other side sends nothing', async () => {
    let reads = 0;
    const count = stub((p) => {
      if (p !== SETTINGS) return ok(null);
      return ++reads === 1
        ? ok({ accountMode: 'unified', holdMode: 'hedge_mode' })
        : limited;
    });
    await expect(
      client().setLeverage(perp('BTC-USDT-PERP'), 3, 'isolated', 'long'),
    ).rejects.toBeInstanceOf(PreWriteTimeoutError);
    expect(count('/api/v3/account/set-leverage')).toBe(0);
  });
});
