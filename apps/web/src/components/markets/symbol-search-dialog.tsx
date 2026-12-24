/**
 * The Markets page's symbol search (#2286, epic #2287): one TradingView-style
 * dialog that searches every category and venue, replacing the topbar's
 * exchange dropdown and contract picker. ⌘K opens it.
 *
 * Presentational: the caller hands in the rows, the venues, the quote and
 * the "other ways to trade" of a row, and which categories still need a key.
 * Where the rows come from (our api for OKX / Bitget, Vela's providers for
 * Binance / Hyperliquid, Alpaca / Massive for stocks and forex) is the
 * caller's business, so the same dialog serves every data source.
 *
 * Layout: tabs and the venue filter on top, the list on the left, the
 * highlighted row's detail on the right (desktop only — phones get the list
 * full width and the price on each row), key hints at the bottom.
 *
 * Keyboard: ↑ ↓ move (cmdk), Enter opens, Tab / ⇧Tab cycle the tabs (the
 * focus stays in the search box, so typing carries on), Esc closes (Radix).
 */
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { KeyRound, Star } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useMemo, useState } from 'react';
import { useMediaQuery } from '@/hooks/use-media-query';
import type { MessageKey } from '@/i18n';
import { t } from '@/i18n';
import { fmtCompactUsd } from '@/lib/perp-format';

export const SYMBOL_CATEGORIES = [
  'stock',
  'etf',
  'crypto',
  'futures',
  'forex',
  'index',
] as const;
export type SymbolCategory = (typeof SYMBOL_CATEGORIES)[number];
export type SymbolSearchTab = 'all' | SymbolCategory;
const TABS: readonly SymbolSearchTab[] = ['all', ...SYMBOL_CATEGORIES];

const TAB_LABEL = {
  all: 'markets-search-tab-all',
  stock: 'markets-search-tab-stock',
  etf: 'markets-search-tab-etf',
  crypto: 'markets-search-tab-crypto',
  futures: 'markets-search-tab-futures',
  forex: 'markets-search-tab-forex',
  index: 'markets-search-tab-index',
} as const satisfies Record<SymbolSearchTab, MessageKey>;

/** What kind of instrument a row is, beyond its category (shown on the row) */
export type SymbolKind =
  | 'perp'
  | 'spot'
  | 'stock'
  | 'etf'
  | 'future'
  | 'fx'
  | 'index';
const KIND_LABEL = {
  perp: 'markets-search-kind-perp',
  spot: 'markets-search-kind-spot',
  stock: 'markets-search-kind-stock',
  etf: 'markets-search-kind-etf',
  future: 'markets-search-kind-future',
  fx: 'markets-search-kind-fx',
  index: 'markets-search-kind-index',
} as const satisfies Record<SymbolKind, MessageKey>;

/** Trading-session state of the highlighted row (right column) */
export type SessionState =
  | 'pre'
  | 'regular'
  | 'post'
  | 'overnight'
  | 'extended'
  | 'closed'
  | 'always';
const SESSION_LABEL = {
  pre: 'markets-search-session-pre',
  regular: 'markets-search-session-regular',
  post: 'markets-search-session-post',
  overnight: 'markets-search-session-overnight',
  extended: 'markets-search-session-extended',
  closed: 'markets-search-session-closed',
  always: 'markets-search-session-always',
} as const satisfies Record<SessionState, MessageKey>;
/**
 * Same hues as the chart's price-axis session tags (rth-chrome.ts): pre
 * orange, post blue, overnight purple
 */
const SESSION_TONE: Record<SessionState, string> = {
  pre: 'bg-orange-500',
  regular: 'bg-up',
  post: 'bg-sky-500',
  overnight: 'bg-violet-500',
  extended: 'bg-sky-500',
  closed: 'bg-muted-foreground',
  always: 'bg-up',
};

