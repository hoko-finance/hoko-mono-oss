// Relative paths and zero `@/` dependencies: vite.config.ts imports this file
// at build time (to validate config), when vite's path aliases don't exist
// yet; for the same reason no i18n here — copy is in exchange-signup-copy.ts
import { z } from 'zod';

/**
 * **Single source** of exchange sign-up links and sign-up offers (#894, epic
 * #891 / Discussion #839 A5).
 *
 * Every in-app "sign up" entry points to `/register/:exchange`
 * (pages/register-redirect.tsx), which redirects to the link given here —
 * changing a link only changes config, with no need to revisit each entry.
 *
 * This is the "sign-up offer", a separate path from api-binding's "交易返现"
 * (trading cashback; goes through the broker code, settles to us, then is
 * claimed by the user).
 *
 * ## Why config
 *
 * Same logic as the broker code (#892): defaults to Hoko's invite links;
 * self-hosted / public editions can swap in their own invite links, or just
 * use plain sign-up links without an invite code and show no offer at all.
 *
 * Config goes through the build-time constant `__EXCHANGE_SIGNUP_LINKS__`,
 * injected **by name** by vite.config.ts from `EXCHANGE_SIGNUP_LINKS` in the
 * root `.env` (same approach as the two PostHog keys) — no separate
 * `VITE_`-prefixed key: prefix matching means "a whole class of keys
 * automatically enters the bundle", while we want to expose just this one.
 * Format and examples in the root `.env.example`; invalid config fails the
 * build outright rather than shipping with half a config.
 *
 * ## Links decoupled from offer copy
 *
 * This file only describes "what the link is, the offer percentage, which
 * mechanism" and produces no copy; the "省 x% / 返现 x%" (save x% / x%
 * cashback) wording is in exchange-signup-copy.ts, depending only on the
 * `benefit` field here. Both are on the open-source path (decided in #900):
 * the open-source edition also defaults to Hoko's sign-up links, and the
 * percentages are just as real for open-source users; when a deployer
 * switches to plain links without offers, the copy isn't rendered at all.
 * Don't confuse this with the hosted edition's "交易返现" (trading cashback;
 * broker fee share, in `src/cloud/`).
 */

export const SIGNUP_EXCHANGE_IDS = ['okx', 'bitget', 'deribit'] as const;
export type SignupExchangeId = (typeof SIGNUP_EXCHANGE_IDS)[number];

/**
 * The exchanges' payback mechanisms differ, so copy must follow `kind`
 * rather than use one word for all:
 * - `discount`: the fee is reduced directly at order time, and the bill the
 *   user sees is already discounted → say "减免" (discount)
 * - `cashback`: the exchange charges in full and later pays back to the
 *   user's exchange account → say "返现" (cashback); calling it "减免"
 *   (discount), a user checking the bill would find the fee not a cent
 *   lower — a genuine customer complaint
 * Naming conventions: see the internal "手续费减免 / 返现命名口径" (fee
 * discount / cashback naming) document.
 */
export type SignupBenefitKind = 'cashback' | 'discount';

export interface SignupBenefit {
  /**
   * Stored as a number rather than a '20%' string: aggregates like "最高省 x%"
   * (save up to x%) needn't parse copy
   */
  rebatePct: number;
  kind: SignupBenefitKind;
}

export interface ExchangeSignup {
  name: string;
  url: string;
  /**
   * null = plain sign-up link, no offer: none of the offer copy is rendered
   * (rather than showing 0%)
   */
  benefit: SignupBenefit | null;
}

/**
 * Defaults = Hoko's invite links and percentages (unconfigured, the UI is
 * exactly as before #894)
 */
export const DEFAULT_EXCHANGE_SIGNUPS: Record<
  SignupExchangeId,
  ExchangeSignup
> = {
  okx: {
    name: 'OKX',
    url: 'https://www.hnrvqbxkptm.org/join/HOKOMAX',
    // 20 → 40 on 2026-11-04 (#1357): the OKX tier was raised to 40%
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
    // 10% deducted from trading fees in real time, not paid back afterwards
    benefit: { rebatePct: 10, kind: 'discount' },
  },
};

