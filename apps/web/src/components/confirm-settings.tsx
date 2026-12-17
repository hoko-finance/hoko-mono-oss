import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Switch,
} from '@hoko/ui';
import { useId, useState } from 'react';
import { SettingLabel } from '@/components/setting-label';
import { SettingsGroup } from '@/components/settings-group';
import { type MessageKey, t } from '@/i18n';
import {
  CONFIRM_DEFAULTS,
  type ConfirmAction,
  isLockedConfirmAction,
  needsConfirm,
  type ToggleableConfirmAction,
  toggleConfirm,
  turnOffAcked,
  updateConfirmPrefs,
  useConfirmPrefs,
  withConfirm,
} from '@/lib/confirm-prefs';

interface ConfirmItem {
  action: ConfirmAction;
  label: MessageKey;
  /**
   * Which entry points it governs: one toggle covers a class of action
   * regardless of entry point, so list them all here
   */
  desc: MessageKey;
  /** The three that can't be turned off: toggle greyed out, with the reason */
  locked?: MessageKey;
  /**
   * Entry point not live yet (#1041 chart price-line actions): don't list it
   * yet, to avoid a toggle that does nothing. Remove this item's `pending` in
   * the same PR that wires that side into useNeedsConfirm
   */
  pending?: true;
}

/**
 * Grouped by what the user is doing (#1817, Discussion #1816): 下单 (Place) /
 * 改单与撤单 (Amend & cancel) / 平仓 (Close). It used to be five groups by
 * object (#1039) with a TP/SL group of its own; in the unified trade
 * settings dialog the TP/SL items sit with the action they are — dragging
 * or editing a TP/SL is an amend, cancelling one a cancel. The protection
 * editor's preview goes with amending too: it lists changes to existing
 * legs before they are sent, nothing in it closes a position by itself.
 *
 * To add an action: add an entry to ConfirmAction in lib/confirm-prefs.ts,
 * list a row here, and put the strings in i18n/messages/confirm.ts
 */
export const CONFIRM_GROUPS: readonly {
  title: MessageKey;
  items: readonly ConfirmItem[];
}[] = [
  {
    title: 'confirm-group-orders',
    items: [
      {
        action: 'perp-order-panel',
        label: 'confirm-perp-order-panel',
        desc: 'confirm-perp-order-panel-desc',
      },
      {
        action: 'quick-order',
        label: 'confirm-quick-order',
        desc: 'confirm-quick-order-desc',
      },
    ],
  },
  {
    title: 'confirm-group-amend-cancel',
    items: [
      {
        action: 'drag-amend',
        label: 'confirm-drag-amend',
        desc: 'confirm-drag-amend-desc',
      },
      {
        action: 'drag-tpsl',
        label: 'confirm-drag-tpsl',
        desc: 'confirm-drag-tpsl-desc',
      },
      {
        action: 'protection-preview',
        label: 'confirm-protection-preview',
        desc: 'confirm-protection-preview-desc',
      },
      {
        action: 'cancel-order',
        label: 'confirm-cancel-order',
        desc: 'confirm-cancel-order-desc',
      },
      {
        action: 'cancel-all',
        label: 'confirm-cancel-all',
        desc: 'confirm-cancel-all-desc',
        locked: 'confirm-cancel-all-locked',
      },
      {
        action: 'cancel-take-profit',
        label: 'confirm-cancel-take-profit',
        desc: 'confirm-cancel-take-profit-desc',
      },
      {
        action: 'cancel-stop-loss',
        label: 'confirm-cancel-stop-loss',
        desc: 'confirm-cancel-stop-loss-desc',
        locked: 'confirm-cancel-stop-loss-locked',
      },
    ],
  },
  {
    title: 'confirm-group-close',
    items: [
      {
        action: 'close-all',
        label: 'confirm-close-all',
        desc: 'confirm-close-all-desc',
      },
      {
        action: 'reverse',
        label: 'confirm-reverse',
        desc: 'confirm-reverse-desc',
        locked: 'confirm-reverse-locked',
      },
    ],
  },
];

/**
 * Header of the confirmation section (#1039): in the trade settings dialog's
 * 订单 (Orders) tab, above the list. Items turned off get a separate line saying
 * "已关闭 N 项" (N turned off): when users forget they turned something off,
 * this is the only visible place besides "tapped and no dialog appeared"
 * (it used to be on the chart settings entry row; on 2026-10-17
 * confirmations were left with trade settings as the only entry)
 */
