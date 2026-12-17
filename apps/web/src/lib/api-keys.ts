import type {
  ApiKeyCreated,
  ApiKeyCreateRequest,
  ApiKeyView,
} from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from './api';

/**
 * Hoko API Keys over `/api-keys` (#2184, backend #2182): the list, create
 * and revoke behind the settings page's "Hoko API Key" section.
 */

export const API_KEYS_KEY = ['api-keys'] as const;

const apiKeys = () => api['api-keys'];

/** Includes expired-but-unrevoked keys (they still count toward the cap) */
export function useApiKeys() {
  return useQuery({
    queryKey: API_KEYS_KEY,
    queryFn: async ({ signal }) => {
      const res = await apiKeys().$get(undefined, queryInit(signal));
      if (res.status !== 200) throw new Error(`api-keys ${res.status}`);
      return (await res.json()).keys as ApiKeyView[];
    },
  });
}

/** Expired but not revoked: listed as such, the agent API refuses it */
export function apiKeyExpired(k: ApiKeyView, now = Date.now()): boolean {
  return k.expiresAt !== null && k.expiresAt <= now;
}

export type CreateApiKeyResult =
  | { kind: 'ok'; created: ApiKeyCreated }
  /** 409 `api_key_limit`: the list on screen was stale */
  | { kind: 'limit'; limit: number }
  | { kind: 'error'; message: string };

/**
 * `POST /api-keys`. A plain function on purpose, not a `useMutation`: a
 * mutation keeps its result in the MutationCache (data + devtools, for
 * `gcTime` after the dialog is gone), and the result here is the one and
 * only copy of the plaintext key. The caller holds it in component state,
 * which dies with the dialog. Never retried: an unknown outcome resent
 * would mint a second key. Never throws.
 */
export async function createApiKey(
  req: ApiKeyCreateRequest,
): Promise<CreateApiKeyResult> {
  try {
    const res = await apiKeys().$post({ json: req });
    if (res.status === 201) {
      return { kind: 'ok', created: (await res.json()) as ApiKeyCreated };
    }
    if (res.status === 409) {
      const body = (await res.json()) as { limit: number };
      return { kind: 'limit', limit: body.limit };
    }
    // The rate limiter answers before the route, so 429 isn't in its types
    if ((res.status as number) === 429) {
      return { kind: 'error', message: t('api-key-create-rate-limited') };
    }
    return { kind: 'error', message: t('api-key-create-failed') };
  } catch {
    return { kind: 'error', message: t('api-key-create-failed') };
  }
}

/** `DELETE /api-keys/{id}`; a 404 (already revoked / gone) counts as done */
export function useRevokeApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['api_key_revoke'],
    retry: 0,
    mutationFn: async (id: string) => {
      const res = await apiKeys()[':id'].$delete({ param: { id } });
      if (res.status !== 200 && res.status !== 404) {
        throw new Error(t('api-key-revoke-failed'));
      }
      return id;
    },
    onSuccess: (id) => {
      qc.setQueryData<ApiKeyView[]>(API_KEYS_KEY, (list) =>
        list?.filter((k) => k.id !== id),
      );
    },
  });
}
