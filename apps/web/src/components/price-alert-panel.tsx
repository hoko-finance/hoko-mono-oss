import { targetLevelAt } from '@hoko/price-alerts';
import type { PriceAlert, PriceAlertStatus } from '@hoko/schemas';
import {
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@hoko/ui';
import {
  ArrowDown,
  ArrowUp,
  Bell,
  Info,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { ActionHint } from '@/components/hint';
import { MODAL_HEAD, MODAL_SCROLL, ModalSheet } from '@/components/modal-sheet';
import {
  type AlertDialogRequest,
  CONDITION_LABEL,
  COOLDOWN_LABEL,
  PriceAlertDialog,
} from '@/components/price-alert-dialog';
import { useOpenAlertChart } from '@/components/price-alert-runtime';
import { HOST } from '@/host-edition';
import { type MessageKey, t } from '@/i18n';
import { fmtDateSecond } from '@/lib/display-time';
import { exchangeName } from '@/lib/exchanges';
import type { AlertChartScope, AlertCooldown } from '@/lib/price-alerts/chart';
import { requestDrawingFocus } from '@/lib/price-alerts/focus';
import {
  FIRING_LOG_MAX,
  type FiringLogEntry,
  useFiringLogStore,
} from '@/lib/price-alerts/log';
import {
  type AlertRowAction,
  activeAlertCount,
  alertRowActions,
  groupAlerts,
  splitAlerts,
} from '@/lib/price-alerts/panel';
import { priceAlertSupported } from '@/lib/price-alerts/runtime';
import {
  clearEndedAlerts,
  clearFiringLog,
  pausePriceAlert,
  rearmPriceAlert,
  removePriceAlert,
  restorePriceAlerts,
  resumePriceAlert,
  usePriceAlertsStore,
} from '@/lib/price-alerts/store';
import { fmtPrice } from '@/lib/price-format';
import { fmtTime } from '@/lib/time-format';
import { useDisplayTimeZoneChoice } from '@/stores/display-prefs';

/**
 * The price alert management panel (#2024, epic #2019): a bell on the chart
 * panel's toolbar with the count of alerts that can still fire; it opens a
 * popover on desktop and a bottom sheet on the small-screen chart (the same
 * split as the toolbar's other menus vs ModalSheet). Lists every alert —
 * not just this chart's, which the markers already show — grouped by
 * contract, plus the last firings.
 *
 * The edit dialog's state lives in the button, not in the popover: the
 * dialog is a portal outside the popover, and a click in it is an outside
 * click that closes the popover — state kept inside would unmount with it.
 *
 * The Markets page has the same bell (`boxed`): alerts belong to the
 * account, not to a page, and one created there is otherwise only visible on
 * the perps page.
 */
export function PriceAlertPanelButton({
  sheet,
  boxed,
  current,
  tick,
  timeframe,
}: {
  /** The small-screen chart page: a sheet instead of a popover */
  sheet?: boolean;
  /**
   * The Markets page's top bar: the same square box as the gear beside it.
   * Its drawings can't carry alerts, so the empty state doesn't mention them
   */
  boxed?: boolean;
  /** The chart the toolbar belongs to: its group is listed first */
  current: AlertChartScope | undefined;
  /** That chart's tick size, for its alerts' prices */
  tick: string | undefined;
  /** That chart's interval: the edit dialog's "once per bar" (#2052) */
  timeframe?: string | undefined;
}) {
  const alerts = usePriceAlertsStore((s) => s.alerts);
  const signedIn = usePriceAlertsStore((s) => s.userId !== null);
  const active = activeAlertCount(alerts);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<AlertDialogRequest | null>(null);
  const editingAlert =
    editing?.mode === 'edit'
      ? alerts.find((a) => a.id === editing.id)
      : undefined;
  if (!signedIn) return null;

  const label =
    active > 0
      ? t('price-alert-panel-active', { n: String(active) })
      : t('price-alert-panel');
  const trigger = (
    <button
      type='button'
      aria-label={label}
      onClick={sheet ? () => setOpen(true) : undefined}
      className={cn(
        'relative hover:text-foreground data-[state=open]:text-foreground',
        boxed
          ? 'ml-1 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent'
          : 'tap-area',
      )}
    >
      <Bell size={boxed ? 16 : sheet ? 14 : 12} />
      {active > 0 ? (
        <span
          className={cn(
            'absolute min-w-3.5 rounded-full bg-primary px-0.5 text-center font-semibold text-[9px] text-primary-foreground tabular-nums leading-3.5',
            boxed ? '-top-0.5 -right-0.5' : '-top-1.5 -right-2',
          )}
        >
          {active > 99 ? '99+' : active}
        </span>
      ) : null}
    </button>
  );
  const body = (
    <PriceAlertPanelBody
      current={current}
      tick={tick}
      drawingAlerts={!boxed}
      onEdit={(id) => {
        // Desktop: the popover would sit on top of the dialog
        if (!sheet) setOpen(false);
        setEditing({ mode: 'edit', id });
      }}
      onOpened={() => setOpen(false)}
    />
  );
  // Prices of the edited alert's contract: the tick is only known for the
  // chart on screen; another contract's prices take fmtPrice's ladder
  const editTick =
    editingAlert && current && sameScope(editingAlert, current)
      ? tick
      : undefined;
  return (
    <>
      {sheet ? (
        <ActionHint text={label}>{trigger}</ActionHint>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <ActionHint text={label}>
            <PopoverTrigger asChild>{trigger}</PopoverTrigger>
          </ActionHint>
          <PopoverContent
            align='end'
            className='flex max-h-[min(36rem,var(--radix-popover-content-available-height))] w-96 flex-col p-0'
          >
            {body}
          </PopoverContent>
        </Popover>
      )}
      {sheet && open ? (
        <ModalSheet onClose={() => setOpen(false)} dismissible>
          {body}
        </ModalSheet>
      ) : null}
      {editing ? (
        <PriceAlertDialog
          request={editing}
          tick={editTick}
          timeframe={timeframe}
          onClose={() => setEditing(null)}
          pushChannels={HOST.pushChannels}
        />
      ) : null}
    </>
  );
}

function sameScope(a: AlertChartScope, b: AlertChartScope): boolean {
  return a.exchange === b.exchange && a.env === b.env && a.symbol === b.symbol;
}

/** Re-renders every `ms` while `on`: a line alert's level moves with time */
function useNow(on: boolean, ms = 5000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const h = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(h);
  }, [on, ms]);
  return now;
}

