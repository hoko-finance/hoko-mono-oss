import { cn } from '@hoko/ui';
import { Check } from 'lucide-react';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { LEGAL_URLS } from '@/lib/legal';
import { IS_PAPER_HOST } from '@/lib/paper-mode';

/**
 * Checkbox for terms of service + risk disclaimer + privacy policy. Shared
 * by the login page and the "重新同意" (Re-consent) page.
 *
 * One checkbox covers three documents (each must be openable): splitting
 * into several checkboxes doesn't make users read more carefully, it just
 * adds clicks. The privacy policy was added in #869 — anti-fraud started
 * collecting hashes of device and network info, which is new personal-data
 * processing requiring explicit consent, not just publication on the site.
 * The terms text lives on the marketing site (in the hosted edition's site
 * app; this app only links out); all three share one version number
 * (LEGAL_TERMS_VERSION in @hoko/schemas).
 */
export function LegalConsentCheckbox({
  checked,
  onChange,
  className,
  paper = IS_PAPER_HOST,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  className?: string;
  /** The paper host's wording (a parameter so tests can render both) */
  paper?: boolean;
}) {
  // The paper host trades perps only, so its risk sentence leaves options
  // out (#1930); the documents and the consent are the same. By host, not
  // trading mode (epic #2346): one consent covers the person on this
  // origin, and a live-host user can switch back to live trading at any
  // time without consenting again, so on the live host the sentence must
  // cover live trading even while the page is in paper mode
  const sentence = paper
    ? 'auth-i-have-read-agree-terms-disclaimer-privacy-paper'
    : 'auth-i-have-read-agree-terms-disclaimer-privacy';
  return (
    <label
      className={cn(
        'flex cursor-pointer items-start gap-2.5 text-left text-muted-foreground text-xs leading-[1.7]',
        className,
      )}
    >
      <input
        type='checkbox'
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className='peer sr-only'
      />
      <span
        aria-hidden
        className={cn(
          'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
          'peer-focus-visible:ring-2 peer-focus-visible:ring-ring',
          checked
            ? 'border-primary bg-primary text-primary-foreground'
            : 'border-input bg-background',
        )}
      >
        {checked ? <Check size={12} strokeWidth={3} /> : null}
      </span>
      <span>
        {tNodes(sentence, {
          terms: (
            <LegalLink href={LEGAL_URLS.terms}>
              {t('auth-terms-service')}
            </LegalLink>
          ),
          disclaimer: (
            <LegalLink href={LEGAL_URLS.disclaimer}>
              {t('auth-risk-disclaimer')}
            </LegalLink>
          ),
          privacy: (
            <LegalLink href={LEGAL_URLS.privacy}>
              {t('auth-privacy-policy')}
            </LegalLink>
          ),
        })}
      </span>
    </label>
  );
}

/**
 * Terms links open in a new tab: if checking the box on the login page and
 * then clicking the terms navigated the whole page away, the check would be
 * gone on return (the login-page check is pure frontend state, not
 * persisted before login succeeds). The text is on the marketing site,
 * hence an external link.
 */
function LegalLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target='_blank'
      rel='noreferrer noopener'
      onClick={(e) => e.stopPropagation()}
      className='text-foreground underline underline-offset-2 hover:text-primary'
    >
      {children}
    </a>
  );
}
