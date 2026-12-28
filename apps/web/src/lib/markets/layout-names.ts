import {
  MARKETS_LAYOUT_NAME_MAX,
  MARKETS_LAYOUTS_MAX,
  type MarketsLayoutNameProblem,
  type MarketsLayoutsDoc,
  marketsLayoutId,
  marketsLayoutNameProblem,
} from '@hoko/schemas';
import { t } from '@/i18n';
import type { MarketsLayoutsFailure, MarketsLayoutsSnapshot } from './layouts';

/**
 * What the 「行情」 page's layouts are called: in its address
 * (`/markets?layout={id}`), on screen, and what goes wrong with them in words
 */

const LAYOUT_PARAM = 'layout';
/** The default layout's name in the address (it has no id: null) */
const DEFAULT_PARAM = 'default';

/** Marks the address of a window opened just for its charts (`isSolo`) */
const SOLO_PARAM = 'solo';
/** Its value when an installed app's window opened it (`isAppSolo`) */
const SOLO_APP = 'app';

/**
 * A window opened for a layout (「在新窗口打开」) shows the charts and
 * nothing to go elsewhere with: no top navigation. In the address, so that a
 * refresh keeps it, and switching layouts there does too (`withLayout`)
 */
export function isSolo(search: URLSearchParams): boolean {
  return search.has(SOLO_PARAM);
}
export function soloLayoutSearch(
  id: string | null,
  fromApp = false,
): URLSearchParams {
  return withLayout(
    new URLSearchParams({ [SOLO_PARAM]: fromApp ? SOLO_APP : '1' }),
    id,
  );
}
/**
 * One of an installed web app's windows, to be reopened with it
 * (window-restore.ts). Told by the address: `display-mode` is only known to
 * say so in Chromium's popup windows
 */
export function isAppSolo(search: URLSearchParams): boolean {
  return search.get(SOLO_PARAM) === SOLO_APP;
}

/**
 * The layout an address names: null = the default one, undefined = none
 * named, `invalid` = something that can't be a layout
 */
export function layoutOfSearch(
  search: URLSearchParams,
): string | null | undefined | 'invalid' {
  const raw = search.get(LAYOUT_PARAM);
  if (raw === null) return undefined;
  if (raw === DEFAULT_PARAM) return null;
  return marketsLayoutId.safeParse(raw).data ?? 'invalid';
}

/** The address of a layout, whatever else is in it kept */
export function withLayout(
  search: URLSearchParams,
  id: string | null,
): URLSearchParams {
  const next = new URLSearchParams(search);
  next.set(LAYOUT_PARAM, id ?? DEFAULT_PARAM);
  return next;
}

/** A layout's name as shown; undefined while the list can't tell */
export function layoutName(
  id: string | null,
  list: MarketsLayoutsSnapshot,
): string | undefined {
  if (id !== null) return list.doc.items.find((l) => l.id === id)?.name;
  if (list.doc.defaultName !== undefined) return list.doc.defaultName;
  // Not known to be unnamed until the list was read
  return list.status === 'loading' ? undefined : t('markets-layout-default');
}

/** A free name to offer for a new layout: 「布局 2」, 「布局 3」… */
export function suggestLayoutName(doc: MarketsLayoutsDoc): string {
  for (let n = 2; ; n++) {
    const name = t('markets-layout-name-suggested', { n });
    if (marketsLayoutNameProblem(name, doc) === null) return name;
  }
}

export const atLayoutLimit = (doc: MarketsLayoutsDoc) =>
  doc.items.length >= MARKETS_LAYOUTS_MAX - 1;

export const layoutLimitText = () =>
  t('markets-layout-limit', { max: MARKETS_LAYOUTS_MAX });

export function layoutNameProblemText(
  problem: MarketsLayoutNameProblem,
  name: string,
): string {
  switch (problem) {
    case 'empty':
      return t('markets-layout-name-empty');
    case 'too_long':
      return t('markets-layout-name-long', { max: MARKETS_LAYOUT_NAME_MAX });
    case 'reserved':
      return t('markets-layout-name-reserved', { name: name.trim() });
    case 'taken':
      return t('markets-layout-name-taken', { name: name.trim() });
  }
}

/** Why a change to the layouts didn't happen; `name` = the one asked for */
export function layoutFailureText(
  failure: MarketsLayoutsFailure,
  name = '',
): string {
  switch (failure.reason) {
    case 'name':
      return layoutNameProblemText(failure.problem, name);
    case 'limit':
      return layoutLimitText();
    case 'missing':
      return t('markets-layout-failed-missing');
    case 'unreadable':
      return t('markets-layout-failed-unreadable');
    case 'retry':
      return t('markets-layout-failed-retry');
    case 'rejected':
      return t('markets-layout-failed-rejected');
  }
}