type PanelTab = 'alerts' | 'ended' | 'log';

/** The panel's content, shared by the popover and the sheet */
export function PriceAlertPanelBody({
  current,
  tick,
  drawingAlerts = true,
  onEdit,
  onOpened,
}: {
  current: AlertChartScope | undefined;
  tick: string | undefined;
  /** Drawings on this chart can carry alerts (the empty state says how) */
  drawingAlerts?: boolean;
  onEdit: (id: string) => void;
  /** A row opened its chart: the caller closes the panel */
  onOpened: () => void;
}) {
  const alerts = usePriceAlertsStore((s) => s.alerts);
  const log = useFiringLogStore((s) => s.log);
  // Times follow the account's display zone (#1872): subscribing redraws
  // them when it changes
  useDisplayTimeZoneChoice();
  const [tab, setTab] = useState<PanelTab>('alerts');
  const { running, ended } = splitAlerts(alerts);
  return (
    <Tabs
      value={tab}
      onValueChange={(v) => setTab(v as PanelTab)}
      className='flex min-h-0 flex-1 flex-col gap-0'
    >
      <div
        className={cn(MODAL_HEAD, 'flex flex-col gap-2 pb-2 md:px-3 md:pt-3')}
      >
        <div className='flex items-center gap-2 pr-8 font-semibold text-sm md:pr-0'>
          <Bell className='size-4 shrink-0 text-primary' />
          {t('price-alert-panel')}
        </div>
        <div className='flex gap-2 rounded-lg bg-secondary/60 px-2.5 py-1.5 text-[11px] leading-relaxed'>
          <Info className='mt-0.5 size-3 shrink-0 text-primary' />
          <span>{t('price-alert-panel-note')}</span>
        </div>
        <TabsList className='h-7 w-full'>
          <TabsTrigger value='alerts' className='text-xs'>
            {t('price-alert-tab-alerts', { n: String(running.length) })}
          </TabsTrigger>
          <TabsTrigger value='ended' className='text-xs'>
            {t('price-alert-tab-ended', { n: String(ended.length) })}
          </TabsTrigger>
          <TabsTrigger value='log' className='text-xs'>
            {t('price-alert-tab-log')}
          </TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value='alerts' className={cn(MODAL_SCROLL, 'pb-3 md:px-3')}>
        {running.length ? (
          <AlertList
            alerts={running}
            current={current}
            tick={tick}
            onEdit={onEdit}
            onOpened={onOpened}
          />
        ) : (
          <NoAlerts anyEnded={ended.length > 0} drawingAlerts={drawingAlerts} />
        )}
      </TabsContent>
      <TabsContent value='ended' className={cn(MODAL_SCROLL, 'pb-3 md:px-3')}>
        <EndedList
          alerts={ended}
          current={current}
          tick={tick}
          onEdit={onEdit}
          onOpened={onOpened}
        />
      </TabsContent>
      <TabsContent value='log' className={cn(MODAL_SCROLL, 'pb-3 md:px-3')}>
        <FiringLog log={log} />
      </TabsContent>
    </Tabs>
  );
}

