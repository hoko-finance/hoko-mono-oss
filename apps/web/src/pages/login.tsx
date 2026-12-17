import { LEGAL_TERMS_VERSION } from '@hoko/schemas';
import { AlertTriangle, Mail } from 'lucide-react';
import { type ComponentType, useEffect, useState } from 'react';
import { LanguageSwitch } from '@/components/language-toggle';
import { LegalConsentCheckbox } from '@/components/legal-consent';
import { HOST } from '@/host-edition';
import { t } from '@/i18n';
import { useAuth, useSessionStore } from '@/lib/auth';
import { rememberAcceptedTerms } from '@/lib/legal';
import { loginMethodsHint } from '@/lib/login-hint';
import { BRAND, type ProductBrand } from '@/lib/product-brand';

/**
 * Login/sign-up page (replaces the whole site when not logged in, see
 * components/auth-gate.tsx).
 *
 * Login methods are hosted by the Privy modal (email / Google / X, see
 * providers.tsx); this page handles only two things: ① branding and
 * expectations; ② the checkbox for the terms of service and risk disclaimer —
 * checking it is a precondition for opening the login modal (the Privy modal
 * is third-party UI and can't hold our own checkbox, so we gate in front of
 * it).
 *
 * The checkbox result is first written to localStorage: OAuth login navigates
 * the whole page away and back, losing all React state; on return,
 * ConsentGate uses it to back-fill the server automatically (see
 * lib/legal.ts).
 *
 * The language switcher sits in the most prominent spot on this page (top
 * right) rather than only the one in the top bar: the login page is outside
 * Layout, so the top bar isn't even rendered — someone who can't read the
 * current language would have no second way in on this screen.
 */
export function LoginPage({
  brand = BRAND,
  Footer = HOST.LoginFooter,
}: {
  /** This host's name and marks (#1926); a prop so tests can render both */
  brand?: ProductBrand;
  /** The paper host's 「已有交易所账户？前往 Hoko Terminal」 line */
  Footer?: ComponentType | null;
} = {}) {
  const { login, ready } = useAuth();
  const expired = useSessionStore((s) => s.expired);
  const [accepted, setAccepted] = useState(false);
  /**
   * This page may render **before** the Privy SDK is ready (AuthGate's
   * first-page LCP optimization). At that point `login()` can't open the
   * modal, so record "it was clicked" and replay that click for the user once
   * `ready` — rather than disabling the button: users can't tell why it won't
   * respond and just assume the page is broken.
   */
  const [loginQueued, setLoginQueued] = useState(false);
  useEffect(() => {
    if (!ready || !loginQueued) return;
    setLoginQueued(false);
    login();
  }, [ready, loginQueued, login]);

  const onLogin = () => {
    if (!accepted) return;
    rememberAcceptedTerms(LEGAL_TERMS_VERSION);
    if (ready) login();
    else setLoginQueued(true);
  };

  return (
    <div className='relative flex min-h-dvh items-center justify-center px-6 pt-[calc(3rem+env(safe-area-inset-top))] pb-[calc(3rem+env(safe-area-inset-bottom))]'>
      <div className='absolute top-[calc(1rem+env(safe-area-inset-top))] right-4'>
        <LanguageSwitch />
      </div>
      <div className='w-full max-w-100'>
        <div className='mb-8 text-center'>
          <img
            src={brand.logo}
            alt='Hoko'
            className='mx-auto mb-5 size-13 rounded-xl'
          />
          <h1 className='mb-2.5 font-bold text-[24px] tracking-[0.02em]'>
            {brand.name}
          </h1>
          <p className='text-[14px] text-muted-foreground leading-[1.7]'>
            {t(brand.loginTagline[0])}
            <br />
            {t(brand.loginTagline[1])}
          </p>
        </div>

        {expired ? (
          <div className='mb-5 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-3 text-warning text-xs leading-[1.7]'>
            <AlertTriangle size={14} className='mt-0.5 shrink-0' />
            <span>{t('auth-session-has-expired-idle-too-long')}</span>
          </div>
        ) : null}

        <LegalConsentCheckbox
          checked={accepted}
          onChange={setAccepted}
          className='mb-5 rounded-lg border border-input bg-card px-3.5 py-3'
        />

        <button
          type='button'
          onClick={onLogin}
          disabled={!accepted || loginQueued}
          className='mb-3 flex w-full items-center justify-center gap-2 rounded-[10px] bg-primary py-4 font-bold text-[16px] text-primary-foreground transition-[filter,opacity] hover:brightness-108 disabled:cursor-not-allowed disabled:opacity-45'
        >
          <Mail size={17} />
          {loginQueued ? t('shell-loading') : t('auth-log-sign-up')}
        </button>
        <p className='text-center text-faint text-xs leading-[1.7]'>
          {accepted
            ? loginMethodsHint()
            : t('auth-please-read-accept-terms-above-first')}
        </p>
        {Footer && <Footer />}
      </div>
    </div>
  );
}
