import { z } from 'zod';
import { apiKeyCheckResult } from './account';
import { timestampMs } from './common';
import { DISPLAY_PREFS_KEY, displayPrefsDoc } from './display-prefs';
import { exchangeId } from './exchange';
import { PERP_MAX_TTL_MINUTES, perpSymbol } from './perp';

export const user = z.object({
  id: z.uuid(),
  privyDid: z.string(),
  email: z.email().optional(),
});
export type User = z.infer<typeof user>;

/**
 * Whether one exchange may have API keys of several accounts bound (epic
 * #833, turned on by #832).
 * true: dedupe by the account uid the exchange returns (+ demo/live) — the
 * same account is overwritten with the new key, a different account adds a
 * new connection, no cutover; count limits below.
 * false: only one binding per exchange, and a rebind always overwrites the
 * existing key (switching accounts goes through cutover).
 * api's binding landing / in-lock recheck and web's binding and management
 * pages all read this switch.
 *
 * Prerequisites for turning it on (#832): AAD v4 (#828, existing production
 * data upgraded), trading chains keyed by accountId (#829), the frontend
 * account selector (#830), unique index per account (#831's migration
 * 0057), position-watch private WS per account (#837).
 */
export const MULTI_ACCOUNTS_PER_EXCHANGE = true;

/**
 * **Default** binding count limits (#831; capacity reasoning in the capacity
 * comment of Discussion #827): each account takes one position-watch
 * private WS, one scheduled sync and a rate-limit allowance in engine, all
 * through fixed egress IPs, and exchanges cap connection rates per IP
 * (Bitget: 300 per IP per 5 minutes). Only non-unbound rows are counted.
 *
 * The effective values are set by api's env vars `MAX_ACCOUNTS_PER_EXCHANGE`
 * / `MAX_ACCOUNTS_PER_USER` (defaulting to these two), and sent to the
 * frontend via `GET /exchange-accounts/capabilities`' `limits` — the frontend
 * greys out "再绑一个" (Bind another) by it, and the server returns 409
 * `account_limit` when exceeded. Both sides read the same number, so changing
 * the limit doesn't require rebuilding the frontend.
 */
export const DEFAULT_MAX_ACCOUNTS_PER_EXCHANGE = 5;
export const DEFAULT_MAX_ACCOUNTS_PER_USER = 10;

/** Count limits in effect (sent via capabilities) */
export const accountLimits = z.object({
  perExchange: z.number().int().positive(),
  perUser: z.number().int().positive(),
});
export type AccountLimits = z.infer<typeof accountLimits>;

/** Explanation when exceeded: which tier was hit */
export const accountLimitInfo = z.object({
  scope: z.enum(['exchange', 'user']),
  max: z.number().int(),
});
export type AccountLimitInfo = z.infer<typeof accountLimitInfo>;

/**
 * Rename an account (PATCH /exchange-accounts/{id}); empty string = clear the
 * name, falling back to displaying the masked key
 */
export const updateExchangeAccountRequest = z.strictObject({
  label: z.string().trim().max(64),
});
export type UpdateExchangeAccountRequest = z.infer<
  typeof updateExchangeAccountRequest
>;

/**
 * Bind exchange API key request (plaintext lives only briefly in api/engine
 * memory and is persisted after KMS envelope encryption)
 */
export const bindExchangeAccountRequest = z.object({
  exchange: exchangeId,
  label: z.string().max(64).optional(),
  // Length caps on secret fields (audit L-2): every exchange's real
  // Key/Secret/Passphrase is far shorter than 256; without caps a multi-MB
  // string would pass validation → full AES encryption (CPU) → persisted
  // (storage bloat)
  apiKey: z.string().max(256),
  apiSecret: z.string().max(256),
  passphrase: z.string().max(256).optional(), // okx / bitget
  walletAddress: z.string().max(128).optional(), // hyperliquid
  simulated: z.boolean().optional(), // demo trading key (OKX Demo Trading etc.)
  // User confirmation for a demo → live rebind: the server clears this
  // exchange's local order history on it; without confirmation the server
  // rejects (clear_confirm_required), and the frontend retries after a
  // confirm dialog. The opposite direction (live → demo) is always rejected
  // with or without confirmation (live_to_sim_forbidden); unbind first
  confirmClear: z.boolean().optional(),
});
export type BindExchangeAccountRequest = z.infer<
  typeof bindExchangeAccountRequest
>;

export const exchangeAccountStatus = z.enum(['active', 'invalid', 'unbound']);

export const exchangeAccount = z.object({
  id: z.uuid(),
  exchange: exchangeId,
  label: z.string().optional(),
  status: exchangeAccountStatus,
  // Demo trading account (the UI must mark it clearly so it isn't confused
  // with real assets)
  simulated: z.boolean(),
  // Mask for display (first 5 chars + 5 asterisks, fixed length 10); absent
  // on bindings from before this column
  apiKeyMasked: z.string().optional(),
  check: apiKeyCheckResult.optional(), // latest permission check result
  /**
   * Auth fault period (#416): while the key is invalid / the egress IP isn't
   * whitelisted, automatic sync pauses with backoff. Omitted = healthy.
   * `since` is when this period began (ms)
   */
  authFault: z
    .object({
      code: z.enum(['invalid_key', 'ip_rejected']),
      since: timestampMs,
    })
    .optional(),
});
export type ExchangeAccount = z.infer<typeof exchangeAccount>;

// —— UI language ——

/**
 * UI language. An **account-level** setting (`users.lang`), not one per
 * device: a user who changes the language on the settings page should get
 * the same one logging in on another device; and pushes/Telegram are sent by
 * the server, which only knows which language to write a notification in if
 * the account carries this value (see @hoko/notifications' i18n).
 *
 * Same values as LANGS in the frontend's `apps/web/src/i18n/lang.ts`; that
 * file doesn't import this module because it must be available at the very
 * earliest stage of module loading; when either adds a language the other
 * must follow.
 */
export const USER_LANGS = ['zh', 'en'] as const;
export const userLang = z.enum(USER_LANGS);
export type UserLang = z.infer<typeof userLang>;

/**
 * GET /preferences. `lang` null = **never set**, which is different from
 * "set to some value": for the former the frontend backfills the choice made
 * on the login page (see web's use-sync-language), for the latter the
 * account's value always wins.
 */
export const userPreferences = z.object({
  lang: userLang.nullable(),
});
export type UserPreferences = z.infer<typeof userPreferences>;

/** PUT /preferences/language */
export const setUserLanguageRequest = z.object({ lang: userLang });
export type SetUserLanguageRequest = z.infer<typeof setUserLanguageRequest>;

// —— Watchlist contracts ——

/**
 * Watchlist cap. Enough and bounded: beyond this number, the dropdown's
 * "自选" (Watchlist) tab loses its meaning of "the few I watch often", and
 * no cap means giving every account a channel that can write unlimited rows.
 */
export const WATCHLIST_MAX = 100;

// —— Watchlist groups (#2276) ——

/** Same reasoning as WATCHLIST_MAX: sections of a ≤100 list, not a store */
export const WATCHLIST_GROUPS_MAX = 20;
export const WATCHLIST_GROUP_NAME_MAX = 20;

/**
 * Names a group can't take, as compared (watchlistGroupNameKey): 「未分组」
 * (Ungrouped) is the items with no group, shown under that name in both UI
 * languages. Both are reserved whatever the user's language — someone who
 * switches language would otherwise meet a group that looks like it
 */
export const WATCHLIST_GROUP_RESERVED_KEYS: readonly string[] = [
  '未分组',
  'ungrouped',
];

/**
 * A group name as compared for uniqueness: trimmed and lower-cased, so
 * "Meme", " MEME " and "meme" are one name. The api stores it (name_key,
 * unique per user) and the web warns with the same function before saving
 */
export function watchlistGroupNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export type WatchlistGroupNameProblem =
  | 'empty'
  | 'too_long'
  | 'reserved'
  | 'taken';

