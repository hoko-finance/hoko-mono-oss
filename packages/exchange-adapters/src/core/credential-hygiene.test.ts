import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  credentialCacheId,
  hideSecretFields,
  setBounded,
} from './credential-hygiene';
import { getAdapter } from './registry';
import '../index';

/**
 * How private clients hold plaintext credentials (#682): printing /
 * serializing an instance shows no credentials, module-level cache keys
 * contain no plaintext apiKey, and caches are bounded.
 */
const SECRET = 'FAKE-SECRET-682-xxxxxxxxxxxxxxxx';
const PASS = 'Fake-Pass-682!';
const KEY = 'fake-api-key-682-yyyyyyyy';

describe('private client instances: printing / serializing never shows credentials', () => {
  for (const exchange of ['okx', 'bitget', 'deribit'] as const) {
    test(exchange, () => {
      const client = getAdapter(exchange).createPrivateClient({
        exchange,
        apiKey: KEY,
        apiSecret: SECRET,
        passphrase: PASS,
        simulated: true,
      } as Parameters<ReturnType<typeof getAdapter>['createPrivateClient']>[0]);
      // Deribit's exchanged token: later assignments must stay non-enumerable
      if (exchange === 'deribit') {
        (client as unknown as { accessToken: string }).accessToken =
          'FAKE-TOKEN-682';
      }
      const printed = `${Bun.inspect(client)}\n${JSON.stringify(client)}`;
      for (const s of [SECRET, PASS, KEY, 'FAKE-TOKEN-682']) {
        expect(printed).not.toContain(s);
      }
      // Still readable inside the instance (not deleted)
      expect(
        (client as unknown as { credentials: { apiSecret: string } })
          .credentials.apiSecret,
      ).toBe(SECRET);
    });
  }
});

describe('credential-hygiene utilities', () => {
  test('hideSecretFields: non-enumerable yet readable and writable; fields assigned later are also non-enumerable', () => {
    const o: Record<string, unknown> = { a: 1, secret: 's' };
    hideSecretFields(o, 'secret', 'later');
    o.later = 'L';
    expect(Object.keys(o)).toEqual(['a']);
    expect(o.secret).toBe('s');
    expect(o.later).toBe('L');
  });

  test('credentialCacheId: stable, contains no plaintext, different keys get different ids', () => {
    const id = credentialCacheId(KEY);
    expect(id).toBe(credentialCacheId(KEY));
    expect(id).not.toContain(KEY);
    expect(id).not.toBe(credentialCacheId(`${KEY}x`));
    expect(id).toHaveLength(24);
  });

  test('setBounded: over the cap evicts expired entries first, then drops the oldest by insertion order', () => {
    const m = new Map<string, { exp: number }>();
    const now = Date.now();
    setBounded(m, 'expired', { exp: now - 1 }, 3);
    setBounded(m, 'a', { exp: now + 60_000 }, 3);
    setBounded(m, 'b', { exp: now + 60_000 }, 3);
    setBounded(m, 'c', { exp: now + 60_000 }, 3);
    expect([...m.keys()]).toEqual(['a', 'b', 'c']);
    setBounded(m, 'd', { exp: now + 60_000 }, 3);
    expect([...m.keys()]).toEqual(['b', 'c', 'd']);
    // Rewriting an existing key moves it to the tail, so it isn't dropped
    // first
    setBounded(m, 'b', { exp: now + 60_000 }, 3);
    setBounded(m, 'e', { exp: now + 60_000 }, 3);
    expect([...m.keys()]).toEqual(['d', 'b', 'e']);
  });

  test('source check: OKX / Bitget private clients no longer build cache keys from the plaintext apiKey', () => {
    for (const file of [
      '../adapters/okx/rest-private.ts',
      '../adapters/bitget/rest-private.ts',
    ]) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      // Assembled rather than a literal: a `${…}` in a literal gets flagged
      // by lint as a mistyped template string
      expect(src).not.toContain(['$', '{this.credentials.apiKey}'].join(''));
    }
  });
});
