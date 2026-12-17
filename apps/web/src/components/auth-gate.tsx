import { LEGAL_TERMS_VERSION } from '@hoko/schemas';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Route, Routes } from 'react-router-dom';
import { LanguageSwitch } from '@/components/language-toggle';
import { LegalConsentCheckbox } from '@/components/legal-consent';
import { LegalRedirect } from '@/components/legal-redirect';
import { useSyncLanguage } from '@/hooks/use-sync-language';
import { HOST, hostRouteElement } from '@/host-edition';
import { t } from '@/i18n';
import { mayHavePrivySession, useAuth, useSessionStore } from '@/lib/auth';
import {
  readAcceptedTerms,
  useAcceptLegalConsent,
  useLegalConsent,
} from '@/lib/legal';
import { consentState } from '@/lib/legal-consent-state';
import { releasePushOnLogout } from '@/lib/notifications';
import { BRAND } from '@/lib/product-brand';
import { LoginPage } from '@/pages/login';
import { RegisterRedirectPage } from '@/pages/register-redirect';

/**
 * App-wide login guard: signed-out users are always sent to the login page;
 * after login the terms are confirmed; the app renders only once both pass.
 *
 * Why it guards outside Layout: Layout opens the WS connection and the top
 * bar fetches the account list; signed out, those requests are all 401s +
 * a reconnect storm. Swapping the whole app is cleaner than per-page guards.
 *
 * Routes still open when signed out:
 * - `/register/:exchange` — the exchange sign-up redirect
 *   (pages/register-redirect.tsx). It is shared outside the app (marketing
 *   site, social posts, the novice options page's "no account yet?" link)
 *   precisely to people who have no Hoko account yet; behind the gate they
 *   landed on the login page and the invite link was never reached. It only
 *   redirects to a configured external URL, touches no user data, so there's
 *   nothing to protect. Open-source path, so it lives here rather than in the
 *   edition seam;
 * - `EDITION_PUBLIC_ROUTES` from the edition seam (empty in the open-source
 *   edition; the hosted edition's reasons are in the seam implementation);
 * - old `/legal/*` paths — the text has moved to the marketing site, only a
 *   fallback redirect remains here (see legal-redirect.tsx). Terms links in
 *   the login page's checkbox copy now link out to the site directly,
 *   readable while signed out.
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const { enabled, ready, authenticated, logout } = useAuth();
  const expired = useSessionStore((s) => s.expired);
  const clearExpired = useSessionStore((s) => s.clearExpired);
  const accountDeleted = useSessionStore((s) => s.accountDeleted);
  const clearAccountDeleted = useSessionStore((s) => s.clearAccountDeleted);
  const queryClient = useQueryClient();
  // Judged once on the first frame only: afterwards the SDK writes/deletes
  // tokens itself, and by then `ready` is authoritative
  const [likelySignedOut] = useState(() => !mayHavePrivySession());

  // Timer for a Privy SDK that never becomes ready: SDK init needs to reach
  // Privy's service; when the network can't (restricted network / ad
  // blocker) or the PWA cached an old build, `ready` never comes and the
  // full-screen "加载中" (Loading) below waits forever. After the timeout,
  // switch to an explanation + reload; don't leave people stuck loading.
  const [readyTimedOut, setReadyTimedOut] = useState(false);
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setReadyTimedOut(true), 15_000);
    return () => clearTimeout(timer);
  }, [ready]);

  // 401 funnel: the server says the credential is no longer accepted, while
  // the local Privy state may still be "signed in". Force sign-out to align
  // both, clear caches carrying the old identity, and go back through the
  // login page. Caches are cleared even if the sign-out request itself
  // fails (network failure): staying in the app only keeps hitting 401, and
  // an incompletely cleared Privy local session gets overwritten on the
  // next successful login.
  useEffect(() => {
    if (!enabled || !expired || !authenticated) return;
    void logout()
      .catch(() => {})
      .finally(() => queryClient.clear());
  }, [enabled, expired, authenticated, logout, queryClient]);

  // Clear the expired marker once re-login succeeds, or the login page's
  // notice stays up forever. The criterion must be the "signed out → signed
  // in" transition: the frame where 401 was just set and sign-out hasn't
  // completed also satisfies `authenticated && expired`; looking only at
  // those two values would wipe the marker before the user ever sees the
  // login page — so the notice would never appear.
  const wasAuthenticated = useRef(authenticated);
  useEffect(() => {
    const justLoggedIn = authenticated && !wasAuthenticated.current;
    wasAuthenticated.current = authenticated;
    if (justLoggedIn) {
      clearExpired();
      // A new login starts clean; if it's still the deleted identity (its
      // Privy user not gone yet), its first request sets this again
      clearAccountDeleted();
    }
  }, [authenticated, clearExpired, clearAccountDeleted]);

  if (!ready) {
    if (readyTimedOut) return <AuthInitTimeoutScreen />;
    // Clearly no session on this device: don't wait on the SDK, draw the
    // login page first (home-page LCP; see mayHavePrivySession for why).
    // It's the same component as the signed-out branch below, so when the
    // SDK becomes ready and decides signed-out, the tree is unchanged and
    // doesn't remount — terms the user half-checked aren't cleared
    if (enabled && likelySignedOut) return <SignedOutRoutes />;
    return <FullScreenHint text={t('shell-loading')} />;
  }

  // Credential expired but sign-out not yet complete (or there's no login to
  // go to at all): the app shell is no longer rendered. Rendering it is
  // exactly the scenario this branch exists to kill — every panel failing
  // to load on its own, WS reconnecting over and over, and the only way out
  // hidden inside a shell that no longer works, leaving users stuck.
  // The login works but its account was deleted (#2333): not an expiry —
  // say so and offer the log-out (after which the same email registers a
  // new account, #2399). Checked before expiry so a stray 401 elsewhere
  // doesn't swap this explanation for the generic login page
  if (enabled && accountDeleted && authenticated) {
    return <AccountDeletedScreen />;
  }

  if (expired && authenticated) {
    return <SessionExpiredScreen enabled={enabled} />;
  }

  if (enabled && !authenticated) return <SignedOutRoutes />;

  return <ConsentGate>{children}</ConsentGate>;
}

function SignedOutRoutes() {
  return (
    <Routes>
      {HOST.editionPublicRoutes.map((r) => (
        <Route key={r.path} path={r.path} element={r.element} />
      ))}
      <Route
        path='/register/:exchange'
        element={hostRouteElement(
          '/register/:exchange',
          <RegisterRedirectPage />,
        )}
      />
      <Route path='/legal/:doc' element={<LegalRedirect />} />
      <Route path='*' element={<LoginPage />} />
    </Routes>
  );
}

/**
 * Terms consent gate: `acceptedVersion !== currentVersion` counts as not
 * accepted (new users, and existing users after a terms version bump, land
 * here).
 *
 * On the normal path users never see this page: checking the box on the
 * login page already wrote the version to localStorage, and after login it
 * is recorded on the server right here. Those who actually see it are
 * existing users after a terms revision, users on a new device with empty
 * localStorage, and local development under the dev fallback that never
 * went through the login page.
 */
