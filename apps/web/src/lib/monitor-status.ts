import type { MonitorStatus, PlatformStatus } from '@hoko/schemas';
import { type MessageKey, t } from '@/i18n';

/**
 * Status bar "TP/SL monitor" indicator (#1856): what GET /platform/status
 * plus the query's own state mean to the user. Pure, so the wording rules
 * are testable without React.
 *
 * - `down` only when the api positively said so (Redis answered, engine's
 *   key is gone). It is the one state that asks the user to act, so it must
 *   never come from our own uncertainty.
 * - `unknown` for everything we can't vouch for: no answer yet, the request
 *   failed (api unreachable, timeout), or the api couldn't read Redis. A
 *   failed refetch over an earlier answer is unknown too — the old answer is
 *   no longer current, and a stale "ok" is the dangerous one.
 */
export type MonitorTone = MonitorStatus;

export interface MonitorIndicator {
  tone: MonitorTone;
  /** The fixed name, "TP/SL monitor" */
  name: string;
  /** Short state word shown after the name */
  label: string;
  /** Hover text: what the state means for the user's TP/SL */
  tooltip: string;
}

/** The query fields this reads (a react-query result fits) */
export interface MonitorQuery {
  data?: PlatformStatus;
  isError: boolean;
}

export function monitorTone(query: MonitorQuery): MonitorTone {
  if (query.isError || !query.data) return 'unknown';
  return query.data.monitor;
}

const LABEL = {
  ok: 'shell-monitor-ok',
  down: 'shell-monitor-down',
  unknown: 'shell-monitor-unknown',
} as const satisfies Record<MonitorTone, MessageKey>;

const TOOLTIP = {
  ok: 'shell-monitor-ok-tooltip',
  down: 'shell-monitor-down-tooltip',
  unknown: 'shell-monitor-unknown-tooltip',
} as const satisfies Record<MonitorTone, MessageKey>;

export function monitorIndicator(query: MonitorQuery): MonitorIndicator {
  const tone = monitorTone(query);
  return {
    tone,
    name: t('shell-monitor-name'),
    label: t(LABEL[tone]),
    tooltip: t(TOOLTIP[tone]),
  };
}