const STATUS_LABEL: Record<PriceAlertStatus, MessageKey> = {
  active: 'price-alert-status-active',
  paused: 'price-alert-status-paused',
  triggered: 'price-alert-status-triggered',
  expired: 'price-alert-status-expired',
};

const STATUS_TONE: Record<PriceAlertStatus, string> = {
  active: 'bg-primary/15 text-primary',
  paused: 'bg-secondary text-muted-foreground',
  triggered: 'bg-warning/15 text-warning',
  expired: 'bg-secondary text-muted-foreground',
};

const ACTION_LABEL: Record<AlertRowAction, MessageKey> = {
  pause: 'price-alert-pause',
  resume: 'price-alert-resume',
  rearm: 'price-alert-rearm',
  edit: 'price-alert-row-edit',
  delete: 'price-alert-delete',
};

const ACTION_ICON: Record<AlertRowAction, ReactNode> = {
  pause: <Pause className='size-3.5' />,
  resume: <Play className='size-3.5' />,
  rearm: <RotateCcw className='size-3.5' />,
  edit: <Pencil className='size-3.5' />,
  delete: <Trash2 className='size-3.5' />,
};

/**
 * Delete has an undo rather than a confirm: the row's bin is one tap away
 * from the row itself on a phone, and the record (id, status, history)
 * comes back exactly as it was — restorePriceAlerts is what a drawing's
 * undo already uses.
 */
function deleteWithUndo(a: PriceAlert): void {
  if (removePriceAlert(a.id)) undoToast(t('price-alert-deleted'), [a]);
}

/** "Clear ended": the same undo, for all of them at once */
function clearEndedWithUndo(): void {
  const gone = clearEndedAlerts();
  if (gone.length > 0)
    undoToast(t('price-alert-ended-cleared', { n: String(gone.length) }), gone);
}

function undoToast(text: string, removed: readonly PriceAlert[]): void {
  const id = toast.info(
    <div className='flex items-center justify-between gap-3 text-sm'>
      <span>{text}</span>
      <button
        type='button'
        className='font-semibold text-primary'
        onClick={() => {
          restorePriceAlerts(removed);
          toast.dismiss(id);
        }}
      >
        {t('price-alert-undo')}
      </button>
    </div>,
    { autoClose: 6000 },
  );
}

function runAction(
  action: AlertRowAction,
  a: PriceAlert,
  onEdit: (id: string) => void,
) {
  switch (action) {
    case 'pause':
      pausePriceAlert(a.id);
      return;
    case 'resume':
      resumePriceAlert(a.id);
      return;
    case 'rearm':
      // Refused when its end time has passed: say how to bring it back
      if (rearmPriceAlert(a.id)) toast.success(t('price-alert-rearmed'));
      else if (a.end?.kind === 'at' && Date.now() >= a.end.at)
        toast.error(t('price-alert-rearm-past-end'));
      else toast.error(t('price-alert-save-failed'));
      return;
    case 'edit':
      onEdit(a.id);
      return;
    case 'delete':
      deleteWithUndo(a);
  }
}

interface AlertListProps {
  alerts: readonly PriceAlert[];
  current: AlertChartScope | undefined;
  tick: string | undefined;
  onEdit: (id: string) => void;
  onOpened: () => void;
}

function NoAlerts({
  anyEnded,
  drawingAlerts,
}: {
  anyEnded: boolean;
  drawingAlerts: boolean;
}) {
  return (
    <div className='flex flex-col items-center gap-2 px-4 py-8 text-center'>
      <Bell className='size-6 text-faint' />
      <div className='font-medium text-sm'>
        {t(anyEnded ? 'price-alert-empty-running' : 'price-alert-empty-title')}
      </div>
      <div className='text-muted-foreground text-xs leading-relaxed'>
        {t(
          drawingAlerts
            ? 'price-alert-empty-how'
            : 'price-alert-empty-how-chart',
        )}
      </div>
    </div>
  );
}

/** A row's click: the alert's chart on the perps page */
function useOpenRow(onOpened: () => void): (a: PriceAlert) => void {
  const openChart = useOpenAlertChart();
  return (a) => {
    openChart(a);
    // A drawing alert also selects its line, once the chart shows that
    // contract's drawings (lib/price-alerts/focus.ts)
    if (a.target.kind === 'line') {
      requestDrawingFocus({
        env: a.env,
        symbol: a.symbol,
        drawingId: a.target.drawingId,
      });
    }
    onOpened();
  };
}

