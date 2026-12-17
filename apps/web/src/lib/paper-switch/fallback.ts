/**
 * Falling back to live when a switched page can't use paper (#2352, epic
 * #2346). A live-host page switched to paper sends its trading routes to
 * `/api-paper`; two answers there mean paper isn't usable for this person
 * right now, and the page must not sit on a broken paper surface:
 *
 * - 403 `paper_not_allowed` (#2350): signed in as someone off the paper
 *   api's allowlist — e.g. logged out and back in as another account, since
 *   the mode flag deliberately survives logout (issue #2352, point 3);
 * - the paper backend isn't there: 502 / 503 / 504, or a non-JSON 404 / 5xx /
 *   HTML page (no `/api-paper` location in nginx falls through to the SPA or
 *   nginx's own 404; Hono's default 404 is plain text — the web would
 *   otherwise surface it as the JSON parse error "... position 4").
 *
 * Either way: switch back to live (`switchTradeMode`, a reload), and say why
 * once the live page is up (the reason rides in sessionStorage across the
 * reload; a toast before it would be torn down unread).
 *
 * "Unreachable" is confirmed before acting: a single 502 can be a paper api
 * restart, or a route answering 5xx for its own reasons (an exchange's
 * public endpoint down). So it asks the paper api's `/health` (twice, a few
 * seconds apart); any healthy answer keeps the user in paper. A probe that
 * can't get a response at all (offline) proves nothing and doesn't fall
 * back either — a phone in a tunnel shouldn't be bounced out of paper.
 *
 * Loop guard: the reason marker is written before the reload and consumed by
 * the live page. If a page finds a fresh marker while still in paper mode,
 * the last fallback reload didn't take (the flag came back — another tab
 * re-set it, storage refused the write); it then only tells the user and
 * stays put rather than reloading again. Likewise if the switch itself
 * can't happen (storage blocked): toast now, no reload.
 *
 * Relative imports only: lib/api.ts imports this, and the repo-root tests/
 * import lib/api.ts (see its header).
 */
import { paperNotAllowedError, TRADE_MODE_HEADER } from '@hoko/schemas';
import { toast } from 'react-toastify';
import { type MessageKey, t } from '../../i18n';
import { PAPER_API_BASE } from '../api-routing';
import {
  IS_PAPER_ON_LIVE_HOST,
  resolveTradeMode,
  switchTradeMode,
  TRADE_MODE_KEY,
  type TradeMode,
} from '../paper-mode';

export type PaperProblem = 'not_allowed' | 'unreachable';

/**
 * sessionStorage, not localStorage: per tab, like the reload it rides on,
 * and gone with the tab so a stale reason can't greet a later visit
 */
export const PAPER_FALLBACK_KEY = 'hoko:paper-fallback';

/**
 * A marker younger than this, found by a page still in paper mode, means
 * the fallback reload just happened and didn't take
 */
export const FALLBACK_LOOP_WINDOW_MS = 30_000;

/** Waits before each `/health` probe of an "unreachable" answer */
export const PROBE_DELAYS_MS: readonly number[] = [2_000, 4_000];

export const PAPER_PROBLEM_MESSAGE = {
  not_allowed: 'paper-fallback-not-allowed',
  unreachable: 'paper-fallback-unreachable',
} as const satisfies Record<PaperProblem, MessageKey>;

/**
 * What a response from the paper backend says about paper being usable.
 * Only a well-formed `paper_not_allowed` body counts as the allowlist
 * verdict — a 403 for anything else (an exchange's own permission error
 * relayed as JSON) is that route's business
 */
export async function classifyPaperResponse(
  res: Response,
): Promise<PaperProblem | null> {
  const type = res.headers.get('content-type') ?? '';
  const json = type.includes('application/json');
  if (res.status === 403) {
    if (!json) return null;
    try {
      const body: unknown = await res.clone().json();
      return paperNotAllowedError.safeParse(body).success
        ? 'not_allowed'
        : null;
    } catch {
      return null;
    }
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    return 'unreachable';
  }
  if (json) return null;
  if (res.status === 404 || res.status >= 500) return 'unreachable';
  // The SPA's index.html answering an api path
  if (res.ok && type.includes('text/html')) return 'unreachable';
  return null;
}

interface Marker {
  problem: PaperProblem;
  at: number;
}

function readMarker(storage: Pick<Storage, 'getItem'>): Marker | null {
  try {
    const raw = storage.getItem(PAPER_FALLBACK_KEY);
    if (!raw) return null;
    const m = JSON.parse(raw) as Partial<Marker>;
    return (m.problem === 'not_allowed' || m.problem === 'unreachable') &&
      typeof m.at === 'number'
      ? { problem: m.problem, at: m.at }
      : null;
  } catch {
    return null;
  }
}

/**
 * The live page's half: the reason a fallback brought it here, consumed so
 * it shows once. Null when there's none (or storage can't be read)
 */
