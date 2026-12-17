import { describe, expect, test } from 'bun:test';
import type { ConditionalOrderView, OptionPanelPosition } from '@hoko/schemas';
import { optionRowTpslEditTarget } from './option-row-tpsl';

const ORDER = '00000000-0000-4000-8000-0000000000b1';
const TP = '00000000-0000-4000-8000-0000000000a1';
const SL = '00000000-0000-4000-8000-0000000000a2';

/**
 * #1492 phase 6 ("converge"): which rows' TP/SL edits go through the long
 * position's protection set (decision d: no per-order editing; decision b:
 * the first edit adopts the order's legs), and which keep the per-leg path
 * because the set can't take them.
 */
describe('optionRowTpslEditTarget', () => {
  const ACC = '00000000-0000-4000-8000-0000000000f1';
  const SYMBOL = 'BTC-28NOV26-95000-C';
  const view = (over: Record<string, unknown> = {}) =>
    ({
      id: TP,
      accountId: ACC,
      exchange: 'okx',
      symbol: SYMBOL,
      marketType: 'option',
      kind: 'tp',
      status: 'active',
      scope: 'order',
      sourceOrderId: ORDER,
      groupId: ORDER,
      ...over,
    }) as unknown as ConditionalOrderView;
  const held = (over: Record<string, unknown> = {}) =>
    ({
      accountId: ACC,
      ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
      side: 'long',
      quantity: '1',
      ...over,
    }) as unknown as OptionPanelPosition;
  /** The opening order is not in the open-orders list: it's done filling */
  const noneOpen = new Set<string>();

  test("a filled order's legs on a long position → the set (first edit adopts)", () => {
    const p = held();
    expect(
      optionRowTpslEditTarget(
        [view(), view({ id: SL, kind: 'sl' })],
        [p],
        noneOpen,
      ),
    ).toEqual({ kind: 'set', position: p });
  });

  test('position-level legs → the set, also in the trailing tab', () => {
    const p = held();
    expect(
      optionRowTpslEditTarget(
        [
          view({
            scope: 'position',
            sourceOrderId: undefined,
            trailing: { callbackPct: '5' },
          }),
        ],
        [p],
        undefined,
      ),
    ).toEqual({ kind: 'set', position: p });
  });

  test('the matching long is picked by account + exchange + contract', () => {
    const mine = held();
    const target = optionRowTpslEditTarget(
      [view()],
      [
        held({ accountId: '00000000-0000-4000-8000-0000000000f2' }),
        held({ ref: { exchange: 'bitget', symbol: SYMBOL } }),
        held({ side: 'short' }),
        mine,
      ],
      noneOpen,
    );
    expect(target).toEqual({ kind: 'set', position: mine });
  });

  test('legs still waiting for the opening fill keep the per-order path', () => {
    expect(
      optionRowTpslEditTarget(
        [view({ status: 'pending' })],
        [held()],
        noneOpen,
      ),
    ).toEqual({ kind: 'legacy', amendable: true });
  });

  test('an opening order still filling, or an open-orders list that can’t be read, keeps the per-order path', () => {
    expect(
      optionRowTpslEditTarget([view()], [held()], new Set([ORDER])),
    ).toEqual({ kind: 'legacy', amendable: true });
    expect(optionRowTpslEditTarget([view()], [held()], undefined)).toEqual({
      kind: 'legacy',
      amendable: true,
    });
  });

  test("a plan order's legs before it fires keep their path", () => {
    expect(
      optionRowTpslEditTarget(
        [view({ sourceOrderId: undefined, planRequestId: ORDER })],
        [held()],
        noneOpen,
      ),
    ).toEqual({ kind: 'legacy', amendable: true });
  });

  test('a short (the set is a buyer’s) or no position keeps the per-order path', () => {
    expect(
      optionRowTpslEditTarget([view()], [held({ side: 'short' })], noneOpen),
    ).toEqual({ kind: 'legacy', amendable: true });
    expect(optionRowTpslEditTarget([view()], [], noneOpen)).toEqual({
      kind: 'legacy',
      amendable: true,
    });
    expect(
      optionRowTpslEditTarget([view()], [held({ quantity: '0' })], noneOpen),
    ).toEqual({ kind: 'legacy', amendable: true });
  });

  test('position-level legs with no long on the panel: cancel only (the api refuses their PATCH)', () => {
    expect(
      optionRowTpslEditTarget(
        [view({ scope: 'position', sourceOrderId: undefined })],
        [],
        noneOpen,
      ),
    ).toEqual({ kind: 'legacy', amendable: false });
  });

  test('not option TP/SL (entry triggers, perp rows) is none of its business', () => {
    expect(
      optionRowTpslEditTarget(
        [view({ kind: 'entry', scope: undefined })],
        [held()],
        noneOpen,
      ),
    ).toEqual({ kind: 'legacy', amendable: true });
    expect(
      optionRowTpslEditTarget(
        [view({ marketType: 'perp' })],
        [held()],
        noneOpen,
      ),
    ).toEqual({ kind: 'legacy', amendable: true });
  });

  test('finished legs only (terminated rows): nothing to route', () => {
    expect(
      optionRowTpslEditTarget(
        [view({ status: 'canceled', scope: 'position' })],
        [held()],
        noneOpen,
      ),
    ).toEqual({ kind: 'legacy', amendable: true });
  });
});