export interface SymbolSearchRow {
  /** Unique across venues: `venue:ticker` */
  id: string;
  /** What the row shows in bold: `BTCUSDT`, `AAPL`, `EURUSD` */
  ticker: string;
  /** Readable name: `Bitcoin`, `Apple Inc.` */
  name?: string;
  venue: string;
  category: SymbolCategory;
  kind: SymbolKind;
  /** Logo URL; missing or failing to load → initials badge */
  icon?: string;
  /** In the user's watchlist: the star is filled */
  watched?: boolean;
  /**
   * Listed in the 「自选」 sections (no query) under this group name, `''` =
   * ungrouped. Separate from `watched`: one watched coin is several rows (a
   * row per venue), and the section lists only one of them
   */
  watchGroup?: string;
  /** Last price, already formatted (phones show it on the row) */
  price?: string;
  /** 24h / day change in percent */
  changePct?: number;
  /** 24h turnover on this venue, in dollars; missing = unknown, not zero */
  turnover24h?: number;
  /**
   * Listed but can't be opened, with the reason shown on the row (#2311:
   * an index the user's data plan refuses). Not selectable: picking it
   * would open a window that only says the same
   */
  unavailable?: string;
}

export interface SymbolSearchDetail {
  session?: SessionState;
  /**
   * `session` is the underlying's (a stock perp trades 24/7 on its venue,
   * its stock doesn't): the label says so
   */
  underlyingSession?: boolean;
  /**
   * The same underlying traded elsewhere: BTC → Binance spot / perp,
   * Hyperliquid; AAPL stock → OKX / Bitget AAPL perps, Hyperliquid
   * `xyz:AAPL`. Picking one switches straight to it
   */
  alternatives?: readonly SymbolSearchRow[];
}

export interface SymbolSearchVenue {
  id: string;
  label: string;
}

/** A category that can't list anything until the user adds a data key */
export interface LockedCategory {
  /** Which data provider: shown in the placeholder (`Alpaca`, `Massive`) */
  provider: string;
  /**
   * `no_key` (default): no key covers the category — add one. `plan`: keys
   * are there but their plans lack it (#2311) — another key won't be asked
   * for, the plan is
   */
  reason?: 'no_key' | 'plan';
}

const ALL_VENUES = '__all__';
/** Rows shown at most per section: a search narrows long lists */
const MAX_ROWS = 100;

/** Case-insensitive match on ticker or name; empty query matches everything */
export function rowMatches(row: SymbolSearchRow, query: string): boolean {
  const q = query.trim().toUpperCase();
  if (q === '') return true;
  return (
    row.ticker.toUpperCase().includes(q) ||
    (row.name ?? '').toUpperCase().includes(q)
  );
}

/**
 * Rank for a search: exact ticker first, then ticker prefix, then the rest
 * in the caller's order (which is turnover / popularity)
 */
function matchRank(row: SymbolSearchRow, q: string): number {
  const tk = row.ticker.toUpperCase();
  if (q === '') return 0;
  if (tk === q) return 0;
  if (tk.startsWith(q)) return 1;
  return 2;
}

/** Next / previous tab, wrapping */
export function cycleTab(tab: SymbolSearchTab, back: boolean): SymbolSearchTab {
  const i = TABS.indexOf(tab);
  const n = TABS.length;
  return TABS[(i + (back ? n - 1 : 1)) % n] ?? 'all';
}

export interface SymbolSearchProps {
  rows: readonly SymbolSearchRow[];
  venues: readonly SymbolSearchVenue[];
  /** Id of the row the window shows now (marked in the list) */
  current?: string;
  onSelect: (row: SymbolSearchRow) => void;
  detailOf?: (row: SymbolSearchRow) => SymbolSearchDetail | undefined;
  lockedCategories?: Partial<Record<SymbolCategory, LockedCategory>>;
  onOpenKeySettings?: () => void;
  onToggleWatch?: (row: SymbolSearchRow) => void;
  /** Rows the star can't apply to (no watchlist key) show none */
  canWatch?: (row: SymbolSearchRow) => boolean;
  venueLabelOf?: (venue: string) => string;
  /**
   * The search text as typed (`''` on close), for sources that search on
   * the server: their rows arrive later, filtered here again
   */
  onQueryChange?: (query: string) => void;
  /** Some source is still loading: an empty list says so, not "no match" */
  loading?: boolean;
  /** A line under the list (a venue's list failed to load) */
  notice?: string;
}

