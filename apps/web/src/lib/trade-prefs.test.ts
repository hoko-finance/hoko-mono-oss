import { afterEach, describe, expect, test } from 'bun:test';
import {
  SLIPPAGE_PCT_DEFAULT,
  TRADE_PREFS_KEY,
  type TradePrefsDoc,
} from '@hoko/schemas';
import {
  draftRiskNow,
  draftRiskOf,
  EMPTY_TRADE_PREFS,
  lossAmountFromBalance,
  lossFillNow,
  lossFillOf,
  parseDraftRiskAccountBalance,
  parseDraftRiskCostPct,
  parseDraftRiskLossAmount,
  parseDraftRiskRewardRisk,
  parseDraftRiskRiskPct,
  parseSlippagePct,
  pullTradePrefs,
  resolveTradePrefs,
  riskPctOfEquity,
  setLossFill,
  slippagePctOf,
  updateDraftRisk,
  updateManualLoss,
  updateTradePrefs,
} from './trade-prefs';
import type { RemoteChartStore } from './vela/chart-persistence';

/** Order preferences (#1166): the stop limit's slippage, following the account */

describe('slippage value', () => {
  test('never set: the default 0.1%', () => {
    expect(SLIPPAGE_PCT_DEFAULT).toBe(0.1);
    expect(slippagePctOf(EMPTY_TRADE_PREFS)).toBe(0.1);
    expect(slippagePctOf({ slippagePct: 2.5 })).toBe(2.5);
  });

  test('an unreadable stored value counts as never set (the archive is user-writable)', () => {
    expect(resolveTradePrefs({ slippagePct: 60 })).toEqual(EMPTY_TRADE_PREFS);
    expect(resolveTradePrefs({ slippagePct: '0.5' })).toEqual(
      EMPTY_TRADE_PREFS,
    );
    expect(resolveTradePrefs(null)).toEqual(EMPTY_TRADE_PREFS);
    expect(resolveTradePrefs({ slippagePct: 0.5 })).toEqual({
      slippagePct: 0.5,
    });
  });
});

describe('fields this build does not know survive a read-modify-write (#1818 review)', () => {
  test('an unknown key in the stored doc is kept, so writing slippage back does not erase it', () => {
    // A field added by a newer build, read by this (older) one: the whole
    // doc goes back on the next write, so it must come through the parse
    const doc = resolveTradePrefs({ slippagePct: 0.2, laterField: { a: 1 } });
    expect(doc).toEqual({ slippagePct: 0.2, laterField: { a: 1 } });
  });
});

