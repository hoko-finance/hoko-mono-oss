/**
 * Paper trading host detection (#1901, epic #1904) — the single source.
 *
 * One web build serves both origins: the live terminal (`hoko.finance`) and
 * paper trading (`paper.hoko.finance`, `paper.localhost` locally), each
 * same-origin with its own api (the paper api runs with `HOKO_PAPER=1`
 * against its own database). Which one this page is gets decided at
 * runtime from the hostname, not at build time: a second build per origin
 * would be a second artifact to keep in step for every release, and the
 * difference is small enough to be a handful of switches (host-edition.ts).
 *
 * Since epic #2346 the live host can also be switched into paper mode in
 * place (`switchTradeMode`), so there are two answers: `IS_PAPER_HOST`
 * (which origin) and `IS_PAPER_MODE` (which product the page is acting as).
 * Everything else reads one of those (or takes `paper` as a parameter where
 * a test needs both answers); don't re-derive them from `location` or
 * storage.
 *
 * Self-hosted deployments (#2375) may also declare which backends they
 * started (`services` in /config.js, lib/runtime-config.ts). A declaration
 * replaces the hostname as the input — `paper` is a paper host, `live` a
 * live host that can't switch, `both` a live host that can — and feeds the
 * same constants, so nothing downstream reads it again. Relative import on
 * purpose: lib/api-routing.ts (and so the repo-root tests through lib/api.ts)
 * imports this file.
 */

import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { getPlatform } from '../platform';
import { type DeclaredServices, resolveServices } from './runtime-config';

/**
 * `paper.` as the first label. A prefix, not an exact name list: preview
 * and staging hosts (`paper.staging.…`) follow the same convention
 */
export function isPaperHostname(hostname: string): boolean {
  return hostname.toLowerCase().startsWith('paper.');
}

/**
 * The runtime's `services` as this build reads it: ignored by the paper-only
 * build, which is paper by construction and whose behaviour must not change
 * (epic #2346) — its gateway declares `paper` anyway, which would only add
 * the "live not started" notes the paper edition never had
 */
export function effectiveServices(
  declared: DeclaredServices | undefined,
  paperOnlyBuild: boolean,
): DeclaredServices | undefined {
  return paperOnlyBuild ? undefined : declared;
}

/**
 * Backends this self-hosted page declared, or undefined: the hosted site,
 * dev, the paper-only build, and a self-hosted copy that declares nothing
 * (or something unrecognised) — all of which keep the hostname rules
 */
export const DECLARED_SERVICES: DeclaredServices | undefined =
  effectiveServices(resolveServices(), PAPER_ONLY_BUILD);

/**
 * Pure core of `IS_PAPER_HOST`. A declaration wins over the hostname: a
 * self-hosted copy runs on whatever name its operator picked, and only the
 * gateway knows whether `/api` behind it is the paper api
 */
export function resolvePaperHost(
  hostname: string,
  services: DeclaredServices | undefined,
  paperOnlyBuild: boolean,
): boolean {
  if (paperOnlyBuild) return true;
  if (services) return services === 'paper';
  return isPaperHostname(hostname);
}

/**
 * Which origin this page is on (plus the paper-only build, which is paper
 * on any host). Still the answer for what belongs to the *origin* rather
 * than to the trading mode: the installed PWA's identity (manifest, iOS
 * home-screen icon), and which server a shared, account-agnostic request
 * goes to. Interface and trading branches read `IS_PAPER_MODE` instead
 */
export const IS_PAPER_HOST: boolean = resolvePaperHost(
  typeof location === 'undefined' ? '' : location.hostname,
  DECLARED_SERVICES,
  PAPER_ONLY_BUILD,
);

// —— Trading mode (in-page live / paper switch, epic #2346) ——

export type TradeMode = 'live' | 'paper';

/**
 * localStorage flag that puts a live-host page into paper mode. Never
 * mode-scoped itself (it is what decides the scope). Read once, at module
 * evaluation: switching writes it and reloads in place (`switchTradeMode`),
 * so every constant derived from the mode (`HOST`, `BRAND`, defaults) is
 * rebuilt by the reload and no component survives holding the old mode —
 * a live component left mounted in "paper" could send a real order
 */
export const TRADE_MODE_KEY = 'hoko:trade-mode';

/**
 * Only the live host can switch. The paper host and the paper-only build
 * are paper by construction: their own `/api` is the paper api, so a
 * "live" mode there would have nothing to talk to. Symmetrically, a
 * self-hosted copy that started only live (#2375) has no `/api-paper`
 * behind its gateway to switch to
 */
export function canSwitchTradeMode(
  paperHost: boolean,
  services?: DeclaredServices,
): boolean {
  return !paperHost && services !== 'live';
}

/**
 * The mode for a page load. Pure (host and the stored flag passed in) so
 * tests can walk the whole matrix in one process. Anything but exactly
 * `paper` is live: a missing flag is every user who never switched, and a
 * garbled one must fail toward the mode the user had before the feature
 * existed, not toward a surprise
 */
