/**
 * Contract picker dropdown (the "BTCUSDT 永续 ▾" (BTCUSDT Perp ▾) at the top
 * left of the market bar).
 *
 * Small screens have no left "合约市场" (Contract market) column, so this
 * dropdown is the **only** way to switch, hence entries include price and
 * change — otherwise users would have to switch first to see what they
 * switched to. Listed coins only keep growing, so it's a filterable dropdown
 * from the start, not a plain list.
 *
 * Below the search box are two tabs, "全部合约" (All contracts) first and
 * "自选" (Watchlist) second (2026-12-15, the user asked for that order:
 * the first tab is the one every open lands on). **Every open always lands
 * on 全部合约** (doesn't remember the last tab, nor lands on the watchlist
 * because one exists): the dropdown's main job is switching contracts, and
 * the watchlist is just one shortcut; an unpredictable landing spot
 * disorients more than one extra step does.
 * - **All contracts**: the list the server builds as "no query = top N by
 *   turnover / query = search the whole exchange".
 * - **Watchlist**: the user's own favorites (the star at the right of an
 *   entry). **Cross-exchange** — it stores the unified symbol, so switching
 *   exchanges doesn't affect the list (reasons in schemas' perpWatchlist).
 *   Entries not listed on the current exchange are **omitted entirely**: this
 *   tab is for "pick one to switch to", and a pile of untappable rows is just
 *   noise. The favorites themselves aren't lost (switch back to an exchange
 *   that has them and they're there; stars in the all-contracts list stay
 *   filled), so when none remain a dedicated empty-state message is needed —
 *   otherwise it misleads as "you haven't starred anything yet".
 *   Grouped (#2276, components/watchlist-groups.tsx): sections, menus and
 *   drag; with groups, the all-contracts star asks which group.
 *
 * The Markets page's own-venue windows use this same component, so both
 * pages show the same tabs, groups and behaviour.
 *
 * The search query applies to both tabs, but differently: all contracts are
 * searched server-side (whole exchange); the watchlist is filtered locally
 * (at most WATCHLIST_MAX entries, no reason for another request).
 */

