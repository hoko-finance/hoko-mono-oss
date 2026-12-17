import { t } from '@/i18n';
import type { SignupBenefit } from '@/lib/exchange-signup';

/**
 * Sign-up offer copy ("40% 手续费返现" (40% fee cashback), "10% 手续费减免"
 * (10% fee discount)).
 *
 * Kept separate from the links (#894): this one depends only on the config's
 * `benefit` field. Both stay on the open-source path (#900): rendered from
 * config, showing the Hoko links' percentages by default and nothing when
 * configured with no offer. Messages live in i18n/messages/signup-offer.ts
 * (keys use the neutral `signup-offer-` prefix, separate from "交易返现"
 * (trading cashback)).
 *
 * Every entry point that states a percentage goes through here, so a missed
 * spot can't call Deribit's real-time discount a cashback (the difference
 * between the two mechanisms: `SignupBenefitKind` in lib/exchange-signup.ts).
 *
 * Returns null = that exchange is configured as a plain sign-up link with no
 * offer: the caller doesn't render the block at all, rather than printing
 * "0% 手续费返现" (0% fee cashback).
 */
export function signupBenefitLabel(
  benefit: SignupBenefit | null,
): string | null {
  if (!benefit) return null;
  return benefit.kind === 'discount'
    ? t('signup-offer-pct-fee-discount', { pct: benefit.rebatePct })
    : t('signup-offer-pct-fee-cashback', { pct: benefit.rebatePct });
}

/**
 * The "没有 X 账户？注册享 …" (No X account? Sign up and get …) shown on the
 * option pages (novice / pro) when unbound; without an offer the second half
 * is dropped
 */
export function optionSignupCtaLabel(
  name: string,
  benefit: SignupBenefit | null,
): string {
  const label = signupBenefitLabel(benefit);
  return label
    ? t('signup-offer-no-v0-account-sign-up-get', { v0: name, v1: label })
    : t('option-no-v0-account-sign-up', { v0: name });
}
