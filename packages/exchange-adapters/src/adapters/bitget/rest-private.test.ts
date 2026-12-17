import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { hasBlockedPermissions } from '@hoko/schemas';
import {
  AuthError,
  ExchangeUnavailableError,
  InvalidOrderError,
} from '../../core/errors';
import {
  bitgetAuthHeaders,
  bitgetResponseError,
  isBitgetAuthCode,
  isLegacyClassicKey,
  mapAccountInfoToCheck,
  mapBitgetPosition,
  refineBitgetTradeError,
  roundBitgetPriceToStep,
  roundToBitgetStep,
  sumUsdt,
} from './rest-private';

describe('bitgetAuthHeaders', () => {
  const credentials = {
    exchange: 'bitget',
    apiKey: 'key-1',
    apiSecret: 'secret-1',
    passphrase: 'pass-1',
  } as const;
  const ts = '1721880000000';

  test('signature = Base64(HMAC-SHA256(ts + METHOD + path(+?query) + body))', () => {
    const path = '/api/v2/spot/account/info';
    const headers = bitgetAuthHeaders(credentials, 'get', path, '', ts);
    const expected = createHmac('sha256', 'secret-1')
      .update(`${ts}GET${path}`)
      .digest('base64');
    expect(headers['ACCESS-SIGN']).toBe(expected);
    expect(headers['ACCESS-KEY']).toBe('key-1');
    expect(headers['ACCESS-PASSPHRASE']).toBe('pass-1');
    expect(headers['ACCESS-TIMESTAMP']).toBe(ts);
  });

  test('demo keys carry paptrading: 1, live keys do not (without this header the exchange returns 40099)', () => {
    const path = '/api/v2/spot/account/info';
    expect(
      bitgetAuthHeaders(credentials, 'GET', path, '', ts).paptrading,
    ).toBeUndefined();
    expect(
      bitgetAuthHeaders(
        { ...credentials, simulated: true },
        'GET',
        path,
        '',
        ts,
      ).paptrading,
    ).toBe('1');
  });

  test('query is included in the signature (with ?)', () => {
    const pathWithQuery = '/api/v2/account/all-account-balance?coin=USDT';
    const headers = bitgetAuthHeaders(
      credentials,
      'GET',
      pathWithQuery,
      '',
      ts,
    );
    const expected = createHmac('sha256', 'secret-1')
      .update(`${ts}GET${pathWithQuery}`)
      .digest('base64');
    expect(headers['ACCESS-SIGN']).toBe(expected);
  });
});

