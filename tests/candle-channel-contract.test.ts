import { describe, expect, test } from 'bun:test';
import { candleInterval } from '@hoko/schemas';
import { MD_CHANNEL_RE } from '../apps/api/src/ws/hub';
import { parseDemand } from '../apps/engine/src/market-data/publisher';
import { candleChannel } from '../apps/web/src/lib/candle-channel';

/**
 * The candle channel is a three-party contract (#601): web builds the channel
 * name → the api hub allows it by whitelist and registers demand → engine
 * parses the demand key and opens the upstream subscription. If any party
 * changes the format, the other two don't error — the frontend subscription
 * silently gets no pushes and the chart quietly falls back to 5-second
 * polling. This chains all three together and checks every interval.
 */
describe('md:candle channel contract (web → api hub → engine)', () => {
  for (const iv of candleInterval.options) {
    test(`interval ${iv}: the hub allows the channel web builds, and engine parses the same contract and interval`, () => {
      const ch = candleChannel('bitget', 'demo', 'BTC-USDT-PERP', iv) ?? '';
      expect(MD_CHANNEL_RE.test(ch)).toBe(true);
      // The demand key the hub registers is the channel minus the `md:` prefix
      // (see the hub's demandKey)
      expect(parseDemand(ch.slice(3))).toEqual({
        kind: 'candle',
        env: 'demo',
        ref: {
          exchange: 'bitget',
          marketType: 'perp',
          symbol: 'BTC-USDT-PERP',
        },
        interval: iv,
      });
    });
  }

  test('the hub rejects strings outside the interval table (reachable anonymously; loosening it lets anyone push upstream subscriptions into engine)', () => {
    for (const bad of ['1h', '2H', '1W', '', '15m:extra']) {
      expect(
        MD_CHANNEL_RE.test(`md:candle:okx:live:BTC-USDT-PERP:${bad}`),
      ).toBe(false);
    }
  });

  // #615: the symbol segment follows the perpSymbol shape. `-PERP` used to
  // pass the loose charset and was only caught at engine, which couldn't
  // build the upstream params and threw synchronously, stalling the whole
  // demand scan; both hub and engine must reject it
  test('both hub and engine reject a symbol that only has the -PERP suffix and no coin', () => {
    for (const bad of ['-PERP', 'BTC-PERP', 'btc-usdt-PERP', 'BTC-USDT']) {
      const ch = `md:candle:bitget:live:${bad}:1m`;
      expect(MD_CHANNEL_RE.test(ch)).toBe(false);
      expect(parseDemand(ch.slice(3))).toBeNull();
    }
  });
});
