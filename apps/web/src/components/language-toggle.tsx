import { cn } from '@hoko/ui';
import { LANG_LABEL, LANGS, setLang, useLang } from '@/i18n';

/**
 * Language switch on the login / terms / fallback screens: both options are
 * shown, not a single "current language" button. People who can't read the
 * current language are exactly the ones who most need to find this switch,
 * and a button reading "中" tells them nothing; showing English right there
 * is what they'll recognize.
 *
 * These screens are all pre-login with no account to write to, so switching
 * only goes to localStorage; after login hooks/use-sync-language.ts records
 * it on the account. Changing language **after login** goes through the
 * settings page (see LanguageRow in pages/settings.tsx), which writes to the
 * server.
 */
export function LanguageSwitch({ className }: { className?: string }) {
  const lang = useLang();
  return (
    <div
      className={cn(
        'inline-flex items-center gap-0.5 rounded-lg border border-input bg-card p-0.5',
        className,
      )}
    >
      {LANGS.map((l) => (
        <button
          key={l}
          type='button'
          aria-pressed={l === lang}
          onClick={() => setLang(l)}
          className={cn(
            'min-h-7 pointer-coarse:min-h-9 rounded-[6px] px-2.5 text-xs transition-colors',
            l === lang
              ? 'bg-secondary font-semibold text-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {LANG_LABEL[l]}
        </button>
      ))}
    </div>
  );
}
