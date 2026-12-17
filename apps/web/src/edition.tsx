import { PAPER_PUBLIC_OFFER } from '@/components/paper-public-offer';
import type { WebEdition } from '@/edition-types';

/**
 * edition seam · open-source edition (#900, epic #891).
 *
 * `oss:export` overwrites the sibling edition.tsx with this file (and strips
 * `src/cloud/` too). So:
 * - No extra routes (none of the pre-login ones either: unknown paths all
 *   land on the login page / 404);
 * - No extra entries in the desktop top bar or settings page; the boot hook
 *   and global mounts are empty;
 * - The binding wizard's check card has only the open-source items, and the
 *   exchange API management page has no banner on top;
 * - The binding wizard has no "只认领" (Claim-only) mode, and no rows are
 *   appended under exchange cards on the management page;
 * - The desktop status bar shows no status-page / support-mailbox links
 *   (those are Hoko's hosted service, not the self-hosted copy's);
 * - The paper host's card and 「回实盘」 carry no fee offer — except in the
 *   paper edition, whose seam fills `PaperLiveOffer` (see below).
 *
 * The signup entry's offer rate doesn't go through the seam: the links and
 * rates are open-source config to begin with (lib/exchange-signup.ts), and
 * the open-source edition renders them from config as usual.
 *
 * The export shape must match edition.tsx (`WebEdition`); this file is also
 * typechecked in the private repo, and edition.seam.test.ts drives the
 * points above. This file **must not** import `cloud/` (locked by Biome):
 * that directory doesn't exist in the export.
 */
export const EDITION_ROUTES: WebEdition['EDITION_ROUTES'] = [];

export const EDITION_PUBLIC_ROUTES: WebEdition['EDITION_PUBLIC_ROUTES'] = [];

export const EDITION_DESKTOP_NAV: WebEdition['EDITION_DESKTOP_NAV'] = [];

export const EDITION_SETTINGS_ENTRIES: WebEdition['EDITION_SETTINGS_ENTRIES'] =
  [];

export const bootEdition: WebEdition['bootEdition'] = () => {};

export const EditionMounts: WebEdition['EditionMounts'] = null;

export const EDITION_BIND_CHECK_ROWS: WebEdition['EDITION_BIND_CHECK_ROWS'] =
  [];

export const ExchangeManageBanner: WebEdition['ExchangeManageBanner'] = null;

export const EDITION_BIND_CLAIM: WebEdition['EDITION_BIND_CLAIM'] = null;

export const ExchangeManageExtraRows: WebEdition['ExchangeManageExtraRows'] =
  null;

export const EDITION_SERVICE_LINKS: WebEdition['EDITION_SERVICE_LINKS'] = null;

/**
 * None here; the paper edition (`oss:export --edition paper`, which runs
 * Hoko's public paper host) swaps in a fixed-figure version through its own
 * seam, components/paper-public-offer.paper.tsx
 */
export const PaperLiveOffer: WebEdition['PaperLiveOffer'] = PAPER_PUBLIC_OFFER;

/** Not offered in the public edition (decided 2026-12-16, #2333) */
export const ACCOUNT_DELETION: WebEdition['ACCOUNT_DELETION'] = null;
