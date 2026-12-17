import type { EditionServiceLinks } from '@/edition-types';
import type { MessageKey } from '@/i18n';

/**
 * The desktop status bar's small links (#1857, Discussion #1773 item 5), in
 * display order.
 *
 * Only links that exist today (12-01): no help docs or Telegram yet — a
 * link that opens nothing is worse than no link. Risk disclosure is a link
 * to the public site's disclaimer, not a sentence in the bar (user's call:
 * a sentence would take ~200px from the watchlist strip).
 *
 * Status page and mailbox come from the edition seam and are absent in the
 * open-source edition; the legal pages are open-source and always listed.
 */
export interface StatusBarLink {
  key: 'status' | 'terms' | 'privacy' | 'disclaimer' | 'contact';
  label: MessageKey;
  href: string;
  /** mailto: opens the mail client; everything else a new tab */
  external: boolean;
}

export function statusBarLinks(
  service: EditionServiceLinks | null,
  legal: { terms: string; privacy: string; disclaimer: string },
): StatusBarLink[] {
  return [
    ...(service
      ? [
          {
            key: 'status' as const,
            label: 'shell-service-status' as const,
            href: service.statusPage,
            external: true,
          },
        ]
      : []),
    {
      key: 'terms',
      label: 'shell-terms',
      href: legal.terms,
      external: true,
    },
    {
      key: 'privacy',
      label: 'shell-privacy',
      href: legal.privacy,
      external: true,
    },
    {
      key: 'disclaimer',
      label: 'shell-risk-disclosure',
      href: legal.disclaimer,
      external: true,
    },
    ...(service
      ? [
          {
            key: 'contact' as const,
            label: 'shell-contact-us' as const,
            href: `mailto:${service.supportEmail}`,
            external: false,
          },
        ]
      : []),
  ];
}
