import { displaySymbol, type PerpContract } from '@hoko/schemas';
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { useWatchedContracts } from '@/components/perp-symbol-picker';
import { useMediaQuery } from '@/hooks/use-media-query';
import { t } from '@/i18n';
import { fmtPct } from '@/lib/perp-format';
import { usePerpExchange, usePerpSimulated } from '@/lib/perp-orders';
import { usePerpSymbolBridge } from '@/lib/perp-symbol-bridge';
import { fmtPrice } from '@/lib/price-format';
import {
  CHIP_GAP_PX,
  chipAction,
  dropIndex,
  fitChipCount,
  mergeSubsetOrder,
  moreSections,
  moveToFront,
  STRIP_QUOTE_POLL_MS,
  sameOrder,
} from '@/lib/statusbar-watchlist';
import {
  usePerpWatchlist,
  useReorderPerpWatchlist,
  useTogglePerpWatch,
} from '@/lib/user-preferences';
import { EMPTY_WATCHLIST, type Watchlist } from '@/lib/watchlist-groups';
import type { PerpCarryState } from '@/pages/perps';

/**
 * Status bar middle slot: the watchlist strip (#1855, epic #1858,
 * Discussion #1773). Static chips "BTC +1.24%" for the favorites listed on
 * the current perp exchange — no ticker-tape scrolling, no auto-adding.
 * As many as fit the slot; the rest behind a trailing "+N" popover that
 * lists all of them, by group and searchable. Click switches contract (or goes to the perps page
 * first); drag reorders; right-click offers remove / move to front.
 */
export function StatusBarWatchlist() {
  // The bar is `hidden md:flex`: below md this stays mounted but invisible,
  // and must not poll quotes nobody can see
  const desktop = useMediaQuery('(min-width: 768px)');
  const watchQ = usePerpWatchlist();
  const watchlist = watchQ.data ?? EMPTY_WATCHLIST;
  const watched = watchlist.symbols;
  const exchange = usePerpExchange();
  const simulated = usePerpSimulated(exchange);
  /**
   * One batch request for the whole watchlist, not just the visible chips:
   * which favorites are listed on this exchange is only known from this
   * response, and it is needed before anything can be laid out. The cost
   * doesn't grow with the count — the endpoint picks rows out of a 10s
   * server-side cache of the whole list (no upstream call per symbol, no
   * private endpoint), and the "+N" popover shows the same quotes. Same
   * query as the picker's watchlist tab, so they share the cache.
   */
  const quotesQ = useWatchedContracts(
    exchange,
    simulated,
    watched,
    desktop,
    STRIP_QUOTE_POLL_MS,
  );
  /**
   * Rows in **watchlist** order, not response order: the response is keyed
   * by the order in the request, and while a reorder's new request is in
   * flight the placeholder (previous order) would make dropped chips jump
   * back for a moment
   */
  const rows = useMemo(() => {
    const bySymbol = new Map((quotesQ.data ?? []).map((r) => [r.symbol, r]));
    return watched.flatMap((s) => {
      const r = bySymbol.get(s);
      return r ? [r] : [];
    });
  }, [quotesQ.data, watched]);

  const pageSymbol = usePerpSymbolBridge((s) => s.symbol);
  const navigate = useNavigate();
  const toggle = useTogglePerpWatch();
  const reorder = useReorderPerpWatchlist();

  /**
   * Same two paths as everywhere else: on the perps page, the page's own
   * setter (the one its contract picker calls); elsewhere, the navigation
   * carry the position rows use (lib/trade-page-carry.ts). The exchange
   * stays as is — chips only list contracts on the current one.
   */
  const openContract = (symbol: string) => {
    const action = chipAction(pageSymbol, symbol);
    if (action === 'switch') usePerpSymbolBridge.getState().select?.(symbol);
    else if (action === 'navigate') {
      void navigate('/perps', {
        state: { symbol } satisfies PerpCarryState,
      });
    }
  };

  /**
   * A drag over the listed subset → the complete list the server stores
   * (favorites not listed here keep their slots)
   */
  const saveListedOrder = (listedOrder: string[]) => {
    const next = mergeSubsetOrder(watched, listedOrder);
    if (!sameOrder(next, watched)) reorder.mutate(next);
  };

  if (!desktop || watchQ.isPending || watchQ.isError) return null;
  if (watched.length === 0) {
    return <Hint text={t('shell-watchlist-strip-empty')} />;
  }
  // Not listed anywhere here: worded apart from "never starred" (same
  // reason as the picker's watchlist tab). Waits for the first answer so a
  // loading strip doesn't flash it
  if (rows.length === 0) {
    return quotesQ.isSuccess && !quotesQ.isPlaceholderData ? (
      <Hint text={t('perp-none-watchlist-contracts-listed-exchange')} />
    ) : null;
  }
  return (
    <Strip
      watchlist={watchlist}
      rows={rows}
      current={pageSymbol}
      onOpen={openContract}
      onReorder={saveListedOrder}
      onMoveToFront={(s) => {
        const next = moveToFront(watched, s);
        if (!sameOrder(next, watched)) reorder.mutate(next);
      }}
      onRemove={(s) => toggle.mutate({ symbol: s, starred: false })}
    />
  );
}

