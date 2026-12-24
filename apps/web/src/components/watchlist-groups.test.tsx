/**
 * Watchlist groups in the contract picker (#2276): what the 自选 tab shows.
 * Drag is pointer + layout work (happy-dom doesn't lay out); its placement
 * rules are pure and pinned in lib/watchlist-groups.test.ts, the server's in
 * tests/watchlist-groups.test.ts.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { PerpContract } from '@hoko/schemas';
import { Command, CommandList } from '@hoko/ui';
import { fireEvent, render, within } from '@testing-library/react';
import { useRef, useState } from 'react';
import { t } from '@/i18n';
import { arrange, type Watchlist } from '@/lib/watchlist-groups';
import { setupDom, typeInto } from '../test/dom';
import {
  GroupNameInput,
  type WatchEditing,
  WatchlistGroups,
} from './watchlist-groups';

setupDom();

const G_MAIN = '00000000-0000-4000-8000-000000000001';
const G_US = '00000000-0000-4000-8000-000000000002';
const G_EMPTY = '00000000-0000-4000-8000-000000000003';
const G_BITGET_ONLY = '00000000-0000-4000-8000-000000000004';

function contract(symbol: string): PerpContract {
  return {
    symbol,
    base: symbol.split('-')[0] as string,
    quote: 'USDT',
    tickSize: '0.01',
    last: '1',
    change24hPct: '0',
    turnover24h: '1000',
  };
}

const LISTED = [
  'BTC-USDT-PERP',
  'ETH-USDT-PERP',
  'AAPL-USDT-PERP',
  'SOL-USDT-PERP',
].map(contract);

function Harness({
  watchlist,
  query = '',
  initialEditing = null,
  touch = false,
  onSelect = () => {},
}: {
  watchlist: Watchlist;
  query?: string;
  initialEditing?: WatchEditing;
  touch?: boolean;
  onSelect?: (symbol: string) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const focusName = useRef<(() => void) | null>(null);
  const [editing, setEditing] = useState<WatchEditing>(initialEditing);
  const noop = () => {};
  return (
    <Command shouldFilter={false}>
      <CommandList ref={listRef}>
        <WatchlistGroups
          watchlist={watchlist}
          rows={LISTED}
          query={query}
          current='BTC-USDT-PERP'
          touch={touch}
          listRef={listRef}
          editing={editing}
          setEditing={setEditing}
          focusName={focusName}
          onMenuClosed={noop}
          onSelect={onSelect}
          onToggle={noop}
          onDraggingChange={noop}
          onCreate={noop}
          onRename={noop}
          onDelete={noop}
          onReorderGroups={noop}
          onMove={noop}
        />
      </CommandList>
    </Command>
  );
}

/** Section headers' names, in order ("" for a headerless section) */
function headers(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-watch-block]')].map(
    (b) =>
      b.querySelector('button[aria-expanded] .truncate')?.textContent ?? '',
  );
}

function rowsOf(container: HTMLElement, block: string): string[] {
  return [
    ...container.querySelectorAll(
      `[data-watch-block="${block}"] [data-watch-row]`,
    ),
  ].map((r) => (r as HTMLElement).dataset.watchRow as string);
}

describe('watchlist groups tab (#2276)', () => {
  test('no groups: the flat list of before, no headers', () => {
    const w = arrange(
      [
        { symbol: 'ETH-USDT-PERP', groupId: null },
        { symbol: 'BTC-USDT-PERP', groupId: null },
      ],
      [],
    );
    const { container } = render(<Harness watchlist={w} />);
    expect(headers(container)).toEqual(['']);
    expect(rowsOf(container, '__ungrouped')).toEqual([
      'ETH-USDT-PERP',
      'BTC-USDT-PERP',
    ]);
  });

  test('groups in order, 「未分组」 last; empty group says 暂无数据; all-unlisted group hidden', () => {
    const w = arrange(
      [
        { symbol: 'SOL-USDT-PERP', groupId: null },
        { symbol: 'AAPL-USDT-PERP', groupId: G_US },
        { symbol: 'BTC-USDT-PERP', groupId: G_MAIN },
        { symbol: 'ETH-USDT-PERP', groupId: G_MAIN },
        // Not listed on this exchange: its group disappears
        { symbol: 'XAU-USDT-PERP', groupId: G_BITGET_ONLY },
      ],
      [
        { id: G_MAIN, name: '主力' },
        { id: G_BITGET_ONLY, name: '黄金' },
        { id: G_US, name: '美股' },
        { id: G_EMPTY, name: '长线' },
      ],
    );
    const { container } = render(<Harness watchlist={w} />);
    expect(headers(container)).toEqual([
      '主力',
      '美股',
      '长线',
      t('perp-ungrouped'),
    ]);
    expect(rowsOf(container, G_MAIN)).toEqual([
      'BTC-USDT-PERP',
      'ETH-USDT-PERP',
    ]);
    const empty = container.querySelector(
      `[data-watch-block="${G_EMPTY}"]`,
    ) as HTMLElement;
    expect(within(empty).getByText(t('perp-no-data'))).toBeTruthy();
  });

  test('with groups, an empty 「未分组」 still shows (a drop target)', () => {
    const w = arrange(
      [{ symbol: 'BTC-USDT-PERP', groupId: G_MAIN }],
      [{ id: G_MAIN, name: '主力' }],
    );
    const { container } = render(<Harness watchlist={w} />);
    expect(headers(container)).toEqual(['主力', t('perp-ungrouped')]);
  });

  test('search: only groups with a match, header shows hits / total', () => {
    const w = arrange(
      [
        { symbol: 'BTC-USDT-PERP', groupId: G_MAIN },
        { symbol: 'ETH-USDT-PERP', groupId: G_MAIN },
        { symbol: 'AAPL-USDT-PERP', groupId: G_US },
      ],
      [
        { id: G_MAIN, name: '主力' },
        { id: G_US, name: '美股' },
        { id: G_EMPTY, name: '长线' },
      ],
    );
    const { container } = render(<Harness watchlist={w} query='ETH' />);
    expect(headers(container)).toEqual(['主力']);
    const head = container.querySelector(
      `[data-watch-block="${G_MAIN}"] button[aria-expanded]`,
    ) as HTMLElement;
    expect(head.textContent?.endsWith('1/2')).toBe(true);
  });

  test('folding a group hides its rows', () => {
    const w = arrange(
      [{ symbol: 'BTC-USDT-PERP', groupId: G_MAIN }],
      [{ id: G_MAIN, name: '主力' }],
    );
    const { container } = render(<Harness watchlist={w} />);
    const head = container.querySelector(
      `[data-watch-block="${G_MAIN}"] button[aria-expanded]`,
    ) as HTMLElement;
    fireEvent.click(head);
    expect(rowsOf(container, G_MAIN)).toEqual([]);
  });
});