/**
 * Why `name` can't be used for a group, or null. `selfId` = the group being
 * renamed (keeping its own name is fine)
 */
export function watchlistGroupNameProblem(
  name: string,
  groups: readonly { id: string; name: string }[],
  selfId?: string,
): WatchlistGroupNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === '') return 'empty';
  if ([...trimmed].length > WATCHLIST_GROUP_NAME_MAX) return 'too_long';
  const key = watchlistGroupNameKey(trimmed);
  if (WATCHLIST_GROUP_RESERVED_KEYS.includes(key)) return 'reserved';
  if (
    groups.some((g) => g.id !== selfId && watchlistGroupNameKey(g.name) === key)
  )
    return 'taken';
  return null;
}

/**
 * A group name in a request: trimmed, 1..WATCHLIST_GROUP_NAME_MAX
 * characters. Reserved / taken are checked by the api against the stored
 * groups (422 / 409), not here, so the client gets a code it can word
 */
const watchlistGroupName = z
  .string()
  .transform((s) => s.trim())
  .pipe(z.string().min(1).max(WATCHLIST_GROUP_NAME_MAX));

/**
 * Watchlist contracts (GET /preferences/watchlist).
 *
 * **Cross-exchange, not stored per exchange**: internal symbols are already
 * unified (`BTC-USDT-PERP`) and the exchange is a separate axis; "watchlist"
 * answers "which coins do I follow", not "which coins do I follow on OKX" —
 * re-starring after every exchange switch is pure friction. The cost is that
 * a coin may not be listed on the current exchange; the frontend **doesn't
 * show** such rows (that section is for "pick one to switch to", and rows
 * that can't be clicked are just noise); the star itself is unaffected and
 * is still there after switching back to an exchange that has it. The
 * frontend must therefore distinguish two empty states, "never starred" and
 * "starred ones aren't listed on this exchange"; applying the former's
 * guidance copy to the latter would mislead users.
 *
 * Order is fixed by the server: two frontend places (the dropdown list and
 * the unlisted section) each sorting on their own would disagree sooner or
 * later. Rows starred before new stars were appended (no sort key) come
 * first, newest starred on top, so an existing list reads exactly as before;
 * then the ones with a sort key: placed by hand (#1854,
 * PUT /preferences/watchlist/order) or starred since — **a new star goes to
 * the end** (2026-12-03, reasons in apps/api lib/watchlist.ts
 * setWatchlistItem), not to the front.
 */
export const perpWatchlist = z.object({
  /**
   * Display order (#2276): group by group in the groups' order, by sort key
   * inside a group, 「未分组」 (Ungrouped, `groupId` null) last. Kept as a
   * plain list so clients that predate groups read the same order
   */
  symbols: z.array(perpSymbol).max(WATCHLIST_MAX),
  /** Same entries and order as `symbols`, with each one's group */
  items: z
    .array(z.object({ symbol: perpSymbol, groupId: z.uuid().nullable() }))
    .max(WATCHLIST_MAX),
  /** Groups in their hand-set order; 「未分组」 is not one (see the db schema) */
  groups: z
    .array(z.object({ id: z.uuid(), name: z.string() }))
    .max(WATCHLIST_GROUPS_MAX),
});
export type PerpWatchlist = z.infer<typeof perpWatchlist>;
export type WatchlistGroup = PerpWatchlist['groups'][number];

/**
 * PUT /preferences/watchlist — a single-item toggle rather than whole-list
 * overwrite.
 *
 * A whole-list PUT loses writes when the page is open on several devices at
 * once: the item just added on the phone gets wiped by an old list from the
 * computer. A single-item toggle has no such window, and is naturally
 * idempotent (clicking the same direction repeatedly gives the same result).
 */
export const setWatchlistItemRequest = z.object({
  symbol: perpSymbol,
  starred: z.boolean(),
  /**
   * Star into this group (#2276, the 合约 tab's "加入自选到…"). Absent /
   * null = 「未分组」. Ignored when unstarring, and when the symbol is
   * already starred (starring stays idempotent; moving is /watchlist/move)
   */
  groupId: z.uuid().nullable().optional(),
});
export type SetWatchlistItemRequest = z.infer<typeof setWatchlistItemRequest>;

/**
 * PUT /preferences/watchlist/order (#1854) — the **complete** list in the new
 * order, not a "move X before Y" delta.
 *
 * The whole list is what a drag ends with, and it lets the server check the
 * set against what is stored: if another device starred / unstarred in
 * between, the sets differ and the server answers 409 with the current list
 * instead of silently dropping or resurrecting a star (the lost-write problem
 * that made the star toggle single-item, see setWatchlistItemRequest). A
 * delta would apply cleanly on top of a list the user never saw.
 *
 * Duplicates are rejected here: with them, "same set" can't be decided by
 * size + membership, and two positions for one row mean nothing.
 */
export const reorderWatchlistRequest = z.object({
  symbols: z
    .array(perpSymbol)
    .max(WATCHLIST_MAX)
    .refine((xs) => new Set(xs).size === xs.length, {
      message: 'duplicate symbols',
    }),
});
export type ReorderWatchlistRequest = z.infer<typeof reorderWatchlistRequest>;

/**
 * 409 of PUT /preferences/watchlist/order: the submitted set no longer
 * matches the stored one. Carries the current list so the client replaces
 * its cache without another GET.
 */
export const watchlistChangedResponse = perpWatchlist.extend({
  error: z.literal('watchlist_changed'),
});

/** POST /preferences/watchlist/groups (#2276) */
export const createWatchlistGroupRequest = z.object({
  name: watchlistGroupName,
  /**
   * Put this symbol in the new group, starring it if it isn't yet (「新建分组…」
   * in a row's / the star's menu): one request, so the group never exists
   * empty on another device in between
   */
  symbol: perpSymbol.optional(),
});
export type CreateWatchlistGroupRequest = z.infer<
  typeof createWatchlistGroupRequest
>;

/** PATCH /preferences/watchlist/groups/{id} */
export const renameWatchlistGroupRequest = z.object({
  name: watchlistGroupName,
});

/**
 * PUT /preferences/watchlist/groups/order — the **complete** group list in
 * the new order, same reasoning as reorderWatchlistRequest (a set mismatch
 * means another device added / removed a group: 409 with the current list)
 */
export const reorderWatchlistGroupsRequest = z.object({
  ids: z
    .array(z.uuid())
    .max(WATCHLIST_GROUPS_MAX)
    .refine((xs) => new Set(xs).size === xs.length, {
      message: 'duplicate ids',
    }),
});

/**
 * PUT /preferences/watchlist/move — one starred symbol into a group (null =
 * 「未分组」), before `before` (null = at the group's end). A single-item
 * operation like the star toggle, so two devices moving different symbols
 * both land. `before` no longer in that group: placed at the end rather than
 * refused — the user's intent (this group) still holds
 */
export const moveWatchlistItemRequest = z.object({
  symbol: perpSymbol,
  groupId: z.uuid().nullable(),
  before: perpSymbol.nullable(),
});
export type MoveWatchlistItemRequest = z.infer<typeof moveWatchlistItemRequest>;
export type WatchlistChangedResponse = z.infer<typeof watchlistChangedResponse>;

// —— Basic chart drawings / indicators (#1006) ——