/** Where an alert is evaluated: contract, exchange, demo tag */
function MarketName({
  of: m,
}: {
  of: Pick<PriceAlert, 'exchange' | 'env' | 'symbol'>;
}) {
  return (
    <div className='mb-1 flex items-center gap-1.5 text-xs'>
      <span className='font-semibold'>{m.symbol}</span>
      <span className='text-muted-foreground'>{exchangeName(m.exchange)}</span>
      {m.env === 'demo' ? (
        <span className='rounded bg-secondary px-1 text-[10px] text-muted-foreground'>
          {t('price-alert-demo-tag')}
        </span>
      ) : null}
    </div>
  );
}

/** The ended alerts (splitAlerts), each row naming its contract */
export function EndedList({
  alerts,
  current,
  tick,
  onEdit,
  onOpened,
}: AlertListProps) {
  const open = useOpenRow(onOpened);
  const now = useNow(alerts.some((a) => a.target.kind === 'line'));
  if (!alerts.length) {
    return (
      <div className='px-4 py-8 text-center text-muted-foreground text-xs'>
        {t('price-alert-ended-empty')}
      </div>
    );
  }
  return (
    <div className='flex flex-col gap-2'>
      <div className='flex items-center justify-between gap-2 text-[11px] text-muted-foreground'>
        <span>{t('price-alert-ended-note')}</span>
        <button
          type='button'
          onClick={clearEndedWithUndo}
          className='shrink-0 rounded px-1.5 py-0.5 hover:bg-secondary hover:text-foreground'
        >
          {t('price-alert-ended-clear')}
        </button>
      </div>
      <ul className='flex flex-col divide-y divide-border rounded-lg border border-border'>
        {alerts.map((a) => (
          <AlertRow
            key={a.id}
            alert={a}
            showMarket
            now={now}
            tick={current && sameScope(a, current) ? tick : undefined}
            onOpen={() => open(a)}
            onAction={(act) => runAction(act, a, onEdit)}
          />
        ))}
      </ul>
    </div>
  );
}

