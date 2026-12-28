import { beforeEach, describe, expect, test } from 'bun:test';
import {
  BitgetPrivateTradingClient,
  resetBitgetAccountCaches,
} from './rest-private';

// Before, not after: other files' clients leave this key's mode known
beforeEach(resetBitgetAccountCaches);

/**
 * #217: Bitget perp trading eligibility. The criterion is the same
 * accountMode probe as ensureUta before ordering (`/api/v3/account/settings`;
 * classic accounts fail with 40084) — the gate appears under exactly the
 * conditions in which ordering would be rejected.
 */
describe('Bitget getTradingEligibility (#217)', () => {
  const client = () =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey: 'k',
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  /**
   * Stub: account/settings returns the given status and body, other
   * endpoints return an empty success body
   */
  function withSettings(status: number, body: unknown) {
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      const [s, b] = url.includes('/api/v3/account/settings')
        ? [status, body]
        : [200, { code: '00000', msg: 'success', data: null }];
      return Promise.resolve(
        new Response(JSON.stringify(b), {
          status: s,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }) as unknown as typeof fetch;
    return {
      settingsCalls: () =>
        calls.filter((u) => u.includes('/api/v3/account/settings')).length,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('unified account: can trade', async () => {
    const m = withSettings(200, {
      code: '00000',
      msg: 'success',
      data: { accountMode: 'unified' },
    });
    try {
      expect(await client().getTradingEligibility('perp')).toEqual({
        eligible: true,
      });
    } finally {
      m.restore();
    }
  });

  test('classic account (settings call fails with 40084): cannot trade, cannot switch on behalf of the user', async () => {
    const m = withSettings(400, {
      code: '40084',
      msg: 'You are in Classic Account mode, and cannot use Unified Account API',
      data: null,
    });
    try {
      expect(await client().getTradingEligibility('perp')).toEqual({
        eligible: false,
        mode: '经典账户',
        switchable: false,
      });
    } finally {
      m.restore();
    }
  });

  test('probe failure (not 40084) is rethrown as is for the api to handle as "hide the gate", not judged classic', async () => {
    const m = withSettings(500, {
      code: '50000',
      msg: 'system error',
      data: null,
    });
    try {
      await expect(client().getTradingEligibility('perp')).rejects.toThrow();
    } finally {
      m.restore();
    }
  });

  test('non-perp categories are not probed and pass straight through', async () => {
    const m = withSettings(200, { code: '00000', data: {} });
    try {
      expect(await client().getTradingEligibility('option')).toEqual({
        eligible: true,
      });
      expect(m.settingsCalls()).toBe(0);
    } finally {
      m.restore();
    }
  });

  test('same client fetching balance then eligibility: settings is called only once (the order the api account endpoint uses)', async () => {
    const m = withSettings(200, {
      code: '00000',
      msg: 'success',
      data: { accountMode: 'unified' },
    });
    try {
      const c = client();
      // The balances body is an empty stub; only the probe count matters here
      await c.getBalances().catch(() => {});
      await c.getTradingEligibility('perp');
      expect(m.settingsCalls()).toBe(1);
    } finally {
      m.restore();
    }
  });
});