export function SymbolSearchDialog({
  open,
  onOpenChange,
  onClosed,
  ...panel
}: SymbolSearchProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Where focus goes once it closes, instead of back to the opener (the
   * 「行情」 page hands it to the chart, whose keymap owns ⌘K)
   */
  onClosed?: () => void;
}) {
  const coarse = useMediaQuery('(pointer: coarse)');
  const close = () => {
    onOpenChange(false);
    panel.onQueryChange?.('');
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else close();
      }}
    >
      <DialogContent
        showCloseButton={false}
        // Phones: the whole screen (TradingView's mobile search is a page,
        // and a centred card leaves no room for the keyboard). Desktop: a
        // wide card, list left and detail right
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0',
          'h-[100svh] max-h-none w-screen max-w-none rounded-none border-0',
          'md:h-[min(640px,85svh)] md:w-[min(880px,calc(100vw-2rem))] md:max-w-none md:rounded-lg md:border',
        )}
        // Touch: don't raise the keyboard on open; most opens on a phone tap
        // a watched row, and the keyboard would cover half the list
        onOpenAutoFocus={(e) => {
          if (coarse) e.preventDefault();
        }}
        onCloseAutoFocus={(e) => {
          if (!onClosed) return;
          e.preventDefault();
          onClosed();
        }}
      >
        <DialogTitle className='sr-only'>
          {t('markets-search-title')}
        </DialogTitle>
        <DialogDescription className='sr-only'>
          {t('markets-search-keys-hint')}
        </DialogDescription>
        {/* The panel mounts with the dialog's content, so every open starts
            on 「全部」 with an empty query (Radix unmounts it on close) */}
        <SymbolSearchPanel {...panel} onClose={close} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * The dialog's body, apart so it renders without a portal (component tests:
 * radix-ui's portal never mounts under happy-dom, see confirm-settings.test)
 */
