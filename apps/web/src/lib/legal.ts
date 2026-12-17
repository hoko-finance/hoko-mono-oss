import { LEGAL_TERMS_VERSION } from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { currentLang, t } from '@/i18n';
import { api, queryInit } from '@/lib/api';

export { LEGAL_TERMS_VERSION };

/**
 * The single source of the terms text: three static pages on the public
 * site (the hosted edition's website app).
 *
 * The app no longer ships its own terms pages — there's one copy of the
 * text, on the public-facing site, readable without logging in. All in-app
 * references link out to it by absolute URL, always in a new tab (see each
 * call site).
 *
 * `?lang=` can't be omitted: the public site is bilingual too, and without
 * this parameter the version you land on may not match the app's current
 * language. It follows the app language rather than being hard-coded — a
 * user on the English UI opening the terms and getting Chinese text directly
 * contradicts "the terms must be understandable". The parameter is parsed
 * and remembered by the site's LangProvider.
 *
 * Evaluating once at module level is enough: switching language does a full
 * page reload (see setLang in i18n/index.ts).
 */
const LEGAL_LANG = currentLang();

/**
 * `www.`, not the apex: the macOS Safari "Add to Dock" web app (scope
 * app.hoko.finance/) treats the parent domain hoko.finance as its own and
 * opens these target=_blank links as a second, chrome-less app window,
 * while a sibling subdomain (status.hoko.finance) goes to the default
 * browser (user's screen recording, 12-01). www.hoko.finance is GitHub
 * Pages' 301 to the apex keeping path and query, so the redirect happens in
 * the browser. The trailing slash is the site's canonical form — without it
 * there's a second 301. Every in-app link to the public site goes through
 * this origin (the status bar's product logo too, #2351) for the same reason.
 */
const LEGAL_ORIGIN = 'https://www.hoko.finance';

/**
 * The public site's home page, in the app's language (`?lang=`, same reason
 * as the terms links above): where the status bar's product logo opens
 * (#2351)
 */
export const HOKO_SITE_URL = `${LEGAL_ORIGIN}/?lang=${LEGAL_LANG}`;

export const LEGAL_URLS = {
  terms: `${LEGAL_ORIGIN}/legal/terms/?lang=${LEGAL_LANG}`,
  disclaimer: `${LEGAL_ORIGIN}/legal/disclaimer/?lang=${LEGAL_LANG}`,
  privacy: `${LEGAL_ORIGIN}/legal/privacy/?lang=${LEGAL_LANG}`,
} as const;

/**
 * Local trace of the login-page checkbox.
 *
 * Why it's needed: the checkbox happens **before login** (no identity yet, so
 * nothing can be persisted), and Privy's OAuth login navigates the whole page
 * away and back, losing all React state. Kept in localStorage, so after
 * returning and logging in, ConsentGate automatically sends one POST — the
 * user doesn't have to tick it again after login.
 * The server record is the only source of truth; this is just the carrier
 * for "ticked a moment ago".
 */
const ACCEPTED_KEY = 'hoko-terms-accepted';

export function rememberAcceptedTerms(version: string): void {
  try {
    localStorage.setItem(ACCEPTED_KEY, version);
  } catch {
    // Private mode / storage disabled: degrades to ticking again after login,
    // no impact on usability
  }
}

export function readAcceptedTerms(): string | null {
  try {
    return localStorage.getItem(ACCEPTED_KEY);
  } catch {
    return null;
  }
}

/** Terms consent status (GET /onboarding/consent) */
export function useLegalConsent() {
  return useQuery({
    queryKey: ['legal-consent'],
    queryFn: async ({ signal }) => {
      // The timeout fallback is mandatory: this query sits behind
      // ConsentGate's full-screen loading state; hanging = the whole site
      // stuck on a blank loading screen (failure lets the user through,
      // hanging doesn't)
      const res = await api.onboarding.consent.$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('auth-failed-load-consent-status'));
      return res.json();
    },
    // Consent is a one-time action, asked once per visit; changes are written
    // straight back to the cache by the mutation
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
}

/** Submit consent (POST /onboarding/consent) */
export function useAcceptLegalConsent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (version: string) => {
      // An idempotent write (resubmitting the same version has no side
      // effects), so a timeout is safe: ConsentGate's automatic re-record
      // hangs on this mutation's result, and a hanging request would keep the
      // full-screen "加载中" (Loading) up forever; once the timeout turns into
      // a failure, it falls to the manual checkbox screen, where the user can
      // retry
      const res = await api.onboarding.consent.$post(
        { json: { version } },
        { init: { signal: AbortSignal.timeout(10_000) } },
      );
      if (!res.ok) throw new Error(t('auth-failed-submit-consent'));
      return res.json();
    },
    onSuccess: (data) => {
      rememberAcceptedTerms(data.acceptedVersion ?? LEGAL_TERMS_VERSION);
      queryClient.setQueryData(['legal-consent'], data);
    },
  });
}
