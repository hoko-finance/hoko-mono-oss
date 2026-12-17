import { useQuery } from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';

/**
 * Onboarding task completion (GET /onboarding/tasks).
 * All three are judged by the server from current DB state; the frontend
 * only renders the checkmarks and progress.
 */
export function useOnboardingTasks() {
  return useQuery({
    queryKey: ['onboarding', 'tasks'],
    queryFn: async ({ signal }) => {
      const res = await api.onboarding.tasks.$get(undefined, queryInit(signal));
      if (!res.ok) throw new Error(t('auth-failed-load-getting-started-tasks'));
      return res.json();
    },
    // Tasks are mostly completed on other pages (binding/strategies/orders),
    // so re-check on returning to the workspace
    staleTime: 30_000,
  });
}