/**
 * Key whitelist: the same set as web's localStorage keys (minus the
 * `hoko-vela-` prefix), with the version in the key.
 * - `drawings:v2:{live|demo}:{symbol}`: drawings stored per environment +
 *   contract, not per exchange (#1025; reasoning in drawingsKey in web's
 *   lib/vela/chart-persistence.ts); when cleared, an empty document is kept
 *   rather than deleting the row;
 * - `drawings:v1:{exchange}:{live|demo}:{symbol}`: the per-exchange copy
 *   from before #1025. The new version only reads it (merging all
 *   exchanges' v1 when v2 has no value) but still accepts writes: old
 *   frontends not yet refreshed (PWA caching old bundles) still write it, and
 *   rejecting would lose drawings; it's also kept for rollback;
 * - `indicators:v1`: one global copy of indicators;
 * - `option-indicators:v1`: the pro options K-line chart's indicators
 *   (2026-12-19), one global copy for every option contract; its own key, not
 *   the perps chart's `indicators:v1` (an option's premium chart is read with
 *   other studies, and sharing would push one chart's edits onto the other).
 *   Same value shape as `indicators:v1`; option drawings aren't kept
 *   (short-lived contracts);
 * - `layers:v1`: toggles for what's overlaid on the basic chart (orders /
 *   positions / breakeven / TP/SL / fills / high-low, #1009), one global
 *   copy, value is web's PerpChartLayers;
 * - `prefs:v1`: basic chart preferences — default interval, chart type,
 *   pinned intervals (#1027), one global copy, value is web's PerpChartPrefs
 *   (lib/vela/chart-prefs-sync.ts);
 * - `quicktrade:v1`: whether the chart quick-trade overlay is open and where
 *   it was dragged (#1040), one global copy, value is web's QuickTradePrefs
 *   (lib/vela/quick-trade-prefs.ts);
 * - `tv-drawings:v1:{live|demo}:{symbol}` / `tv-studies:v1` (2026-10-21):
 *   the TradingView chart's drawings (its line-tools state, per environment
 *   + contract like v2) and indicators (its study template, one global copy).
 *   A separate set from the basic chart's: the two libraries' documents
 *   don't convert into each other;
 * - `confirm:v1`: trade confirmation toggles (#1039), one global copy, value
 *   is confirmPrefsDoc below (shape validated by the server). Not a chart
 *   thing, but it needs exactly what this table already has — "one key per
 *   account, whole-value overwrite, local cache split per account, pending
 *   local wins" — and a separate table / column would just rewrite it;
 * - `trade:v1`: order preferences from the order panel's trade settings —
 *   the slippage a stop limit concedes past its trigger (#1166), the fill
 *   sound, the chart draft order stop-loss & sizing preset (#1818) — one
 *   global copy, value is tradePrefsDoc below (shape validated by the
 *   server, same reason as `confirm:v1`);
 * - `colors:v1`: candle up / down colors on the charts (settings page), one
 *   global copy, value is chartColorsDoc below (shape validated by the
 *   server: it ends up in TradingView overrides and canvas fill styles);
 * - `layout:v1`: the perp basic chart's split layout (#1691) — grid, slot
 *   order, splitter weights, active cell and the cells past cell 1, one
 *   global copy, value is chartLayoutDoc below (shape validated by the
 *   server: it is restored straight into the chart's construction);
 * - `sessions:v1`: the RTH / ETH of the split layout's cells past cell 1
 *   (#1919), one global copy, value is chartCellSessionsDoc below (shape
 *   validated by the server; its own key so `layout:v1`'s strict cells stay
 *   readable by bundles from before #1919, see there);
 * - `display:v1`: display time zone (#1872, settings page / status bar
 *   clock), one global copy, value is displayPrefsDoc (display-prefs.ts;
 *   shape validated by the server: an unknown zone name would make every
 *   Intl formatter throw).
 * - `markets:v1`: the multi-chart 「行情」 (Markets) page's whole workspace
 *   (layout, each window's market, drawings, indicators), one global copy,
 *   value is Vela's state document as is (Vela validates it on restore;
 *   only JSON and size are checked here, like drawings). Since #2488 it is
 *   the default one of several named layouts: it keeps this key, so nothing
 *   migrates and older bundles still read and write it;
 * - `markets:v1:{id}`: each further layout of that page, same value;
 * - `markets-layouts:v1`: that page's layout list — names and order — one
 *   global copy, value is marketsLayoutsDoc below (shape validated by the
 *   server: every window builds its layout menu from it).
 * Only these shapes are accepted: keys are user-controlled, and not
 * constraining the shape would give every account a storage bucket with
 * arbitrary keys.
 */
const PERP_RE = '[A-Z0-9]+-[A-Z]+-PERP';
/** A Markets layout's id (`markets:v1:{id}`): random, made by the client */
const MARKETS_LAYOUT_ID_RE = '[a-z0-9]{8}';
const CHART_STATE_KEY_RE = new RegExp(
  `^(?:indicators:v1|option-indicators:v1|layers:v1|markets:v1(?::${MARKETS_LAYOUT_ID_RE})?|markets-layouts:v1|prefs:v1|confirm:v1|trade:v1|colors:v1|display:v1|layout:v1|sessions:v1|quicktrade:v1|tv-studies:v1|drawings:v1:(?:${exchangeId.options.join('|')}):(?:live|demo):${PERP_RE}|drawings:v2:(?:live|demo):${PERP_RE}|tv-drawings:v1:(?:live|demo):${PERP_RE})$`,
);
export const chartStateKey = z
  .string()
  .max(128)
  .regex(CHART_STATE_KEY_RE, 'unknown chart state key');
export type ChartStateKey = z.infer<typeof chartStateKey>;

/**
 * Max keys stored per account (≈ contracts drawn on × (1 + exchanges with v1
 * drawings) + 2). Just a guard against unlimited row writes, like the
 * watchlist cap
 */
export const CHART_STATES_MAX = 500;
/**
 * Cap per value (UTF-8 bytes, as JSON-serialized). Even a few hundred
 * drawings are only tens of KB
 */
export const CHART_STATE_MAX_BYTES = 256 * 1024;
/**
 * Max keys per GET: building the chart fetches "indicators + current
 * contract's drawings", plus each exchange's v1 when v2 isn't local yet
 * (one per exchange, for migration, #1025)
 */
export const CHART_STATES_GET_MAX = 20;

/**
 * The 「行情」 (Markets) page's workspace (see the key list above): the
 * default layout
 */
export const MARKETS_STATE_KEY = 'markets:v1';
/** The chart-states key that stores the Markets page's layout list (#2488) */
export const MARKETS_LAYOUTS_KEY = 'markets-layouts:v1';

/**
 * Layouts an account can keep, the default one included. Kept, not open:
 * a stored layout costs one row, live connections are counted per open
 * window (WS_MAX_CONNECTIONS_PER_USER)
 */
export const MARKETS_LAYOUTS_MAX = 20;
export const MARKETS_LAYOUT_NAME_MAX = 20;

export const marketsLayoutId = z
  .string()
  .regex(new RegExp(`^${MARKETS_LAYOUT_ID_RE}$`), 'invalid layout id');

/** The key a layout's workspace is stored under; null = the default one */
export function marketsStateKey(id: string | null): string {
  return id === null ? MARKETS_STATE_KEY : `${MARKETS_STATE_KEY}:${id}`;
}

/**
 * What the default layout is called while it has no name of its own, in both
 * UI languages, as compared: no other layout can take either, whatever the
 * user's language (same reason as WATCHLIST_GROUP_RESERVED_KEYS)
 */
export const MARKETS_LAYOUT_RESERVED_KEYS: readonly string[] = [
  '默认布局',
  'default layout',
];

/** A layout name as compared: trimmed, case ignored */
export function marketsLayoutNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export type MarketsLayoutNameProblem =
  | 'empty'
  | 'too_long'
  | 'reserved'
  | 'taken';

/**
 * Why `name` can't be used for a layout, or null. `selfId` = the layout being
 * renamed (keeping its own name is fine), null = the default one, undefined =
 * a new one. The web warns with it before saving, marketsLayoutsDoc enforces
 * it on the server
 */
