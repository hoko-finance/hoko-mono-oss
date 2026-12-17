import { describe, expect, test } from 'bun:test';
import { CHART_COLORS_KEY, type ChartColorsDoc } from '@hoko/schemas';
import type { RemoteChartStore } from '@/lib/vela/chart-persistence';
import {
  EMPTY_CHART_COLORS,
  pullChartColors,
  resolveChartColorsDoc,
} from './chart-colors';

function fakeRemote(opts: {
  server?: unknown;
  pending?: boolean;
  fail?: boolean;
}): RemoteChartStore & { writes: unknown[] } {
  const writes: unknown[] = [];
  return {
    writes,
    async read(keys) {
      if (opts.fail) throw new Error('offline');
      const m = new Map<string, unknown>();
      if (opts.server !== undefined && keys.includes(CHART_COLORS_KEY)) {
        m.set(CHART_COLORS_KEY, opts.server);
      }
      return m;
    },
    write(_key, value) {
      writes.push(value);
    },
    pending: () => opts.pending === true,
    flush() {},
  };
}

describe('resolveChartColorsDoc', () => {
  test('a cached value that does not parse counts as never set', () => {
    expect(resolveChartColorsDoc({ mode: 'blue-up' })).toEqual(
      EMPTY_CHART_COLORS,
    );
    expect(resolveChartColorsDoc({ up: 'red' })).toEqual(EMPTY_CHART_COLORS);
    expect(resolveChartColorsDoc('x')).toEqual(EMPTY_CHART_COLORS);
  });
});

describe('pullChartColors: cross-device sync (same rules as the order preferences)', () => {
  const set: ChartColorsDoc = {
    mode: 'custom',
    up: '#3b82f6',
    down: '#f0a840',
  };

  test('server has a value: server wins', async () => {
    const remote = fakeRemote({ server: set });
    expect(
      await pullChartColors(remote, EMPTY_CHART_COLORS, () => true),
    ).toEqual(set);
    expect(remote.writes).toEqual([]);
  });

  test('server value that does not parse: read as never set', async () => {
    const remote = fakeRemote({ server: { mode: 'nope' } });
    expect(
      await pullChartColors(remote, EMPTY_CHART_COLORS, () => true),
    ).toEqual(EMPTY_CHART_COLORS);
  });

  test('unsynced local change: local wins and is resent', async () => {
    const remote = fakeRemote({ server: EMPTY_CHART_COLORS, pending: true });
    expect(await pullChartColors(remote, set, () => true)).toBeUndefined();
    expect(remote.writes).toEqual([set]);
  });

  test('user changed it during the pull: not overwritten', async () => {
    const remote = fakeRemote({ server: set });
    expect(
      await pullChartColors(remote, EMPTY_CHART_COLORS, () => false),
    ).toBeUndefined();
  });

  test('offline: keeps local, writes nothing', async () => {
    const remote = fakeRemote({ fail: true });
    expect(await pullChartColors(remote, set, () => true)).toBeUndefined();
    expect(remote.writes).toEqual([]);
  });

  test('server has nothing: local is uploaded once; nothing written when local is empty too', async () => {
    const a = fakeRemote({});
    expect(await pullChartColors(a, set, () => true)).toBeUndefined();
    expect(a.writes).toEqual([set]);
    const b = fakeRemote({});
    await pullChartColors(b, EMPTY_CHART_COLORS, () => true);
    expect(b.writes).toEqual([]);
  });
});
