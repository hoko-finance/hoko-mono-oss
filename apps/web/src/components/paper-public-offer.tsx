import type { PaperLiveOffer } from '@/edition-types';

/**
 * The open-source edition's half of the paper host's fee offer
 * (edition seam `PaperLiveOffer`, edition.oss.tsx): none. A self-hosted
 * copy points its 「回实盘」 at whatever live terminal it was configured
 * with, which promises nothing about fees.
 *
 * The paper edition (`oss:export --edition paper`) swaps in
 * `paper-public-offer.paper.tsx`: that export is what runs Hoko's own
 * public paper host, whose live terminal is Hoko Terminal and does offer
 * the cashback. The hosted build never reads this file — its edition.tsx
 * carries the live-split version (cloud/components/paper-live-offer.tsx).
 */
export const PAPER_PUBLIC_OFFER: PaperLiveOffer | null = null;
