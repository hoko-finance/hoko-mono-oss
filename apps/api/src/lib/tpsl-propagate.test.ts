import { describe, expect, test } from 'bun:test';
import {
  classifyInflight,
  type InflightCandidate,
  type InflightLegRow,
  type InflightOrder,
  pageInflight,
} from './tpsl-propagate';

const order = (n: number): InflightOrder => ({
  localOrderId: `o${n}`,
  symbol: 'BTC-USD-260101-100000-C',
  exchange: 'okx',
  legs: 2,
});
const list = (n: number) => Array.from({ length: n }, (_, i) => order(i));

/**
 * The `cursor` in the response must be consumable by the request — otherwise
 * it's a dead field nobody ever reads, and a heavy user's 51st in-flight order
 * never shows up.
 */
describe('pageInflight: cursor is the start of the next page (inclusive)', () => {
  test('the first page gives the next page start; count is always the total number of candidates', () => {
    const r = pageInflight(list(120), { limit: 50 });
    expect(r.count).toBe(120);
    expect(r.orders).toHaveLength(50);
    expect(r.cursor).toBe('o50');
  });

  test('passing the cursor back as-is → the next page from that order, seamless with no repeats or gaps', () => {
    const all = list(120);
    const p1 = pageInflight(all, { limit: 50 });
    const p2 = pageInflight(all, { limit: 50, cursor: p1.cursor as string });
    expect(p2.orders[0]?.localOrderId).toBe('o50');
    expect(p2.cursor).toBe('o100');
    const p3 = pageInflight(all, { limit: 50, cursor: p2.cursor as string });
    expect(p3.orders).toHaveLength(20);
    // The last page gives no more cursor
    expect(p3.cursor).toBeUndefined();
    const seen = [...p1.orders, ...p2.orders, ...p3.orders].map(
      (o) => o.localOrderId,
    );
    expect(new Set(seen).size).toBe(120);
  });

  test('exactly one page → no cursor (the frontend must not fetch an extra empty page)', () => {
    expect(pageInflight(list(50), { limit: 50 }).cursor).toBeUndefined();
  });

  test('cursor no longer in the candidate set (leg triggered / order terminated) → empty page, the frontend restarts from the top', () => {
    const r = pageInflight(list(120), { limit: 50, cursor: 'gone' });
    expect(r.orders).toEqual([]);
    expect(r.cursor).toBeUndefined();
    // The total is still reported truthfully
    expect(r.count).toBe(120);
  });
});

/**
 * Audit W-L3: perp in-flight orders previously never entered the query
 * (`marketType='option'`), so when editing a perp template the in-flight
 * count was always 0 and it PUT directly; the user assumed in-flight
 * protection was updated too. Now perp orders passing the same checks are
 * recorded in excluded.perpUnsupported — **not added to the list** (the
 * worker only plans options).
 */
describe('classifyInflight: in-flight perp orders are counted faithfully but not listed', () => {
  const candidate = (
    id: string,
    marketType: 'option' | 'perp',
    tpsl: InflightCandidate['tpsl'] = null,
  ): InflightCandidate => ({
    id,
    symbol: marketType === 'perp' ? 'BTC-USDT-PERP' : 'BTC-USD-260101-100000-C',
    exchange: 'okx',
    marketType,
    tpsl,
  });
  const leg = (
    id: string,
    sourceOrderId: string,
    status = 'active',
  ): InflightLegRow => ({ id, sourceOrderId, status });

  test('options are listed, perps are recorded as perpUnsupported, the other four counts unaffected', () => {
    const rows = [
      candidate('opt1', 'option'),
      candidate('perp1', 'perp'),
      candidate('perp2', 'perp'),
      candidate('perp-attached', 'perp', { attached: [{}] }),
      candidate('opt-canceled', 'option', {
        amendments: [{ kind: 'tpsl_canceled' }],
      }),
    ];
    const legs = [
      leg('l1', 'opt1'),
      leg('l2', 'perp1'),
      leg('l3', 'perp2', 'pending'),
      leg('l4', 'opt-canceled', 'canceled'),
    ];
    const r = classifyInflight(rows, legs, new Set());
    expect(r.eligible.map((o) => o.localOrderId)).toEqual(['opt1']);
    expect(r.excluded).toEqual({
      triggered: 0,
      tpslCanceled: 1,
      noLegs: 0,
      exchangeAttached: 1,
      perpUnsupported: 2,
    });
  });

  test('perp orders pass the four checks first: triggered / legless perp orders count in their original class, not double-counted as perpUnsupported', () => {
    const rows = [candidate('p-trig', 'perp'), candidate('p-nolegs', 'perp')];
    const legs = [leg('lt', 'p-trig')];
    const r = classifyInflight(rows, legs, new Set(['lt']));
    expect(r.eligible).toEqual([]);
    expect(r.excluded.triggered).toBe(1);
    expect(r.excluded.noLegs).toBe(1);
    expect(r.excluded.perpUnsupported).toBe(0);
  });
});