export function SymbolSearchPanel({
  rows,
  venues,
  current,
  onSelect,
  detailOf,
  lockedCategories = {},
  onOpenKeySettings,
  onToggleWatch,
  canWatch,
  venueLabelOf,
  onQueryChange,
  loading = false,
  notice,
  onClose,
}: SymbolSearchProps & { onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<SymbolSearchTab>('all');
  const [venue, setVenue] = useState(ALL_VENUES);
  /** cmdk's highlighted row (its `value` = row id) */
  const [highlighted, setHighlighted] = useState('');
  const coarse = useMediaQuery('(pointer: coarse)');
  const wide = useMediaQuery('(min-width: 768px)');

  const labelOf = (v: string) =>
    venueLabelOf?.(v) ?? venues.find((x) => x.id === v)?.label ?? v;

  const filtered = useMemo(() => {
    const q = query.trim().toUpperCase();
    return rows
      .filter(
        (r) =>
          (tab === 'all' || r.category === tab) &&
          (venue === ALL_VENUES || r.venue === venue) &&
          rowMatches(r, q),
      )
      .map((r, i) => ({ r, i }))
      .sort((a, b) => matchRank(a.r, q) - matchRank(b.r, q) || a.i - b.i)
      .map(({ r }) => r);
  }, [rows, tab, venue, query]);

  /**
   * With no query: the watchlist first, one section per group (same order
   * as the user's groups, i.e. first appearance), then everything else
   */
  const sections = useMemo(() => {
    if (query.trim() !== '')
      return [
        {
          key: 'hits',
          heading: undefined as string | undefined,
          rows: filtered,
        },
      ];
    const groups = new Map<string, SymbolSearchRow[]>();
    const rest: SymbolSearchRow[] = [];
    for (const r of filtered) {
      if (r.watchGroup === undefined) {
        rest.push(r);
        continue;
      }
      const g = r.watchGroup;
      const list = groups.get(g) ?? [];
      list.push(r);
      groups.set(g, list);
    }
    return [
      ...[...groups].map(([g, list]) => ({
        key: `watch:${g}`,
        heading: g
          ? t('markets-search-watch-group', { group: g })
          : t('markets-search-watchlist'),
        rows: list,
      })),
      {
        key: 'rest',
        heading: groups.size > 0 ? t('markets-search-popular') : undefined,
        rows: rest,
      },
    ];
  }, [filtered, query]);

  const visible = sections.flatMap((s) => s.rows.slice(0, MAX_ROWS));
  const active =
    visible.find((r) => r.id === highlighted) ??
    visible.find((r) => r.id === current) ??
    visible[0];
  const locked = tab === 'all' ? undefined : lockedCategories[tab];
  /** Categories in 「全部」 that would list more with a key */
  const lockedInAll =
    tab === 'all'
      ? // "More with a key": a category the plan lacks isn't one a key adds
        SYMBOL_CATEGORIES.filter((c) => {
          const l = lockedCategories[c];
          return l !== undefined && l.reason !== 'plan';
        })
      : [];

  const close = onClose;
  const pick = (row: SymbolSearchRow) => {
    close();
    if (row.id !== current) onSelect(row);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || e.altKey || e.metaKey || e.ctrlKey) return;
    // Tab cycles the tabs instead of walking focus out of the search box:
    // the dialog is a keyboard tool, and focus leaving the input would stop
    // typing and ↑ ↓ until the user clicked back in
    e.preventDefault();
    setTab((tb) => cycleTab(tb, e.shiftKey));
    setHighlighted('');
  };

  return (
    <>
      <Command
        shouldFilter={false}
        loop
        value={active?.id ?? ''}
        onValueChange={setHighlighted}
        onKeyDown={onKeyDown}
        disablePointerSelection={coarse}
        className='min-h-0 flex-1 rounded-none'
      >
        <div className='flex items-center gap-2 pr-2 [&>[data-slot=command-input-wrapper]]:flex-1 [&>[data-slot=command-input-wrapper]]:border-b-0'>
          <CommandInput
            placeholder={t('markets-search-placeholder')}
            value={query}
            onValueChange={(v) => {
              setQuery(v);
              onQueryChange?.(v);
              setHighlighted('');
            }}
            className='h-11 text-sm'
          />
          <button
            type='button'
            onClick={close}
            className='shrink-0 rounded-md px-2 py-1 text-muted-foreground text-xs hover:bg-secondary hover:text-foreground md:hidden'
          >
            {t('markets-search-cancel')}
          </button>
        </div>
        <div className='flex items-center gap-2 border-border border-y px-2 py-1.5'>
          <div className='scrollbar-none flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-[11px]'>
            {TABS.map((item) => (
              <button
                key={item}
                type='button'
                // Tabs are mouse targets only: Tab cycles them from the
                // search box, so they stay out of the focus order
                tabIndex={-1}
                onClick={() => {
                  setTab(item);
                  setHighlighted('');
                }}
                className={cn(
                  'tap-h shrink-0 rounded-md px-2.5 py-1 transition-colors',
                  tab === item
                    ? 'bg-secondary font-semibold text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t(TAB_LABEL[item])}
              </button>
            ))}
          </div>
          <Select value={venue} onValueChange={setVenue}>
            <SelectTrigger
              aria-label={t('markets-search-venue')}
              tabIndex={-1}
              className='h-7 pointer-coarse:min-h-7 w-auto shrink-0 gap-1 px-2 py-0 text-xs md:min-w-32'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align='end'>
              <SelectItem value={ALL_VENUES} className='text-xs'>
                {t('markets-search-all-venues')}
              </SelectItem>
              {venues.map((v) => (
                <SelectItem key={v.id} value={v.id} className='text-xs'>
                  {v.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className='flex min-h-0 flex-1'>
          <CommandList
            className={cn(
              'max-h-none min-h-0 flex-1',
              wide && !locked && 'border-border border-r',
            )}
          >
            {locked ? (
              <KeyPlaceholder
                category={tab as SymbolCategory}
                provider={locked.provider}
                reason={locked.reason ?? 'no_key'}
                onOpenKeySettings={
                  onOpenKeySettings
                    ? () => {
                        close();
                        onOpenKeySettings();
                      }
                    : undefined
                }
              />
            ) : visible.length === 0 ? (
              <div className='px-3 py-8 text-center text-muted-foreground text-xs'>
                {loading ? t('shell-loading') : t('markets-search-no-match')}
              </div>
            ) : (
              sections.map((s) =>
                s.rows.length === 0 ? null : (
                  <CommandGroup key={s.key} heading={s.heading}>
                    {s.rows.slice(0, MAX_ROWS).map((r) => (
                      <CommandItem
                        key={r.id}
                        value={r.id}
                        disabled={r.unavailable !== undefined}
                        onSelect={() => pick(r)}
                        className={cn(
                          'gap-2.5 py-2',
                          r.id === current && 'text-primary',
                        )}
                      >
                        <SymbolRowBody
                          row={r}
                          venueLabel={labelOf(r.venue)}
                          showQuote={!wide}
                          onToggleWatch={
                            onToggleWatch && (canWatch?.(r) ?? true)
                              ? () => onToggleWatch(r)
                              : undefined
                          }
                          starSlot={onToggleWatch !== undefined}
                        />
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ),
              )
            )}
            {notice && !locked ? (
              <div className='px-3 py-2 text-center text-[11px] text-muted-foreground'>
                {notice}
              </div>
            ) : null}
            {lockedInAll.length > 0 && !locked ? (
              <LockedHint
                categories={lockedInAll}
                onTab={(c) => {
                  setTab(c);
                  setHighlighted('');
                }}
              />
            ) : null}
          </CommandList>
          {/* A locked category has nothing to detail: the placeholder takes
                the full width */}
          {wide && !locked ? (
            <aside className='scrollbar-styled w-72 shrink-0 overflow-y-auto'>
              {active ? (
                <DetailPane
                  row={active}
                  venueLabel={labelOf(active.venue)}
                  detail={detailOf?.(active)}
                  labelOf={labelOf}
                  current={current}
                  onPick={pick}
                />
              ) : null}
            </aside>
          ) : null}
        </div>
      </Command>
      {/* Key hints: keyboard users only, so not on touch */}
      {coarse ? null : (
        <div className='flex shrink-0 items-center gap-4 border-border border-t px-3 py-2 text-[11px] text-muted-foreground'>
          <KeyHint keys={['↑', '↓']} label={t('markets-search-key-move')} />
          <KeyHint keys={['↵']} label={t('markets-search-key-open')} />
          <KeyHint keys={['Tab']} label={t('markets-search-key-tab')} />
          <KeyHint keys={['Esc']} label={t('markets-search-key-close')} />
        </div>
      )}
    </>
  );
}

function KeyHint({ keys, label }: { keys: string[]; label: string }) {
  return (
    <span className='flex items-center gap-1'>
      {keys.map((k) => (
        <kbd
          key={k}
          className='rounded border border-border bg-secondary px-1 font-mono text-[10px] text-foreground'
        >
          {k}
        </kbd>
      ))}
      <span>{label}</span>
    </span>
  );
}

/** Two letters of the ticker on a colour picked from it: the missing-logo look */
export function initialsOf(ticker: string): string {
  const bare = ticker.includes(':') ? (ticker.split(':').pop() ?? '') : ticker;
  return (
    bare
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 2)
      .toUpperCase() || '?'
  );
}

const BADGE_TONES = [
  'bg-sky-500/20 text-sky-300',
  'bg-violet-500/20 text-violet-300',
  'bg-amber-500/20 text-amber-300',
  'bg-emerald-500/20 text-emerald-300',
  'bg-rose-500/20 text-rose-300',
  'bg-cyan-500/20 text-cyan-300',
];

function badgeTone(ticker: string): string {
  let h = 0;
  for (const ch of ticker) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return BADGE_TONES[h % BADGE_TONES.length] ?? BADGE_TONES[0] ?? '';
}

export function SymbolIcon({
  row,
  size = 24,
}: {
  row: Pick<SymbolSearchRow, 'ticker' | 'icon'>;
  size?: number;
}) {
  // Remembers which URL failed, not just "failed": the detail pane keeps one
  // instance while the selection moves, and a logo-less row passed on the
  // way (typing `ANT` selects `A…` rows first) must not blank the next one
  const [failedSrc, setFailedSrc] = useState<string>();
  const box = { width: size, height: size };
  if (row.icon && row.icon !== failedSrc) {
    return (
      <img
        src={row.icon}
        alt=''
        style={box}
        // The logo plate: see index.css
        className='hoko-logo-plate shrink-0 rounded-full'
        onError={() => setFailedSrc(row.icon)}
      />
    );
  }
  return (
    <span
      aria-hidden
      style={{ ...box, fontSize: Math.round(size * 0.38) }}
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full font-semibold',
        badgeTone(row.ticker),
      )}
    >
      {initialsOf(row.ticker)}
    </span>
  );
}

function SymbolRowBody({
  row,
  venueLabel,
  showQuote,
  onToggleWatch,
  starSlot,
}: {
  row: SymbolSearchRow;
  venueLabel: string;
  showQuote: boolean;
  onToggleWatch?: () => void;
  /** Other rows have a star: keep its place on a row without one */
  starSlot?: boolean;
}) {
  return (
    <>
      <SymbolIcon row={row} />
      <span className='flex min-w-0 flex-1 flex-col leading-tight md:w-32 md:flex-none'>
        <span className='truncate font-mono font-semibold text-[13px]'>
          {row.ticker}
        </span>
        {/* Phones have no detail column and no venue column: the venue
            rides under the ticker, or three BTCUSDT rows read the same */}
        {showQuote ? (
          <span className='truncate text-[10px] text-faint'>
            {[
              venueLabel,
              t(KIND_LABEL[row.kind]),
              row.turnover24h !== undefined && fmtCompactUsd(row.turnover24h),
              row.name,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        ) : null}
      </span>
      {showQuote ? null : (
        <span className='min-w-0 flex-1 truncate text-muted-foreground text-xs'>
          {row.name}
        </span>
      )}
      {showQuote || row.turnover24h === undefined ? null : (
        <span
          title={t('markets-search-turnover-24h')}
          className='shrink-0 text-right text-[11px] text-muted-foreground tabular-nums'
        >
          {fmtCompactUsd(row.turnover24h)}
        </span>
      )}
      {row.unavailable ? (
        <span className='shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground'>
          {row.unavailable}
        </span>
      ) : null}
      <span
        className={cn(
          'ml-auto flex shrink-0 flex-col items-end text-[11px] leading-tight',
          // One width for every venue, so the turnover column lines up
          !showQuote && 'min-w-16',
        )}
      >
        {showQuote && row.price ? (
          <>
            <span className='text-muted-foreground'>{row.price}</span>
            <ChangeText pct={row.changePct} />
          </>
        ) : (
          <>
            <span className='text-muted-foreground'>{venueLabel}</span>
            <span className='text-[10px] text-faint'>
              {t(KIND_LABEL[row.kind])}
            </span>
          </>
        )}
      </span>
      {onToggleWatch ? (
        <WatchStar
          ticker={row.ticker}
          starred={row.watched === true}
          onToggle={onToggleWatch}
        />
      ) : row.watched ? (
        <Star
          size={14}
          aria-label={t('markets-search-watched')}
          className='shrink-0 fill-current text-warning'
        />
      ) : starSlot ? (
        // As wide as the star, or this row's columns sit further right
        <span aria-hidden className='w-[26px] shrink-0' />
      ) : null}
    </>
  );
}

/**
 * The favorite star (same look and hit-area rules as the perps picker's
 * StarButton): stops both pointerdown and click, or starring would also
 * pick the row
 */
function WatchStar({
  ticker,
  starred,
  onToggle,
}: {
  ticker: string;
  starred: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type='button'
      tabIndex={-1}
      aria-pressed={starred}
      aria-label={
        starred
          ? t('perp-remove-v0-from-watchlist', { v0: ticker })
          : t('perp-add-v0-watchlist', { v0: ticker })
      }
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        onToggle();
      }}
      className={cn(
        '-my-2 flex shrink-0 items-center self-stretch px-1.5 transition-colors',
        starred ? 'text-warning' : 'text-faint hover:text-muted-foreground',
      )}
    >
      <Star size={14} className={starred ? 'fill-current' : undefined} />
    </button>
  );
}

function ChangeText({ pct }: { pct: number | undefined }) {
  if (pct === undefined || !Number.isFinite(pct)) return null;
  return (
    <span className={pct >= 0 ? 'text-up' : 'text-down'}>
      {pct >= 0 ? '+' : ''}
      {pct.toFixed(2)}%
    </span>
  );
}

function DetailPane({
  row,
  venueLabel,
  detail,
  labelOf,
  current,
  onPick,
}: {
  row: SymbolSearchRow;
  venueLabel: string;
  detail: SymbolSearchDetail | undefined;
  labelOf: (venue: string) => string;
  current?: string;
  onPick: (row: SymbolSearchRow) => void;
}) {
  const alts = detail?.alternatives ?? [];
  return (
    <div className='flex flex-col gap-4 p-4'>
      <div className='flex items-center gap-3'>
        <SymbolIcon row={row} size={36} />
        <div className='min-w-0'>
          <div className='truncate font-mono font-semibold text-sm'>
            {row.ticker}
          </div>
          <div className='truncate text-muted-foreground text-xs'>
            {row.name}
          </div>
        </div>
      </div>
      <div className='flex flex-col gap-1'>
        <div className='flex items-baseline gap-2'>
          <span className='font-mono font-semibold text-xl'>
            {row.price ?? '—'}
          </span>
          <ChangeText pct={row.changePct} />
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {venueLabel} · {t(KIND_LABEL[row.kind])}
        </div>
        {row.turnover24h !== undefined ? (
          <div className='text-[11px] text-muted-foreground'>
            {t('markets-search-turnover-24h')}{' '}
            <span className='text-foreground tabular-nums'>
              {fmtCompactUsd(row.turnover24h)}
            </span>
          </div>
        ) : null}
        {detail?.session ? (
          <div className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
            <span
              className={cn(
                'size-1.5 rounded-full',
                SESSION_TONE[detail.session],
              )}
            />
            {detail.underlyingSession
              ? t('markets-search-session-underlying', {
                  state: t(SESSION_LABEL[detail.session]),
                })
              : t(SESSION_LABEL[detail.session])}
          </div>
        ) : null}
      </div>
      {alts.length > 0 ? (
        <div className='flex flex-col gap-1'>
          <div className='text-[11px] text-muted-foreground'>
            {t('markets-search-other-ways')}
          </div>
          {alts.map((a) => (
            <button
              key={a.id}
              type='button'
              tabIndex={-1}
              onClick={() => onPick(a)}
              className={cn(
                '-mx-2 flex items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-secondary',
                a.id === current && 'text-primary',
              )}
            >
              <SymbolIcon row={a} size={18} />
              <span className='min-w-0 flex-1 truncate font-mono text-xs'>
                {a.ticker}
              </span>
              <span className='flex shrink-0 flex-col items-end text-[11px] text-muted-foreground leading-tight'>
                <span>
                  {labelOf(a.venue)} · {t(KIND_LABEL[a.kind])}
                </span>
                {a.turnover24h !== undefined ? (
                  <span
                    title={t('markets-search-turnover-24h')}
                    className='text-foreground tabular-nums'
                  >
                    {fmtCompactUsd(a.turnover24h)}
                  </span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function KeyPlaceholder({
  category,
  provider,
  reason,
  onOpenKeySettings,
}: {
  category: SymbolCategory;
  provider: string;
  reason: 'no_key' | 'plan';
  onOpenKeySettings?: () => void;
}) {
  const vars = { category: t(TAB_LABEL[category]), provider };
  return (
    <div className='flex flex-col items-center gap-3 px-6 py-10 text-center'>
      <KeyRound className='size-6 text-muted-foreground' />
      <div className='text-sm'>
        {reason === 'plan'
          ? t('markets-search-plan-lacks', vars)
          : t('markets-search-needs-key', vars)}
      </div>
      <div className='max-w-sm text-muted-foreground text-xs'>
        {reason === 'plan'
          ? t('markets-search-plan-lacks-why', vars)
          : t('markets-search-needs-key-why')}
      </div>
      {onOpenKeySettings ? (
        <button
          type='button'
          onClick={onOpenKeySettings}
          className='rounded-md border border-border px-3 py-1.5 text-xs hover:bg-secondary'
        >
          {reason === 'plan'
            ? t('markets-search-open-settings')
            : t('markets-search-go-settings')}
        </button>
      ) : null}
    </div>
  );
}

function LockedHint({
  categories,
  onTab,
}: {
  categories: readonly SymbolCategory[];
  onTab: (c: SymbolCategory) => void;
}): ReactNode {
  return (
    <div className='flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 px-3 py-3 text-[11px] text-muted-foreground'>
      <KeyRound className='size-3' />
      <span>{t('markets-search-more-with-key')}</span>
      {categories.map((c) => (
        <button
          key={c}
          type='button'
          tabIndex={-1}
          onClick={() => onTab(c)}
          className='underline underline-offset-2 hover:text-foreground'
        >
          {t(TAB_LABEL[c])}
        </button>
      ))}
    </div>
  );
}
