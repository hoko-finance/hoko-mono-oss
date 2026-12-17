import { afterEach, describe, expect, test } from 'bun:test';
import { optionThreadKey } from '@hoko/notifications';
import { db } from '../lib/db';
import { legThreadKey } from '../lib/notify-events';
import { stubMethod } from '../test-support/account-context';
import { ConditionalExecutor } from './executor';
import {
  ConditionalOrderMonitor,
  shouldCheckStagedTpSpent,
  shouldReapOcoSiblings,
} from './monitor';

/**
 * #1492 phase 3: **option position-level legs** (the option protection set,
 * written by a later phase) — no source order, no plan request, no lot;
 * group = one position group per submission, `baseQty` frozen at write,
 * written active. The readers here used to assume a source order; these pin
 * that each one does the right thing without one. DB lookups are shadowed
 * with instance properties (restored after use); the real-DB scenario
 * (ratchet, reapers, coexistence with an order-level group) is
 * tests/option-position-protection-engine.test.ts.
 */

let restore: (() => void)[] = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
});

const GROUP = '33333333-3333-4333-8333-333333333333';
const SYMBOL = 'BTC-USD-261225-100000-C';

const legSpec = (over: Record<string, unknown> = {}) => ({
  kind: 'sl',
  trigger: { source: 'premium', direction: 'fallsTo', price: '0.035' },
  execution: { type: 'market' },
  ratioPct: '100',
  anchorPremium: '0.05',
  baseQty: '1',
  baseManualClosed: '0',
  breakevenAfterTp: true,
  ...over,
});
const row = (over: Record<string, unknown> = {}) =>
  ({
    id: 'leg-1',
    userId: 'u',
    exchangeAccountId: 'acc-1',
    exchange: 'okx',
    marketType: 'option',
    symbol: SYMBOL,
    kind: 'sl',
    status: 'active',
    groupId: GROUP,
    sourceOrderId: null,
    planRequestId: null,
    clientOrderId: 'c-1',
    revision: 2,
    state: {},
    spec: legSpec(),
    expiresAt: new Date(Date.UTC(2026, 11, 25, 8)),
    ...over,
  }) as any;

const tracked = (r: unknown) => ({
  row: r,
  state: {},
  unsubs: [],
  executing: false,
  lastStatePersist: 0,
  cycleAttempts: 0,
  rearms: 0,
  rearmUntil: 0,
  entryWaits: 0,
});

/** Any orders read fails the test: these legs have no order to read */
function forbidOrderReads(): void {
  const boom = async () => {
    throw new Error('position leg read an order row');
  };
  restore.push(
    stubMethod(db.query.orders, 'findFirst', boom),
    stubMethod(db.query.orders, 'findMany', boom),
  );
}

describe('no source order: fill re-anchoring and base freezing never run', () => {
  test('checkFillRescale reads no order and rewrites nothing (an unrelated fill on the contract cannot snap the line)', async () => {
    forbidOrderReads();
    const m = new ConditionalOrderMonitor({} as any, {} as any) as any;
    let rescaled = 0;
    restore.push(
      stubMethod(m, 'applyFillRescale', async () => {
        rescaled++;
      }),
    );
    for (const spec of [
      legSpec(),
      legSpec({ kind: 'tp', ratioPct: '50', stageIndex: 0 }),
    ]) {
      const t = tracked(row({ kind: spec.kind, spec }));
      await m.checkFillRescale(t, {});
      expect(t.state).toEqual({});
    }
    expect(rescaled).toBe(0);
  });

  test('applyFillRescale itself refuses without a source order (the order lock it takes is keyed by one)', async () => {
    const m = new ConditionalOrderMonitor({} as any, {} as any) as any;
    const t = tracked(row());
    restore.push(
      stubMethod(db, 'update', () => {
        throw new Error('wrote a position leg');
      }),
    );
    await m.applyFillRescale(t, {}, '0.08');
    expect(t.state).toEqual({});
  });

  test('a whole leg executing does not wait for "more source fills" (sourceStillOpen = false, no order read)', async () => {
    forbidOrderReads();
    const m = new ConditionalOrderMonitor({} as any, {} as any) as any;
    expect(await m.sourceStillOpen(tracked(row()))).toBe(false);
  });
});

describe('activation: position legs are written active', () => {
  test('a pending one has nothing to wait for and is finalized no_source_order (kept: a writer bug, not a state)', async () => {
    const m = new ConditionalOrderMonitor({} as any, {} as any) as any;
    const finals: [string, string, string][] = [];
    restore.push(
      stubMethod(m, 'finalize', async (id: string, s: string, e: string) => {
        finals.push([id, s, e]);
      }),
    );
    await m.checkActivation(tracked(row({ status: 'pending' })), {});
    expect(finals).toEqual([['leg-1', 'canceled', 'no_source_order']]);
  });
});

describe('close base: frozen, not shrunk by the ledger (decision (c), same as perps)', () => {
  test('ledgerShrunkBase returns the frozen base without touching the ledger', async () => {
    restore.push(
      stubMethod(db, 'execute', async () => {
        throw new Error('ledger read for a position leg');
      }),
    );
    const ex = new ConditionalExecutor();
    expect(await ex.ledgerShrunkBase(row(), 1)).toBe(1);
  });
});

describe('reaping applies to option position groups', () => {
  const complete = {
    ok: true,
    placed: true,
    localOrderId: 'o-1',
    closeComplete: true,
  } as any;
  test('a whole leg (the backstop) completing reaps the group; a staged leg checks whether the group is spent', () => {
    expect(
      shouldReapOcoSiblings(
        row({ spec: legSpec({ role: 'breakevenBackstop' }) }),
        complete,
      ),
    ).toBe(true);
    const staged = row({ spec: legSpec({ ratioPct: '50', stageIndex: 0 }) });
    expect(shouldReapOcoSiblings(staged, complete)).toBe(false);
    expect(shouldCheckStagedTpSpent(staged, complete)).toBe(true);
  });
});

describe('notifications thread by account + contract, not by group', () => {
  test('a position leg joins the contract thread the order-level legs use', () => {
    const key = optionThreadKey('acc-1', SYMBOL);
    expect(legThreadKey(row())).toBe(key);
    expect(legThreadKey(row({ groupId: 'other', sourceOrderId: 'o-9' }))).toBe(
      key,
    );
  });
});