/**
 * Override entry for one exchange. strictObject: a misspelled field name
 * (`rebate_pct`) must error immediately, or it silently becomes "no offer" —
 * the build passes, and nobody notices a whole block of copy missing in
 * production.
 */
const overrideSchema = z.strictObject({
  url: z.url({ protocol: /^https$/ }),
  /**
   * Absent = plain sign-up link, no offer. 0 isn't accepted: "no offer" has
   * only one spelling (omit it), so the UI never shows "省 0%" (save 0%).
   */
  rebatePct: z.number().gt(0).max(100).optional(),
  /**
   * Absent = the exchange's default mechanism (Deribit is a real-time
   * discount, the others cashback afterwards)
   */
  kind: z.enum(['cashback', 'discount']).optional(),
});

const configSchema = z.strictObject({
  okx: overrideSchema.optional(),
  bitget: overrideSchema.optional(),
  deribit: overrideSchema.optional(),
});
export type ExchangeSignupConfig = z.infer<typeof configSchema>;

/**
 * Parses `EXCHANGE_SIGNUP_LINKS` (JSON). Empty string = all defaults.
 *
 * Exchanges not listed keep Hoko's defaults — to switch everything to plain
 * sign-up links, list all three. Throws when invalid: vite.config.ts calls
 * it at build time, turning config errors into build failures.
 */
export function parseExchangeSignupConfig(raw: string): ExchangeSignupConfig {
  const text = raw.trim();
  if (text === '') return {};
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `EXCHANGE_SIGNUP_LINKS 不是合法 JSON：${(err as Error).message}`,
    );
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `EXCHANGE_SIGNUP_LINKS 配置非法：${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}

export function resolveExchangeSignups(
  config: ExchangeSignupConfig,
): Record<SignupExchangeId, ExchangeSignup> {
  const out = { ...DEFAULT_EXCHANGE_SIGNUPS };
  for (const id of SIGNUP_EXCHANGE_IDS) {
    const o = config[id];
    if (!o) continue;
    const base = DEFAULT_EXCHANGE_SIGNUPS[id];
    out[id] = {
      name: base.name,
      url: o.url,
      benefit:
        o.rebatePct === undefined
          ? null
          : {
              rebatePct: o.rebatePct,
              kind: o.kind ?? base.benefit?.kind ?? 'cashback',
            },
    };
  }
  return out;
}

/**
 * The highest tier across exchanges (for the binding empty state's "最高省 x%"
 * (save up to x%)); null when no exchange has an offer, and that copy isn't
 * rendered at all.
 */
export function maxSignupRebatePct(
  signups: Record<SignupExchangeId, ExchangeSignup>,
): number | null {
  const pcts = SIGNUP_EXCHANGE_IDS.flatMap((id) => {
    const b = signups[id].benefit;
    return b ? [b.rebatePct] : [];
  });
  return pcts.length > 0 ? Math.max(...pcts) : null;
}

/**
 * Injected by vite.config.ts's `define`. Declared here rather than in
 * vite-env.d.ts: the root `tests/` and `bun test` don't have this constant,
 * and the `typeof` guard lets them fall back to defaults, so tests that
 * indirectly import this file needn't stuff values onto globalThis (compare
 * the spots in lib/telemetry.ts).
 */
declare const __EXCHANGE_SIGNUP_LINKS__: string | undefined;

/**
 * Sign-up links actually in effect for this build (config already validated
 * at build time)
 */
export const EXCHANGE_SIGNUPS = resolveExchangeSignups(
  parseExchangeSignupConfig(
    typeof __EXCHANGE_SIGNUP_LINKS__ === 'string'
      ? __EXCHANGE_SIGNUP_LINKS__
      : '',
  ),
);

export const MAX_SIGNUP_REBATE_PCT = maxSignupRebatePct(EXCHANGE_SIGNUPS);
