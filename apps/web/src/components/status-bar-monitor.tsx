import { cn } from '@hoko/ui';
import { Hint } from '@/components/hint';
import type { MonitorTone } from '@/lib/monitor-status';
import { useMonitorIndicator } from '@/lib/platform-status';

/**
 * "TP/SL monitor" in the status bar (#1856): is engine's conditional-order
 * monitor running? Hoko-monitored TP/SL only fire while it is. What each
 * state means (and why "unknown" is never shown as "down") is in
 * lib/monitor-status.ts; the data comes from GET /platform/status.
 */
export function StatusBarMonitor() {
  const view = useMonitorIndicator();
  return <StatusBarMonitorView {...view} />;
}

const DOT: Record<MonitorTone, string> = {
  ok: 'bg-success',
  down: 'bg-destructive',
  // Muted, not warning: we don't know, and must not look like an alarm
  unknown: 'bg-muted-foreground/50',
};

const TEXT: Record<MonitorTone, string> = {
  ok: 'text-muted-foreground',
  down: 'text-destructive',
  unknown: 'text-muted-foreground',
};

/** Presentational half, so tests can render each state without a query */
export function StatusBarMonitorView({
  tone,
  name,
  label,
  tooltip,
}: {
  tone: MonitorTone;
  name: string;
  label: string;
  tooltip: string;
}) {
  return (
    <Hint
      side='top'
      className='flex h-5 items-center gap-1.5 whitespace-nowrap rounded px-1.5 transition-colors hover:bg-accent hover:text-foreground'
      text={<span className='block max-w-64'>{tooltip}</span>}
    >
      <span
        data-monitor-tone={tone}
        className={cn('size-1.5 shrink-0 rounded-full', DOT[tone])}
      />
      <span className={TEXT[tone]}>
        {name} {label}
      </span>
    </Hint>
  );
}
