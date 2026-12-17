import { afterEach, describe, expect, test } from 'bun:test';
import { auth } from '@/i18n/messages/auth';
import { loginMethods } from '@/platform';
import { loginMethodsHint } from './login-hint';

const g = globalThis as { __HOKO_PLATFORM__?: string };
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
});

describe('login hint (#2340)', () => {
  test('email + Google names both', () => {
    expect(loginMethodsHint(['email', 'google'])).toBe(
      auth['auth-sign-email-code-google-account'].en,
    );
  });

  test('email only never mentions Google, in either language', () => {
    expect(loginMethodsHint(['email'])).toBe(auth['auth-sign-email-code'].en);
    const { zh, en } = auth['auth-sign-email-code'];
    expect(zh).not.toContain('Google');
    expect(en).not.toContain('Google');
  });

  test('follows the platform: the iOS build is email only, a browser has Google', () => {
    g.__HOKO_PLATFORM__ = 'ios';
    expect(loginMethods()).toEqual(['email']);
    expect(loginMethodsHint()).toBe(auth['auth-sign-email-code'].en);
    g.__HOKO_PLATFORM__ = undefined;
    expect(loginMethodsHint()).toBe(
      auth['auth-sign-email-code-google-account'].en,
    );
  });
});
