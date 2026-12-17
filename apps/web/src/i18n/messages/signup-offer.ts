import type { Messages } from './types';

/**
 * Wording for exchange signup offers (#894: links and rates live in
 * lib/exchange-signup.ts, the copy outlet is lib/exchange-signup-copy.ts).
 * A different pipeline from "交易返现" (trading cashback; broker fee share,
 * hosted edition); naming conventions are in the internal "手续费减免 /
 * 返现命名口径" (Fee discount / cashback naming) doc. Keys are flat slugs
 * prefixed `signup-offer-`; reasoning in i18n/index.ts.
 *
 * When configured as a plain signup link without an offer, these entries
 * are not used at all (no "0%" rendered).
 */
export const signupOffer = {
  'signup-offer-pct-fee-discount': {
    zh: '{pct}% 手续费减免',
    en: '{pct}% fee discount',
  },
  'signup-offer-pct-fee-cashback': {
    zh: '{pct}% 手续费返现',
    en: '{pct}% fee rebate',
  },
  'signup-offer-discount-at-order-time-cashback-afterwards': {
    zh: '减免在下单时直接生效；返现由交易所事后直接返还至你的交易所账户',
    en: 'A discount applies at order time; a rebate is paid back by the exchange into your exchange account afterwards.',
  },
  'signup-offer-save-up-max-pct': {
    zh: '注册最高省 {maxPct}% 手续费',
    en: 'Save up to {maxPct}% on fees by signing up',
  },
  'signup-offer-new-accounts-get-v0': {
    zh: '新用户注册享 {v0}',
    en: 'New accounts get {v0}',
  },
  'signup-offer-taking-v0-sign-up-page-new': {
    zh: '正在跳转到{v0}注册页（新用户享 {v1}）…{v2}',
    en: 'Taking you to the {v0} sign-up page (new accounts get {v1})…{v2}',
  },
  'signup-offer-no-v0-account-sign-up-get': {
    zh: '没有 {v0} 账户？注册享 {v1} →',
    en: 'No {v0} account? Sign up and get {v1} →',
  },
} as const satisfies Messages;
