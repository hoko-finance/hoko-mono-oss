import { displaySymbol } from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { Keyboard, Monitor } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { setTrayChoice, useTrayChoice } from '@/lib/desktop-tray';
import { usePerpWatchlist } from '@/lib/user-preferences';
import {
  desktopShortcut,
  type HokoDesktopShortcutState,
  hasTrayPrice,
} from '@/platform';

const TRIGGER =
  'h-8 w-40 shrink-0 text-xs pointer-coarse:h-9 [&>span]:truncate';
/** Radix Select can't take '' as a value: the "off" item's sentinel */
const OFF = 'off';

/**
 * 「桌面 App」 on the settings page (#2338): settings that only exist in
 * the desktop app — the menu bar / tray price and the global show / hide
 * shortcut. Renders nothing in a browser or on mobile, or in an older
 * desktop shell without these bridge methods.
 */
export function DesktopAppSection() {
  const tray = hasTrayPrice();
  // Once per mount: a fresh object each render would refire the row's load
  const [shortcut] = useState(desktopShortcut);
  if (!tray && !shortcut) return null;
  return (
    <div className='mt-4 overflow-hidden rounded-xl border border-input bg-card'>
      {tray ? <TrayRow /> : null}
      {shortcut ? <ShortcutRow api={shortcut} first={!tray} /> : null}
    </div>
  );
}

function TrayRow() {
  const choice = useTrayChoice();
  const watchQ = usePerpWatchlist();
  const watched = watchQ.data?.symbols ?? [];
  // A picked contract that has since left the watchlist stays listed, so
  // the trigger never shows a blank value
  const listed =
    choice !== 'auto' && choice !== 'off' && !watched.includes(choice)
      ? [choice, ...watched]
      : watched;
  return (
    <div className='flex min-h-11 items-center gap-3 px-4 py-3.5'>
      <Monitor size={17} className='shrink-0 text-primary' />
      <div className='min-w-0 flex-1'>
        <div className='font-medium text-sm'>
          {t('misc-desktop-tray-price')}
        </div>
        <div className='text-faint text-xs'>
          {t('misc-desktop-tray-price-desc')}
        </div>
      </div>
      <Select value={choice} onValueChange={(v) => setTrayChoice(v)}>
        <SelectTrigger
          aria-label={t('misc-desktop-tray-price')}
          className={TRIGGER}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align='end'>
          <SelectItem value='auto' className='text-xs'>
            {t('misc-desktop-tray-price-auto')}
          </SelectItem>
          <SelectItem value={OFF} className='text-xs'>
            {t('misc-desktop-off')}
          </SelectItem>
          {listed.map((s) => (
            <SelectItem key={s} value={s} className='text-xs'>
              {displaySymbol(s)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function ShortcutRow({
  api,
  first,
}: {
  api: NonNullable<ReturnType<typeof desktopShortcut>>;
  first: boolean;
}) {
  const [state, setState] = useState<HokoDesktopShortcutState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api
      .get()
      .then((s) => live && setState(s))
      .catch((e: unknown) => console.error('[desktop] getShortcut', e));
    return () => {
      live = false;
    };
  }, [api]);

  const change = (value: string) => {
    setBusy(true);
    api
      .set(value === OFF ? null : value)
      .then((s) => {
        setState(s);
        if (s.current && !s.registered) {
          toast.error(t('misc-desktop-shortcut-taken'));
        }
      })
      .catch(() => toast.error(t('misc-desktop-shortcut-failed')))
      .finally(() => setBusy(false));
  };

  return (
    <div
      className={cn(
        'flex min-h-11 items-center gap-3 px-4 py-3.5',
        !first && 'border-border border-t',
      )}
    >
      <Keyboard size={17} className='shrink-0 text-primary' />
      <div className='min-w-0 flex-1'>
        <div className='font-medium text-sm'>{t('misc-desktop-shortcut')}</div>
        <div className='text-faint text-xs'>
          {state?.current && !state.registered
            ? t('misc-desktop-shortcut-taken')
            : t('misc-desktop-shortcut-desc')}
        </div>
      </div>
      {state ? (
        <Select
          value={state.current ?? OFF}
          onValueChange={change}
          disabled={busy}
        >
          <SelectTrigger
            aria-label={t('misc-desktop-shortcut')}
            className={TRIGGER}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align='end'>
            {state.choices.map((c) => (
              <SelectItem
                key={c.accelerator}
                value={c.accelerator}
                className='text-xs'
              >
                {c.label}
              </SelectItem>
            ))}
            <SelectItem value={OFF} className='text-xs'>
              {t('misc-desktop-off')}
            </SelectItem>
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );
}
