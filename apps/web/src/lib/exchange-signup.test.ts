import { describe, expect, test } from 'bun:test';
import { t } from '@/i18n';
import {
  DEFAULT_EXCHANGE_SIGNUPS,
  EXCHANGE_SIGNUPS,
  MAX_SIGNUP_REBATE_PCT,
  maxSignupRebatePct,
  parseExchangeSignupConfig,
  resolveExchangeSignups,
} from './exchange-signup';
import {
  optionSignupCtaLabel,
  signupBenefitLabel,
} from './exchange-signup-copy';

const resolve = (raw: string) =>
  resolveExchangeSignups(parseExchangeSignupConfig(raw));

describe('default config (EXCHANGE_SIGNUP_LINKS unset) = Hoko invite links and ratios', () => {
  test('links and ratios match the table hard-coded before #894 word for word', () => {
    expect(resolve('')).toEqual({
      okx: {
        name: 'OKX',
        url: 'https://www.hnrvqbxkptm.org/join/HOKOMAX',
        benefit: { rebatePct: 40, kind: 'cashback' },
      },
      bitget: {
        name: 'Bitget',
        url: 'https://partner.bitget.com/bg/HOKOMAX',
        benefit: { rebatePct: 50, kind: 'cashback' },
      },
      deribit: {
        name: 'Deribit',
        url: 'https://www.deribit.com/?reg=20889.1611&q=home',
        benefit: { rebatePct: 10, kind: 'discount' },
      },
    });
    // bun test has no vite define, so module-level constants fall back to
    // their defaults
    expect(EXCHANGE_SIGNUPS).toEqual(DEFAULT_EXCHANGE_SIGNUPS);
    expect(MAX_SIGNUP_REBATE_PCT).toBe(50);
  });

  test('copy: Deribit says discount, the rest say cashback; the options page CTA includes the ratio', () => {
    const d = DEFAULT_EXCHANGE_SIGNUPS;
    expect(signupBenefitLabel(d.okx.benefit)).toBe(
      t('signup-offer-pct-fee-cashback', { pct: 40 }),
    );
    expect(signupBenefitLabel(d.deribit.benefit)).toBe(
      t('signup-offer-pct-fee-discount', { pct: 10 }),
    );
    expect(optionSignupCtaLabel('OKX', d.okx.benefit)).toBe(
      t('signup-offer-no-v0-account-sign-up-get', {
        v0: 'OKX',
        v1: t('signup-offer-pct-fee-cashback', { pct: 40 }),
      }),
    );
  });
});

describe('custom links and ratios', () => {
  const s = resolve(
    JSON.stringify({
      okx: { url: 'https://www.okx.com/join/MINE', rebatePct: 15 },
      deribit: { url: 'https://www.deribit.com/?reg=1', rebatePct: 5 },
    }),
  );

  test('exchanges listed are replaced with your own, the unlisted keep the Hoko default', () => {
    expect(s.okx).toEqual({
      name: 'OKX',
      url: 'https://www.okx.com/join/MINE',
      benefit: { rebatePct: 15, kind: 'cashback' },
    });
    expect(s.bitget).toEqual(DEFAULT_EXCHANGE_SIGNUPS.bitget);
  });

  test('without kind the default mechanism of the exchange applies (Deribit stays a discount, never called cashback)', () => {
    expect(s.deribit.benefit).toEqual({ rebatePct: 5, kind: 'discount' });
    expect(signupBenefitLabel(s.deribit.benefit)).toBe(
      t('signup-offer-pct-fee-discount', { pct: 5 }),
    );
  });

  test('kind can be overridden explicitly', () => {
    const r = resolve(
      '{"okx":{"url":"https://x.example/a","rebatePct":7,"kind":"discount"}}',
    );
    expect(r.okx.benefit).toEqual({ rebatePct: 7, kind: 'discount' });
  });
});

describe('plain signup link, no benefit', () => {
  const plain = resolve(
    JSON.stringify({
      okx: { url: 'https://www.okx.com/join' },
      bitget: { url: 'https://www.bitget.com/register' },
      deribit: { url: 'https://www.deribit.com/register' },
    }),
  );

  test('benefit is null and the copy function returns null (callers render nothing, not 0%)', () => {
    expect(plain.okx).toEqual({
      name: 'OKX',
      url: 'https://www.okx.com/join',
      benefit: null,
    });
    expect(signupBenefitLabel(plain.okx.benefit)).toBeNull();
    expect(signupBenefitLabel(plain.deribit.benefit)).toBeNull();
  });

  test('"save up to x%" is null when no exchange has a benefit', () => {
    expect(maxSignupRebatePct(plain)).toBeNull();
  });

  test('the options page CTA drops the "sign up for …" half sentence', () => {
    expect(optionSignupCtaLabel('OKX', null)).toBe(
      t('option-no-v0-account-sign-up', { v0: 'OKX' }),
    );
  });

  test('when only some exchanges lack a benefit, the top tier is taken from those that have one', () => {
    const mixed = resolve(
      '{"bitget":{"url":"https://www.bitget.com/register"}}',
    );
    expect(mixed.bitget.benefit).toBeNull();
    expect(maxSignupRebatePct(mixed)).toBe(40);
  });
});

describe('invalid config fails at build time (vite.config.ts calls the same parser)', () => {
  test.each([
    ['坏 JSON', '{okx:'],
    ['未知交易所', '{"binance":{"url":"https://x.example"}}'],
    ['字段名拼错', '{"okx":{"url":"https://x.example","rebate_pct":20}}'],
    [
      '比例为 0（无优惠只有一种写法：不写）',
      '{"okx":{"url":"https://x.example","rebatePct":0}}',
    ],
    ['比例越界', '{"okx":{"url":"https://x.example","rebatePct":120}}'],
    ['非 https', '{"okx":{"url":"http://x.example"}}'],
    ['缺 url', '{"okx":{"rebatePct":20}}'],
  ])('%s', (_name, raw) => {
    expect(() => parseExchangeSignupConfig(raw)).toThrow(
      /EXCHANGE_SIGNUP_LINKS/,
    );
  });

  test('blank = default', () => {
    expect(parseExchangeSignupConfig('  ')).toEqual({});
  });
});