function AlertList({
  alerts,
  current,
  tick,
  onEdit,
  onOpened,
}: AlertListProps) {
  const open = useOpenRow(onOpened);
  const now = useNow(alerts.some((a) => a.target.kind === 'line'));
  return (
    <div className='flex flex-col gap-3'>
      {groupAlerts(alerts, current).map((g) => {
        const groupTick = current && sameScope(g, current) ? tick : undefined;
        return (
          <section key={g.key} aria-label={g.symbol}>
            <MarketName of={g} />
            <ul className='flex flex-col divide-y divide-border rounded-lg border border-border'>
              {g.alerts.map((a) => (
                <AlertRow
                  key={a.id}
                  alert={a}
                  now={now}
                  tick={groupTick}
                  onOpen={() => open(a)}
                  onAction={(act) => runAction(act, a, onEdit)}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function frequencyText(a: PriceAlert): string {
  if (a.frequency.kind === 'once') return t('price-alert-frequency-once');
  if (a.frequency.kind === 'perBar')
    return t('price-alert-frequency-per-bar', { tf: a.frequency.timeframe });
  const sec = a.frequency.cooldownSec;
  const key = COOLDOWN_LABEL[sec as AlertCooldown] as MessageKey | undefined;
  return t('price-alert-every-gap', { gap: key ? t(key) : `${sec}s` });
}

function levelText(a: PriceAlert, now: number, tick: string | undefined) {
  if (a.target.kind === 'channel') {
    return `${fmtPrice(Number(a.target.lower), tick)} – ${fmtPrice(Number(a.target.upper), tick)}`;
  }
  if (a.target.kind === 'price') {
    return t('price-alert-level', {
      level: fmtPrice(Number(a.target.price), tick),
    });
  }
  const level = targetLevelAt(a.target, now);
  return level !== undefined && level > 0
    ? t('price-alert-line-level', { level: fmtPrice(level, tick) })
    : t('price-alert-line-ended');
}

/**
 * One alert. The row itself opens the chart (a div with button semantics,
 * not a <button>: it holds the action buttons, and buttons don't nest); the
 * actions stop the click from reaching it.
 */
export function AlertRow({
  alert: a,
  showMarket,
  now,
  tick,
  onOpen,
  onAction,
}: {
  alert: PriceAlert;
  /** Name the contract in the row (a list not grouped by it) */
  showMarket?: boolean;
  now: number;
  tick: string | undefined;
  onOpen: () => void;
  onAction: (a: AlertRowAction) => void;
}) {
  return (
    <li>
      {/* biome-ignore lint/a11y/useSemanticElements: holds the row's buttons */}
      <div
        role='button'
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen();
          }
        }}
        className='flex cursor-pointer gap-2 px-2.5 py-2 hover:bg-secondary/50'
      >
        <div className='min-w-0 flex-1'>
          {showMarket ? <MarketName of={a} /> : null}
          {/* The user's own name leads (#2052); a generated one would only
              repeat the line below */}
          {a.name ? (
            <div className='mb-0.5 truncate font-medium text-xs'>{a.name}</div>
          ) : null}
          <div className='flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs'>
            <span
              className={cn(
                'rounded px-1 text-[10px] leading-4',
                STATUS_TONE[a.status],
              )}
            >
              {t(STATUS_LABEL[a.status])}
            </span>
            <span className='font-medium'>
              {t(CONDITION_LABEL[a.condition])}
            </span>
            <span className='tabular-nums'>{levelText(a, now, tick)}</span>
          </div>
          <div className='mt-0.5 text-[11px] text-muted-foreground tabular-nums leading-relaxed'>
            {frequencyText(a)}
            {' · '}
            {t('price-alert-created-at', { time: fmtTime(a.createdAt) })}
            {a.lastTriggeredAt !== undefined ? (
              <>
                {' · '}
                {t('price-alert-last-fired', {
                  time: fmtTime(a.lastTriggeredAt),
                })}
              </>
            ) : null}
            {a.status === 'expired' && a.end?.kind === 'at' ? (
              <>
                {' · '}
                {t('price-alert-expired-at', { time: fmtTime(a.end.at) })}
              </>
            ) : null}
            {a.triggerCount ? (
              <>
                {' · '}
                {t('price-alert-fired-count', { n: String(a.triggerCount) })}
              </>
            ) : null}
          </div>
          {a.note ? (
            <div className='mt-0.5 break-words text-[11px] text-foreground/80'>
              {a.note}
            </div>
          ) : null}
          {priceAlertSupported(a) ? null : (
            <div className='mt-0.5 text-[11px] text-warning'>
              {t('price-alert-no-feed')}
            </div>
          )}
        </div>
        <div className='flex shrink-0 items-start gap-0.5'>
          {alertRowActions(a.status).map((act) => (
            <ActionHint key={act} text={t(ACTION_LABEL[act])}>
              <button
                type='button'
                aria-label={t(ACTION_LABEL[act])}
                onClick={(e) => {
                  e.stopPropagation();
                  onAction(act);
                }}
                onKeyDown={(e) => e.stopPropagation()}
                className={cn(
                  'tap-area rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground',
                  act === 'delete' && 'hover:text-destructive',
                )}
              >
                {ACTION_ICON[act]}
              </button>
            </ActionHint>
          ))}
        </div>
      </div>
    </li>
  );
}

export function FiringLog({ log }: { log: readonly FiringLogEntry[] }) {
  if (!log.length) {
    return (
      <div className='px-4 py-8 text-center text-muted-foreground text-xs'>
        {t('price-alert-log-empty')}
      </div>
    );
  }
  return (
    <div className='flex flex-col gap-2'>
      <div className='flex items-center justify-between text-[11px] text-muted-foreground'>
        <span>{t('price-alert-log-note', { n: String(FIRING_LOG_MAX) })}</span>
        <button
          type='button'
          onClick={() => clearFiringLog()}
          className='rounded px-1.5 py-0.5 hover:bg-secondary hover:text-foreground'
        >
          {t('price-alert-log-clear')}
        </button>
      </div>
      <ul className='flex flex-col divide-y divide-border rounded-lg border border-border'>
        {log.map((e) => (
          <li
            key={`${e.alertId}:${e.firedAt}`}
            className='flex items-center gap-2 px-2.5 py-1.5 text-xs tabular-nums'
          >
            {e.direction === 'up' ? (
              <ArrowUp className='size-3 shrink-0 text-up' />
            ) : (
              <ArrowDown className='size-3 shrink-0 text-down' />
            )}
            <span className='shrink-0 text-muted-foreground'>
              {fmtDateSecond(e.firedAt)}
            </span>
            <span className='min-w-0 flex-1 truncate font-medium'>
              {e.symbol}
              <span className='ml-1 font-normal text-muted-foreground'>
                {exchangeName(e.exchange)}
                {e.env === 'demo' ? ` · ${t('price-alert-demo-tag')}` : ''}
              </span>
            </span>
            <span className='shrink-0'>{fmtPrice(e.price)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