function ConsentGate({ children }: { children: React.ReactNode }) {
  /**
   * Align account language with local. Mounted here rather than in Layout so
   * it goes out **in parallel** with the terms query: in Layout it would
   * wait until the terms gate passed, i.e. "app finishes drawing → discovers
   * the account language differs → full reload", a jolt users see on every
   * new device login. At this layer the reload happens on the "加载中"
   * (Loading) screen below, invisible to users.
   */
  useSyncLanguage();
  const { logout, enabled } = useAuth();
  const { data, isPending, isError } = useLegalConsent();
  const accept = useAcceptLegalConsent();
  const { mutate: acceptConsent } = accept;
  const [checked, setChecked] = useState(false);

  const state = data ? consentState(data, readAcceptedTerms()) : null;
  const settled = state === 'settled';
  // Just checked on the login page (including before an OAuth full-page
  // redirect): record it directly, don't gate again
  const preAccepted = state === 'pre_accepted';

  // Guarded by a ref rather than the mutation's status flag: there's one
  // more render between mutate() and isPending being set, so a status flag
  // would submit twice
  const autoSubmitted = useRef(false);
  useEffect(() => {
    if (!preAccepted || autoSubmitted.current) return;
    autoSubmitted.current = true;
    acceptConsent(LEGAL_TERMS_VERSION);
  }, [preAccepted, acceptConsent]);

  if (isPending) return <FullScreenHint text={t('shell-loading')} />;
  // If consent status can't be read (network/server failure), don't hard-
  // block the whole app: the checkbox already happened on the login page,
  // and gating again here would tie availability to a non-critical request.
  // It's re-checked on the next visit.
  if (isError || !data) return <>{children}</>;
  if (settled) return <>{children}</>;
  // If auto-recording fails (version already bumped / network failure), fall
  // through to manual checking below; don't get stuck loading
  if (preAccepted && !accept.isError)
    return <FullScreenHint text={t('shell-loading')} />;

  return (
    <div className='relative flex min-h-dvh items-center justify-center px-6 pt-[calc(3rem+env(safe-area-inset-top))] pb-[calc(3rem+env(safe-area-inset-bottom))]'>
      {/* These screens are all outside Layout, so the top-bar language
          switch isn't rendered yet — people who can't read the current
          language have no other entry on this screen, so each screen gets
          its own */}
      <div className='absolute top-[calc(1rem+env(safe-area-inset-top))] right-4'>
        <LanguageSwitch />
      </div>
      <div className='w-full max-w-100 text-center'>
        <img
          src={BRAND.logo}
          alt='Hoko'
          className='mx-auto mb-5 size-13 rounded-xl'
        />
        <h1 className='mb-2.5 font-bold text-[20px]'>
          {data.acceptedVersion
            ? t('auth-terms-have-updated')
            : t('auth-before-start-please-accept-terms')}
        </h1>
        <p className='mb-6 text-[13px] text-muted-foreground leading-[1.7]'>
          {data.acceptedVersion
            ? t('auth-terms-disclaimer-privacy-have-changed')
            : t('auth-trading-carries-substantial-risk-please-read')}
        </p>
        <LegalConsentCheckbox
          checked={checked}
          onChange={setChecked}
          className='mb-5 rounded-lg border border-input bg-card px-3.5 py-3'
        />
        {accept.isError ? (
          <p className='mb-3 text-destructive text-xs'>
            {t('auth-submission-failed-please-try-again')}
          </p>
        ) : null}
        <button
          type='button'
          disabled={!checked || accept.isPending}
          onClick={() => accept.mutate(data.currentVersion)}
          className='mb-3 w-full rounded-[10px] bg-primary py-4 font-bold text-[16px] text-primary-foreground transition-[filter,opacity] hover:brightness-108 disabled:cursor-not-allowed disabled:opacity-45'
        >
          {accept.isPending ? t('auth-submitting') : t('auth-accept-continue')}
        </button>
        {enabled ? (
          <button
            type='button'
            onClick={() => void releasePushOnLogout().then(() => logout())}
            className='text-muted-foreground text-xs hover:text-foreground'
          >
            {t('shell-log-out')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The account behind this login was deleted (#2333; the server answers
 * every authenticated request from this identity with 401
 * `account_deleted`). Only an explanation and the log-out: the deletion
 * removed the Privy user too (#2399), so logging in again with the same
 * email is a new identity and registers a new, empty account the normal
 * way. Seen with a token issued before the deletion, or when the Privy
 * deletion hasn't gone through yet (the server retries it on this request).
 */
function AccountDeletedScreen() {
  const { logout } = useAuth();
  const queryClient = useQueryClient();
  const clearAccountDeleted = useSessionStore((s) => s.clearAccountDeleted);
  const [pending, setPending] = useState(false);
  return (
    <div className='relative flex min-h-dvh items-center justify-center px-6 pt-[calc(3rem+env(safe-area-inset-top))] pb-[calc(3rem+env(safe-area-inset-bottom))]'>
      {/* These screens are all outside Layout, so the top-bar language
          switch isn't rendered yet */}
      <div className='absolute top-[calc(1rem+env(safe-area-inset-top))] right-4'>
        <LanguageSwitch />
      </div>
      <div className='w-full max-w-100 text-center'>
        <img
          src={BRAND.logo}
          alt='Hoko'
          className='mx-auto mb-5 size-13 rounded-xl'
        />
        <h1 className='mb-2.5 font-bold text-[20px]'>
          {t('account-deleted-title')}
        </h1>
        <p className='mb-6 text-[13px] text-muted-foreground leading-[1.7]'>
          {t('account-deleted-desc')}
        </p>
        <button
          type='button'
          disabled={pending}
          onClick={() => {
            setPending(true);
            void logout()
              .catch(() => {})
              .finally(() => {
                queryClient.clear();
                clearAccountDeleted();
                setPending(false);
              });
          }}
          className='w-full rounded-[10px] bg-primary py-4 font-bold text-[16px] text-primary-foreground transition-[filter,opacity] hover:brightness-108 disabled:cursor-not-allowed disabled:opacity-45'
        >
          {t('shell-log-out')}
        </button>
      </div>
    </div>
  );
}

/**
 * Fallback screen for an expired session.
 * - With login enabled this is only transitional: the effect above is
 *   signing out, after which the whole app becomes the login page (with an
 *   expiry notice);
 * - A dev fallback build can't offer a login entry — the server not having
 *   `ALLOW_DEV_FALLBACKS` on, or a build missing `VITE_PRIVY_APP_ID` making
 *   the frontend think it's in fallback mode, both land here. So at least
 *   state the reason and offer a reload: the most common case is the browser
 *   (PWA Service Worker) still using a cached old build, which a reload
 *   fixes.
 */
function SessionExpiredScreen({ enabled }: { enabled: boolean }) {
  if (enabled)
    return <FullScreenHint text={t('auth-session-expired-signing-out')} />;
  return (
    <div className='relative flex min-h-dvh items-center justify-center px-6 pt-[calc(3rem+env(safe-area-inset-top))] pb-[calc(3rem+env(safe-area-inset-bottom))]'>
      {/* These screens are all outside Layout, so the top-bar language
          switch isn't rendered yet — people who can't read the current
          language have no other entry on this screen, so each screen gets
          its own */}
      <div className='absolute top-[calc(1rem+env(safe-area-inset-top))] right-4'>
        <LanguageSwitch />
      </div>
      <div className='w-full max-w-100 text-center'>
        <img
          src={BRAND.logo}
          alt='Hoko'
          className='mx-auto mb-5 size-13 rounded-xl'
        />
        <h1 className='mb-2.5 font-bold text-[20px]'>
          {t('auth-session-expired')}
        </h1>
        <p className='mb-6 text-[13px] text-muted-foreground leading-[1.7]'>
          {t('auth-server-no-longer-accepts-these-credentials')}
        </p>
        <button
          type='button'
          onClick={() => location.reload()}
          className='w-full rounded-[10px] bg-primary py-4 font-bold text-[16px] text-primary-foreground transition-[filter] hover:brightness-108'
        >
          {t('auth-reload')}
        </button>
      </div>
    </div>
  );
}

/**
 * Fallback screen when the login service isn't ready before timeout.
 * Explains likely causes and offers a reload — the two most common (login
 * service temporarily unreachable, browser cached an old build) both have a
 * chance of recovering on reload. No auto-reload: when the network really
 * is blocked it would become an infinite refresh loop.
 */
function AuthInitTimeoutScreen() {
  return (
    <div className='relative flex min-h-dvh items-center justify-center px-6 pt-[calc(3rem+env(safe-area-inset-top))] pb-[calc(3rem+env(safe-area-inset-bottom))]'>
      {/* These screens are all outside Layout, so the top-bar language
          switch isn't rendered yet — people who can't read the current
          language have no other entry on this screen, so each screen gets
          its own */}
      <div className='absolute top-[calc(1rem+env(safe-area-inset-top))] right-4'>
        <LanguageSwitch />
      </div>
      <div className='w-full max-w-100 text-center'>
        <img
          src={BRAND.logo}
          alt='Hoko'
          className='mx-auto mb-5 size-13 rounded-xl'
        />
        <h1 className='mb-2.5 font-bold text-[20px]'>
          {t('auth-loading-timed-out')}
        </h1>
        <p className='mb-6 text-[13px] text-muted-foreground leading-[1.7]'>
          {t('auth-sign-service-taking-too-long-become')}
        </p>
        <button
          type='button'
          onClick={() => location.reload()}
          className='w-full rounded-[10px] bg-primary py-4 font-bold text-[16px] text-primary-foreground transition-[filter] hover:brightness-108'
        >
          {t('auth-reload')}
        </button>
      </div>
    </div>
  );
}

function FullScreenHint({ text }: { text: string }) {
  return (
    <div className='flex min-h-dvh items-center justify-center text-muted-foreground text-sm'>
      {text}
    </div>
  );
}
