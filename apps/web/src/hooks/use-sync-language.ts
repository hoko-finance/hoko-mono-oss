import { useEffect, useRef } from 'react';
import { currentLang, setLang } from '@/i18n';
import { useSetUserLanguage, useUserPreferences } from '@/lib/user-preferences';

/**
 * After login, aligns the account language with the local one. Mounted in
 * the app shell (inside the login guard); runs once per site visit.
 *
 * Two directions, decided by "does the account have a value":
 *
 * - **Account has none** (`lang === null`: new users, or users from before
 *   this change): back-fill the local value. The local value comes from the
 *   login page: what the user switched to there, or, if they never switched,
 *   what was detected from the browser (see i18n/lang.ts). Only after the
 *   back-fill does the server know which language to send pushes in.
 * - **Account has one, different from local**: the account wins; write it
 *   locally and reload. If the user changed the language on another device's
 *   settings page, this one should follow; letting local override the account
 *   instead means "whoever opened last wins", which isn't a setting anymore.
 *
 * The reload doesn't loop: after reloading, local already equals the account
 * value, so this branch isn't entered again.
 */
export function useSyncLanguage(): void {
  const { data } = useUserPreferences();
  const { mutate: save } = useSetUserLanguage();
  // Guarded by a ref rather than the mutation's status flag: there's one more
  // render between mutate() and isPending being set, so checking the flag
  // would submit twice (same as ConsentGate's automatic back-fill)
  const pushed = useRef(false);

  useEffect(() => {
    if (!data) return;
    const local = currentLang();
    if (data.lang === null) {
      if (pushed.current) return;
      pushed.current = true;
      save(local);
      return;
    }
    // setLang is a no-op for "same as current", so no need to check again here
    setLang(data.lang);
  }, [data, save]);
}