export function resolveTradeMode(
  paperHost: boolean,
  stored: string | null,
  services?: DeclaredServices,
): TradeMode {
  if (paperHost) return 'paper';
  // Live only: a flag left over from when this deployment ran both stays
  // unread — paper requests would go to an `/api-paper` that isn't there
  if (!canSwitchTradeMode(paperHost, services)) return 'live';
  return stored === 'paper' ? 'paper' : 'live';
}

function readStoredTradeMode(): string | null {
  try {
    return typeof localStorage === 'undefined'
      ? null
      : localStorage.getItem(TRADE_MODE_KEY);
  } catch {
    // Storage blocked (private mode, site data off): no flag = live, which
    // is also the only mode such a page could ever have switched back to
    return null;
  }
}

/**
 * The iOS / Android shells (#2339) call the api on a remote origin
 * (lib/api-origin.ts), and the `/api-paper` rewrite is same-origin only
 * (lib/api-routing.ts): a switched native page would send its REST calls
 * to live and its WebSocket to paper. Those shells are hosted-only and the
 * hosted edition runs no paper backend, so they simply never switch
 */
const NATIVE_APP = ((p) => p === 'ios' || p === 'android')(getPlatform());

export const CAN_SWITCH_TRADE_MODE: boolean =
  !NATIVE_APP && canSwitchTradeMode(IS_PAPER_HOST, DECLARED_SERVICES);

export const TRADE_MODE: TradeMode = resolveTradeMode(
  IS_PAPER_HOST,
  CAN_SWITCH_TRADE_MODE ? readStoredTradeMode() : null,
  DECLARED_SERVICES,
);

/**
 * The backend a self-hosted copy did not start (#2375): `live` when it
 * declared only paper, `paper` when only live; undefined otherwise —
 * including the hosted paper and live hosts, which never declare and so
 * never show "not started" notes. The switch entries show themselves
 * disabled with that note instead of disappearing, so the operator can
 * tell "not started" from "not offered"
 */
export type MissingService = 'live' | 'paper';

export function missingServiceFor(
  services: DeclaredServices | undefined,
): MissingService | undefined {
  if (services === 'paper') return 'live';
  if (services === 'live') return 'paper';
  return undefined;
}

export const MISSING_SERVICE: MissingService | undefined =
  missingServiceFor(DECLARED_SERVICES);

/**
 * Extra attributes for a link that leaves this page for the live terminal
 * at `LIVE_ORIGIN` (「回实盘」, 「去绑定交易所」, the login hint). A
 * self-hosted copy that started only paper sends those links to Hoko's
 * hosted terminal — someone else's site — so they open in a new window,
 * like the product menu's Terminal item (#2375; user decision
 * 2026-12-16), and the self-hosted tab stays where it was. Everywhere else
 * (the hosted paper host) the live terminal is the same product and the
 * link keeps opening in place
 */
export function liveLinkTargetProps(
  missing: MissingService | undefined = MISSING_SERVICE,
): { target?: '_blank'; rel?: string } {
  return missing === 'live'
    ? { target: '_blank', rel: 'noopener noreferrer' }
    : {};
}

/**
 * Whether a self-hosted copy offers the in-page switch to everyone who can
 * sign in: only when it started both. No allowlist on the web side there —
 * an operator who wants to limit paper access sets the paper api's
 * `PAPER_ALLOWED_EMAILS`, and a refusal falls back to live like anywhere
 * else (lib/paper-switch/fallback.ts)
 */
export function selfHostedSwitchOpen(
  services: DeclaredServices | undefined,
): boolean {
  return services === 'both';
}

/**
 * Paper interface and paper trading: the paper host, the paper-only build,
 * or a live-host page switched to paper. What the user sees and what an
 * order means follow this; what the origin is follows `IS_PAPER_HOST`
 */
export const IS_PAPER_MODE: boolean = TRADE_MODE === 'paper';

/**
 * A live-host page switched to paper — the one case where live and paper
 * share an origin, and so share its localStorage and its `/api`. Storage
 * namespacing (`modeScopedKey`) and request routing key off this, not off
 * `IS_PAPER_MODE`: the paper host's storage is already its own origin's,
 * and prefixing there would orphan what its users have stored today
 */
export const IS_PAPER_ON_LIVE_HOST: boolean = IS_PAPER_MODE && !IS_PAPER_HOST;

/** Prefix of mode-scoped storage keys in a switched paper page */
export const PAPER_STORAGE_PREFIX = 'paper:';

/**
 * Name for a browser-storage key holding account / position / order /
 * wallet state: `paper:`-prefixed in a live-host page switched to paper,
 * unchanged everywhere else. Account ids in the two databases are unrelated,
 * so a live selection read back in paper mode (or the reverse) would point
 * at an account that doesn't exist there, or worse, at whichever one the
 * fallback picks. Account-agnostic keys (interface preferences, language,
 * watchlist) don't go through this: both modes share them, like the live
 * server's copies they mirror (epic #2346). Chart state did until #2368: it
 * now follows the mode on the server, so its caches (lib/vela
 * chart-persistence's `scopedStore`) are named through this too
 */