export function marketsLayoutNameProblem(
  name: string,
  layouts: Pick<MarketsLayoutsDoc, 'defaultName' | 'items'>,
  selfId?: string | null,
): MarketsLayoutNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === '') return 'empty';
  if ([...trimmed].length > MARKETS_LAYOUT_NAME_MAX) return 'too_long';
  const key = marketsLayoutNameKey(trimmed);
  if (selfId !== null && MARKETS_LAYOUT_RESERVED_KEYS.includes(key))
    return 'reserved';
  const { defaultName, items } = layouts;
  if (
    items.some((l) => l.id !== selfId && marketsLayoutNameKey(l.name) === key)
  )
    return 'taken';
  if (
    selfId !== null &&
    defaultName !== undefined &&
    marketsLayoutNameKey(defaultName) === key
  )
    return 'taken';
  return null;
}

/**
 * The Markets page's layouts besides the default one, in menu order.
 * `defaultName` is absent until the user renames the default layout
 */
export const marketsLayoutsDoc = z
  .strictObject({
    version: z.literal(1),
    defaultName: z.string().optional(),
    items: z
      .array(z.strictObject({ id: marketsLayoutId, name: z.string() }))
      .max(MARKETS_LAYOUTS_MAX - 1),
  })
  .superRefine((doc, ctx) => {
    if (new Set(doc.items.map((l) => l.id)).size !== doc.items.length) {
      ctx.addIssue({ code: 'custom', message: 'duplicate layout id' });
    }
    const check = (name: string, selfId: string | null) => {
      const problem = marketsLayoutNameProblem(name, doc, selfId);
      if (problem) {
        ctx.addIssue({ code: 'custom', message: `layout name ${problem}` });
      }
    };
    if (doc.defaultName !== undefined) check(doc.defaultName, null);
    for (const l of doc.items) check(l.name, l.id);
  });
export interface MarketsLayoutsDoc {
  version: 1;
  defaultName?: string | undefined;
  items: { id: string; name: string }[];
}

/**
 * Values are Vela's documents as is (drawings `drawings.toJSON()` /
 * indicator ledger natives); the shape belongs to Vela, and the server
 * doesn't parse it, only checking "serializable as JSON" and size. Each
 * drawing's fields are validated by Vela's `fromJSON`
 */
export const chartStateValue = z.unknown().refine((v) => {
  if (v === undefined) return false;
  try {
    const json = JSON.stringify(v);
    return (
      json !== undefined &&
      new TextEncoder().encode(json).length <= CHART_STATE_MAX_BYTES
    );
  } catch {
    return false;
  }
}, `must be JSON within ${CHART_STATE_MAX_BYTES} bytes`);

// —— Trade confirmation toggles (#1039) ——

/** The chart-states key that stores confirmation toggles */
export const CONFIRM_PREFS_KEY = 'confirm:v1';

/**
 * Shape of action ids. Which actions exist belongs to web
 * (lib/confirm-prefs.ts): the server only checks the shape, so adding an
 * action doesn't require shipping api first
 */
const confirmActionId = z.string().regex(/^[a-z][a-z-]{0,39}$/);

/**
 * Confirmation toggles (the value of `confirm:v1`). Only stores **what the
 * user changed**:
 * - `confirm`: action → whether to confirm. Missing entries follow web's
 *   defaults; if the defaults change later, users who never touched them
 *   follow along;
 * - `acked`: actions whose "关掉后点击即执行" (Once off, clicking executes
 *   immediately) risk notice was already seen; each is shown only once.
 * The three that can't be turned off (cancel all / cancel SL / reverse) are
 * ignored even if stored; the check is in web.
 */
export const confirmPrefsDoc = z.object({
  confirm: z
    .record(confirmActionId, z.boolean())
    .refine((r) => Object.keys(r).length <= 32, 'too many actions'),
  acked: z.array(confirmActionId).max(32),
});
export type ConfirmPrefsDoc = z.infer<typeof confirmPrefsDoc>;

// —— Order preferences (#1166) ——

/** The chart-states key that stores order preferences */
export const TRADE_PREFS_KEY = 'trade:v1';

/**
 * Slippage, in percent of the trigger price: how far past its trigger a
 * stop limit's limit price sits (#1166). 0.1% when never set; 5% at most
 * (user decision 2026-10-27, lowered from 6% after the probe below) —
 * beyond that the "limit" protects next to nothing. The cap is not the
 * exchanges' order price band and can't stand in for it: those are per
 * contract and far apart (2026-10-27: OKX BTC `price-limit` ≈ ±0.5% around
 * the last price; Bitget `buyLimitPriceRatio` 0.01–0.3 across its 862 USDT
 * contracts — 5% for BTC, 2% for 359 of them, mostly the stock perps), so a
 * slippage inside this range can still put the limit outside the band, and
 * even 5% on a 5% contract can land one tick past it once the limit is
 * rounded outward. Measured on demo
 * (#1166, 2026-10-27): OKX accepts the plan order and, on trigger, quietly
 * pulls the limit in to the band edge (it still fills); Bitget refuses it
 * at placement once the limit is more than the ratio past the **trigger**,
 * with the catch-all 40725 — which the api can only report as "result
 * unknown". Capping per Bitget contract is a follow-up.
 * Two decimals (0.01% = 1 bp): finer is below one tick on most contracts,
 * and the limit is rounded out to a whole tick anyway
 */
export const SLIPPAGE_PCT_DEFAULT = 0.1;
export const SLIPPAGE_PCT_MIN = 0.01;
export const SLIPPAGE_PCT_MAX = 5;
export const SLIPPAGE_PCT_DECIMALS = 2;

/**
 * Whether `v` has at most `decimals` decimal places. Not z.multipleOf(0.01):
 * 0.07 / 0.01 is 7.000000000000001 in floating point and would be refused
 */
export function hasAtMostDecimals(v: number, decimals: number): boolean {
  const scaled = v * 10 ** decimals;
  return Math.abs(scaled - Math.round(scaled)) < 1e-9;
}

export const slippagePct = z
  .number()
  .min(SLIPPAGE_PCT_MIN)
  .max(SLIPPAGE_PCT_MAX)
  .refine(
    (v) => hasAtMostDecimals(v, SLIPPAGE_PCT_DECIMALS),
    `at most ${SLIPPAGE_PCT_DECIMALS} decimals`,
  );

/**
 * How long a limit / stop order placed from the chart may stay unfilled
 * before it is canceled automatically. The value is kept with the unit the
 * user picked, so "2 hours" doesn't come back as "120 minutes".
 *
 * 15 minutes when never set (user decision 2026-12-24); `null` = the user
 * cleared the field, no expiry — it has to be told apart from "never set".
 */
export const PENDING_ORDER_TTL_DEFAULT = {
  value: 15,
  unit: 'min',
} as const satisfies PendingOrderTtl;

export const pendingOrderTtl = z
  .object({
    value: z.number().int().positive(),
    unit: z.enum(['min', 'hour']),
  })
  .refine(
    (v) => pendingOrderTtlMinutes(v) <= PERP_MAX_TTL_MINUTES,
    `at most ${PERP_MAX_TTL_MINUTES} minutes`,
  );
export type PendingOrderTtl = { value: number; unit: 'min' | 'hour' };

export function pendingOrderTtlMinutes(ttl: PendingOrderTtl): number {
  return ttl.unit === 'hour' ? ttl.value * 60 : ttl.value;
}

/**
 * Whether a perp order / close / reverse plays a sound when its ack proves
 * it filled. On when never set (user decision 2026-10-28)
 */
export const FILL_SOUND_DEFAULT = true;

/**
 * Whether a triggered chart price alert plays its sound (epic #2019, #2021).
 * On when never set: an alert the user set up and then didn't hear in a
 * background tab would be a missed alert
 */
export const ALERT_SOUND_DEFAULT = true;

/**
 * Whether the fill and alert sounds still play while an iPhone / iPad is in
 * silent mode. Off when never set (user decision 2026-12-08): follow the
 * device, as every other sound on it does. iOS files Web Audio with the
 * ringer ("ambient"), so it goes quiet with silent mode; on, the sounds
 * play as media ("playback"), which also interrupts other audio — the
 * setting's hint says so
 */
export const SOUND_IN_SILENT_MODE_DEFAULT = false;