export function ConfirmSettingsHeader() {
  const doc = useConfirmPrefs();
  // Items off by default (perp orders, the chart draft line) don't count as
  // "turned off" while off — it's the default, not something the user changed
  const offByUser = CONFIRM_GROUPS.flatMap((g) => g.items).filter(
    (i) =>
      !i.pending &&
      !needsConfirm(doc, i.action) &&
      (isLockedConfirmAction(i.action) || CONFIRM_DEFAULTS[i.action]),
  ).length;
  return (
    <div>
      <div className='text-sm'>{t('confirm-section-title')}</div>
      <div className='text-muted-foreground text-xs'>
        {t('confirm-section-desc')}
      </div>
      {offByUser > 0 ? (
        <div className='text-warning text-xs'>
          {t('confirm-entry-off-count', { count: offByUser })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The toggle list itself, by group. Toggles take effect immediately and
 * follow the account (lib/confirm-prefs.ts). The **first time** an item is
 * turned off, a risk notice is shown and it turns off only after confirming;
 * turning on shows nothing.
 *
 * Listed in one place only (#1817): chart settings used to mirror the
 * chart-only items so users hitting a dialog on the chart would find the
 * toggle nearby; with chart and order settings now tabs of one dialog that
 * mirror was a second copy of the same switch, and it went
 */
export function ConfirmSettingsList() {
  const doc = useConfirmPrefs();
  const id = useId();
  const [asking, setAsking] = useState<{
    action: ToggleableConfirmAction;
    label: MessageKey;
  } | null>(null);

  const toggle = (item: ConfirmItem, next: boolean) => {
    const r = toggleConfirm(doc, item.action, next);
    if (r === 'ask' && !isLockedConfirmAction(item.action)) {
      setAsking({ action: item.action, label: item.label });
    } else if (r && r !== 'ask') {
      updateConfirmPrefs(() => r);
    }
  };

  return (
    <div className='flex flex-col'>
      {CONFIRM_GROUPS.map((g) => {
        const items = g.items.filter((i) => !i.pending);
        if (items.length === 0) return null;
        return (
          // One card per group (#1828), the first a little closer to the
          // section header above it than to a group before it
          <SettingsGroup
            key={g.title}
            title={t(g.title)}
            className='first:pt-3'
          >
            {items.map((item) => {
              const locked = isLockedConfirmAction(item.action);
              const sid = `${id}-${item.action}`;
              return (
                <div
                  key={item.action}
                  className='flex items-center justify-between gap-4 py-3'
                >
                  <div className='min-w-0'>
                    <SettingLabel
                      htmlFor={sid}
                      label={t(item.label)}
                      help={t(item.desc)}
                    />
                    {/* Why it can't be switched stays visible: it explains
                        the disabled switch right next to it, not the setting */}
                    {item.locked ? (
                      <div className='text-faint text-xs'>{t(item.locked)}</div>
                    ) : null}
                  </div>
                  <Switch
                    id={sid}
                    aria-label={t(item.label)}
                    checked={needsConfirm(doc, item.action)}
                    disabled={locked}
                    onCheckedChange={(on) => toggle(item, on)}
                  />
                </div>
              );
            })}
          </SettingsGroup>
        );
      })}

      <AlertDialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {asking
                ? t('confirm-risk-title', { label: t(asking.label) })
                : null}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('confirm-risk-body')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('confirm-risk-keep')}</AlertDialogCancel>
            <AlertDialogAction
              className='bg-destructive text-destructive-foreground hover:bg-destructive/90'
              onClick={() => {
                if (!asking) return;
                const { action } = asking;
                updateConfirmPrefs((d) => turnOffAcked(d, action));
              }}
            >
              {t('confirm-risk-turn-off')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * 「图上挂单先画待确认线」 (#1839; was 「图上挂单：订单线上显示「确认」按钮」
 * in the confirmation list): the `chart-pick-line` switch, listed under
 * 图表 › 从图表交易 instead. It isn't a confirmation dialog — it decides
 * whether a resting order picked on the chart is first drawn as a draft
 * line with Confirm / Discard — so in the 确认 list it read as one, and its
 * first "off" brought up the risk notice meant for removing a confirmation.
 * Here it flips directly (no notice): turning it off falls back to the
 * 从图表下单 confirmation, it never removes one. Same storage as before
 */
export function ChartPickLineToggleRow({ id }: { id: string }) {
  const doc = useConfirmPrefs();
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('confirm-chart-pick-line')}
        help={t('confirm-chart-pick-line-desc')}
      />
      <Switch
        id={id}
        checked={needsConfirm(doc, 'chart-pick-line')}
        onCheckedChange={(on) =>
          updateConfirmPrefs((d) => withConfirm(d, 'chart-pick-line', on))
        }
      />
    </div>
  );
}
