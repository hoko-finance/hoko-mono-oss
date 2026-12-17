import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  keyringConfigIssues,
  retiredKeySecretForms,
} from '@hoko/credential-crypto';
import { ENGINE_POOL_MAX } from '@hoko/db';
import {
  brokerCodeEnv,
  setClientOrderIdEdition,
} from '@hoko/exchange-adapters';
import { scrubPaperNotificationEnv } from '@hoko/paper-venue/env';
import { hokoEditionEnv, PAPER_ONLY_BUILD } from '@hoko/schemas';
import { registerSecret } from '@hoko/telemetry';
import { z } from 'zod';

/**
 * Always read config from the repo-root .env: the path resolves relative to
 * this file, independent of cwd and launch command — every entry point (dev
 * server, one-off scripts, bun test) behaves the same (same as apps/api; see
 * the incident background on api's same-name function). Existing process env
 * vars win (config injected by container/CI isn't overridden by the file);
 * a missing file is skipped.
 */
function loadRootDotenv(): void {
  let text: string;
  try {
    text = readFileSync(
      fileURLToPath(new URL('../../../../.env', import.meta.url)),
      'utf8',
    );
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parseDotenv(text))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/**
 * .env text → key/value map (first occurrence of a key wins, same rule as
 * "existing values aren't overridden").
 * Exported separately for root tests/env-example.test.ts: that case reads
 * .env.example with **this** parser and runs it through envSchema, so the
 * check matches real startup — a copied regex wouldn't test it.
 * Note `KEY=` parses to an empty string, not "absent", so numeric keys get
 * coerced to 0.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(
      line,
    );
    if (!m?.[1] || m[2] === undefined || m[1] in out) continue;
    // Strip matching surrounding quotes; no escape / variable expansion (this
    // project's .env doesn't use them)
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
loadRootDotenv();

/**
 * Paper deployment only (#1900, same as api's #1899): Telegram / Web Push
 * credentials are blanked in process.env right after the root .env load,
 * before `@hoko/notifications` (which reads process.env lazily) or anything
 * else sees them — a paper engine must never message real people about
 * fake positions. With HOKO_PAPER unset this touches nothing and returns
 * []. Which keys held a value is kept for index.ts's startup line
 */
export const paperScrubbedNotificationKeys = scrubPaperNotificationEnv(
  process.env,
);

export const envSchema = z
  .object({
    NODE_ENV: z.string().default('development'),
    // The paper-trading deployment (epic #1904, Discussion #1895): the same
    // engine against its **own** database and Redis, with the OKX / Bitget
    // adapters swapped for Hoko's own matching and the paper matcher
    // started (src/paper/). Unset = the live engine, exactly as before
    // The paper-only edition is always the paper deployment (PAPER_ONLY_BUILD)
    HOKO_PAPER: z
      .string()
      .default('')
      .transform(
        (v) => PAPER_ONLY_BUILD || v === '1' || v.toLowerCase() === 'true',
      ),
    DATABASE_URL: z
      .string()
      .default('postgres://hoko:hoko@localhost:5432/hoko'),
    /**
     * This process's DB connection quota. Defaults to `ENGINE_POOL_MAX`; see
     * `packages/db/src/client.ts` for rationale and allocation. The name is
     * prefixed because both long-running processes read the same repo-root
     * .env, and a shared name would give both the same number.
     */
    ENGINE_DB_POOL_MAX: z.coerce
      .number()
      .int()
      .positive()
      .default(ENGINE_POOL_MAX),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    // Liveness file for container probes (lib/health-file.ts); unset = none.
    // The server image sets it; `bun apps/engine/scripts/health-check.ts`
    // reads it
    ENGINE_HEALTH_FILE: z.string().default(''),
    // Current master key id (written to each row's kms_key_id; empty =
    // 'local-dev', which all pre-#675 rows use)
    KMS_KEY_ID: z.string().default(''),
    // Envelope-encryption master key (base64, 32 bytes), the same one as api's
    // — engine decrypts users' bound credentials to execute triggers
    CREDENTIALS_MASTER_KEY: z.string().default(''),
    // Old master keys used decrypt-only during rotation:
    // `id:base64,id:base64` (empty = none). Same values as api's; rules in
    // @hoko/credential-crypto's MasterKeyring (#675)
    CREDENTIALS_RETIRED_KEYS: z.string().default(''),
    /**
     * Bun's per-request debug switch (#682): when set, Bun prints the headers
     * and full URL of **every** fetch to stderr — OKX / Bitget
     * `OK-ACCESS-PASSPHRASE` / `ACCESS-PASSPHRASE` signing headers and
     * Deribit's token-exchange params included — and that output bypasses
     * console, so the scrubbing layer can't catch it. It is recognized in the
     * schema only so that **setting it refuses startup** (see superRefine
     * below).
     */
    BUN_CONFIG_VERBOSE_FETCH: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    // Dev safety fallback switch (same name and meaning as api's): only allows
    // the "derived master key" fallback; production without a master key is
    // always fail-closed (see lib/crypto.ts)
    ALLOW_DEV_FALLBACKS: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    /**
     * Error reporting (PostHog Error Tracking). The real reader is
     * @hoko/telemetry's `telemetryConfig()` (lazily reads process.env; see the
     * file header there for why); it is in the schema only so "which config
     * this service uses" is visible in one place — the read path is unchanged.
     *
     * Empty token = the whole reporting pipeline is a no-op (runs fine locally
     * without config). `TELEMETRY_DISABLED=1` is the explicit off switch; it is
     * off automatically under `bun test` (NODE_ENV=test).
     */
    POSTHOG_PROJECT_TOKEN: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    POSTHOG_API_HOST: z
      .string()
      .default('')
      .transform((v) => v.trim()),
    TELEMETRY_DISABLED: z
      .string()
      .default('')
      .transform((v) => v === '1' || v.toLowerCase() === 'true'),
    // Broker code: unset or empty = Hoko default code; only a set value
    // overrides it; the default is shared with api in one place (#892).
    // Deribit attribution is account-level with nowhere to inject it on
    // requests, so it has no default code (brokerConfigFor doesn't read it)
    BROKER_CODE_OKX: brokerCodeEnv('okx'),
    BROKER_CODE_BITGET: brokerCodeEnv('bitget'),
    BROKER_CODE_DERIBIT: brokerCodeEnv('deribit'),
    // Build edition (oss | cloud, #893): determines the clientOrderId prefix,
    // same as api
    HOKO_EDITION: hokoEditionEnv(),
  })
  .superRefine((e, ctx) => {
    // Go-live audit #4 (as strict as api/src/lib/env.ts's superRefine,
    // implemented independently on engine's side): master-key problems in
    // production must blow up **at startup**, not on the first trigger that
    // needs to decrypt user credentials — by then the process has long been
    // "serving", and every conditional order silently fails to execute.
    if (e.ALLOW_DEV_FALLBACKS && e.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['ALLOW_DEV_FALLBACKS'],
        message: '生产环境禁止开启 ALLOW_DEV_FALLBACKS',
      });
    }
    if (
      e.BUN_CONFIG_VERBOSE_FETCH &&
      !['0', 'false'].includes(e.BUN_CONFIG_VERBOSE_FETCH.toLowerCase())
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['BUN_CONFIG_VERBOSE_FETCH'],
        message:
          'BUN_CONFIG_VERBOSE_FETCH 会把每个请求的签名头与 URL 打到 stderr（含交易所凭证），' +
          '本进程拒绝在它开启时启动（#682）',
      });
    }
    // The master keyring (format / KMS_KEY_ID / retired list) is validated in
    // every environment; a misconfiguration refuses startup
    for (const issue of keyringConfigIssues(e)) {
      ctx.addIssue({
        code: 'custom',
        path: [issue.path],
        message: issue.message,
      });
    }
    if (e.NODE_ENV !== 'production') return;
    if (!e.CREDENTIALS_MASTER_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['CREDENTIALS_MASTER_KEY'],
        message: 'CREDENTIALS_MASTER_KEY 为生产环境必填项',
      });
    }
  });

export const env = envSchema.parse(process.env);

/**
 * Inject the clientOrderId prefix once per edition (#893, same reason as api's
 * env.ts): orders sent by engine and by api must share one prefix, or the same
 * user's orders show up on the exchange under two identities.
 */
setClientOrderIdEdition(env.HOKO_EDITION);

/**
 * Register master keys (retired ones included) in the redaction table: one
 * showing up in a log is the worst case. Same as api's env.ts; engine's side
 * had been missing it (added during the #675 audit).
 */
registerSecret(env.CREDENTIALS_MASTER_KEY);
// Register both the raw literal and the canonical form (#701: for unpadded /
// base64url input the canonical form differs from the original)
for (const form of retiredKeySecretForms(env.CREDENTIALS_RETIRED_KEYS)) {
  registerSecret(form);
}

/**
 * Dev fallback check (a simplified match of api's: engine has no HOST
 * concept, so only the explicit switch and non-production count)
 */
export const devFallbacksEnabled =
  env.ALLOW_DEV_FALLBACKS && env.NODE_ENV !== 'production';