export function takeFallbackNotice(
  storage: Pick<Storage, 'getItem' | 'removeItem'> | null,
): PaperProblem | null {
  if (!storage) return null;
  const m = readMarker(storage);
  try {
    storage.removeItem(PAPER_FALLBACK_KEY);
  } catch {
    // Nothing to clean up that could repeat: the notice is shown once per
    // page anyway (TradeModeWatch mounts once)
  }
  return m?.problem ?? null;
}

export interface FallbackEnv {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  now: () => number;
  /** `switchTradeMode('live')`: true when a reload was started */
  switchToLive: () => boolean;
  /** Healthy: true; definitely not: false; no response at all: null */
  probe: () => Promise<boolean | null>;
  wait: (ms: number) => Promise<void>;
  /** Tell the user now (only when no reload will carry the notice) */
  notify: (problem: PaperProblem) => void;
}

export interface PaperFallback {
  /** Feed one classified answer; resolves once it has been acted on */
  report: (problem: PaperProblem) => Promise<void>;
}

/** The fallback state machine, environment injected for tests */
export function createPaperFallback(env: FallbackEnv): PaperFallback {
  let state: 'idle' | 'probing' | 'done' = 'idle';

  const fallBack = (problem: PaperProblem) => {
    state = 'done';
    const prev = env.storage ? readMarker(env.storage) : null;
    if (prev && env.now() - prev.at < FALLBACK_LOOP_WINDOW_MS) {
      // We already reloaded for this a moment ago and are still in paper:
      // another reload would only loop
      env.notify(problem);
      return;
    }
    let marked = false;
    try {
      env.storage?.setItem(
        PAPER_FALLBACK_KEY,
        JSON.stringify({ problem, at: env.now() } satisfies Marker),
      );
      marked = env.storage !== null;
    } catch {
      // Without the marker there is no loop guard: don't reload
    }
    if (marked && env.switchToLive()) return;
    try {
      env.storage?.removeItem(PAPER_FALLBACK_KEY);
    } catch {
      // Best effort; a leftover marker only shows a stale notice once
    }
    env.notify(problem);
  };

  return {
    async report(problem) {
      if (state === 'done') return;
      if (problem === 'not_allowed') {
        fallBack(problem);
        return;
      }
      // One confirmation at a time: concurrent failing requests during the
      // same outage shouldn't each start their own probe
      if (state === 'probing') return;
      state = 'probing';
      for (const delay of PROBE_DELAYS_MS) {
        await env.wait(delay);
        // A 403 seen while waiting already settled it
        if ((state as string) === 'done') return;
        const healthy = await env.probe();
        if (healthy !== false) {
          state = 'idle';
          return;
        }
      }
      fallBack(problem);
    },
  };
}

/**
 * The paper api's `/health` through the same reverse proxy the page's
 * requests take. Raw fetch, no token (a public route, and waiting on Privy
 * would only blur the answer)
 */
async function probePaperHealth(): Promise<boolean | null> {
  try {
    const res = await fetch(`${PAPER_API_BASE}/health`, {
      cache: 'no-store',
      headers: { [TRADE_MODE_HEADER]: 'paper' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: unknown };
    return body.ok === true;
  } catch (err) {
    // No response at all (offline, timed out): can't tell. A response that
    // isn't JSON (the SPA, a proxy page) is a definite "not the paper api"
    return err instanceof SyntaxError ? false : null;
  }
}

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

const PAGE_FALLBACK: PaperFallback | null = IS_PAPER_ON_LIVE_HOST
  ? createPaperFallback({
      storage: sessionStore(),
      now: () => Date.now(),
      switchToLive: () => switchTradeMode('live'),
      probe: probePaperHealth,
      wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      notify: (problem) =>
        toast.warning(t(PAPER_PROBLEM_MESSAGE[problem]), {
          toastId: 'paper-fallback',
        }),
    })
  : null;

/**
 * Called by `apiFetch` for every response of a request it routed to
 * `/api-paper`. No-op anywhere but a switched live-host page. Never throws
 * and never consumes the body (403 bodies are read from a clone)
 */
export function observePaperResponse(
  res: Response,
  fallback: PaperFallback | null = PAGE_FALLBACK,
): void {
  if (!fallback) return;
  void classifyPaperResponse(res)
    .then((problem) => (problem ? fallback.report(problem) : undefined))
    .catch(() => {});
}

/**
 * Whether a `storage` event from another tab changed this page's mode: the
 * flag's new value resolves (as on the live host) to something other than
 * the mode this page loaded in. `key === null` is `localStorage.clear()`,
 * which drops the flag too
 */
export function modeChangedElsewhere(
  e: Pick<StorageEvent, 'key' | 'newValue'>,
  current: TradeMode,
): boolean {
  if (e.key !== TRADE_MODE_KEY && e.key !== null) return false;
  return resolveTradeMode(false, e.newValue) !== current;
}
