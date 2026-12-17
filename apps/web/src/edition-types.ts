import type { ApiKeyCheckResult, ExchangeId } from '@hoko/schemas';
import type { QueryClient } from '@tanstack/react-query';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';
import type { EXCHANGES } from '@/lib/exchanges';

/**
 * Export shape of the frontend edition seam (#900, epic #891).
 *
 * The seam is `src/edition.tsx` (hosted edition) + the sibling
 * `edition.oss.tsx` (open-source edition); `oss:export` overwrites the
 * former with the latter. This file lives on the open-source path, not in
 * `cloud/`: both implementations are typed by these fields, and the
 * open-source edition can't import `cloud/`, so defining the shape exactly
 * once is what prevents drift (same as lib/chart-edition-types.ts).
 * `edition.seam.test.ts` assigns both modules wholesale to `WebEdition` and
 * compares export names.
 *
 * Open-source paths (App / AuthGate / main / settings page / binding page …)
 * only know these "extension points", not what the hosted edition puts in
 * them; the open-source edition supplies empty lists / no-ops / null, and
 * callers just handle the "none" branch.
 */

/**
 * Extra routes; element comes from the seam (hosted pages are still lazily
 * code-split)
 */
export interface EditionRoute {
  path: string;
  element: ReactNode;
}

/** Desktop top bar nav items (placed after the open-source nav) */
export interface EditionNavItem {
  to: string;
  label: string;
  end: boolean;
  /** Shown on the desktop clothesline nav (components/clothesline-nav) */
  icon: LucideIcon;
}

/**
 * Entries on the settings hub page ("我的" (Me)), same shape as the entries
 * in pages/settings.tsx
 */
export interface EditionSettingsEntry {
  to: string;
  label: string;
  desc: string;
  icon: LucideIcon;
  /**
   * Small screens only: set when the desktop top bar already has a top-level
   * entry (reasoning in pages/settings.tsx)
   */
  mobileOnly?: boolean;
}

export type BindCheckTone = 'ok' | 'warn' | 'down' | 'faint';

/**
 * A row in the binding wizard's right-hand check card
 * (pages/api-binding.tsx). expect is the preview copy before checking;
 * result maps the check result to the row's display; available defaults to
 * always shown, and a row returning false isn't rendered.
 */
export interface BindCheckRow {
  label: string;
  expect: string;
  /**
   * Takes exchangeId: some rows differ per exchange, and can't report a
   * result without knowing the exchange
   */
  result: (
    c: ApiKeyCheckResult,
    exchangeId: string,
  ) => { text: string; tone: BindCheckTone };
  available?: (ctx: {
    exchange: (typeof EXCHANGES)[number];
    check: ApiKeyCheckResult | null;
  }) => boolean;
  /**
   * Optional renderer for the result text, for a row whose text needs data
   * the pure `result` can't reach — the hosted cashback row reads the
   * running split from a query (#1357), and hooks only work in a component.
   * `result` still decides the tone (row border / color) and its text is
   * what this should fall back to while that data is missing.
   */
  ResultText?: ComponentType<{ check: ApiKeyCheckResult; exchangeId: string }>;
}

/**
 * The binding wizard step 2 "how to create a Key" guide, same shape as
 * KEY_CREATE_GUIDE in pages/api-binding.tsx
 */
export interface BindKeyGuide {
  intro: string;
  steps: { label: string; text: string; tone?: 'warn' }[];
}

/**
 * Result of a "只认领" (Claim-only) mode submission: the implementation turns
 * failure codes into copy itself (errorTitle / errorText)
 */
export type BindClaimResult =
  | { ok: true }
  | { ok: false; error: string; egressIps?: string[] };

/**
 * An alternative mode in the binding wizard (pages/api-binding.tsx): no
 * trading account is bound; a read-only Key just proves "this exchange
 * account is mine". The wizard's exchange picker, credential inputs,
 * show/hide, IP allowlist note, submit state and error card are reused; only
 * the items listed here are swapped: option copy, Key creation guidance, the
 * check card's preview rows, submission and error copy. null = no such mode
 * (open-source edition: the page is exactly as before).
 */