describe('mapAccountInfoToCheck', () => {
  test('read + trade, no withdrawal, IP bound, main account', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1111',
        ips: '52.74.112.8',
        authorities: ['stor', 'stow'], // Spot read-only + spot read-write
        parentId: null,
      },
      'classic',
    );
    expect(check).toEqual({
      valid: true,
      permissions: {
        read: true,
        trade: true,
        withdraw: false,
        transfer: false,
      },
      ipWhitelisted: true,
      ipWhitelist: { entries: ['52.74.112.8'], complete: true },
      accountId: '1111',
      accountKind: 'master',
      masterAccountId: '1111',
      brokerAffiliation: 'none',
      accountMode: 'classic',
    });
  });

  test('accountMode passed through as is so upper layers can route v2/v3 and persist it', () => {
    const info = { userId: '1', ips: '', authorities: ['stor'] };
    expect(mapAccountInfoToCheck(info, 'uta').accountMode).toBe('uta');
    expect(mapAccountInfoToCheck(info, 'classic').accountMode).toBe('classic');
  });

  test('withdraw / transfer permission detection (upper layer blocks withdrawal keys)', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1',
        ips: '',
        // Spot read-write + withdraw + transfer (write)
        authorities: ['stow', 'wwow', 'wtow'],
        parentId: 0,
      },
      'classic',
    );
    expect(check.permissions.withdraw).toBe(true);
    expect(check.permissions.transfer).toBe(true);
    expect(check.permissions.trade).toBe(true);
    expect(check.ipWhitelisted).toBe(false);
  });

  test('classic account: fully read-only key (codes ending in r) → no trade capability', () => {
    // Tested sample: margin / futures orders / spot / futures positions, all
    // read-only
    const check = mapAccountInfoToCheck(
      { userId: '1', ips: '', authorities: ['smor', 'coor', 'stor', 'cpor'] },
      'classic',
    );
    expect(check.permissions.trade).toBe(false);
    expect(check.permissions.withdraw).toBe(false);
    expect(check.permissions.transfer).toBe(false);
    expect(check.unknownScopes).toBeUndefined();
  });

  test('classic account: wtor (view transfer records) is not transfer capability; wtow is', () => {
    const ro = mapAccountInfoToCheck(
      { userId: '1', ips: '', authorities: ['wtor'] },
      'classic',
    );
    expect(ro.permissions.transfer).toBe(false);
    const rw = mapAccountInfoToCheck(
      { userId: '1', ips: '', authorities: ['wtow'] },
      'classic',
    );
    expect(rw.permissions.transfer).toBe(true);
  });

  test('classic account: order-write permission of any business line counts as trade capability', () => {
    for (const scope of ['coow', 'cpow', 'stow', 'smow', 'ttow']) {
      const check = mapAccountInfoToCheck(
        { userId: '1', ips: '', authorities: [scope] },
        'classic',
      );
      expect(check.permissions.trade).toBe(true);
    }
  });

  test('classic account: unknown permission codes are also fail-closed (previously only UTA had this fallback)', () => {
    const check = mapAccountInfoToCheck(
      { userId: '1', ips: '', authorities: ['stow', 'xxxw'] },
      'classic',
    );
    expect(check.unknownScopes).toEqual(['xxxw']);
  });

  test('channelCode set → attributed to another channel (fee share downgraded)', () => {
    // Tested sample: a demo UTA key returns channelCode "k4gt"
    const base = {
      userId: '1',
      ips: '',
      permissions: ['uta_trade'],
      permType: 'read_and_write',
    };
    expect(
      mapAccountInfoToCheck({ ...base, channelCode: 'k4gt' }, 'uta')
        .brokerAffiliation,
    ).toBe('other');
    // The v2 path carries channelCode too
    expect(
      mapAccountInfoToCheck(
        { userId: '1', ips: '', authorities: ['stor'], channelCode: 'k4gt' },
        'classic',
      ).brokerAffiliation,
    ).toBe('other');
  });

  test('channelCode passed out trimmed when set, omitted when empty (#1373)', () => {
    const base = { userId: '1', ips: '', authorities: ['stor'] };
    expect(
      mapAccountInfoToCheck({ ...base, channelCode: ' k4gt ' }, 'uta')
        .channelCode,
    ).toBe('k4gt');
    for (const channelCode of [null, '', '  ', undefined]) {
      expect(
        'channelCode' in
          mapAccountInfoToCheck({ ...base, channelCode }, 'classic'),
      ).toBe(false);
    }
  });

  test('channelCode empty/null/missing → not attributed to anyone else (full fee share)', () => {
    const base = { userId: '1', ips: '', authorities: ['stor'] };
    // Bitget returns null when no channel is attached (same as
    // ips/inviterId); empty string and missing field are treated as no
    // channel too
    expect(
      mapAccountInfoToCheck({ ...base, channelCode: null }, 'classic')
        .brokerAffiliation,
    ).toBe('none');
    expect(
      mapAccountInfoToCheck({ ...base, channelCode: '' }, 'classic')
        .brokerAffiliation,
    ).toBe('none');
    expect(
      mapAccountInfoToCheck({ ...base, channelCode: '  ' }, 'classic')
        .brokerAffiliation,
    ).toBe('none');
    expect(mapAccountInfoToCheck(base, 'classic').brokerAffiliation).toBe(
      'none',
    );
  });

  test('parentId ≠ userId → sub-account; equal to self / 0 / empty → main account; parent uid surfaced in both cases', () => {
    const base = { ips: '', authorities: ['stor'] };
    const pick = (info: Parameters<typeof mapAccountInfoToCheck>[0]) => {
      const c = mapAccountInfoToCheck({ ...base, ...info }, 'classic');
      return [c.accountKind, c.masterAccountId];
    };
    expect(pick({ userId: '22', parentId: '11' })).toEqual(['sub', '11']);
    expect(pick({ userId: '11', parentId: '11' })).toEqual(['master', '11']);
    expect(pick({ userId: '11', parentId: 0 })).toEqual(['master', '11']);
    expect(pick({ userId: '11', parentId: '' })).toEqual(['master', '11']);
    expect(pick({ userId: '11', parentId: null })).toEqual(['master', '11']);
    // Both userId and parentId missing (demo trading) → don't invent one
    expect(pick({ userId: null, parentId: null })).toEqual([
      'master',
      undefined,
    ]);
  });

  test('demo: ips / userId null → ipWhitelisted reports unknown, accountId omitted rather than "null"', () => {
    const check = mapAccountInfoToCheck(
      { userId: null, ips: null, authorities: ['stor'] },
      'classic',
    );
    expect(check.ipWhitelisted).toBe('unknown');
    expect(check.accountId).toBeUndefined();
    expect(check.valid).toBe(true);
  });

  test('UTA permissions field is equivalent to v2 authorities', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1',
        ips: '',
        permissions: ['uta_trade'],
        permType: 'read_and_write',
      },
      'uta',
    );
    expect(check.permissions.trade).toBe(true);
    expect(check.permissions.withdraw).toBe(false);
    expect(check.permissions.transfer).toBe(false);
  });

  test('UTA read-write key with uta_mgt: marked transferable but not blocked (transfers cannot leave the user account tree)', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1',
        ips: '',
        permissions: ['uta_trade', 'uta_mgt'],
        permType: 'read_and_write',
      },
      'uta',
    );
    expect(check.permissions.transfer).toBe(true);
    expect(check.permissions.withdraw).toBe(false);
    expect(check.unknownScopes).toBeUndefined();
    expect(hasBlockedPermissions(check)).toBe(false);
  });

  test('UTA withdrawal code is the literal withdraw → blocked', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1',
        ips: '',
        permissions: ['uta_trade', 'withdraw'],
        permType: 'read_and_write',
      },
      'uta',
    );
    expect(check.permissions.withdraw).toBe(true);
    expect(hasBlockedPermissions(check)).toBe(true);
  });

  test('copy-trading permission codes are in the known set and not blocked', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1',
        ips: '',
        permissions: [
          'uta_trade',
          'copy_futures_position',
          'copy_futures_order',
        ],
        permType: 'read_and_write',
      },
      'uta',
    );
    expect(check.unknownScopes).toBeUndefined();
    expect(hasBlockedPermissions(check)).toBe(false);
  });

  test('unknown permission code → counted in unknownScopes and blocked (fail-closed, never silently allowed)', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1',
        ips: '',
        permissions: ['uta_trade', 'uta_future_scope'],
        permType: 'read_and_write',
      },
      'uta',
    );
    expect(check.unknownScopes).toEqual(['uta_future_scope']);
    expect(hasBlockedPermissions(check)).toBe(true);
  });

  test('UTA read-only key (permType="readonly"): cannot move assets even with uta_mgt; nothing is blocked', () => {
    const check = mapAccountInfoToCheck(
      {
        userId: '1',
        ips: '',
        permissions: ['uta_trade', 'uta_mgt'],
        permType: 'readonly',
      },
      'uta',
    );
    expect(check.permissions.transfer).toBe(false);
    expect(check.permissions.trade).toBe(false); // Read-only keys can't trade
    expect(check.permissions.read).toBe(true);
    expect(hasBlockedPermissions(check)).toBe(false);
  });

  test('UTA permissions empty (observed: old demo keys) → not misjudged as high risk', () => {
    const check = mapAccountInfoToCheck(
      { userId: '1', ips: null, permissions: [], permType: 'unknown' },
      'uta',
    );
    expect(check.permissions.transfer).toBe(false);
    expect(check.permissions.withdraw).toBe(false);
  });

  test('authorities null → read-only fallback', () => {
    const check = mapAccountInfoToCheck(
      { userId: '1', ips: '', authorities: null },
      'classic',
    );
    expect(check.permissions).toEqual({
      read: true,
      trade: false,
      withdraw: false,
      transfer: false,
    });
  });
});

