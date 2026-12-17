import type { TpslTemplateUpsert } from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { api } from '@/lib/api';

/**
 * Template edit propagation (P5). Three intents = three entry points; **the
 * same PUT must not change meaning depending on whether some parameter is
 * present**:
 * - `PUT /templates/{id}` = new orders only;
 * - `POST /{id}/propagate-with-edit` = edit and sync (one transaction, 202);
 * - `POST /{id}/propagate` = propagate an already-edited template afterwards.
 *
 * `expectedVersion` means different things in the two: in with-edit it's
 * "**the old version I saw**" (the CAS precondition), in propagate it's
 * "**the version I want to propagate**" (must equal the current version).
 */

export interface InflightOrderRow {
  localOrderId: string;
  symbol: string;
  legs: number;
}

export interface InflightSummary {
  count: number;
  /**
   * Start of the next page (inclusive): pass back to `fetchInflightPage` as is
   * to continue; absent when there are no more
   */
  cursor?: string;
  orders: InflightOrderRow[];
  excluded: {
    triggered: number;
    tpslCanceled: number;
    noLegs: number;
    exchangeAttached: number;
    /**
     * In-flight perp orders: judged in flight but the propagation worker won't
     * change them (it only plans options, audit W-L3). Optional: older api
     * versions don't send this field.
     */
    perpUnsupported?: number;
  };
}

/**
 * Ask once before submitting an edit: N=0 PUTs directly, only N>0 shows the
 * three-way choice
 */
export function useTemplateInflight(templateId: string | undefined) {
  return useQuery({
    queryKey: ['template-inflight', templateId],
    enabled: Boolean(templateId),
    staleTime: 5_000,
    queryFn: async (): Promise<InflightSummary> => {
      const res = await api.templates[':id'].inflight.$get({
        param: { id: templateId as string },
        query: {},
      });
      if (!res.ok) throw new Error(t('tpsl-could-not-fetch-orders-flight'));
      return (await res.json()) as InflightSummary;
    },
  });
}

/**
 * Next page: pass the previous page's `cursor` back as is.
 *
 * The dialog shows only the first 50 by default (**propagation isn't
 * truncated**; all `count` orders are still synced), but "showing the first
 * 50" can't be a dead end — a heavy user who wants to check order #51 must be
 * able to see it. fetch rather than useQuery: this is a one-off append the
 * user clicked for, needing no cache key or invalidation policy.
 */
export async function fetchInflightPage(
  templateId: string,
  cursor: string,
): Promise<InflightSummary> {
  const res = await api.templates[':id'].inflight.$get({
    param: { id: templateId },
    query: { cursor },
  });
  if (!res.ok) throw new Error(t('tpsl-could-not-fetch-orders-flight'));
  return (await res.json()) as InflightSummary;
}

const PROPAGATE_ERROR_TEXT: Record<string, string> = {
  template_version_conflict: t(
    'tpsl-strategy-changed-elsewhere-refresh-try-again',
  ),
  precondition_required: t('tpsl-page-out-date-refresh-try-again'),
  propagation_in_progress: t('tpsl-previous-sync-has-not-finished-check'),
  run_not_retryable: t('tpsl-sync-has-finished-abandoned-cannot-retried'),
  run_not_abandonable: t('tpsl-sync-has-finished'),
  not_found: t('tpsl-strategy-no-longer-exists'),
};

async function unwrapPropagate<T>(res: {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}): Promise<T> {
  const body = (await res.json().catch(() => undefined)) as
    | Record<string, unknown>
    | undefined;
  if (!res.ok || (body && 'error' in body)) {
    const code = body?.error as string | undefined;
    throw new Error(
      (code && PROPAGATE_ERROR_TEXT[code]) ??
        t('tpsl-operation-failed-please-try-again-shortly'),
    );
  }
  return body as T;
}

interface Accepted {
  runId: string;
  templateVersion: number;
  items: number;
}

/**
 * Edit and sync: change the template + create a run in one transaction; poll
 * the run after getting 202
 */
export function usePropagateWithEdit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['tpsl_propagate'],
    mutationFn: async (args: {
      templateId: string;
      expectedVersion: number;
      input: TpslTemplateUpsert;
    }) =>
      unwrapPropagate<Accepted>(
        await api.templates[':id']['propagate-with-edit'].$post({
          param: { id: args.templateId },
          json: { ...args.input, expectedVersion: args.expectedVersion },
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tpsl-templates'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/**
 * Progress polling: execution really runs asynchronously in another process,
 * which is when polling makes sense
 */
export function usePropagationRun(runId: string | undefined) {
  return useQuery({
    queryKey: ['propagation-run', runId],
    enabled: Boolean(runId),
    refetchInterval: (q) => {
      const s = (q.state.data as { status?: string } | undefined)?.status;
      return s === 'done' || s === 'abandoned' ? false : 2_000;
    },
    queryFn: async () => {
      const res = await api.templates.propagations[':runId'].$get({
        param: { runId: runId as string },
        query: {},
      });
      if (!res.ok) throw new Error(t('tpsl-could-not-fetch-sync-progress'));
      return (await res.json()) as {
        runId: string;
        status: string;
        counts: Record<string, number>;
        items: {
          localOrderId: string;
          status: string;
          error?: string;
          partial?: boolean;
        }[];
      };
    },
  });
}

export function useRetryPropagation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['tpsl_propagate_retry'],
    mutationFn: async (runId: string) =>
      unwrapPropagate<{ ok: true }>(
        await api.templates.propagations[':runId'].retry.$post({
          param: { runId },
        }),
      ),
    onSuccess: (_r, runId) => {
      void queryClient.invalidateQueries({
        queryKey: ['propagation-run', runId],
      });
      toast.success(t('tpsl-requeued'));
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

export function useAbandonPropagation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['tpsl_propagate_abandon'],
    mutationFn: async (runId: string) =>
      unwrapPropagate<{ ok: true }>(
        await api.templates.propagations[':runId'].abandon.$post({
          param: { runId },
        }),
      ),
    onSuccess: (_r, runId) => {
      void queryClient.invalidateQueries({
        queryKey: ['propagation-run', runId],
      });
      toast.info(t('tpsl-sync-abandoned'));
    },
    onError: (e: Error) => toast.error(e.message),
  });
}
