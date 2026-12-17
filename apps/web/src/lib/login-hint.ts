import { t } from '@/i18n';
import { type LoginMethod, loginMethods } from '@/platform';

/**
 * The line under the login button, naming the ways to sign in. It follows
 * the methods the Privy modal actually offers on this platform
 * (`loginMethods`): the iOS / Android / desktop apps are email only, and
 * promising Google there sent users looking for a button that isn't there
 * (seen in the iOS app, 2026-12-16).
 */
export function loginMethodsHint(
  methods: readonly LoginMethod[] = loginMethods(),
): string {
  return methods.includes('google')
    ? t('auth-sign-email-code-google-account')
    : t('auth-sign-email-code');
}