describe('isLegacyClassicKey', () => {
  test('permType="unknown" (old key created before the account upgraded to UTA) → treated as a classic key', () => {
    // Tested sample: v3 can't report permissions, and permissions is empty
    expect(isLegacyClassicKey({ permType: 'unknown', permissions: [] })).toBe(
      true,
    );
  });

  test('permType missing → also treated as a classic key (fail-closed)', () => {
    expect(isLegacyClassicKey({})).toBe(true);
  });

  test('permType readonly / read_and_write → a genuine UTA key', () => {
    expect(isLegacyClassicKey({ permType: 'readonly' })).toBe(false);
    expect(isLegacyClassicKey({ permType: 'read_and_write' })).toBe(false);
  });
});

describe('sumUsdt', () => {
  test('data null / empty array → 0 (both demo and empty accounts return null)', () => {
    expect(sumUsdt(null, (r: { usdtEquity?: string }) => r.usdtEquity)).toBe(0);
    expect(sumUsdt([], (r: { usdtEquity?: string }) => r.usdtEquity)).toBe(0);
  });

  test('empty-string / null numeric fields count as 0; the rest are summed', () => {
    const rows = [{ v: '1.5' }, { v: '' }, { v: null }, { v: '2.25' }];
    expect(sumUsdt(rows, (r) => r.v)).toBe(3.75);
  });
});

