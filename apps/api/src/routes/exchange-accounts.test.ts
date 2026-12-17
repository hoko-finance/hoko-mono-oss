import { afterAll, describe, expect, test } from 'bun:test';
import {
  getAdapter,
  NetworkError,
  type PrivateTradingClient,
  registerAdapter,
} from '@hoko/exchange-adapters';
import { forgetSecrets, registerSecret, scrubSecrets } from '@hoko/telemetry';
import { verify } from './exchange-accounts';

/**
 * Temporary credential registration during bind / check (#681): during
 * verification this credential must be in the redaction table (previously
 * `/check` and failed binds were never registered at all), and on exit what
 * this call newly added is withdrawn — the input is unverified, and
 * permanent registration would let someone use the passphrase to "mask"
 * others' logs.
 */
const realOkx = getAdapter('okx');
afterAll(() => {
  registerAdapter(realOkx);
  forgetSecrets();
});

const PASS = 'Fresh-Pass-681!';
const req = {
  exchange: 'okx' as const,
  apiKey: 'fake-api-key-681-xxxxxxxx',
  apiSecret: 'fake-api-secret-681-xxxxxxxx',
  passphrase: PASS,
  simulated: true,
};

function fakeOkx(verifyCredentials: () => Promise<unknown>): void {
  registerAdapter({
    ...realOkx,
    createPrivateClient: () =>
      ({
        exchange: 'okx',
        verifyCredentials,
        close: async () => {},
      }) as unknown as PrivateTradingClient,
  });
}

describe('verify: credentials are registered only during verification (#681)', () => {
  test('scrubbable during verification, withdrawn afterwards; ones registered beforehand are unaffected', async () => {
    forgetSecrets();
    // A process that already bound the same Key
    registerSecret(req.apiKey);
    let during = '';
    fakeOkx(async () => {
      during = scrubSecrets(`pp=${PASS} key=${req.apiKey}`);
      return {
        valid: true,
        permissions: { read: true, trade: true, withdraw: false },
        ipWhitelisted: 'unknown',
      };
    });
    const r = await verify(req);
    expect(r.ok).toBe(true);
    expect(during).toBe('pp=*** key=***');
    expect(scrubSecrets(`pp=${PASS}`)).toBe(`pp=${PASS}`);
    expect(scrubSecrets(`key=${req.apiKey}`)).toBe('key=***');
  });

  test('withdrawn as well when verification throws (network failure etc.)', async () => {
    forgetSecrets();
    fakeOkx(async () => {
      throw new NetworkError(
        'okx',
        'okx request failed: /api/v5/account/config',
      );
    });
    const r = await verify(req);
    expect(r.ok).toBe(false);
    expect(scrubSecrets(`pp=${PASS}`)).toBe(`pp=${PASS}`);
  });
});