export function modeScopedKey(
  key: string,
  scoped: boolean = IS_PAPER_ON_LIVE_HOST,
): string {
  return scoped ? `${PAPER_STORAGE_PREFIX}${key}` : key;
}

interface SwitchEnv {
  canSwitch: boolean;
  current: TradeMode;
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null;
  reload: () => void;
}

/**
 * Pure core of `switchTradeMode` (environment injected for tests). Returns
 * whether a reload was started. Does nothing where the mode is fixed, or
 * when asked for the mode the page is already in (a reload would only
 * throw away the user's unsaved form state). Live removes the flag rather
 * than writing `live`: a user who switched back is then stored exactly like
 * one who never switched. If the flag can't be written, no reload either —
 * it would come back up in the same mode and look like the switch was
 * ignored for no reason
 */
export function applyTradeModeSwitch(mode: TradeMode, env: SwitchEnv): boolean {
  if (!env.canSwitch || mode === env.current || !env.storage) return false;
  try {
    if (mode === 'paper') env.storage.setItem(TRADE_MODE_KEY, 'paper');
    else env.storage.removeItem(TRADE_MODE_KEY);
  } catch {
    return false;
  }
  env.reload();
  return true;
}

/**
 * Switch the live host between live and paper: write the flag, then reload
 * this same URL. In place on purpose (Discussion #2330, 2026-12-16): the
 * address doesn't change and no re-login is needed, and the reload is what
 * guarantees nothing of the old mode stays mounted (react-query's cache is
 * in memory and goes with it). Other open tabs keep their mode until they
 * reload. No-op on the paper host and the paper-only build.
 *
 * `to` (a same-origin path) loads that page instead of reloading this one —
 * still a full page load, so the guarantee above holds. For the entries that
 * carry a target the way the cross-origin links did: the perps page's venue
 * and contract (`?ex=&symbol=`, which the perps page strips from the address
 * once read, so a plain reload would lose them), and paper's 「去绑定交易所」,
 * which lands on the live binding wizard (#2352)
 */
export function switchTradeMode(mode: TradeMode, to?: string): boolean {
  let storage: SwitchEnv['storage'] = null;
  try {
    storage = typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // Blocked storage: the flag can't be kept, so there is nothing to do
  }
  return applyTradeModeSwitch(mode, {
    canSwitch: CAN_SWITCH_TRADE_MODE,
    current: TRADE_MODE,
    storage,
    reload: () => (to ? location.assign(to) : location.reload()),
  });
}

/**
 * The other origin of each pair. Build vars so a staging build can point at
 * its own pair; the defaults are production. Live is the terminal's own
 * host `app.hoko.finance`, not `hoko.finance` (the marketing site): a
 * paper → live hop must land on the live terminal (#1903)
 */
export const PAPER_ORIGIN: string =
  (import.meta.env?.VITE_PAPER_ORIGIN as string | undefined) ||
  'https://paper.hoko.finance';

export const LIVE_ORIGIN: string =
  (import.meta.env?.VITE_LIVE_ORIGIN as string | undefined) ||
  'https://app.hoko.finance';

/**
 * Whether the live host shows the paper entry on the perps venue row.
 * Off unless the build sets `VITE_PAPER_ENTRY=1`: the entry is a link to
 * PAPER_ORIGIN, a separate server with its own deploy, and shipping the
 * live web before that server answers (and before its domain is allowed in
 * Privy) would put a link to a dead host in front of every live user. Turn
 * it on in the live build's env once paper.hoko.finance is up and a login
 * there works. The paper host never shows it
 */
export const PAPER_ENTRY_ENABLED: boolean =
  (import.meta.env?.VITE_PAPER_ENTRY as string | undefined) === '1';

/**
 * Perps page on `origin` with the venue and contract carried over
 * (`?ex=&symbol=`, read by lib/perp-url-target.ts), so hopping between live
 * and paper lands on the same market
 */
export function perpsUrl(
  origin: string,
  target: { exchange?: string; symbol?: string },
): string {
  const url = new URL('/perps', origin);
  if (target.exchange) url.searchParams.set('ex', target.exchange);
  if (target.symbol) url.searchParams.set('symbol', target.symbol);
  return url.toString();
}

/**
 * The live terminal's exchange-binding page (`/api-binding`, the wizard
 * the live onboarding opens): where the paper host's 「准备好实盘了吗？」
 * prompts send people (#1926). Not /perps: someone ready for live trading
 * needs a bound account before the perps page can do anything for them
 */
export function liveBindingUrl(origin: string = LIVE_ORIGIN): string {
  return new URL('/api-binding', origin).toString();
}