describe('bitgetResponseError', () => {
  const path = '/api/v2/spot/account/info';

  test('success envelope → no error', () => {
    expect(
      bitgetResponseError(
        200,
        { code: '00000', msg: 'success', data: {} },
        path,
      ),
    ).toBeNull();
  });

  test('HTTP 400 + auth code → AuthError (Bitget also returns 400 on auth failure)', () => {
    const err = bitgetResponseError(
      400,
      { code: '40037', msg: 'Apikey does not exist', data: null },
      path,
    );
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).raw).toEqual({
      code: '40037',
      message: 'Apikey does not exist',
    });
  });

  test('HTTP 400 + business code → error message carries code/msg instead of degrading to "http 400"', () => {
    const err = bitgetResponseError(
      400,
      { code: '40034', msg: 'Parameter does not exist', data: null },
      path,
    );
    expect(err).toBeInstanceOf(ExchangeUnavailableError);
    expect(err?.message).toContain('40034');
    expect(err?.message).toContain('Parameter does not exist');
    expect((err as ExchangeUnavailableError).raw).toEqual({
      code: '40034',
      message: 'Parameter does not exist',
    });
  });

  test('HTTP 400 + 40099 → AuthError; the binding page shows a "switch to demo" hint based on the code', () => {
    const err = bitgetResponseError(
      400,
      { code: '40099', msg: 'exchange environment is incorrect', data: null },
      path,
    );
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).raw?.code).toBe('40099');
  });

  test('missing envelope (gateway 5xx / non-JSON) → reports only the status code', () => {
    const err = bitgetResponseError(502, null, path);
    expect(err).toBeInstanceOf(ExchangeUnavailableError);
    expect(err?.message).toBe(`bitget http 502: ${path}`);
  });

  test('HTTP 401 without envelope → AuthError', () => {
    expect(bitgetResponseError(401, null, path)).toBeInstanceOf(AuthError);
  });
});

describe('isBitgetAuthCode', () => {
  test('40001–40015 / 40018 (IP) / 40037 (key does not exist) / 40099 (environment mismatch) → auth class', () => {
    for (const code of [
      '40001',
      '40008',
      '40009',
      '40012',
      '40015',
      '40018',
      '40037',
      '40099',
    ]) {
      expect(isBitgetAuthCode(code)).toBe(true);
    }
  });
  test('business error codes do not count as auth failures', () => {
    for (const code of ['00000', '40017', '40034', '43111', '50001']) {
      expect(isBitgetAuthCode(code)).toBe(false);
    }
  });
});

/**
 * Audit R4-11: directional snapping of order prices, semantics identical to
 * OKX's roundPriceToStep (all three exchanges keep their own copy; **change
 * one, check the other two**). User-entered limit prices floor for buys /
 * ceil for sells, so the fill never crosses the number the user wrote;
 * platform-picked counterparty prices still round to nearest.
 */