describe('parseSlippagePct: what the settings field accepts', () => {
  test('0.01–5 with up to two decimals', () => {
    for (const [text, v] of [
      ['0.01', 0.01],
      ['0.1', 0.1],
      ['0.10', 0.1],
      [' 1.5 ', 1.5],
      ['5', 5],
      ['5.00', 5],
    ] as const) {
      expect(parseSlippagePct(text)).toBe(v);
    }
  });

  test('refused, not clamped: out of range, too many decimals, not a number, empty', () => {
    for (const text of [
      '0',
      '0.00',
      '0.001',
      '0.125',
      '5.01',
      '6',
      '60',
      '',
      '.',
      '1.',
      '.5',
      '-1',
      '1e1',
      'abc',
    ]) {
      expect(parseSlippagePct(text)).toBeUndefined();
    }
  });
});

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
      if (opts.server !== undefined && keys.includes(TRADE_PREFS_KEY)) {
        m.set(TRADE_PREFS_KEY, opts.server);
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

describe('pullTradePrefs: cross-device sync (same rules as the confirmation toggles)', () => {
  const set: TradePrefsDoc = { slippagePct: 0.5 };

  test('server has a value: server wins', async () => {
    const remote = fakeRemote({ server: set });
    expect(await pullTradePrefs(remote, EMPTY_TRADE_PREFS, () => true)).toEqual(
      set,
    );
    expect(remote.writes).toEqual([]);
  });

  test('unsynced local change: local wins and is resent', async () => {
    const remote = fakeRemote({ server: EMPTY_TRADE_PREFS, pending: true });
    expect(await pullTradePrefs(remote, set, () => true)).toBeUndefined();
    expect(remote.writes).toEqual([set]);
  });

  test('user changed it during the pull: not overwritten', async () => {
    const remote = fakeRemote({ server: set });
    expect(
      await pullTradePrefs(remote, EMPTY_TRADE_PREFS, () => false),
    ).toBeUndefined();
  });

  test('offline: keeps local, writes nothing', async () => {
    const remote = fakeRemote({ fail: true });
    expect(await pullTradePrefs(remote, set, () => true)).toBeUndefined();
    expect(remote.writes).toEqual([]);
  });

  test('server has nothing: local is uploaded once; nothing written when local is empty too', async () => {
    const a = fakeRemote({});
    expect(await pullTradePrefs(a, set, () => true)).toBeUndefined();
    expect(a.writes).toEqual([set]);
    const b = fakeRemote({});
    await pullTradePrefs(b, EMPTY_TRADE_PREFS, () => true);
    expect(b.writes).toEqual([]);
  });
});

describe('draftRisk: chart draft order stop-loss & sizing preset (#1818)', () => {
  afterEach(() => updateTradePrefs(() => EMPTY_TRADE_PREFS));

  test('never set: off, by amount, 100, 50%, ratio 2', () => {
    expect(draftRiskOf(EMPTY_TRADE_PREFS)).toEqual({
      enabled: false,
      mode: 'amount',
      lossAmount: 100,
      costPct: 50,
      rewardRisk: 2,
      includeFees: false,
      stopBasis: 'costPct',
      atrMult: 1.5,
      atrLength: 14,
      atrInterval: '1H',
    });
    expect(draftRiskOf({ draftRisk: {} })).toEqual(
      draftRiskOf(EMPTY_TRADE_PREFS),
    );
  });

  test('stored fields win field by field; the rest follow the defaults', () => {
    expect(
      draftRiskOf({ draftRisk: { enabled: true, rewardRisk: 1.5 } }),
    ).toEqual({
      enabled: true,
      mode: 'amount',
      lossAmount: 100,
      costPct: 50,
      rewardRisk: 1.5,
      includeFees: false,
      stopBasis: 'costPct',
      atrMult: 1.5,
      atrLength: 14,
      atrInterval: '1H',
    });
  });

  test('updateDraftRisk merges into what is stored and stores only what was changed', () => {
    updateTradePrefs(() => ({ slippagePct: 0.5 }));
    updateDraftRisk({ enabled: true });
    updateDraftRisk({ mode: 'costPct', costPct: 30 });
    expect(draftRiskNow()).toEqual({
      enabled: true,
      mode: 'costPct',
      lossAmount: 100,
      costPct: 30,
      rewardRisk: 2,
      includeFees: false,
      stopBasis: 'costPct',
      atrMult: 1.5,
      atrLength: 14,
      atrInterval: '1H',
    });
    // The document as stored (and synced): untouched fields stay missing
    const stored: TradePrefsDoc = {
      slippagePct: 0.5,
      draftRisk: { enabled: true, mode: 'costPct', costPct: 30 },
    };
    expect(resolveTradePrefs(stored)).toEqual(stored);
  });

  test('a server copy with the preset is applied as is', async () => {
    const server: TradePrefsDoc = {
      draftRisk: { enabled: true, lossAmount: 250.5, rewardRisk: 3 },
    };
    const remote = fakeRemote({ server });
    expect(await pullTradePrefs(remote, EMPTY_TRADE_PREFS, () => true)).toEqual(
      server,
    );
  });

  test('an invalid stored preset counts as never set', () => {
    expect(resolveTradePrefs({ draftRisk: { costPct: 90 } })).toEqual(
      EMPTY_TRADE_PREFS,
    );
  });
});

describe('draft-risk fields: what the settings inputs accept (refused, never rounded)', () => {
  test('loss amount: > 0, up to two decimals', () => {
    for (const [text, v] of [
      ['0.01', 0.01],
      ['100', 100],
      [' 99.5 ', 99.5],
      ['1000000', 1_000_000],
    ] as const) {
      expect(parseDraftRiskLossAmount(text)).toBe(v);
    }
    for (const text of [
      '0',
      '0.00',
      '100.001',
      '0.005',
      '',
      '-1',
      '1e3',
      'abc',
      '.5',
    ]) {
      expect(parseDraftRiskLossAmount(text)).toBeUndefined();
    }
  });

  test('cost percent: whole numbers 1–80', () => {
    for (const [text, v] of [
      ['1', 1],
      ['50', 50],
      ['80', 80],
    ] as const) {
      expect(parseDraftRiskCostPct(text)).toBe(v);
    }
    for (const text of ['0', '81', '50.5', '50.0', '', '-5']) {
      expect(parseDraftRiskCostPct(text)).toBeUndefined();
    }
  });

  test('reward:risk: 1–10, up to one decimal', () => {
    for (const [text, v] of [
      ['1', 1],
      ['1.5', 1.5],
      ['10', 10],
      ['10.0', 10],
    ] as const) {
      expect(parseDraftRiskRewardRisk(text)).toBe(v);
    }
    for (const text of ['0.9', '1.55', '10.1', '0', '', 'x']) {
      expect(parseDraftRiskRewardRisk(text)).toBeUndefined();
    }
  });
});

describe('loss amount fill (#2075): balance × risk %, or typed against live equity', () => {
  afterEach(() => updateTradePrefs(() => EMPTY_TRADE_PREFS));

  test('never set: the actual fill, Vela position tool defaults 10000 × 1%, loss amount still 100', () => {
    expect(lossFillOf(EMPTY_TRADE_PREFS)).toEqual({
      fill: 'actual',
      accountBalance: 10_000,
      riskPct: 1,
    });
    // The defaults reproduce the loss amount default, so switching to the
    // manual fill on a fresh account changes no order
    expect(lossAmountFromBalance(10_000, 1)).toBe(
      draftRiskOf(EMPTY_TRADE_PREFS).lossAmount,
    );
  });

  test('balance × risk % is cut down to the cent, never rounded up, in exact integer cents', () => {
    expect(lossAmountFromBalance(12_345, 0.5)).toBe(61.72);
    expect(lossAmountFromBalance(10_000, 0.3)).toBe(30);
    expect(lossAmountFromBalance(999, 0.7)).toBe(6.99);
    expect(lossAmountFromBalance(1e12, 100)).toBe(1e12);
    expect(lossAmountFromBalance(10, 0.1)).toBe(0.01);
    // Under a cent: refused rather than stored as 0 or bumped to 0.01
    expect(lossAmountFromBalance(1, 0.1)).toBeUndefined();
    expect(lossAmountFromBalance(9, 0.1)).toBeUndefined();
  });

  test('manual: changing balance or risk % writes the loss amount in the same update', () => {
    setLossFill('manual');
    expect(draftRiskNow().lossAmount).toBe(100);
    expect(updateManualLoss({ accountBalance: 25_000 })).toBe(true);
    expect(draftRiskNow().lossAmount).toBe(250);
    expect(updateManualLoss({ riskPct: 2.5 })).toBe(true);
    expect(draftRiskNow().lossAmount).toBe(625);
    expect(lossFillNow()).toEqual({
      fill: 'manual',
      accountBalance: 25_000,
      riskPct: 2.5,
    });
    // A pair under a cent stores nothing
    expect(updateManualLoss({ accountBalance: 1, riskPct: 0.1 })).toBe(false);
    expect(lossFillNow().accountBalance).toBe(25_000);
    expect(draftRiskNow().lossAmount).toBe(625);
  });

  test('switching back and forth keeps balance and risk %; actual keeps the loss amount, manual recomputes it', () => {
    setLossFill('manual');
    updateManualLoss({ accountBalance: 5000, riskPct: 2 });
    expect(draftRiskNow().lossAmount).toBe(100);

    setLossFill('actual');
    expect(draftRiskNow().lossAmount).toBe(100);
    updateDraftRisk({ lossAmount: 42.5 });
    expect(lossFillNow()).toEqual({
      fill: 'actual',
      accountBalance: 5000,
      riskPct: 2,
    });

    setLossFill('manual');
    expect(lossFillNow()).toEqual({
      fill: 'manual',
      accountBalance: 5000,
      riskPct: 2,
    });
    expect(draftRiskNow().lossAmount).toBe(100);
  });

  test('only the stored loss amount is what the draft preset resolves to', () => {
    updateTradePrefs(() => ({
      draftRisk: { lossFill: 'manual', accountBalance: 3000, riskPct: 1.5 },
    }));
    // No lossAmount stored: orders still read the default, not a product
    // computed on read — the product is only ever written by the settings
    expect(draftRiskNow().lossAmount).toBe(100);
  });

  test('risk % of live equity: undefined (shown as —) when equity is unknown or not positive', () => {
    expect(riskPctOfEquity(100, 10_000)).toBe(1);
    expect(riskPctOfEquity(250, 5000)).toBe(5);
    for (const e of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(riskPctOfEquity(100, e)).toBeUndefined();
  });

  test('a stored doc with the new fields round-trips; a newer unknown field survives the parse', () => {
    const doc = {
      draftRisk: {
        lossFill: 'manual',
        accountBalance: 20_000,
        riskPct: 0.5,
        lossAmount: 100,
        later: 'x',
      },
    };
    expect(resolveTradePrefs(doc)).toEqual(doc as TradePrefsDoc);
    expect(resolveTradePrefs({ draftRisk: { riskPct: 0.25 } })).toEqual(
      EMPTY_TRADE_PREFS,
    );
  });

  test('balance: whole numbers 1 … 1e12; risk %: (0, 100], one decimal', () => {
    for (const [text, v] of [
      ['1', 1],
      ['10000', 10_000],
      ['1000000000000', 1e12],
    ] as const)
      expect(parseDraftRiskAccountBalance(text)).toBe(v);
    for (const text of ['0', '1.5', '1000000000001', '', '-1', '1e4'])
      expect(parseDraftRiskAccountBalance(text)).toBeUndefined();
    for (const [text, v] of [
      ['0.1', 0.1],
      ['1', 1],
      ['2.5', 2.5],
      ['100', 100],
    ] as const)
      expect(parseDraftRiskRiskPct(text)).toBe(v);
    for (const text of ['0', '0.0', '0.05', '1.25', '100.1', '', 'x'])
      expect(parseDraftRiskRiskPct(text)).toBeUndefined();
  });
});
