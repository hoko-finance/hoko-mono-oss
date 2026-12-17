import type {
  TradePlaybookSummary,
  TradePlaybookUpdateRequest,
  TradePlaybookView,
} from '@hoko/schemas';
import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from './api';

/**
 * Trade playbooks over `/trade-playbooks` (#2081, panel #2083): the list,
 * one playbook, and the writes. The autosave queue on top of `putPlaybook`
 * is in components/trade-playbook/playbook-saver.ts.
 */

export const PLAYBOOK_LIST_KEY = ['trade-playbooks'] as const;
export const playbookKey = (id: string) => ['trade-playbook', id] as const;

/** The playbook is gone (deleted on another device) or was never the user's */
export class PlaybookNotFoundError extends Error {
  constructor() {
    super(t('trade-playbook-not-found'));
    this.name = 'PlaybookNotFoundError';
  }
}

const playbooks = () => api['trade-playbooks'];

/** Newest first, as the server orders it; kept that way after local edits */
export function sortPlaybooks(
  list: readonly TradePlaybookSummary[],
): TradePlaybookSummary[] {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function useTradePlaybooks(enabled = true) {
  return useQuery({
    queryKey: PLAYBOOK_LIST_KEY,
    enabled,
    queryFn: async ({ signal }) => {
      const res = await playbooks().$get(undefined, queryInit(signal));
      if (res.status !== 200) throw new Error(`playbooks ${res.status}`);
      return (await res.json()).playbooks;
    },
  });
}

export function useTradePlaybook(id: string | null) {
  return useQuery({
    queryKey: playbookKey(id ?? ''),
    enabled: id !== null,
    queryFn: async ({ signal }) => {
      const res = await playbooks()[':id'].$get(
        { param: { id: id ?? '' } },
        queryInit(signal),
      );
      if (res.status === 404) throw new PlaybookNotFoundError();
      if (res.status !== 200) throw new Error(`playbook ${res.status}`);
      return (await res.json()) as TradePlaybookView;
    },
    // A 404 won't turn into a playbook by asking again
    retry: (n, e) => !(e instanceof PlaybookNotFoundError) && n < 3,
    // Another device's edits show up when the window regains focus, but
    // only while nothing local is unsaved (the panel decides, see
    // PlaybookPanel's adopt effect)
    refetchOnWindowFocus: true,
  });
}

/** What a `PUT` came back with, as the autosave queue needs it */
export type PutPlaybookResult =
  | { kind: 'ok'; playbook: TradePlaybookView }
  /** Someone saved since `baseUpdatedAt`; nothing was written */
  | { kind: 'conflict'; playbook: TradePlaybookView }
  | { kind: 'not-found' }
  /** Anything else (network, 429, 5xx, 400): worth a retry by hand */
  | { kind: 'error' };

/**
 * `PUT /trade-playbooks/{id}`. Never throws: a failed save is a state the
 * panel shows (with a retry), not an exception
 */
export async function putPlaybook(
  id: string,
  req: TradePlaybookUpdateRequest,
): Promise<PutPlaybookResult> {
  try {
    const res = await playbooks()[':id'].$put({ param: { id }, json: req });
    if (res.status === 200) {
      return { kind: 'ok', playbook: (await res.json()) as TradePlaybookView };
    }
    if (res.status === 409) {
      const body = (await res.json()) as { playbook: TradePlaybookView };
      return { kind: 'conflict', playbook: body.playbook };
    }
    if (res.status === 404) return { kind: 'not-found' };
    return { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

/**
 * A saved (or freshly read) version into the cache: the detail as is, and
 * the list row's title / time with the list re-sorted — refetching the list
 * after every autosave would be a request a second while typing
 */
export function cachePlaybook(qc: QueryClient, p: TradePlaybookView): void {
  qc.setQueryData(playbookKey(p.id), p);
  qc.setQueryData<TradePlaybookSummary[]>(PLAYBOOK_LIST_KEY, (list) => {
    if (!list) return list;
    const row = { id: p.id, title: p.title, updatedAt: p.updatedAt };
    const others = list.filter((r) => r.id !== p.id);
    return sortPlaybooks([row, ...others]);
  });
}

/** The cap was reached (409 `playbook_limit`) */
export class PlaybookLimitError extends Error {
  constructor(readonly limit: number) {
    super(t('trade-playbook-limit', { limit: String(limit) }));
    this.name = 'PlaybookLimitError';
  }
}

/**
 * `POST /trade-playbooks`. Not retried (`retry: 0`): an unknown outcome
 * resent would make two playbooks
 */
export function useCreatePlaybook() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['trade_playbook_create'],
    retry: 0,
    mutationFn: async (title: string) => {
      const res = await playbooks().$post({ json: { title } });
      if (res.status === 201) return (await res.json()) as TradePlaybookView;
      if (res.status === 409) {
        const body = (await res.json()) as { limit: number };
        throw new PlaybookLimitError(body.limit);
      }
      throw new Error(t('trade-playbook-create-failed'));
    },
    onSuccess: (p) => cachePlaybook(qc, p),
  });
}

/** `DELETE /trade-playbooks/{id}`; a 404 (already gone) counts as done */
export function useDeletePlaybook() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['trade_playbook_delete'],
    retry: 0,
    mutationFn: async (id: string) => {
      const res = await playbooks()[':id'].$delete({ param: { id } });
      if (res.status !== 200 && res.status !== 404) {
        throw new Error(t('trade-playbook-delete-failed'));
      }
      return id;
    },
    onSuccess: (id) => {
      qc.setQueryData<TradePlaybookSummary[]>(PLAYBOOK_LIST_KEY, (list) =>
        list?.filter((r) => r.id !== id),
      );
      qc.removeQueries({ queryKey: playbookKey(id) });
    },
  });
}