describe('roundBitgetPriceToStep: user limit price does not cross its bound', () => {
  test('default is identical to round-to-nearest', () => {
    expect(roundBitgetPriceToStep('100.06', '0.1')).toBe(
      roundToBitgetStep('100.06', '0.1'),
    );
  });

  test('buy rounds down / sell rounds up', () => {
    expect(roundBitgetPriceToStep('100.06', '0.1', 'down')).toBe('100');
    expect(roundBitgetPriceToStep('100.04', '0.1', 'up')).toBe('100.1');
  });

  test('a price already on the grid is not pushed away', () => {
    expect(roundBitgetPriceToStep('100.1', '0.1', 'up')).toBe('100.1');
    expect(roundBitgetPriceToStep('100.1', '0.1', 'down')).toBe('100.1');
  });
});

describe('mapBitgetStrategyStatus', () => {
  test('cancelled / failed observed live; any unseen value → unknown', async () => {
    const { mapBitgetStrategyStatus } = await import('./rest-private');
    expect(mapBitgetStrategyStatus('cancelled')).toBe('canceled');
    expect(mapBitgetStrategyStatus('canceled')).toBe('canceled');
    expect(mapBitgetStrategyStatus('executed')).toBe('triggered');
    expect(mapBitgetStrategyStatus('triggered')).toBe('triggered');
    expect(mapBitgetStrategyStatus('live')).toBe('live');
    expect(mapBitgetStrategyStatus('failed')).toBe('unknown');
    expect(mapBitgetStrategyStatus('')).toBe('unknown');
    expect(mapBitgetStrategyStatus(undefined)).toBe('unknown');
  });

  test('full coverage of documented enums: success=executed → triggered (audit M-B2)', async () => {
    const { mapBitgetStrategyStatus } = await import('./rest-private');
    // history-strategy-orders' status table: pending / success (executed) /
    // failed / cancelled / submitting. success used to land in unknown, so
    // OCO reaping got no evidence of "triggered" → the sibling leg stayed live
    // on the exchange
    expect(mapBitgetStrategyStatus('success')).toBe('triggered');
    expect(mapBitgetStrategyStatus('SUCCESS')).toBe('triggered');
    expect(mapBitgetStrategyStatus('pending')).toBe('live');
    expect(mapBitgetStrategyStatus('submitting')).toBe('live');
    // failed deliberately stays unknown: neither triggered nor cancelled; the
    // reaper falls back to position evidence
    expect(mapBitgetStrategyStatus('failed')).toBe('unknown');
  });
});

describe('assertBitgetWritableCategory (audit M-B4)', () => {
  test('USDT-margined allowed; other margin types explicitly rejected on the write side (read paths hardcode USDT-FUTURES)', async () => {
    const { assertBitgetWritableCategory } = await import('./rest-private');
    expect(assertBitgetWritableCategory('BTC-USDT-PERP')).toBe('USDT-FUTURES');
    expect(() => assertBitgetWritableCategory('BTC-USDC-PERP')).toThrow(
      /USDC-FUTURES/,
    );
  });
});

/**
 * Open time reads `createdTime` (current-position response table: "仓位创建时间"
 * (position creation time)), not `updatedTime` ("最近更新时间" (last update
 * time)). The two diverge widely on a position that has been added to and
 * paid funding; substituting the latter makes a position held for three days
 * show as "just opened" after every add.
 */
describe('mapBitgetPosition open time', () => {
  const base = {
    symbol: 'BTCUSDT',
    posSide: 'long' as const,
    total: '0.1',
    avgPrice: '100000',
    markPrice: '100000',
    unrealisedPnl: '0',
    leverage: '3',
    marginMode: 'crossed' as const,
    positionBalance: '100',
  };

  test('when createdTime differs from updatedTime, openedTs takes createdTime', () => {
    const p = mapBitgetPosition({
      ...base,
      createdTime: '1700000000000',
      updatedTime: '1700009999000',
    });
    expect(p?.openedTs).toBe(1_700_000_000_000);
    expect(p?.ts).toBe(1_700_009_999_000);
  });

  test('createdTime missing / empty string does not invent a 0 (0 would render as 1970)', () => {
    expect(
      mapBitgetPosition({ ...base, updatedTime: '1700009999000' })?.openedTs,
    ).toBeUndefined();
    expect(
      mapBitgetPosition({
        ...base,
        createdTime: '',
        updatedTime: '1700009999000',
      })?.openedTs,
    ).toBeUndefined();
  });
});