import { displaySymbol, type ExchangeId } from '@hoko/schemas';
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@hoko/ui';
import {
  keepPreviousData,
  queryOptions,
  useQuery,
} from '@tanstack/react-query';
import { ChevronDown, Plus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { useDebounced } from '@/hooks/use-debounced';
import { useMediaQuery } from '@/hooks/use-media-query';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import { marketEnvOf } from '@/lib/market-live';
import {
  useCreateWatchGroup,
  useDeleteWatchGroup,
  useMovePerpWatch,
  usePerpWatchlist,
  useRenameWatchGroup,
  useReorderWatchGroups,
  useTogglePerpWatch,
} from '@/lib/user-preferences';
import { useSymbolSearchRequest } from '@/lib/vela/symbol-search-request';
import { EMPTY_WATCHLIST } from '@/lib/watchlist-groups';
import { ContractRowBody } from './perp-contract-row';
import {
  AddToGroupStar,
  useLastWatchGroup,
  type WatchEditing,
  WatchlistGroups,
} from './watchlist-groups';

/**
 * Data source for the contract picker: with no query, the exchange's top N
 * by turnover; with a query, a search across **all** of the exchange's
 * contracts (matching and ordering are server-side, see
 * api/lib/perp-contracts).
 *
 * Why not pull the full list once and search locally: Bitget has 700+ USDT
 * perps, ~100KB in total; pushing that every so often for one dropdown isn't
 * worth it. And pulling only the "top N" and searching locally covers only
 * the head, excluding exactly the one scenario that needs search: "finding
 * an obscure coin".
 *
 * **Deliberately no WS subscription**: subscribing to hundreds of channels
 * for a few reference prices in a dropdown costs far more than it gains. Once
 * selected, that one contract's live quote is handled by useMarketSnapshot.
 *
 * One round per 20s: the server caches the full list for 10s, so faster just
 * refetches the same copy.
 */
export function usePerpContracts(
  exchange: string | undefined,
  simulated: boolean | undefined,
  query: string,
) {
  return useQuery(perpContractsQuery(exchange, simulated, query));
}

/**
 * The options behind usePerpContracts, for callers that read several
 * exchanges at once (the Markets page's symbol search, `useQueries`): same
 * key, so they share the cache with the picker
 */
export function perpContractsQuery(
  exchange: string | undefined,
  simulated: boolean | undefined,
  query: string,
) {
  return queryOptions({
    queryKey: ['perp-contracts', exchange, marketEnvOf(simulated), query],
    queryFn: async ({ signal }) => {
      const res = await api.perps.contracts.$get(
        {
          query: {
            exchange: exchange as 'okx',
            q: query || undefined,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: exchange !== undefined && simulated !== undefined,
    staleTime: 10_000,
    refetchInterval: 20_000,
    retry: false,
    // Keep rendering the previous results while the query changes: otherwise
    // the list collapses to empty and regrows on every keystroke
    placeholderData: keepPreviousData,
  });
}

/**
 * Quotes for the watchlist entries on the **current exchange**. The server
 * returns them in the given order and simply omits those not listed here (see
 * pickPerpContracts in api/lib/perp-contracts); the caller derives the
 * missing ones by subtraction.
 *
 * The picker fetches it only while the dropdown is open (nothing else on
 * the page needs it then, so firing every 20s while closed is pure waste).
 * The status bar's watchlist strip (#1855) uses the same query — same key,
 * so the two share one cache entry and one request — with its own faster
 * `refetchInterval` (react-query polls at the shortest among observers).
 */
export function useWatchedContracts(
  exchange: string | undefined,
  simulated: boolean | undefined,
  symbols: string[],
  enabled: boolean,
  refetchInterval = 20_000,
) {
  return useQuery(
    watchedContractsQuery(
      exchange,
      simulated,
      symbols,
      enabled,
      refetchInterval,
    ),
  );
}

/** The options behind useWatchedContracts (see perpContractsQuery) */
export function watchedContractsQuery(
  exchange: string | undefined,
  simulated: boolean | undefined,
  symbols: readonly string[],
  enabled: boolean,
  refetchInterval = 20_000,
) {
  const key = symbols.join(',');
  return queryOptions({
    queryKey: ['perp-contracts-picked', exchange, marketEnvOf(simulated), key],
    queryFn: async ({ signal }) => {
      const res = await api.perps.contracts.$get(
        {
          query: {
            exchange: exchange as 'okx',
            symbols: key,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled:
      enabled &&
      key !== '' &&
      exchange !== undefined &&
      simulated !== undefined,
    staleTime: 10_000,
    refetchInterval,
    retry: false,
    placeholderData: keepPreviousData,
  });
}

/**
 * Local filter for the watchlist tab: same definition as the server search
 * (coin name or contract name, case-insensitive)
 */
function matchesQuery(row: { symbol: string; base: string }, q: string) {
  if (q === '') return true;
  return row.base.includes(q) || displaySymbol(row.symbol).includes(q);
}

export function PerpSymbolPicker({
  exchange,
  simulated,
  symbol,
  onSelect,
  searchShortcut = false,
}: {
  exchange: ExchangeId | undefined;
  simulated: boolean | undefined;
  /** Currently selected contract (unified symbol) */
  symbol: string;
  onSelect: (symbol: string) => void;
  /**
   * Opens on the chart's ⌘K / Ctrl+K (#1809, symbol-search-request.ts).
   * One picker on the page answers: the header's, not the phone sheet's
   */
  searchShortcut?: boolean;
}) {
  const [open, setOpen] = useState(false);
  /**
   * Search query (controlled): with no input, the contracts tab shows the
   * "top N by turnover" rather than everything
   */
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<'watch' | 'all'>('all');
  /**
   * Touch screen (phone, iPad): the search box must only get focus from a tap
   * on it, never on its own — focus there raises the on-screen keyboard over
   * half the list. Primary pointer, not any-pointer: a touch laptop drives
   * with its trackpad and keyboard and keeps desktop behaviour
   */
  const coarse = useMediaQuery('(pointer: coarse)');
  const debouncedQuery = useDebounced(query.trim(), 250);
  const upperQuery = debouncedQuery.toUpperCase();

  const watchlistQ = usePerpWatchlist();
  const watchlist = watchlistQ.data ?? EMPTY_WATCHLIST;
  const watched = watchlist.symbols;
  const watchedSet = useMemo(() => new Set(watched), [watched]);
  const toggleWatch = useTogglePerpWatch();
  const moveWatch = useMovePerpWatch();
  const createGroup = useCreateWatchGroup();
  const renameGroup = useRenameWatchGroup();
  const deleteGroup = useDeleteWatchGroup();
  const reorderGroups = useReorderWatchGroups();
  const [lastGroup, setLastGroup] = useLastWatchGroup();
  /** Inline group name field (#2276): a new group, or renaming one */
  const [editing, setEditing] = useState<WatchEditing>(null);
  /** A watchlist drag is on: rows under the pointer mustn't light up */
  const [dragging, setDragging] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  /**
   * The name field's focus, handed over by a ⋯ menu once it has unmounted
   * (focusing earlier loses it to the closing menu)
   */
  const focusName = useRef<(() => void) | null>(null);
  const handFocus = (e: Event) => {
    e.preventDefault();
    setTimeout(() => focusName.current?.(), 0);
  };

  const contractsQ = usePerpContracts(exchange, simulated, debouncedQuery);
  const watchedQ = useWatchedContracts(exchange, simulated, watched, open);

  /**
   * The **only** way to close the dropdown. The query must be cleared along
   * with it, and not only in the Popover's onOpenChange: that callback fires
   * only when Radix itself requests closing (outside click, Esc), while
   * selecting an entry goes through "set open to false directly", where the
   * callback never runs. Missing it doesn't just leave the old query on the
   * next open — the list request keeps carrying that query, and after
   * switching exchanges the "new exchange doesn't have this contract" fallback
   * gets an empty list and fails to recognize that it should switch away.
   */
  const close = () => {
    setOpen(false);
    setQuery('');
    setEditing(null);
  };

  /**
   * Every open returns to "全部合约" (All contracts): this dropdown's main job
   * is switching contracts; the watchlist is a shortcut, not the home tab.
   * Remembering the last tab, or picking by "is there a watchlist", makes the
   * same action land on a different list each time — users must first figure
   * out which tab opened, which costs far more than one extra tap.
   */
  const openPicker = () => {
    setTab('all');
    setOpen(true);
  };

  useSymbolSearchRequest(openPicker, searchShortcut);

  const toggle = (sym: string) =>
    toggleWatch.mutate({ symbol: sym, starred: !watchedSet.has(sym) });

  /**
   * Contracts tab: the server already built it as "no query = top N / query =
   * search the whole exchange"; the frontend only renders
   */
  const allRows = contractsQ.data ?? [];
  /**
   * Watchlist tab rows: only the entries **listed on this exchange** (the
   * server returns them in favorite order and omits unlisted ones, see
   * pickPerpContracts in api/lib/perp-contracts).
   */
  const watchedRows = (watchedQ.data ?? []).filter((r) =>
    matchesQuery(r, upperQuery),
  );
  /**
   * The watchlist entries on this exchange haven't arrived yet (the instant of
   * the first open): don't show "none at all" yet
   */
  const watchedPending = watched.length > 0 && watchedQ.isPending;
  /**
   * Has favorites, but none listed on this exchange. Must be worded apart from
   * "never starred anything": reusing the "点星收藏" (Tap the star to add)
   * hint would tell a user who just starred something that they never have.
   */
  const allUnlistedHere =
    watched.length > 0 &&
    !watchedPending &&
    !watchedQ.error &&
    (watchedQ.data ?? []).length === 0;

  const tabs: { key: 'watch' | 'all'; label: string }[] = [
    { key: 'all', label: t('perp-all-contracts') },
    { key: 'watch', label: t('perp-watchlist') },
  ];

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) openPicker();
        else close();
      }}
    >
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label={t('perp-pick-contract')}
          className='tap-h flex items-center gap-1 font-bold font-mono text-[13px] outline-none md:gap-1.5 md:text-[15px]'
        >
          {displaySymbol(symbol)}
          {/* On phones even "永续" (Perp) doesn't fit: with last price and
              change side by side, 30px more on this row pushes the exchange
              dropdown onto a second line. The whole page is perps anyway, so
              drop it to keep the dropdown on the same line */}
          <span className='hidden sm:inline'>{t('order-perp')}</span>
          <ChevronDown size={14} className='text-muted-foreground' />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align='start'
        // Wider on touch: the ⋯ and the star keep their size, so the extra
        // width all goes to the part of a row that selects the contract
        className='pointer-coarse:w-80 w-72 max-w-[calc(100vw-1rem)] p-0'
        // Touch screens: don't open with the search box focused. Radix
        // focuses the first focusable element, the search input, when most
        // opens are a tap on a contract already listed (top N / watchlist).
        // Focus the content itself instead (tabIndex -1, like the account
        // menu in App.tsx), so Esc keeps working with a hardware keyboard
        onOpenAutoFocus={(event) => {
          if (!coarse) return;
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus({
            preventScroll: true,
          });
        }}
        // Esc while naming a group cancels the name, not the dropdown
        onEscapeKeyDown={(event) => {
          if (editing === null) return;
          event.preventDefault();
          setEditing(null);
        }}
        // The group / row menus (#2276) close with focus nowhere (it's kept
        // off the ⋯ so the name field can take it) and the delete dialog
        // takes focus outside: neither is "the user left the dropdown".
        // Clicking outside still closes it (pointer, not focus)
        onFocusOutside={(event) => event.preventDefault()}
      >
        {/* shouldFilter={false}: matching and ordering happen server-side (we
            only receive the rows to display, there's no full list to filter).
            cmdk's built-in fuzzy matching would additionally filter out rows
            the server already judged as matches.

            Touch (#1890 follow-up, iPad 2026-12-02): scrolling the list
            focused the search box and raised the keyboard, though opening no
            longer did. cmdk 1.1's root has tabIndex -1, so a finger on a row
            moves focus to the root; the finger sliding fires pointermove,
            which selects the row under it; and on every selection change cmdk
            moves focus into the input when focus is on the root or the input
            (made for keyboard users). Safari only: Chromium makes the
            scrolling list itself focusable, so focus stops there and cmdk's
            check never matches — a Chrome touch emulation won't reproduce it
            without focusing the root by hand. So on touch: the root is not
            focusable (focus stays on the content, which cmdk doesn't check),
            and rows don't follow the finger (no hover on touch anyway; a tap
            still picks through onClick). Either alone fixes the scroll; the
            tabIndex also covers selection changes from elsewhere (a list
            refresh selecting the first row after the root got focus) */}
        <Command
          shouldFilter={false}
          // Also off during a watchlist drag (#2276): the pointer sweeps
          // across rows, and each would light up under the lifted one
          disablePointerSelection={coarse || dragging}
          tabIndex={coarse ? undefined : -1}
        >
          <CommandInput
            placeholder={t('perp-search-coin-e-g-btc-nvda')}
            value={query}
            onValueChange={setQuery}
          />
          {/* Tabs: pill-style segmented control, same as the sub-tabs in the
              panel */}
          <div className='flex items-center gap-1 border-border border-b px-2 py-1.5 text-[11px]'>
            {tabs.map((item) => (
              <button
                key={item.key}
                type='button'
                onClick={() => setTab(item.key)}
                className={cn(
                  'tap-h shrink-0 rounded-md px-2.5 py-1 transition-colors',
                  tab === item.key
                    ? 'bg-secondary font-semibold text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {item.label}
              </button>
            ))}
            {tab === 'watch' ? (
              <button
                type='button'
                onClick={() => setEditing({ kind: 'new' })}
                className='tap-h ml-auto flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground'
              >
                <Plus size={12} /> {t('perp-new-group')}
              </button>
            ) : null}
          </div>
          <CommandList
            ref={listRef}
            className={cn(
              // cmdk keeps the row it last selected lit; during a drag only
              // the lifted row stands out
              dragging &&
                '[&_[cmdk-item][data-selected=true]:not([data-watch-lifted])]:bg-transparent',
            )}
          >
            {tab === 'all' ? (
              <>
                {allRows.length === 0 ? (
                  <div className='py-5 text-center text-muted-foreground text-xs'>
                    {contractsQ.isPending
                      ? t('perp-loading-contracts')
                      : contractsQ.error
                        ? t('shell-unavailable-right-now')
                        : t('perp-no-matching-contract')}
                  </div>
                ) : null}
                {allRows.map((c) => (
                  <CommandItem
                    key={c.symbol}
                    value={c.symbol}
                    onSelect={() => {
                      onSelect(c.symbol);
                      close();
                    }}
                    className={cn(
                      // Touch-target floor, same as SelectItem's
                      'pointer-coarse:min-h-11 gap-3 font-mono',
                      c.symbol === symbol && 'font-semibold text-primary',
                    )}
                  >
                    <ContractRowBody
                      row={c}
                      starred={watchedSet.has(c.symbol)}
                      onToggle={() => toggle(c.symbol)}
                      starSlot={
                        !watchedSet.has(c.symbol) &&
                        watchlist.groups.length > 0 ? (
                          <AddToGroupStar
                            name={displaySymbol(c.symbol)}
                            groups={watchlist.groups}
                            lastGroup={lastGroup}
                            onMenuClosed={handFocus}
                            onPick={(groupId) => {
                              setLastGroup(groupId);
                              toggleWatch.mutate({
                                symbol: c.symbol,
                                starred: true,
                                groupId,
                              });
                            }}
                            onNewGroup={() => {
                              setTab('watch');
                              setEditing({ kind: 'new', symbol: c.symbol });
                            }}
                          />
                        ) : undefined
                      }
                    />
                  </CommandItem>
                ))}
              </>
            ) : (
              <>
                {watched.length === 0 &&
                watchlist.groups.length === 0 &&
                editing === null ? (
                  <div className='px-3 py-5 text-center text-muted-foreground text-xs'>
                    {t('perp-star-contract-keep-here')}
                  </div>
                ) : null}
                {watched.length > 0 ||
                watchlist.groups.length > 0 ||
                editing !== null ? (
                  <WatchlistGroups
                    watchlist={watchlist}
                    rows={watchedQ.data ?? []}
                    query={upperQuery}
                    current={symbol}
                    touch={coarse}
                    listRef={listRef}
                    editing={editing}
                    setEditing={setEditing}
                    focusName={focusName}
                    onMenuClosed={handFocus}
                    onSelect={(sym) => {
                      onSelect(sym);
                      close();
                    }}
                    onToggle={toggle}
                    onDraggingChange={setDragging}
                    onCreate={(name, sym) =>
                      createGroup.mutate({ name, symbol: sym })
                    }
                    onRename={(id, name) => renameGroup.mutate({ id, name })}
                    onDelete={(id) => deleteGroup.mutate(id)}
                    onReorderGroups={(ids) => reorderGroups.mutate(ids)}
                    onMove={(m) => moveWatch.mutate(m)}
                  />
                ) : null}
                {/* When nothing shows there are three distinct messages, don't
                    merge them: never starred (the block above), favorites not
                    listed on this exchange, and no query match. The second is
                    the easiest to mistake for the first — which would tell a
                    user who just starred something "you haven't starred
                    anything yet" */}
                {watched.length > 0 &&
                watchedRows.length === 0 &&
                !watchedPending ? (
                  <div className='px-3 py-5 text-center text-muted-foreground text-xs'>
                    {watchedQ.error ? (
                      t('shell-unavailable-right-now')
                    ) : allUnlistedHere ? (
                      t('perp-none-watchlist-contracts-listed-exchange')
                    ) : (
                      <>
                        {t('perp-no-match-watchlist')}{' '}
                        <button
                          type='button'
                          className='underline underline-offset-2'
                          onClick={() => setTab('all')}
                        >
                          {t('perp-search-all-contracts')}
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