/**
 * Whether a take-profit / stop-loss firing plays its sound in the page
 * (#2061, Discussion #2059: take profit, stop loss, and a stop that closed
 * at break-even or better each have their own). On when never set, like
 * the fill sound
 */
export const TPSL_SOUND_DEFAULT = true;

/**
 * "Chart draft order stop-loss & sizing" preset (Discussion #1816 B, #1818;
 * the chart behavior is #1819). Applies only to a draft order line on the
 * chart before it is confirmed — never to submitted orders, positions, or
 * the market quick-order popover (that one submits on press, there is no
 * draft). Off when never set: it changes the size of a real order.
 *
 * Two modes decide different things:
 * - `amount`: the loss at the stop is fixed (in the contract's quote
 *   currency) and decides the **size** = amount ÷ |entry − stop|; the first
 *   take profit dragged out places the stop at entry ∓ tp distance ÷ the
 *   reward:risk ratio (Vela's long / short position tool, which defaults to
 *   a 2 ratio);
 * - `costPct`: the stop sits at ROE −X% (price distance = X% ÷ leverage),
 *   the size stays the quick-trade quantity; the ratio isn't used.
 * Slippage is never included; fees only with `includeFees` (#2226).
 */
export const DRAFT_RISK_MODES = ['amount', 'costPct'] as const;
export type DraftRiskMode = (typeof DRAFT_RISK_MODES)[number];
export const DRAFT_RISK_ENABLED_DEFAULT = false;
/**
 * "止损亏损额含手续费" (#2226, Discussion #2224): with it on, every size worked
 * back from a loss amount (the draft line, the chart pick, the "亏损额" unit)
 * also pays the open and close fees out of the amount, both at the
 * account's taker rate, so a stop that fills loses ≈ the amount instead of
 * the amount plus two fees. Off when never set: it shrinks real orders
 */
export const DRAFT_RISK_INCLUDE_FEES_DEFAULT = false;
export const DRAFT_RISK_MODE_DEFAULT: DraftRiskMode = 'amount';
/**
 * Loss amount, quote currency (USDT / USDC). 100 when never set — the same
 * as Vela's position tool default (10000 balance × 1% risk). No upper bound:
 * the size it implies is checked against min order size / max openable when
 * the draft is confirmed (#1819), which knows the account and contract; a
 * cap here would be a guess. Two decimals: a cent is the finest amount the
 * quote currencies are shown in
 */
export const DRAFT_RISK_LOSS_AMOUNT_DEFAULT = 100;
export const DRAFT_RISK_LOSS_AMOUNT_DECIMALS = 2;
/**
 * Percent of the position's cost (margin) lost at the stop, whole numbers.
 * Capped at 80 so the stop stays inside the isolated liquidation price
 * (≈ ROE −90% after maintenance margin): a stop past it never triggers.
 * 50 when never set: halfway to that cap — wide enough not to be shaken out
 * by noise at typical leverage, and clearly short of liquidation; also the
 * worked example the design was agreed on (Discussion #1816: cost 50U at
 * 50% → stop at a 25U loss)
 */
export const DRAFT_RISK_COST_PCT_DEFAULT = 50;
export const DRAFT_RISK_COST_PCT_MIN = 1;
export const DRAFT_RISK_COST_PCT_MAX = 80;
/**
 * Reward:risk ratio for placing the stop from the first take profit (amount
 * mode only). 2 when never set (Vela's `PositionTool.DEFAULT_RR`); below 1
 * the stop would be farther than the target, above 10 the stop is so close
 * that noise takes it out and the size explodes. One decimal: 1.5 is
 * meaningful, 1.55 is false precision on a line dragged by hand
 */
export const DRAFT_RISK_REWARD_RISK_DEFAULT = 2;
export const DRAFT_RISK_REWARD_RISK_MIN = 1;
export const DRAFT_RISK_REWARD_RISK_MAX = 10;
export const DRAFT_RISK_REWARD_RISK_DECIMALS = 1;

/**
 * What the stop distance is measured by (#2514), wherever `costPct` is read
 * (the draft line's second mode, the "亏损额" (Loss) size unit, the position
 * tool's one-click placement):
 * - `costPct`: ROE −X%, a price move of X% ÷ leverage (all there was before);
 * - `atr`: multiple × ATR of the contract's own closed candles, a price
 *   distance that ignores the leverage and follows volatility.
 * A field of its own rather than a third `mode`: a web build older than an
 * enum value fails the parse of the **whole** `trade:v1` document, falls
 * back to the defaults and overwrites the user's settings with them on its
 * next change. An unknown field just passes through (loose objects)
 */
export const DRAFT_RISK_STOP_BASES = ['costPct', 'atr'] as const;
export type DraftRiskStopBasis = (typeof DRAFT_RISK_STOP_BASES)[number];
export const DRAFT_RISK_STOP_BASIS_DEFAULT: DraftRiskStopBasis = 'costPct';
/**
 * ATR multiple. 1.5 when never set. Under 0.5 a single ordinary candle takes
 * the stop out (and the loss-amount size explodes); one decimal, like the
 * reward:risk
 */
export const DRAFT_RISK_ATR_MULT_DEFAULT = 1.5;
export const DRAFT_RISK_ATR_MULT_MIN = 0.5;
export const DRAFT_RISK_ATR_MULT_MAX = 10;
export const DRAFT_RISK_ATR_MULT_DECIMALS = 1;
/**
 * ATR length in bars, 14 when never set (Wilder's, and every charting
 * tool's default). At most 50: the ATR is worked out from one page of
 * candles (300 bars), and Wilder's smoothing needs several times its length
 * to forget its seed — past 50 the number would drift from the chart's
 */
export const DRAFT_RISK_ATR_LENGTH_DEFAULT = 14;
export const DRAFT_RISK_ATR_LENGTH_MIN = 2;
export const DRAFT_RISK_ATR_LENGTH_MAX = 50;
/**
 * The candles the ATR is taken on: fixed here, not the chart's interval —
 * flipping the chart to look at another timeframe must not resize the next
 * order. No 1D: its bars open at UTC+8 on the exchanges, and a daily ATR ×
 * 1.5 is past liquidation from ~10x
 */
export const DRAFT_RISK_ATR_INTERVALS = ['5m', '15m', '1H', '4H'] as const;
export type DraftRiskAtrInterval = (typeof DRAFT_RISK_ATR_INTERVALS)[number];
export const DRAFT_RISK_ATR_INTERVAL_DEFAULT: DraftRiskAtrInterval = '1H';

export const draftRiskAtrMult = z
  .number()
  .min(DRAFT_RISK_ATR_MULT_MIN)
  .max(DRAFT_RISK_ATR_MULT_MAX)
  .refine(
    (v) => hasAtMostDecimals(v, DRAFT_RISK_ATR_MULT_DECIMALS),
    `at most ${DRAFT_RISK_ATR_MULT_DECIMALS} decimal`,
  );
export const draftRiskAtrLength = z
  .number()
  .int()
  .min(DRAFT_RISK_ATR_LENGTH_MIN)
  .max(DRAFT_RISK_ATR_LENGTH_MAX);

export const draftRiskLossAmount = z
  .number()
  .positive()
  .refine(
    (v) => hasAtMostDecimals(v, DRAFT_RISK_LOSS_AMOUNT_DECIMALS),
    `at most ${DRAFT_RISK_LOSS_AMOUNT_DECIMALS} decimals`,
  );
export const draftRiskCostPct = z
  .number()
  .int()
  .min(DRAFT_RISK_COST_PCT_MIN)
  .max(DRAFT_RISK_COST_PCT_MAX);
export const draftRiskRewardRisk = z
  .number()
  .min(DRAFT_RISK_REWARD_RISK_MIN)
  .max(DRAFT_RISK_REWARD_RISK_MAX)
  .refine(
    (v) => hasAtMostDecimals(v, DRAFT_RISK_REWARD_RISK_DECIMALS),
    `at most ${DRAFT_RISK_REWARD_RISK_DECIMALS} decimal`,
  );