/**
 * 25212 "重复的clientOid" (duplicate clientOid) must be recognized by code
 * (#568). Wording match ("duplicat|重复") is only a fallback; different text
 * (e.g. an English endpoint returning "clientOid already used") slips through
 * as ExchangeUnavailable → api treats it as ack_unknown and never closes it
 * out. DUPLICATE goes through reconciliation by clientOrderId, and this code
 * is its only entry point on the Bitget side.
 */
describe('refineBitgetTradeError: 25212 classified by code as DUPLICATE_CLIENT_ORDER_ID', () => {
  test('recognized by code even when the message has no duplicate keyword (English or Chinese)', () => {
    const err = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '25212',
        message: 'clientOid already used',
      }),
    );
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect((err as InvalidOrderError).reason).toBe('DUPLICATE_CLIENT_ORDER_ID');
  });

  test('other codes + unrelated message → kept as is (not swallowed into a rejection)', () => {
    const raw = new ExchangeUnavailableError('bitget', 'bitget api error', {
      code: '40725',
      message: 'service return an error',
    });
    expect(refineBitgetTradeError(raw)).toBe(raw);
  });
});

/**
 * 25205 / 25206 "{0}交易价格不能低于/高于{1}%" (#1225): seen on the sim when
 * a limit line was dragged > 5% past the market. Unrecognized, it stayed
 * ExchangeUnavailable — a 502 "temporarily unavailable, retry later" on amend
 * and ack_unknown on place, though nothing was accepted.
 */
describe('refineBitgetTradeError: 25205 / 25206 price band → PRICE_OUT_OF_RANGE (#1225)', () => {
  for (const [code, message] of [
    ['25206', 'BTCUSDT交易价格不能高于5%'],
    ['25205', 'BTCUSDT交易价格不能低于5%'],
    // The English payload isn't in the docs; whatever it says, the code wins
    ['25206', 'The order price is higher than the highest bid price'],
  ] as const) {
    test(`${code}: ${message}`, () => {
      const err = refineBitgetTradeError(
        new ExchangeUnavailableError('bitget', 'bitget api error', {
          code,
          message,
        }),
        // Amend / cancel call sites pass goneAware; a price reject is not
        // "the order is gone"
        { goneAware: true },
      );
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe('PRICE_OUT_OF_RANGE');
    });
  }

  test('ahead of the wording rules: a code-25206 payload mentioning "minimum" stays a price reject', () => {
    const err = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '25206',
        message: 'price exceeds the minimum sell price',
      }),
    );
    expect((err as InvalidOrderError).reason).toBe('PRICE_OUT_OF_RANGE');
  });

  test('Chinese wording without the code still falls back to the price band', () => {
    const err = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '40000',
        message: 'BTCUSDT交易价格不能高于5%',
      }),
    );
    expect((err as InvalidOrderError).reason).toBe('PRICE_OUT_OF_RANGE');
  });

  test('the same digits in an unrelated payload do not count as the code', () => {
    const err = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '40000',
        message: 'qty 25206 rejected',
      }),
    );
    expect(err).toBeInstanceOf(ExchangeUnavailableError);
  });
});

describe('refineBitgetTradeError: 25100 symbol does not exist → INSTRUMENT_NOT_FOUND (#221)', () => {
  test('recognized by code, not classified as "trading suspended"', () => {
    const err = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '25100',
        message: 'symbol does not exist',
      }),
    );
    expect((err as InvalidOrderError).reason).toBe('INSTRUMENT_NOT_FOUND');
  });

  test('the same digits appearing by chance in the payload (price etc.) do not count as this code', () => {
    const err = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '40000',
        message: 'order price 25100 rejected by risk engine',
      }),
    );
    expect(err).toBeInstanceOf(ExchangeUnavailableError);
    const dup = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '40000',
        message: 'qty 25212 rejected',
      }),
    );
    expect(dup).toBeInstanceOf(ExchangeUnavailableError);
  });
});
