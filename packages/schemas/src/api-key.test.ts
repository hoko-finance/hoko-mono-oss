import { describe, expect, test } from 'bun:test';
import {
  API_KEY_LENGTH,
  API_KEY_RE,
  apiKeyCreateRequest,
  apiKeyView,
  normalizeApiKeyScopes,
} from './api-key';

describe('Hoko API Key schemas (#2182)', () => {
  test('unknown scopes, lifetimes and fields are rejected, not dropped', () => {
    for (const bad of [
      { name: 'x', scopes: ['write'] },
      { name: 'x', scopes: ['read', 'trade'] },
      { name: 'x', expiresInDays: 7 },
      { name: 'x', expiresInDays: '90' },
      { name: 'x', extra: true },
      { name: '   ' },
      { name: 'x'.repeat(61) },
    ]) {
      expect(apiKeyCreateRequest.safeParse(bad).success).toBe(false);
    }
    expect(
      apiKeyCreateRequest.parse({
        name: ' a ',
        scopes: ['read:notes'],
        expiresInDays: null,
      }),
    ).toEqual({ name: 'a', scopes: ['read:notes'], expiresInDays: null });
  });

  test('stored scopes always include read, deduplicated, in enum order', () => {
    expect(normalizeApiKeyScopes(undefined)).toEqual(['read']);
    expect(normalizeApiKeyScopes([])).toEqual(['read']);
    expect(normalizeApiKeyScopes(['read:notes', 'read', 'read:notes'])).toEqual(
      ['read', 'read:notes'],
    );
  });

  test('key shape: hk_ + 43 base64url characters', () => {
    expect(API_KEY_LENGTH).toBe(46);
    expect(API_KEY_RE.test(`hk_${'a-_Z9'.repeat(8)}abc`)).toBe(true);
    expect(API_KEY_RE.test(`hk_${'a'.repeat(42)}`)).toBe(false);
    expect(API_KEY_RE.test(`hk_${'a'.repeat(42)}=`)).toBe(false);
    expect(API_KEY_RE.test(`HK_${'a'.repeat(43)}`)).toBe(false);
  });

  test('the listed view is closed: a hash or plaintext field would fail it', () => {
    const view = {
      id: '6f1c1c62-2a0e-4a4b-9a43-1f1f1f1f1f1f',
      name: 'n',
      prefix: 'hk_abcdefghi',
      scopes: ['read'],
      createdAt: 1,
      lastUsedAt: null,
      expiresAt: null,
    };
    expect(apiKeyView.safeParse(view).success).toBe(true);
    expect(apiKeyView.safeParse({ ...view, keyHash: 'x' }).success).toBe(false);
  });
});