/**
 * How the loss amount is filled in the trade settings (#2075, user
 * 2026-12-08: the same basis as Vela's long / short position tool, which
 * sizes on "account balance × risk %"):
 * - `actual`: the loss amount is typed directly; the risk % it amounts to
 *   is worked out against the current account's live equity and only shown,
 *   never stored (equity moves every tick — a stored % would be stale the
 *   moment it is written);
 * - `manual`: an account balance and a risk % are typed, and the loss
 *   amount is computed from them and written to `lossAmount`.
 * Either way `lossAmount` stays the only number any order reads (the draft
 * line, the stop sizing, the "亏损额" (Loss) size unit): the fill is how the
 * settings row produces it, not a second basis. `actual` when never set —
 * typing the amount is all there was before #2075
 */
export const DRAFT_RISK_LOSS_FILLS = ['actual', 'manual'] as const;
export type DraftRiskLossFill = (typeof DRAFT_RISK_LOSS_FILLS)[number];
export const DRAFT_RISK_LOSS_FILL_DEFAULT: DraftRiskLossFill = 'actual';
/**
 * Account balance of the manual fill, quote currency, whole units. Range
 * and step follow Vela's position tool (`accountBalance`: max 1e12, step 1,
 * integer) so a value set here means the same thing there (#2076 seeds new
 * position tools from it). Vela's min is 0, ours is > 0: a 0 balance makes a
 * 0 loss amount, which `lossAmount` refuses. 10000 when never set — Vela's
 * `DEFAULT_ACCOUNT_BALANCE`, so 10000 × 1% reproduces the 100 loss amount
 * default
 */
export const DRAFT_RISK_ACCOUNT_BALANCE_DEFAULT = 10_000;
export const DRAFT_RISK_ACCOUNT_BALANCE_MAX = 1e12;
/**
 * Risk % of the manual fill. Vela's position tool: `riskPercent` 0–100,
 * step 0.1 — one decimal here for the same reason (0.25% is false precision
 * on a balance typed by hand); > 0 for the same reason as the balance.
 * 1 when never set (Vela's `DEFAULT_RISK_PERCENT`)
 */
export const DRAFT_RISK_RISK_PCT_DEFAULT = 1;
export const DRAFT_RISK_RISK_PCT_MAX = 100;
export const DRAFT_RISK_RISK_PCT_DECIMALS = 1;

export const draftRiskAccountBalance = z
  .number()
  .int()
  .positive()
  .max(DRAFT_RISK_ACCOUNT_BALANCE_MAX);
export const draftRiskRiskPct = z
  .number()
  .positive()
  .max(DRAFT_RISK_RISK_PCT_MAX)
  .refine(
    (v) => hasAtMostDecimals(v, DRAFT_RISK_RISK_PCT_DECIMALS),
    `at most ${DRAFT_RISK_RISK_PCT_DECIMALS} decimal`,
  );

/**
 * The preset as stored: one nested object rather than flat fields — they
 * only mean something together (#1819 reads them as one), and the doc's
 * other fields stay readable. Every field optional, same rule as the rest
 * of `trade:v1`: only what the user changed is stored, so a later change of
 * a default reaches users who never touched that field.
 *
 * Loose for the same reason as `tradePrefsDoc` below (#2075): a web build
 * older than a field re-parses this object and writes it back whole on its
 * next preset change; a stripping parse erases the newer field set on
 * another device. Builds up to #2075 still strip, so `lossFill` /
 * `accountBalance` / `riskPct` can be lost once that way during the
 * rollout — `lossAmount`, the number orders read, survives
 */
export const draftRiskPrefs = z.looseObject({
  enabled: z.boolean().optional(),
  mode: z.enum(DRAFT_RISK_MODES).optional(),
  lossAmount: draftRiskLossAmount.optional(),
  costPct: draftRiskCostPct.optional(),
  rewardRisk: draftRiskRewardRisk.optional(),
  lossFill: z.enum(DRAFT_RISK_LOSS_FILLS).optional(),
  accountBalance: draftRiskAccountBalance.optional(),
  riskPct: draftRiskRiskPct.optional(),
  includeFees: z.boolean().optional(),
  stopBasis: z.enum(DRAFT_RISK_STOP_BASES).optional(),
  atrMult: draftRiskAtrMult.optional(),
  atrLength: draftRiskAtrLength.optional(),
  atrInterval: z.enum(DRAFT_RISK_ATR_INTERVALS).optional(),
});
export type DraftRiskPrefs = z.infer<typeof draftRiskPrefs>;

/**
 * Order preferences (the value of `trade:v1`). Only stores what the user
 * changed: a missing `slippagePct` / `pendingOrderTtl` / `fillSound` / `alertSound` /
 * `tpslSound` / `soundInSilentMode` / `draftRisk` field follows
 * the default, so users who never touched it follow a later change of the
 * default.
 *
 * Not a strict object: an api deployed before a field was added lets it
 * through unchecked (the stored value is the raw body, not the parse) —
 * hence api before web whenever a field is added. Loose rather than
 * stripping (#1818 review): a web build older than a field (a PWA still on
 * its cached bundle) parses the stored doc and writes the whole doc back on
 * its next slippage / sound change; a stripping parse would erase the
 * newer field the user set on another device. Builds up to #1817 still
 * strip, so `draftRisk` can be lost once that way during the rollout
 */
export const tradePrefsDoc = z.looseObject({
  slippagePct: slippagePct.optional(),
  pendingOrderTtl: pendingOrderTtl.nullable().optional(),
  fillSound: z.boolean().optional(),
  alertSound: z.boolean().optional(),
  tpslSound: z.boolean().optional(),
  soundInSilentMode: z.boolean().optional(),
  draftRisk: draftRiskPrefs.optional(),
});
export type TradePrefsDoc = z.infer<typeof tradePrefsDoc>;

// —— Chart candle colors ——

/** The chart-states key that stores the candle up / down colors */
export const CHART_COLORS_KEY = 'colors:v1';

/**
 * `green-up`: the theme's colors; `red-up`: the same two swapped;
 * `custom`: the two colors below
 */
export const chartUpDownMode = z.enum(['green-up', 'red-up', 'custom']);
export type ChartUpDownMode = z.infer<typeof chartUpDownMode>;

/**
 * Only `#rrggbb`: TradingView's overrides and web's alpha helpers parse
 * that form
 */