export interface BindClaimMode {
  /** Title and description of the step 1 mode option (checkbox) */
  optionLabel: string;
  optionDesc: string;
  /**
   * Supported exchanges. When another exchange is selected the checkbox isn't
   * shown at all (not grayed out): grayed out with a note "只支持 OKX /
   * Bitget" (OKX / Bitget only) is just incomprehensible noise for a user who
   * picked Deribit (decided 2026-10-14)
   */
  exchanges: readonly ExchangeId[];
  /**
   * Page title and the step 2 card title suffix (e.g. "只读 API Key"
   * (Read-only API key))
   */
  heading: string;
  keyTitle: string;
  /** Per-exchange "create a read-only Key" guidance */
  guide: Partial<Record<ExchangeId, BindKeyGuide>>;
  /**
   * Right-hand check card: title, preview rows before submission, hints for
   * each state
   */
  panelTitle: string;
  checkRows: readonly { label: string; expect: string }[];
  idleHint: string;
  checkingHint: string;
  footnote: string;
  submitLabel: string;
  submittingLabel: string;
  submit: (
    payload: {
      exchange: ExchangeId;
      apiKey: string;
      apiSecret: string;
      passphrase: string;
    },
    queryClient: QueryClient,
  ) => Promise<BindClaimResult>;
  errorTitle: (error: string) => string;
  errorText: (error: string) => string;
  /** Toast shown on returning to the management page after success */
  successToast: string;
}

/**
 * Rows appended under one exchange's card on the exchange API management
 * page (after the trading accounts). The component fetches its own data and
 * renders null when that exchange has none.
 */
export type ExchangeManageExtraRows = ComponentType<{
  exchange: ExchangeId;
  exchangeName: string;
}>;

/**
 * Links that only make sense for the hosted service (desktop status bar's
 * small links, #1857): the hosted status page and the support mailbox. A
 * self-hosted copy has neither — pointing its users at Hoko's status page
 * or inbox would report on, and route support to, a service they don't run.
 */
export interface EditionServiceLinks {
  /** Public status page (Better Stack), absolute URL */
  statusPage: string;
  /** Support mailbox, bare address (the caller builds the mailto:) */
  supportEmail: string;
}

export interface WebEdition {
  /** Extra routes mounted after login (inside Layout) */
  EDITION_ROUTES: readonly EditionRoute[];
  /**
   * Routes open without login (AuthGate matches them before the login page).
   * The same path needs its own entry in EDITION_ROUTES for after login,
   * otherwise clicking the same link after login is a 404
   */
  EDITION_PUBLIC_ROUTES: readonly EditionRoute[];
  EDITION_DESKTOP_NAV: readonly EditionNavItem[];
  EDITION_SETTINGS_ENTRIES: readonly EditionSettingsEntry[];
  /**
   * Called once by main.tsx before React renders (things like reading URL
   * params that must happen before routing)
   */
  bootEdition: () => void;
  /**
   * Global mount inside Layout that renders null (side effects that subscribe
   * to the route); null = none
   */
  EditionMounts: ComponentType | null;
  /**
   * Rows appended to the binding wizard's check card (after the open-source
   * check items)
   */
  EDITION_BIND_CHECK_ROWS: readonly BindCheckRow[];
  /** Banner atop the exchange API management page; null = not rendered */
  ExchangeManageBanner: ComponentType | null;
  /**
   * The binding wizard's "只认领" (Claim-only) mode; null = none (the wizard
   * only binds trading accounts)
   */
  EDITION_BIND_CLAIM: BindClaimMode | null;
  /**
   * Rows appended under each exchange card on the management page; null =
   * not rendered
   */
  ExchangeManageExtraRows: ExchangeManageExtraRows | null;
  /**
   * Status page + support mailbox in the desktop status bar; null = those
   * two links aren't rendered (the legal links are open-source and always
   * there)
   */
  EDITION_SERVICE_LINKS: EditionServiceLinks | null;
  /**
   * The paper host's pitch for the live terminal's fee offer (2026-12-13):
   * a line in the 「准备好实盘了吗？」 card and the text of the 「回实盘」
   * tooltip. null = neither is shown (the card keeps its plain text, the
   * link has no tooltip)
   */
  PaperLiveOffer: PaperLiveOffer | null;
  /**
   * In-app account deletion (#2333, App Store 5.1.1(v)). null = this
   * edition doesn't offer it: the settings page has no danger zone (the
   * decision of 2026-12-16 scoped it to the hosted live terminal; the api's
   * `/account/*` answers 404 elsewhere anyway)
   */
  ACCOUNT_DELETION: AccountDeletionEdition | null;
}

export interface AccountDeletionEdition {
  /**
   * Extra `<li>` lines for the confirmation dialog, rendered from the
   * preview's opaque `edition` field (hosted: unpaid ledger amounts); null
   * = none
   */
  Notice: ComponentType<{ data: unknown }> | null;
}

/** Both render text only; the open-source card / banner lay them out */
export interface PaperLiveOffer {
  /** Sentence appended to the card's description */
  CardLine: ComponentType;
  /** Content of the tooltip on the banner's 「回实盘」 link */
  TipText: ComponentType;
}
