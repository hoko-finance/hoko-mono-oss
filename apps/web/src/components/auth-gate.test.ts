import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Source-text check (rendering AuthGate needs the Privy provider): the
 * exchange sign-up redirect must stay reachable while signed out. It is the
 * link handed to people who don't have an account yet; behind the gate they
 * only ever saw the login page and never reached the invite link.
 */
const src = readFileSync(join(import.meta.dir, 'auth-gate.tsx'), 'utf8');

test('/register/:exchange is mounted in the signed-out routes', () => {
  const signedOut = src.slice(src.indexOf('function SignedOutRoutes'));
  const body = signedOut.slice(0, signedOut.indexOf('</Routes>'));
  expect(body).toContain("path='/register/:exchange'");
  expect(body).toContain('<RegisterRedirectPage />');
});

test('the signed-out route and the signed-in route use the same page component', () => {
  const app = readFileSync(join(import.meta.dir, '../App.tsx'), 'utf8');
  expect(app).toContain("path='/register/:exchange'");
  expect(app).toContain('<RegisterRedirectPage />');
});

test('the "account deleted" screen only explains and logs out (#2399)', () => {
  // The Privy user is deleted with the account, so the same email logging
  // in again is a new identity and registers normally; an explicit
  // "register again" button (and its endpoint) no longer exists
  const screen = src.slice(src.indexOf('function AccountDeletedScreen'));
  const body = screen.slice(0, screen.indexOf('\nfunction '));
  expect(body).toContain("t('account-deleted-desc')");
  expect(body).toContain('logout()');
  expect(body).not.toMatch(/re-?register/i);
  expect(src).not.toContain('reRegisterAccount');
});