describe('the ⋮⋮ handle on touch', () => {
  const w = arrange(
    [
      { symbol: 'BTC-USDT-PERP', groupId: G_MAIN },
      { symbol: 'ETH-USDT-PERP', groupId: G_MAIN },
    ],
    [{ id: G_MAIN, name: '主力' }],
  );
  const handle = (within: Element | null) =>
    within?.querySelector('.touch-none') as HTMLElement;
  const press = { pointerId: 1, pointerType: 'touch', button: 0 };

  test('a tap selects the row, like anywhere else on it', () => {
    const onSelect = mock((_: string) => {});
    const { container } = render(
      <Harness watchlist={w} touch onSelect={onSelect} />,
    );
    const grip = handle(
      container.querySelector('[data-watch-row="ETH-USDT-PERP"]'),
    );
    fireEvent.pointerDown(grip, { ...press, clientX: 8, clientY: 100 });
    fireEvent.pointerUp(grip, { ...press, clientX: 8, clientY: 102 });
    fireEvent.click(grip);
    expect(onSelect.mock.calls).toEqual([['ETH-USDT-PERP']]);
  });

  test("a tap on a header's folds the group", () => {
    const { container } = render(<Harness watchlist={w} touch />);
    const grip = handle(
      container.querySelector(`[data-watch-block="${G_MAIN}"]`),
    );
    expect(grip.closest('[data-watch-row]')).toBeNull();
    fireEvent.pointerDown(grip, { ...press, clientX: 8, clientY: 10 });
    fireEvent.pointerUp(grip, { ...press, clientX: 8, clientY: 10 });
    fireEvent.click(grip);
    expect(rowsOf(container, G_MAIN)).toEqual([]);
  });

  // iOS sends a click after a short drag too, and not in the same task
  test('the late click after a drag selects nothing; the next tap does', async () => {
    const onSelect = mock((_: string) => {});
    const { container } = render(
      <Harness watchlist={w} touch onSelect={onSelect} />,
    );
    // Looked up each time: without layout the drop lands in another group,
    // which remounts the row
    const grip = () =>
      handle(container.querySelector('[data-watch-row="ETH-USDT-PERP"]'));
    fireEvent.pointerDown(grip(), { ...press, clientX: 8, clientY: 100 });
    fireEvent.pointerMove(grip(), { ...press, clientX: 8, clientY: 107 });
    fireEvent.pointerUp(grip(), { ...press, clientX: 8, clientY: 107 });
    await new Promise((done) => setTimeout(done, 20));
    fireEvent.click(grip());
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.pointerDown(grip(), { ...press, clientX: 8, clientY: 100 });
    fireEvent.pointerUp(grip(), { ...press, clientX: 8, clientY: 100 });
    fireEvent.click(grip());
    expect(onSelect.mock.calls).toEqual([['ETH-USDT-PERP']]);
  });
});

describe('group name field (#2276)', () => {
  const groups = [{ id: G_MAIN, name: 'Meme' }];

  function field(onSave = mock(), onCancel = mock(), selfId?: string) {
    function F() {
      const focusRef = useRef<(() => void) | null>(null);
      return (
        <GroupNameInput
          initial={selfId ? 'Meme' : ''}
          groups={groups}
          selfId={selfId}
          focusRef={focusRef}
          onSave={onSave}
          onCancel={onCancel}
        />
      );
    }
    const r = render(<F />);
    const input = within(r.container).getByRole('textbox') as HTMLInputElement;
    return { ...r, input, onSave, onCancel };
  }

  test('reserved name: says why, not saved', () => {
    const { input, container, onSave } = field();
    typeInto(input, ' 未分组 ');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).not.toHaveBeenCalled();
    expect(
      within(container).getByText(t('perp-group-name-reserved')),
    ).toBeTruthy();
  });

  test('duplicate ignoring case and spaces: says why, not saved', () => {
    const { input, container, onSave } = field();
    typeInto(input, ' MEME ');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).not.toHaveBeenCalled();
    expect(
      within(container).getByText(
        t('perp-group-named-v0-exists', { v0: 'MEME' }),
      ),
    ).toBeTruthy();
  });

  test('a valid name saves trimmed; renaming to its own name just closes', () => {
    const a = field();
    typeInto(a.input, ' 长线 ');
    fireEvent.keyDown(a.input, { key: 'Enter' });
    expect(a.onSave).toHaveBeenCalledWith('长线');
    a.unmount();
    const b = field(mock(), mock(), G_MAIN);
    fireEvent.keyDown(b.input, { key: 'Enter' });
    expect(b.onSave).not.toHaveBeenCalled();
    expect(b.onCancel).toHaveBeenCalled();
  });
});
