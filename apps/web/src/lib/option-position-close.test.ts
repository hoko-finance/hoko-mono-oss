import { describe, expect, test } from 'bun:test';
import type { Position } from '@hoko/schemas';
import { t } from '@/i18n';
import type { CloseOptionPositionRequest } from './option-orders';
import {
  type AccountOrder,
  type AccountPosition,
  approxPnlUsdText,
  optionCloseDetailRows,
  pendingCloseBaseQty,
  pendingCloseOrders,
} from './option-position-close';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const SYMBOL = 'BTC-USD-261113-77000-P';

const short: AccountPosition = {
  ref: { exchange: 'okx', symbol: SYMBOL, marketType: 'option' },
  side: 'short',
  quantity: '0.01',
  contracts: '1',
  accountId: A,
} as AccountPosition;

const order = (o: Partial<AccountOrder>): AccountOrder =>
  ({
    ref: { exchange: 'okx', symbol: SYMBOL, marketType: 'option' },
    orderId: 'x',
    side: 'buy',
    type: 'limit',
    price: '0.0315',
    quantity: '0.01',
    filledQuantity: '0',
    accountId: A,
    createdTs: 1,
    ...o,
  }) as AccountOrder;

describe('pendingCloseOrders', () => {
  test("another account's resting order on the same contract takes nothing", () => {
    // Two OKX accounts are two positions on the exchange side: B's buy must
    // not zero out A's closable quantity
    const orders = [order({ orderId: 'b', accountId: B })];
    expect(pendingCloseOrders(short, orders)).toEqual([]);
    expect(pendingCloseBaseQty(short, orders)).toBe(0);
  });

  test("this account's opposite-side order takes its unfilled part", () => {
    // Placed 3, 2 filled: 1 contract still rests
    const orders = [
      order({ orderId: 'a', quantity: '0.03', filledQuantity: '0.02' }),
    ];
    expect(pendingCloseOrders(short, orders).map((o) => o.orderId)).toEqual([
      'a',
    ]);
    expect(pendingCloseBaseQty(short, orders)).toBeCloseTo(0.01, 12);
  });

  test('same-side, other-contract and fully filled rows are dropped', () => {
    const orders = [
      order({ orderId: 'same-side', side: 'sell' }),
      order({ orderId: 'other', ref: { ...short.ref, symbol: 'X' } }),
      order({ orderId: 'filled', filledQuantity: '0.01' }),
      order({
        orderId: 'other-ex',
        ref: { ...short.ref, exchange: 'deribit' },
      }),
    ];
    expect(pendingCloseOrders(short, orders)).toEqual([]);
  });

  test('listed oldest first', () => {
    const orders = [
      order({ orderId: 'new', createdTs: 20 }),
      order({ orderId: 'old', createdTs: 10 }),
    ];
    expect(pendingCloseOrders(short, orders).map((o) => o.orderId)).toEqual([
      'old',
      'new',
    ]);
  });
});

describe('approxPnlUsdText: coin-margined Est. PnL in dollars', () => {
  test('coin amount × index price, signed, 2 decimals truncated', () => {
    expect(approxPnlUsdText(0.0001, 'BTC', 98_765.43)).toBe('≈ +$9.87');
    expect(approxPnlUsdText(-0.00054342, 'BTC', 100_000)).toBe('≈ -$54.34');
  });

  test('USD-margined is already dollars: nothing to add', () => {
    expect(approxPnlUsdText(12.5, 'USD', 100_000)).toBeUndefined();
  });

  test('no usable index price: left out, never a guess', () => {
    expect(approxPnlUsdText(0.0001, 'BTC', undefined)).toBeUndefined();
    expect(approxPnlUsdText(0.0001, 'BTC', 0)).toBeUndefined();
    expect(approxPnlUsdText(0.0001, 'BTC', Number.NaN)).toBeUndefined();
    expect(approxPnlUsdText(Number.NaN, 'BTC', 100_000)).toBeUndefined();
  });
});

describe('optionCloseDetailRows: market close-all summary with the $ reference', () => {
  const CALL = 'BTC-USD-261113-77000-C';
  const pos = (o: Partial<Position> = {}): Position =>
    ({
      ref: { exchange: 'okx', symbol: CALL, marketType: 'option' },
      side: 'long',
      quantity: '0.01',
      contracts: '1',
      entryPrice: '0.02',
      markPrice: '0.03',
      unrealizedPnl: '0.0001',
      unrealizedPnlUsd: '9.88',
      ts: 1,
      ...o,
    }) as Position;
  const close = (baseQty: string) => ({
    qtyText: '1',
    vars: { baseQty } as CloseOptionPositionRequest,
  });
  const row = (rows: [string, string][], label: string) =>
    rows.find(([l]) => l === label)?.[1];

  test('with an index price: the dollars and the index price on rows of their own', () => {
    const rows = optionCloseDetailRows(pos(), close('0.01'), 100_000);
    expect(rows.slice(-3)).toEqual([
      [t('positions-estimated-pnl'), '+0.0001 BTC'],
      [t('positions-estimated-pnl-usd'), '≈ +$10.00'],
      [t('perp-index-price'), '$100,000.00'],
    ]);
  });

  test('no index price yet: exactly the coin rows, nothing in dollars', () => {
    const rows = optionCloseDetailRows(pos(), close('0.01'));
    expect(rows.at(-1)).toEqual([t('positions-estimated-pnl'), '+0.0001 BTC']);
    expect(rows.some(([, v]) => v.includes('$'))).toBe(false);
  });

  test('partial close: the whole-position row stays in coin, only the estimate is converted', () => {
    const rows = optionCloseDetailRows(
      pos({ quantity: '0.02', contracts: '2', unrealizedPnl: '0.0002' }),
      close('0.01'),
      100_000,
    );
    expect(row(rows, t('positions-unrealized-pnl-whole-position'))).toBe(
      '+0.0002 BTC',
    );
    expect(row(rows, t('positions-estimated-pnl-usd'))).toBe('≈ +$10.00');
  });

  test('USD-margined: no ≈ $ anywhere, no index row', () => {
    const rows = optionCloseDetailRows(
      pos({
        ref: {
          exchange: 'deribit',
          symbol: 'BTC_USDC-261113-77000-C',
          marketType: 'option',
        },
        entryPrice: '200',
        markPrice: '300',
        unrealizedPnl: '1',
        unrealizedPnlUsd: '1',
      }),
      close('0.01'),
      100_000,
    );
    expect(row(rows, t('positions-estimated-pnl-usd'))).toBeUndefined();
    expect(row(rows, t('perp-index-price'))).toBeUndefined();
  });
});
