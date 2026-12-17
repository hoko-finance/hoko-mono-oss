import { Switch } from '@hoko/ui';
import { SettingLabel } from '@/components/setting-label';
import { t } from '@/i18n';
import { useQuickTradePrefsStore } from '@/lib/vela/quick-trade-prefs';

/**
 * The "市价下单浮窗" (Market order bar) toggle (#1040; 图表快捷下单 until #1837): not an overlay layer
 * (not in layers:v1); stored in quicktrade:v1, see lib/vela/quick-trade-prefs.
 * Listed once, in the trade settings dialog's 图表 (Chart) tab (#1817).
 * Its own file: the dialog opens from the order panel too, while the chart
 * settings file pulls in the whole Vela persistence logic
 */
export function QuickTradeToggleRow({ id }: { id: string }) {
  const enabled = useQuickTradePrefsStore((s) => s.prefs.enabled);
  const setEnabled = useQuickTradePrefsStore((s) => s.setEnabled);
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-quick-trade')}
        help={t('perp-quick-trade-hint')}
      />
      <Switch id={id} checked={enabled} onCheckedChange={setEnabled} />
    </div>
  );
}
