import {
  ACCOUNT_EVENTS_ALIAS,
  accountEvent,
  type TpslFiredEvent,
} from '@hoko/schemas';
import { useEffect } from 'react';
import { marketWs, useMarketChannels } from '@/hooks/use-market-ws';
import { modeScopedKey } from '@/lib/paper-mode';
import { playSound, type SoundName, soundsReady } from '@/lib/sounds';
import { tpslSoundNow, useTpslSound } from '@/lib/trade-prefs';

/**
 * Take-profit / stop-loss sounds (#2061, Discussion #2059): the server
 * pushes `tpsl-fired` on `acct:me:events` when a protective leg fills
 * (#2060); the page picks one of three sounds and plays it once, in one
 * tab.
 *
 * Which sound is decided by **how the close actually went**, not by where
 * the stop line sat: a stop moved to break-even or trailed into profit is
 * still a stop, but it kept the gain — the user asked for that to sound
 * different (2026-12-08). The PnL is gross (fees excluded): a break-even
 * stop nets a small loss after fees, and should still say "kept".
 *
 * Only while a page is open and its WS connected: a tab hidden past the
 * WS hidden-disconnect (5 min) or a closed page hears nothing, and nothing
 * is replayed later — a chime minutes after the fact reads as a new event.
 */

/**
 * - `tp` → take profit
 * - `breakeven` (the break-even backstop) → the stop that kept the gain
 * - `sl` → kept the gain when the gross PnL is ≥ 0, a loss otherwise (or
 *   when the PnL couldn't be read: a stop is assumed to have cost)
 * - unknown leg (an exchange-executed child the claim couldn't match) → by
 *   the PnL sign: gain = take profit, loss = stop, exactly even = the
 *   "kept" stop; unreadable PnL = no sound, there is nothing to go by
 */
export function tpslSoundOf(
  e: Pick<TpslFiredEvent, 'role' | 'pnl'>,
): SoundName | undefined {
  switch (e.role) {
    case 'tp':
      return 'tp';
    case 'breakeven':
      return 'sl-locked';
    case 'sl':
      return e.pnl !== null && e.pnl >= 0 ? 'sl-locked' : 'sl';
    default:
      if (e.pnl === null) return undefined;
      return e.pnl > 0 ? 'tp' : e.pnl < 0 ? 'sl' : 'sl-locked';
  }
}

/**
 * Ids already played, shared by this origin's tabs (newest last). Mode-scoped
 * (epic #2346): the ids are fills of one database's orders, and a live tab
 * and a paper tab of the same origin are two separate event streams that
 * must not dedupe each other or push each other's ids out of the list
 */
const PLAYED_KEY = modeScopedKey('hoko:tpsl-sound:played');
const PLAYED_MAX = 50;
/**
 * How long the winning tab holds the event's lock: every tab gets the same
 * frame within milliseconds, but a slow one may arrive after the winner
 * released — then the played list stops it
 */
const HOLD_MS = 3_000;

/**
 * How long a tab that can't play right now (`soundsReady`: no gesture has
 * got its audio running since it loaded) waits before joining the race, so
 * a tab that can play takes the event first. Without it the winner was
 * whichever tab got the frame first — a background tab never clicked since
 * an update reloaded it would claim the event and play nothing. If no tab
 * can, the waiting one still plays (as well as it can), just this late
 */
const NOT_READY_DEFER_MS = 250;

interface Env {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  locks?: Pick<LockManager, 'request'> | undefined;
  /** This tab can play without a gesture; absent = it can */
  ready?: (() => boolean) | undefined;
}

function browserEnv(): Env {
  const g = globalThis as {
    localStorage?: Storage;
    navigator?: { locks?: LockManager };
  };
  let storage: Storage | undefined;
  try {
    storage = g.localStorage;
  } catch {
    // Storage blocked (private mode on some browsers): no cross-tab list
  }
  return { storage, locks: g.navigator?.locks, ready: soundsReady };
}

function playedIds(env: Env): string[] {
  try {
    const raw = env.storage?.getItem(PLAYED_KEY);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Records the id; false when another tab already did */
function claim(id: string, env: Env): boolean {
  const ids = playedIds(env);
  if (ids.includes(id)) return false;
  try {
    env.storage?.setItem(
      PLAYED_KEY,
      JSON.stringify([...ids, id].slice(-PLAYED_MAX)),
    );
  } catch {
    // Can't share: this tab plays; another may too
  }
  return true;
}

/**
 * Runs `play` in exactly one tab per event id: a Web Lock taken without
 * waiting (the losers skip), then the shared played list for a tab whose
 * frame came after the lock was released. Without Web Locks, the list
 * alone
 */
export function playOnce(
  id: string,
  play: () => void,
  env: Env = browserEnv(),
): Promise<void> {
  const attempt = () => {
    if (claim(id, env)) play();
  };
  const race = (): Promise<void> => {
    if (!env.locks) {
      attempt();
      return Promise.resolve();
    }
    return env.locks
      .request(`hoko-tpsl-sound:${id}`, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        attempt();
        await new Promise((r) => setTimeout(r, HOLD_MS));
      })
      .then(
        () => {},
        () => attempt(),
      );
  };
  if (env.ready && !env.ready()) {
    return new Promise<void>((r) => setTimeout(r, NOT_READY_DEFER_MS)).then(
      race,
    );
  }
  return race();
}

/** One pushed frame: validated, behind the toggle, one tab */
export function onAccountEvent(data: unknown, env?: Env): void {
  const parsed = accountEvent.safeParse(data);
  if (!parsed.success) return;
  const e = parsed.data;
  if (e.type !== 'tpsl-fired' || !tpslSoundNow()) return;
  const sound = tpslSoundOf(e);
  if (!sound) return;
  void playOnce(e.id, () => playSound(sound), env);
}

const CHANNELS: readonly string[] = [ACCOUNT_EVENTS_ALIAS];
const NONE: readonly string[] = [];

/**
 * Mounted once at the App root: listens while signed in with the sound on
 * (turned off, the channel isn't even subscribed — one fewer slot of the
 * per-connection cap)
 */
export function useTpslSoundEvents(signedIn: boolean): void {
  const on = useTpslSound() && signedIn;
  useMarketChannels(on ? CHANNELS : NONE);
  useEffect(() => {
    if (!on) return;
    return marketWs.onPush(ACCOUNT_EVENTS_ALIAS, (data) =>
      onAccountEvent(data),
    );
  }, [on]);
}