function Hint({ text }: { text: string }) {
  return <span className='truncate px-1.5 text-faint'>{text}</span>;
}

interface StripProps {
  watchlist: Watchlist;
  rows: PerpContract[];
  current: string | null;
  onOpen: (symbol: string) => void;
  onReorder: (listedOrder: string[]) => void;
  onMoveToFront: (symbol: string) => void;
  onRemove: (symbol: string) => void;
}

function Strip({
  watchlist,
  rows,
  current,
  onOpen,
  onReorder,
  onMoveToFront,
  onRemove,
}: StripProps) {
  const bySymbol = useMemo(
    () => new Map(rows.map((r) => [r.symbol, r])),
    [rows],
  );
  const symbols = useMemo(() => rows.map((r) => r.symbol), [rows]);

  // —— How many fit ——
  const slotRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(symbols.length);
  /**
   * The observer only triggers a re-render; the width itself is read in the
   * layout effect below. Holding it in state instead started every mount at
   * 0 — one frame of a bare "+15" until the first observation arrived (and
   * longer in a background tab, where observations are deferred)
   */
  const [, setResized] = useState(0);
  useEffect(() => {
    const el = slotRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setResized((n) => n + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  /**
   * Chip widths come from an invisible copy of **every** chip: a chip's
   * width depends on its text (coin length, "+12.34%" vs "-0.5%"), so a
   * fixed per-chip width would either waste room or clip. Measured before
   * paint so the count never visibly jumps.
   */
  useLayoutEffect(() => {
    const box = measureRef.current;
    const slot = slotRef.current;
    if (!box || !slot) return;
    const kids = [...box.children] as HTMLElement[];
    const more = kids.pop();
    const widths = kids.map((k) => k.getBoundingClientRect().width);
    const moreW = more?.getBoundingClientRect().width ?? 0;
    setFit(fitChipCount(widths, slot.getBoundingClientRect().width, moreW));
  });

  // —— Drag (strip axis x; the popover has its own, axis y) ——
  const stripDrag = useDragReorder('x', onReorder);
  /**
   * While dragging on the strip, the set of visible chips is frozen to the
   * one the drag started with, so a chip never moves into or out of "+N"
   * under the pointer; dropping merges it back in front of the hidden rest
   */
  const shown = stripDrag.drag ? stripDrag.drag.order : symbols.slice(0, fit);
  const hiddenCount = symbols.length - shown.length;

  // —— Right-click menu ——
  const [menu, setMenu] = useState<{
    symbol: string;
    x: number;
    y: number;
  } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const openMenu = (e: ReactMouseEvent, symbol: string) => {
    e.preventDefault();
    setMenu({ symbol, x: e.clientX, y: e.clientY });
    setMenuOpen(true);
  };

  const [moreOpen, setMoreOpen] = useState(false);
  const coarse = useMediaQuery('(pointer: coarse)');

  return (
    <div
      ref={slotRef}
      role='toolbar'
      aria-label={t('perp-watchlist')}
      className='relative flex h-full min-w-0 flex-1 items-center overflow-clip'
    >
      {/* Measuring copy: same markup as the real chips, never seen. Clipped
          by a box the size of the strip: a w-max row left as scrollable
          overflow let focusing the "+N" button scroll the strip sideways,
          cutting the first chips off */}
      <div
        aria-hidden
        className='pointer-events-none invisible absolute inset-0 overflow-hidden'
      >
        <div ref={measureRef} className='flex w-max items-center'>
          {rows.map((r) => (
            <ChipBody key={r.symbol} row={r} active={r.symbol === current} />
          ))}
          <MoreBody n={symbols.length} />
        </div>
      </div>

      <div className='flex min-w-0 items-center' style={{ gap: CHIP_GAP_PX }}>
        {shown.map((s) => {
          const row = bySymbol.get(s);
          if (!row) return null;
          return (
            <Tooltip key={s} tapToOpen={false}>
              <TooltipTrigger asChild>
                <button
                  ref={stripDrag.register(s)}
                  type='button'
                  aria-label={`${displaySymbol(s)} ${fmtPct(row.change24hPct)}`}
                  aria-current={s === current ? 'true' : undefined}
                  onPointerDown={(e) => stripDrag.onPointerDown(e, s, shown)}
                  onClick={() => {
                    if (!stripDrag.consumeClick()) onOpen(s);
                  }}
                  onContextMenu={(e) => openMenu(e, s)}
                  className={cn(
                    'shrink-0 select-none rounded transition-colors hover:bg-accent',
                    stripDrag.drag?.symbol === s && 'bg-accent opacity-60',
                  )}
                >
                  <ChipBody row={row} active={s === current} />
                </button>
              </TooltipTrigger>
              <TooltipContent side='top' className='font-mono text-xs'>
                {displaySymbol(s)} · {t('perp-last-price')}{' '}
                {fmtPrice(row.last, row.tickSize)}
              </TooltipContent>
            </Tooltip>
          );
        })}
        {hiddenCount > 0 && (
          <Popover open={moreOpen} onOpenChange={setMoreOpen}>
            <PopoverTrigger asChild>
              <button
                type='button'
                aria-label={t('shell-watchlist-strip-more', {
                  n: hiddenCount,
                })}
                className='shrink-0 rounded transition-colors hover:bg-accent hover:text-foreground'
              >
                <MoreBody n={hiddenCount} />
              </button>
            </PopoverTrigger>
            <PopoverContent
              side='top'
              align='end'
              collisionPadding={12}
              className='w-72 text-xs'
              // Touch: opening must not raise the keyboard over the list
              // (Radix focuses the search box otherwise); same as the
              // contract picker
              onOpenAutoFocus={(event) => {
                if (!coarse) return;
                event.preventDefault();
                (event.currentTarget as HTMLElement | null)?.focus({
                  preventScroll: true,
                });
              }}
            >
              <WatchlistMoreList
                watchlist={watchlist}
                rows={rows}
                current={current}
                coarse={coarse}
                onOpen={(s) => {
                  onOpen(s);
                  setMoreOpen(false);
                }}
                onReorder={onReorder}
                onMenu={openMenu}
              />
            </PopoverContent>
          </Popover>
        )}
      </div>

      {/* One menu for all chips, anchored at the pointer: Radix's dropdown
          trigger opens on left pointerdown, which a chip needs for click and
          drag, so the trigger here is an invisible point instead */}
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} modal={false}>
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            tabIndex={-1}
            className='pointer-events-none fixed size-0'
            style={{ left: menu?.x ?? 0, top: menu?.y ?? 0 }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side='top'
          align='start'
          className='min-w-36 text-xs'
        >
          {menu && (
            <>
              <DropdownMenuItem
                disabled={symbols[0] === menu.symbol}
                onSelect={() => onMoveToFront(menu.symbol)}
              >
                {t('shell-watchlist-move-to-front')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onRemove(menu.symbol)}>
                {t('shell-watchlist-remove')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * The "+N" popover: every favorite listed here, by group, with a search box
 * on top. No groups: one flat list without headers.
 *
 * Dragging reorders inside a group only. Moving to another group is the
 * contract picker's job; here a row dropped in one would jump back, as this
 * order doesn't carry membership (lib/watchlist-groups.ts `withOrder`).
 */
export function WatchlistMoreList({
  watchlist,
  rows,
  current,
  coarse,
  onOpen,
  onReorder,
  onMenu,
}: {
  watchlist: Watchlist;
  rows: PerpContract[];
  current: string | null;
  /** Touch: cmdk must not follow the finger (why: perp-symbol-picker.tsx) */
  coarse: boolean;
  onOpen: (symbol: string) => void;
  /** The new order of the rows shown in one group */
  onReorder: (order: string[]) => void;
  onMenu: (e: ReactMouseEvent, symbol: string) => void;
}) {
  const [query, setQuery] = useState('');
  const { drag, register, onPointerDown, consumeClick } = useDragReorder(
    'y',
    onReorder,
  );
  const bySymbol = useMemo(
    () => new Map(rows.map((r) => [r.symbol, r])),
    [rows],
  );
  const sections = useMemo(
    () => moreSections(watchlist, rows, query.trim().toUpperCase()),
    [watchlist, rows, query],
  );
  /**
   * The popover grows upwards from the bar, so a list getting shorter while
   * typing would move the search box down under the user's eyes: it keeps
   * the height it opened with
   */
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el) el.style.minHeight = `${el.offsetHeight}px`;
  }, []);
  return (
    <Command
      shouldFilter={false}
      disablePointerSelection={coarse || drag !== null}
      tabIndex={coarse ? undefined : -1}
    >
      <CommandInput
        placeholder={t('perp-search-coin-e-g-btc-nvda')}
        value={query}
        onValueChange={setQuery}
      />
      {/* Both actions it names are mouse-only (drag-reorder takes
          `pointerType === 'mouse'`, right-click needs a mouse), so it's shown
          by the device's primary input, not by screen size: `pointer: fine`
          holds on PCs incl. touchscreen laptops (primary input = trackpad /
          mouse) and not on iPad / Android tablets (primary input = finger) */}
      <div className='pointer-fine:block hidden px-3 pt-1.5 text-[11px] text-faint'>
        {t('shell-watchlist-strip-hint')}
      </div>
      <CommandList ref={listRef} className='max-h-80 p-1'>
        {sections.map((g) => {
          const order =
            drag && g.symbols.includes(drag.symbol) ? drag.order : g.symbols;
          return (
            <div key={g.id ?? 'ungrouped'}>
              {watchlist.groups.length > 0 ? (
                <div className='flex items-center gap-1 px-2 pt-1.5 pb-1 text-[11px] text-muted-foreground'>
                  <span className='truncate'>
                    {g.name ?? t('perp-ungrouped')}
                  </span>
                  <span className='shrink-0 text-faint'>
                    · {g.symbols.length}
                  </span>
                </div>
              ) : null}
              {order.map((s) => {
                const row = bySymbol.get(s);
                if (!row) return null;
                return (
                  <CommandItem
                    key={s}
                    value={s}
                    ref={register(s)}
                    onPointerDown={(e) => onPointerDown(e, s, g.symbols)}
                    onSelect={() => {
                      if (!consumeClick()) onOpen(s);
                    }}
                    onContextMenu={(e) => onMenu(e, s)}
                    className={cn(
                      'pointer-coarse:min-h-11 font-mono text-xs',
                      s === current && 'font-semibold text-primary',
                      drag?.symbol === s && 'bg-accent opacity-60',
                    )}
                  >
                    <span className='min-w-0 flex-1 truncate'>
                      {displaySymbol(s)}
                    </span>
                    <span className='text-muted-foreground'>
                      {fmtPrice(row.last, row.tickSize)}
                    </span>
                    <span
                      className={cn(
                        'w-16 text-right',
                        Number(row.change24hPct) >= 0 ? 'text-up' : 'text-down',
                      )}
                    >
                      {fmtPct(row.change24hPct)}
                    </span>
                  </CommandItem>
                );
              })}
            </div>
          );
        })}
        {sections.length === 0 ? (
          <div className='py-5 text-center text-muted-foreground'>
            {t('perp-no-match-watchlist')}
          </div>
        ) : null}
      </CommandList>
    </Command>
  );
}

/** Coin + 24h change; the current contract is emphasized */
function ChipBody({ row, active }: { row: PerpContract; active: boolean }) {
  const up = Number(row.change24hPct) >= 0;
  // The coin alone reads best ("BTC"), but a non-USDT quote of the same
  // coin would then show twice under one name — those keep the pair
  const name = row.quote === 'USDT' ? row.base : displaySymbol(row.symbol);
  return (
    <span
      className={cn(
        'flex h-5 items-center gap-1 whitespace-nowrap px-1.5 font-mono',
        active ? 'font-semibold text-foreground' : 'text-muted-foreground',
      )}
    >
      {active && <span className='size-1 shrink-0 rounded-full bg-primary' />}
      <span>{name}</span>
      <span className={up ? 'text-up' : 'text-down'}>
        {fmtPct(row.change24hPct)}
      </span>
    </span>
  );
}

function MoreBody({ n }: { n: number }) {
  return (
    <span className='flex h-5 items-center whitespace-nowrap px-1.5 font-mono'>
      +{n}
    </span>
  );
}

/**
 * Pointer-event drag to reorder, mouse only (the issue's scope; on touch
 * a press is left to tap). No dnd library: one axis, a dozen items, and
 * the repo has none — a dependency would cost more than these lines.
 *
 * A press becomes a drag only after 4px of travel, so a plain click still
 * clicks; the click that follows a real drag is swallowed (`consumeClick`).
 * The order previews live while dragging and is committed on release; Esc
 * or pointercancel drops it.
 */
function useDragReorder(axis: 'x' | 'y', onDrop: (order: string[]) => void) {
  const [drag, setDrag] = useState<{
    symbol: string;
    order: string[];
  } | null>(null);
  const els = useRef(new Map<string, HTMLElement>());
  const swallowClick = useRef(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);

  const register = useCallback(
    (symbol: string) => (el: HTMLElement | null) => {
      if (el) els.current.set(symbol, el);
      else els.current.delete(symbol);
    },
    [],
  );

  const onPointerDown = (
    e: ReactPointerEvent,
    symbol: string,
    items: string[],
  ) => {
    if (e.button !== 0 || e.pointerType !== 'mouse') return;
    cleanupRef.current?.();
    const { pointerId, clientX: x0, clientY: y0 } = e;
    const others = items.filter((s) => s !== symbol);
    // Midpoints from the layout at press time (why: dropIndex)
    const mids = others.map((s) => {
      const r = els.current.get(s)?.getBoundingClientRect();
      if (!r) return Number.POSITIVE_INFINITY;
      return axis === 'x' ? r.left + r.width / 2 : r.top + r.height / 2;
    });
    let active = false;
    let order = items;

    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      let started = false;
      if (!active) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
        active = true;
        started = true;
      }
      const next = [...others];
      next.splice(
        dropIndex(mids, axis === 'x' ? ev.clientX : ev.clientY),
        0,
        symbol,
      );
      if (started || !sameOrder(next, order)) {
        order = next;
        setDrag({ symbol, order: next });
      }
    };
    const finish = (commit: boolean) => {
      cleanup();
      if (!active) return;
      // The click (if any) is dispatched in the same task as pointerup;
      // the flag outlives it by one macrotask, then resets
      swallowClick.current = true;
      setTimeout(() => {
        swallowClick.current = false;
      }, 0);
      setDrag(null);
      if (commit && !sameOrder(order, items)) onDropRef.current(order);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish(true);
    };
    const cancel = () => finish(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') finish(false);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key);
      cleanupRef.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key);
    cleanupRef.current = cleanup;
  };

  return {
    drag,
    register,
    onPointerDown,
    consumeClick: () => swallowClick.current,
  };
}
