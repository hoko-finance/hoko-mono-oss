import type {
  OAuthAuthRequestView,
  OAuthGrantView,
  OAuthScope,
} from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from './api';

/**
 * The web side of the remote MCP's OAuth (#2202, API #2201): the consent
 * page reads / approves / denies a pending authorization request, the
 * settings page lists and revokes grants. All Privy-authenticated through
 * the same `api` client as every other page (the server's CSRF argument in
 * routes/oauth-consent.ts rests on the bearer header that client attaches).
 */

const oauth = () => api.oauth;

/**
 * Why a request can't be decided any more, from the API's 404 / 409 / 410.
 * `missing`: the URL carries no (well-formed) `req` at all — not worth a
 * round trip, and the server would only answer 400.
 */
export type OAuthRequestGone =
  | 'missing'
  | 'not_found'
  | 'request_not_pending'
  | 'request_expired';

export type OAuthRequestState =
  | { kind: 'ok'; view: OAuthAuthRequestView }
  | { kind: 'gone'; reason: OAuthRequestGone };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The request id from `?req=`, or null when absent / not a uuid */
export function consentRequestId(search: string): string | null {
  const id = new URLSearchParams(search).get('req');
  return id && UUID_RE.test(id) ? id : null;
}

function goneFromStatus(status: number): OAuthRequestGone | null {
  if (status === 404 || status === 400) return 'not_found';
  if (status === 409) return 'request_not_pending';
  if (status === 410) return 'request_expired';
  return null;
}

/**
 * The pending request's view. 404 / 409 / 410 are answers, not failures:
 * they resolve as `gone` (no retry, no error line) so the page can say why
 * and show no buttons. Anything else throws and gets the usual retry line.
 *
 * Not refetched on focus: the page's decision must stay on what the user
 * read, and after approving to a custom-scheme redirect the tab stays open —
 * a refetch there would answer 409 and repaint a finished flow as an error.
 */
export function useOAuthRequest(id: string | null) {
  return useQuery({
    queryKey: ['oauth-request', id],
    enabled: id !== null,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }): Promise<OAuthRequestState> => {
      if (id === null) return { kind: 'gone', reason: 'missing' };
      const res = await oauth().requests[':id'].$get(
        { param: { id } },
        queryInit(signal),
      );
      if (res.status === 200) return { kind: 'ok', view: await res.json() };
      const gone = goneFromStatus(res.status);
      if (gone) return { kind: 'gone', reason: gone };
      throw new Error(`oauth request ${res.status}`);
    },
  });
}

export type ConsentDecisionResult =
  | { kind: 'redirect'; redirectTo: string }
  | { kind: 'gone'; reason: OAuthRequestGone }
  | { kind: 'error'; message: string };

/**
 * What the approve body carries. `read` always (the server adds it anyway,
 * sending it keeps the body honest); `read:notes` only when the user ticked
 * it — whatever the app requested. `offline_access` is never sent: every
 * grant gets refresh tokens, there is nothing for the user to decide.
 */
export function approvedScopes(notes: boolean): OAuthScope[] {
  return notes ? ['read', 'read:notes'] : ['read'];
}

/**
 * Approve / deny. Plain functions, not `useMutation`: the approve answer's
 * `redirectTo` carries the authorization code, and a mutation would keep it
 * in the MutationCache for `gcTime` after the browser has left. Never
 * retried (an unknown outcome resent answers 409, which the page shows as
 * "already handled" — truthful). Never throws.
 */
export async function decideConsent(
  id: string,
  decision: { approve: true; notes: boolean } | { approve: false },
): Promise<ConsentDecisionResult> {
  try {
    const req = oauth().requests[':id'];
    const res = decision.approve
      ? await req.approve.$post({
          param: { id },
          json: { scopes: approvedScopes(decision.notes) },
        })
      : await req.deny.$post({ param: { id } });
    if (res.status === 200) {
      const { redirectTo } = (await res.json()) as { redirectTo: string };
      return { kind: 'redirect', redirectTo };
    }
    const gone = goneFromStatus(res.status);
    if (gone) return { kind: 'gone', reason: gone };
    return { kind: 'error', message: t('oauth-consent-action-failed') };
  } catch {
    return { kind: 'error', message: t('oauth-consent-action-failed') };
  }
}

export const OAUTH_GRANTS_KEY = ['oauth-grants'] as const;

export function useOAuthGrants() {
  return useQuery({
    queryKey: OAUTH_GRANTS_KEY,
    queryFn: async ({ signal }) => {
      const res = await oauth().grants.$get(undefined, queryInit(signal));
      if (res.status !== 200) throw new Error(`oauth grants ${res.status}`);
      return (await res.json()).grants as OAuthGrantView[];
    },
  });
}

/** `DELETE /oauth/grants/{id}`; a 404 (already revoked / gone) counts as done */
export function useRevokeOAuthGrant() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['oauth_grant_revoke'],
    retry: 0,
    mutationFn: async (id: string) => {
      const res = await oauth().grants[':id'].$delete({ param: { id } });
      if (res.status !== 200 && res.status !== 404) {
        throw new Error(t('oauth-apps-revoke-failed'));
      }
      return id;
    },
    onSuccess: (id) => {
      qc.setQueryData<OAuthGrantView[]>(OAUTH_GRANTS_KEY, (list) =>
        list?.filter((g) => g.id !== id),
      );
    },
  });
}
