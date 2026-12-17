import { useEffect } from 'react';
import { useParams } from 'react-router-dom';
import { t } from '@/i18n';
import { LEGAL_URLS } from '@/lib/legal';

/**
 * Fallback redirect from the old in-app path `/legal/:doc` → the text on
 * the marketing site.
 *
 * The terms text has moved wholesale to the marketing site (the hosted
 * edition's site app), and every in-app entry links out directly; this
 * route only catches historical links (user bookmarks, addresses left by
 * previously opened tabs, external references). Unknown docs behave like
 * the old page and fall back to the terms of service.
 */
export function LegalRedirect() {
  const { doc } = useParams();
  const href =
    doc && doc in LEGAL_URLS
      ? LEGAL_URLS[doc as keyof typeof LEGAL_URLS]
      : LEGAL_URLS.terms;

  useEffect(() => {
    // replace: after leaving, the browser back button shouldn't land on this
    // blank relay page again
    window.location.replace(href);
  }, [href]);

  return (
    <div className='flex min-h-60 items-center justify-center text-muted-foreground text-xs'>
      {t('shell-taking-full-document')}
    </div>
  );
}