const hexColor = z.string().regex(/^#[0-9a-f]{6}$/i);

/**
 * Candle colors (the value of `colors:v1`). Only stores what the user
 * changed; missing fields follow web's defaults (lib/chart-up-down.ts).
 * `up` / `down` are the body colors, kept when the mode moves away from
 * `custom` so switching back restores them. The border / wick colors come
 * from a chart's own settings dialog (two-way sync); missing = same as the
 * body
 */
export const chartColorsDoc = z.object({
  mode: chartUpDownMode.optional(),
  up: hexColor.optional(),
  down: hexColor.optional(),
  borderUp: hexColor.optional(),
  borderDown: hexColor.optional(),
  wickUp: hexColor.optional(),
  wickDown: hexColor.optional(),
});
export type ChartColorsDoc = z.infer<typeof chartColorsDoc>;

// —— Chart split layout (#1691) ——

/** The chart-states key that stores the perp basic chart's split layout */
export const CHART_LAYOUT_KEY = 'layout:v1';
/** The RTH / ETH of the cells past cell 1 (#1919, #1938 review) */
export const CHART_CELL_SESSIONS_KEY = 'sessions:v1';

/** A layout as tabulated: `areas` rows split by ` / `, area names by spaces */
interface ChartLayoutSpec {
  readonly id: string;
  readonly areas: string;
  /** Column weights; omitted = even */
  readonly cols?: readonly number[];
  /** Row weights; omitted = even */
  readonly rows?: readonly number[];
}

/**
 * TradingView's split layouts up to six cells (Discussion #1696). The five
 * of Discussion #1688 keep their ids and meaning, so saved documents still
 * restore. Table order is the menu's order. `areas` is CSS
 * `grid-template-areas`: one name per column, a cell spanning several
 * columns / rows repeats its name. The one source of the geometry: the
 * server checks a saved layout's slot and track counts against it, web
 * (lib/vela/chart-grids.ts) registers it with Vela and draws the menu's
 * icons from it, so the two can't disagree
 */
const CHART_LAYOUT_TABLE = [
  { id: '1', areas: 'a' },
  { id: '2', areas: 'a b' },
  { id: '2v', areas: 'a / b' },
  { id: '3', areas: 'a b c' },
  { id: '3v', areas: 'a / b / c' },
  { id: '3l', areas: 'a b / a c' },
  { id: '3r', areas: 'a c / b c' },
  { id: '3t', areas: 'a b / c c' },
  { id: '3b', areas: 'a a / b c' },
  { id: '4', areas: 'a b / c d' },
  { id: '4v', areas: 'a / b / c / d' },
  { id: '4h', areas: 'a b c d' },
  { id: '4l', areas: 'a b / a c / a d' },
  { id: '4r', areas: 'a d / b d / c d' },
  { id: '4b', areas: 'a a a / b c d' },
  { id: '4t', areas: 'a b c / d d d' },
  { id: '4cr', areas: 'a b c / a b d' },
  { id: '4cl', areas: 'a c d / b c d' },
  { id: '4rt', areas: 'a b / c c / d d' },
  { id: '5b', areas: 'a a a a / b c d e' },
  { id: '5h', areas: 'a b c d e' },
  { id: '5v', areas: 'a / b / c / d / e' },
  { id: '5l', areas: 'a b / a c / a d / a e' },
  { id: '5r', areas: 'a e / b e / c e / d e' },
  // A 2-over-3 split needs four column tracks; weighted 2:1:1:2 both rows
  // come out even (halves on one row, thirds on the other)
  { id: '5tb', areas: 'a a b b / c d d e', cols: [2, 1, 1, 2] },
  { id: '5bt', areas: 'a b b c / d d e e', cols: [2, 1, 1, 2] },
  { id: '5t', areas: 'a b c d / e e e e' },
  { id: '5cr', areas: 'a b c / a b d / a b e' },
  { id: '5cl', areas: 'a d e / b d e / c d e' },
  { id: '6', areas: 'a b c / d e f' },
  { id: '6h', areas: 'a b c d e f' },
  { id: '6v', areas: 'a / b / c / d / e / f' },
  { id: '6g', areas: 'a b / c d / e f' },
  { id: '6b', areas: 'a a b b / c d e f' },
  { id: '6t', areas: 'a b c d / e e f f' },
] as const satisfies readonly ChartLayoutSpec[];

export type ChartLayoutId = (typeof CHART_LAYOUT_TABLE)[number]['id'];

/** A split layout's geometry, read off the table */
export interface ChartLayoutDef {
  readonly id: ChartLayoutId;
  /** `grid-template-areas` as a matrix: [row][column] → area name */
  readonly areas: readonly (readonly string[])[];
  /** The area names, one per cell, in reading order */
  readonly names: readonly string[];
  /** Default column weights, one per column track */
  readonly cols: readonly number[];
  /** Default row weights, one per row track */
  readonly rows: readonly number[];
}

function chartLayoutDefOf(spec: ChartLayoutSpec): ChartLayoutDef {
  const areas = spec.areas.split('/').map((r) => r.trim().split(/\s+/));
  const width = areas[0]?.length ?? 0;
  return {
    id: spec.id as ChartLayoutId,
    areas,
    names: [...new Set(areas.flat())],
    cols: spec.cols ? [...spec.cols] : Array.from({ length: width }, () => 1),
    rows: spec.rows ? [...spec.rows] : areas.map(() => 1),
  };
}

/** Every split layout, in menu order */
export const CHART_LAYOUTS: readonly ChartLayoutDef[] =
  CHART_LAYOUT_TABLE.map(chartLayoutDefOf);

const LAYOUT_BY_ID: ReadonlyMap<string, ChartLayoutDef> = new Map(
  CHART_LAYOUTS.map((d) => [d.id, d]),
);

/** The geometry of a layout id */
export function chartLayoutDef(id: ChartLayoutId): ChartLayoutDef {
  const def = LAYOUT_BY_ID.get(id);
  if (!def) throw new Error(`unknown chart layout "${id}"`);
  return def;
}

export const chartLayoutId = z.enum(
  CHART_LAYOUT_TABLE.map((l) => l.id) as [ChartLayoutId, ...ChartLayoutId[]],
);

/** Cell 1's identity: the trading cell (web's split-layout.ts MAIN_CELL) */
export const CHART_LAYOUT_MAIN_CELL = 'main';
/**
 * A cell identity: `main` or Vela's automatic `c<N>`. Six live cells at
 * most, but pooled identities keep their number, so two digits
 */
const chartLayoutCellId = z.string().regex(/^(?:main|c[1-9][0-9]?)$/);

/**
 * A canonical chart interval (web's lib/vela/timeframes.ts: `<count><unit>`,
 * `m` minute, `H` hour, `D` day, `W` week, `M` month). Whether it can be
 * aggregated is web's call (its rule may widen); the server keeps the shape
 */
const chartLayoutTimeframe = z.string().regex(/^[1-9][0-9]{0,3}[mHDWM]$/);

/**
 * Vela's price style id. A shape, not an enum: the set belongs to the Vela
 * version web ships (0.10.5 added three), and an enum here would make every
 * new style a save the server refuses until api is redeployed. web falls an
 * unknown id back to candles on read (stores/ui PRICE_STYLES)
 */
const chartLayoutPriceStyle = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/**
 * One native indicator as Vela's ledger persists it (the bare type, or the
 * type with input deltas / the hidden flag). The entry's fields are Vela's
 * and validated by Vela on restore; only the outline is held here, so a
 * field Vela adds later still saves
 */
const chartLayoutIndicator = z.union([
  z.string().min(1).max(64),
  z.object({
    type: z.string().min(1).max(64),
    inputs: z.record(z.string().max(64), z.json()).optional(),
    hidden: z.boolean().optional(),
  }),
]);

/**
 * A cell past cell 1. Cell 1 has no entry: its interval and chart type are
 * the page's own (`prefs:v1`, the interval picker) and its indicators stay
 * in the global `indicators:v1`
 */
export const chartLayoutCell = z.strictObject({
  timeframe: chartLayoutTimeframe,
  priceStyle: chartLayoutPriceStyle,
  /** Missing = Vela's default set for a new cell */
  indicators: z.array(chartLayoutIndicator).max(32).optional(),
  // No `session` here (#1938 review): a cell's RTH / ETH is its own key,
  // `sessions:v1` (chartCellSessionsDoc below). This object is strict, and
  // a PWA still running the bundle before #1919 parses `layout:v1` with it:
  // one new field and that device throws the whole layout away (one chart)
});
export type ChartLayoutCell = z.infer<typeof chartLayoutCell>;

/**
 * The session mode of the cells past cell 1 on a perp with market hours
 * (#1919, #1950; the value of `sessions:v1`), by cell identity: `regular` =
 * RTH, `eth` = ETH (#1950: the extended hours only). A cell missing = NONE
 * (24 / 7), so only RTH / ETH cells are written; `extended` is what #1919
 * wrote for its old 24 / 7 ETH and is still accepted (read as NONE). Cell
 * 1's mode is the page's (`prefs:v1.chartSession`).
 *
 * `eth` is new in #1950: deploy api before web (an older api refuses it).
 * A PWA still on an older bundle fails to parse a value holding `eth` and
 * falls back to its default for every cell — the full 24 / 7 chart — rather
 * than misreading it.
 *
 * Not a field of the layout's cells (#1938 review): `chartLayoutCell` is
 * strict, and bundles cached by PWAs keep parsing `layout:v1` with the
 * version they shipped — a new field there makes every such device drop the
 * whole saved layout. Deploying api first only covers new web → old api;
 * nothing can update an old bundle's reader. A key of its own is invisible
 * to old bundles (they never ask for it), and the layout they write back
 * leaves it untouched. Strict values for the same reason the layout is
 * checked: it is restored straight into the chart's construction
 */
export const chartCellSessionsDoc = z
  .record(chartLayoutCellId, z.enum(['regular', 'eth', 'extended']))
  .refine((r) => !Object.hasOwn(r, CHART_LAYOUT_MAIN_CELL), {
    message: 'the main cell has no session entry',
  })
  .refine((r) => Object.keys(r).length <= 5, 'too many cells');
export type ChartCellSessionsDoc = z.infer<typeof chartCellSessionsDoc>;

/**
 * The "Sync in layout" switches (#1717). Only these two: the cells always
 * follow the page's contract (no symbol switch), drawings always sync, and
 * interval / time sync are not built. Strict, so a switch a newer web adds
 * is refused by an older api (deploy api first) rather than dropped
 */
export const chartLayoutSyncSwitches = z.strictObject({
  /** Ghost crosshairs on the other cells (Vela `sync.crosshair`) */
  crosshair: z.boolean().optional(),
  /** Pan / zoom one cell, the others show the same time span (Vela `sync.viewport`) */
  dateRange: z.boolean().optional(),
});
export type ChartLayoutSyncSwitches = z.infer<typeof chartLayoutSyncSwitches>;

/** What a missing switch means: crosshair on, date range off (Discussion #1716) */
export const CHART_LAYOUT_SYNC_DEFAULTS: Required<ChartLayoutSyncSwitches> = {
  crosshair: true,
  dateRange: false,
};

/** A splitter track weight (Vela's `fr` units; relative, any positive scale) */
const trackWeight = z.number().positive().max(1000);

/**
 * The split layout (the value of `layout:v1`).
 * - `order`: the live cells' identities in slot order (Vela's drag handle
 *   swaps them), exactly one per cell of `layout`, `main` among them;
 * - `cells`: the settings of every cell past cell 1 the layout has held
 *   (live or pooled, so 6 → 1 → 6 brings the intervals back), five at most;
 * - `trackSizes`: the splitter weights the user dragged, per axis, one per
 *   column / row track of `layout`'s grid (up to six a side: `6h`, `6v`);
 * - `active`: the cell the toolbar acts on;
 * - `sync`: the "Sync in layout" switches (#1717). Missing, or a switch
 *   missing, reads as its default (`CHART_LAYOUT_SYNC_DEFAULTS`): documents
 *   saved before the switches existed stay valid and mean the defaults.
 */
export const chartLayoutDoc = z
  .strictObject({
    layout: chartLayoutId,
    order: z.array(chartLayoutCellId).min(1).max(6),
    cells: z
      .record(chartLayoutCellId, chartLayoutCell)
      .refine((r) => Object.keys(r).length <= 5, 'too many cells'),
    trackSizes: z
      .strictObject({
        cols: z.array(trackWeight).min(1).max(6).optional(),
        rows: z.array(trackWeight).min(1).max(6).optional(),
      })
      .optional(),
    active: chartLayoutCellId.optional(),
    sync: chartLayoutSyncSwitches.optional(),
  })
  .superRefine((doc, ctx) => {
    const def = chartLayoutDef(doc.layout);
    const issue = (message: string) =>
      ctx.addIssue({ code: 'custom', message });
    if (doc.order.length !== def.names.length) {
      issue('order must hold one cell per slot');
    }
    if (new Set(doc.order).size !== doc.order.length) {
      issue('duplicate cell in order');
    }
    if (!doc.order.includes(CHART_LAYOUT_MAIN_CELL)) {
      issue('order must include the main cell');
    }
    if (Object.hasOwn(doc.cells, CHART_LAYOUT_MAIN_CELL)) {
      issue('the main cell has no cells entry');
    }
    for (const id of doc.order) {
      if (id !== CHART_LAYOUT_MAIN_CELL && !Object.hasOwn(doc.cells, id)) {
        issue(`no settings for cell ${id}`);
      }
    }
    if (doc.active !== undefined && !doc.order.includes(doc.active)) {
      issue('active cell is not in the layout');
    }
    const { cols, rows } = doc.trackSizes ?? {};
    if (cols && cols.length !== def.cols.length) {
      issue('cols do not match layout');
    }
    if (rows && rows.length !== def.rows.length) {
      issue('rows do not match layout');
    }
  });
export type ChartLayoutDoc = z.infer<typeof chartLayoutDoc>;

export const chartStateEntry = z.object({
  key: chartStateKey,
  value: chartStateValue,
  updatedAt: timestampMs,
});
export type ChartStateEntry = z.infer<typeof chartStateEntry>;

/**
 * GET /preferences/chart-states?keys=a,b: returns only keys that exist
 * (missing ones were never stored)
 */
export const chartStates = z.object({
  states: z.array(chartStateEntry).max(CHART_STATES_GET_MAX),
});
export type ChartStates = z.infer<typeof chartStates>;

/**
 * Keys in the query string: comma-separated (keys contain no commas:
 * exchanges, environments and contract codes don't). Splitting and
 * per-key validation live here, shared by api and tests
 */
export function parseChartStateKeys(raw: string): ChartStateKey[] | null {
  const keys = [...new Set(raw.split(',').filter((k) => k.length > 0))];
  if (keys.length === 0 || keys.length > CHART_STATES_GET_MAX) return null;
  const parsed = z.array(chartStateKey).safeParse(keys);
  return parsed.success ? parsed.data : null;
}

/**
 * PUT /preferences/chart-states — whole-value overwrite of one key;
 * `value: null` = delete the key (drawings cleared). Whole-value overwrite
 * rather than merge: a drawings document is one whole Vela document, and
 * merging per item would need the server to understand its shape. When two
 * clients edit the same contract's drawings at once, the last write wins
 * (same as multi-tab behavior in the localStorage era)
 */
export const setChartStateRequest = z
  .object({
    key: chartStateKey,
    value: chartStateValue.nullable(),
  })
  .superRefine((v, ctx) => {
    // The confirmation toggles' shape is checked on the server: once a bad
    // value is persisted, every device pulling it relies on the frontend to
    // parse defensively, and this one governs "does a click place an order
    // directly". Order preferences likewise: this one sets an order's price
    // Candle colors likewise: they reach TradingView overrides as is. The
    // split layout likewise: it is restored into the chart's construction
    // (cell identities, intervals, indicator ledgers). The Markets layout
    // list likewise: every window builds its menu from it
    if (v.value === null) return;
    const checked = {
      [CONFIRM_PREFS_KEY]: [confirmPrefsDoc, 'invalid confirm prefs'],
      [TRADE_PREFS_KEY]: [tradePrefsDoc, 'invalid trade prefs'],
      [CHART_COLORS_KEY]: [chartColorsDoc, 'invalid chart colors'],
      [CHART_LAYOUT_KEY]: [chartLayoutDoc, 'invalid chart layout'],
      [CHART_CELL_SESSIONS_KEY]: [
        chartCellSessionsDoc,
        'invalid chart cell sessions',
      ],
      [DISPLAY_PREFS_KEY]: [displayPrefsDoc, 'invalid display prefs'],
      [MARKETS_LAYOUTS_KEY]: [marketsLayoutsDoc, 'invalid markets layouts'],
    } as const;
    const entry = (checked as Record<string, readonly [z.ZodType, string]>)[
      v.key
    ];
    if (entry && !entry[0].safeParse(v.value).success) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: entry[1] });
    }
  });
export type SetChartStateRequest = z.infer<typeof setChartStateRequest>;

export const setChartStateResponse = z.object({
  key: chartStateKey,
  /** null when deleted */
  updatedAt: timestampMs.nullable(),
});
export type SetChartStateResponse = z.infer<typeof setChartStateResponse>;
