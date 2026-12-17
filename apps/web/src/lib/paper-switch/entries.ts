import {
  CAN_SWITCH_TRADE_MODE,
  MISSING_SERVICE,
  type MissingService,
  perpsUrl,
  switchTradeMode,
  TRADE_MODE,
  type TradeMode,
} from '../paper-mode';
import { usePaperSwitchAccess } from './access';

/**
 * How a live ↔ paper entry behaves on this page (#2352, epic #2346). Every
 * entry — the settings row, the top-left product menu, the perps venue
 * button, paper's 「回实盘」 / 「去绑定交易所」 — reads this one answer, so
 * they can't disagree about who gets the in-page switch:
 *
 * - `in-page`: call `switchTradeMode` (flag + reload, same origin);
 * - `link`: the paper host and the paper-only build, where the other product
 *   is another origin — keep the cross-origin links exactly as they were;
 * - `none`: a live page whose user isn't on the switch allowlist (or whose
 *   answer is still loading) — no switch entry, the page as it was before
 *   the feature;
 * - `unavailable`: a self-hosted copy that started only one backend
 *   (#2375) — the entries stay visible but disabled, saying which service
 *   isn't running (`MISSING_SERVICE`), so "not started" reads differently
 *   from "not offered". Only ever from a runtime declaration: the hosted
 *   hosts never get it.
 */
export type SwitchEntry = 'in-page' | 'link' | 'none' | 'unavailable';

/**
 * Pure: where switching is possible, the page's mode and the access answer
 * passed in, so a test walks the four cases (live without access / live with
 * access / live switched to paper / paper host) in one process. A switched
 * page always gets the in-page entry, without asking the allowlist again:
 * the way back to live must never depend on a request (or on the user still
 * being on a list they may have been taken off). `missing` (a self-hosted
 * declaration, #2375) comes first: with one backend down there is nothing
 * to switch to or link to, whatever the host or the allowlist say
 */
export function switchEntryFor(
  canSwitch: boolean,
  mode: TradeMode,
  access: boolean | undefined,
  missing?: MissingService,
): SwitchEntry {
  if (missing) return 'unavailable';
  if (!canSwitch) return 'link';
  if (mode === 'paper') return 'in-page';
  return access === true ? 'in-page' : 'none';
}

/** This page's answer (the mode and host are fixed per page load) */
export function useSwitchEntry(): SwitchEntry {
  const access = usePaperSwitchAccess();
  return switchEntryFor(
    CAN_SWITCH_TRADE_MODE,
    TRADE_MODE,
    access,
    MISSING_SERVICE,
  );
}

/**
 * Where an in-page switch lands. On the perps page: the same page with the
 * venue and contract in `?ex=&symbol=` — the semantics of the old
 * cross-origin `perpsUrl` hop, needed because the perps page strips those
 * params once read (lib/perp-url-target.ts), so a plain reload would fall
 * back to the other mode's stored choice. Anywhere else: undefined, i.e.
 * reload the address as it is (a dashboard switch stays on the dashboard;
 * the old hop always went to /perps only because it crossed origins)
 */
export function switchDestination(
  pathname: string,
  target: { exchange?: string; symbol?: string },
): string | undefined {
  if (pathname !== '/perps' || !target.symbol) return undefined;
  const url = new URL(perpsUrl('http://h', target));
  return `${url.pathname}${url.search}`;
}

/** Switch in place from this page, carrying the perps target if any */
export function switchTradeModeHere(
  mode: TradeMode,
  target: { exchange?: string; symbol?: string } = {},
): boolean {
  return switchTradeMode(mode, switchDestination(location.pathname, target));
}
