import { Switch } from '@hoko/ui';
import { SettingLabel } from '@/components/setting-label';
import { t } from '@/i18n';
import { playFillSound } from '@/lib/fill-sound';
import {
  playAlertSound,
  playSound,
  silentModeSettable,
  unlockSounds,
} from '@/lib/sounds';
import {
  updateTradePrefs,
  useAlertSound,
  useFillSound,
  useSoundInSilentMode,
  useTpslSound,
} from '@/lib/trade-prefs';

/**
 * The sound toggles in trade settings, stored with the account
 * (lib/trade-prefs.ts, `trade:v1`). Turning one on plays its sound once, so
 * the user hears what they enabled — and the switch's tap is the gesture
 * that unlocks audio
 */

/** "成交提示音" (Fill sound): a proven fill of an order / close / reverse */
export function FillSoundToggleRow({ id }: { id: string }) {
  const enabled = useFillSound();
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-trade-settings-fill-sound')}
        help={t('perp-trade-settings-fill-sound-hint')}
      />
      <Switch
        id={id}
        checked={enabled}
        onCheckedChange={(on) => {
          updateTradePrefs((doc) => ({ ...doc, fillSound: on }));
          if (on) playFillSound();
        }}
      />
    </div>
  );
}

/** "价格提醒音" (Alert sound): a chart price alert triggering (epic #2019) */
export function AlertSoundToggleRow({ id }: { id: string }) {
  const enabled = useAlertSound();
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-trade-settings-alert-sound')}
        help={t('perp-trade-settings-alert-sound-hint')}
      />
      <Switch
        id={id}
        checked={enabled}
        onCheckedChange={(on) => {
          updateTradePrefs((doc) => ({ ...doc, alertSound: on }));
          if (on) playAlertSound();
        }}
      />
    </div>
  );
}

/**
 * "止盈止损提示音" (Take-profit / stop-loss sound, #2061): three sounds
 * picked by how the close went (lib/tpsl-sound.ts). Turning it on plays
 * the take-profit one — the one the user is most likely to want to hear
 */
export function TpslSoundToggleRow({ id }: { id: string }) {
  const enabled = useTpslSound();
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-trade-settings-tpsl-sound')}
        help={t('perp-trade-settings-tpsl-sound-hint')}
      />
      <Switch
        id={id}
        checked={enabled}
        onCheckedChange={(on) => {
          updateTradePrefs((doc) => ({ ...doc, tpslSound: on }));
          if (on) playSound('tp');
        }}
      />
    </div>
  );
}

/**
 * "静音模式下也响" (Play in silent mode, 2026-12-08): iPhone / iPad only —
 * where silent mode mutes these sounds (lib/sounds.ts). Off by default.
 * Greyed out with every sound off: it would change nothing. Turning it on
 * remakes the audio context under the new type inside this tap, then
 * plays a sound so the user can check it right there with silent mode on
 */
export function SilentModeSoundRow({ id }: { id: string }) {
  const enabled = useSoundInSilentMode();
  const fill = useFillSound();
  const alert = useAlertSound();
  const tpsl = useTpslSound();
  if (!silentModeSettable()) return null;
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-trade-settings-silent-mode-sound')}
        help={t('perp-trade-settings-silent-mode-sound-hint')}
      />
      <Switch
        id={id}
        checked={enabled}
        disabled={!fill && !alert && !tpsl}
        onCheckedChange={(on) => {
          updateTradePrefs((doc) => ({ ...doc, soundInSilentMode: on }));
          unlockSounds();
          if (!on) return;
          if (alert) playAlertSound();
          else if (fill) playFillSound();
          else playSound('tp');
        }}
      />
    </div>
  );
}
