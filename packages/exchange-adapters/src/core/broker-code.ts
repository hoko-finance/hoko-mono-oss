import { z } from 'zod';

/**
 * Hoko's own Broker attribution codes (decided in #839 A3, landed in #892):
 * used when the env var is **not set**.
 *
 * Why in code rather than only in `.env`: most deployers of the open-source
 * edition (epic #891) won't apply for their own broker code; defaulting to
 * Hoko's means attribution isn't lost wholesale because someone "forgot to
 * configure it". Attribution tags are sent to the exchange in plain text
 * anyway (OKX in the clOrdId prefix and tag, Bitget in a request header), so
 * they are not secrets.
 *
 * Both api's and engine's env schemas take their defaults from here — with a
 * copy on each side, sooner or later one gets changed and the other doesn't,
 * and half a user's orders get attributed to the new code, half to the old.
 *
 * Deribit has no default code: its Broker attribution is an account-level
 * mechanism (bound via the registration channel; see the deribit adapter's
 * `broker.mechanism = 'accountLevel'`), with no place to inject it on
 * requests.
 */
export const DEFAULT_BROKER_CODES = {
  okx: '3ff944e01c2bBCDE',
  bitget: 'eer21',
  deribit: '',
} as const;

export type BrokerCodeExchange = keyof typeof DEFAULT_BROKER_CODES;

/**
 * OKX's broker code goes verbatim into the order `tag`: "a combination of
 * case-sensitive letters and digits, 1-16 characters" (trade-rest.md, place
 * order request table). The adapter constructor also rejects on this rule
 * (audit 2026-09-09 L-O8); checking at env parse time makes it blow up **at
 * startup** rather than when the first private client is built.
 */
export const OKX_BROKER_CODE_RE = /^[A-Za-z0-9]{1,16}$/;

/**
 * Env schema for `BROKER_CODE_<EXCHANGE>`: **no value means the Hoko default
 * code** — unset, `KEY=` (empty string), or whitespace only all fall back to
 * {@link DEFAULT_BROKER_CODES}; only a non-empty value overrides.
 *
 * Empty no longer means "turn attribution off" (the original #892 design did
 * that; changed by decision on 2026-10-14): api / engine's `loadRootDotenv()`
 * writes `KEY=` in `.env` as an empty string, so a line copied from the
 * template, or an empty key left behind by ops, silently turns attribution
 * off — and that kind of config drift is nearly invisible in production. To
 * change attribution, fill in your own code.
 *
 * Deribit's default is already the empty string (account-level attribution,
 * nowhere on the request to inject it); after fallback it stays empty and
 * callers still inject nothing.
 */
export function brokerCodeEnv(exchange: BrokerCodeExchange) {
  return z
    .preprocess(
      (v) => (typeof v === 'string' ? v.trim() || undefined : v),
      z.string().default(DEFAULT_BROKER_CODES[exchange]),
    )
    .refine((v) => exchange !== 'okx' || OKX_BROKER_CODE_RE.test(v), {
      message: 'OKX broker code 必须是 1-16 位字母数字（会原样进下单的 tag）',
    });
}
