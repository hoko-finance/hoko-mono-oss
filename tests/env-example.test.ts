/**
 * After `cp .env.example .env`, api / engine must start.
 *
 * Incident background: numeric keys in .env.example like
 * `WS_MAX_CONNECTIONS_PER_IP=` that **have a key but no value** enter the
 * environment as empty strings via loadRootDotenv, and z.coerce.number()
 * turns '' into 0, failing positive() — following the README, the very first
 * step had api refusing to start. Each env.ts's unit tests build on
 * process.env and can't test the template file itself, so here the template
 * is run directly through both schemas.
 *
 * Only the keys parsed from the template + NODE_ENV=development are fed in,
 * **without** mixing in process.env: mixed in, the local or CI environment
 * variables would mask the template's bad values and the test would be a
 * no-op.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import {
  envSchema as apiEnvSchema,
  parseDotenv as apiParseDotenv,
} from '../apps/api/src/lib/env';
import {
  envSchema as engineEnvSchema,
  parseDotenv as engineParseDotenv,
} from '../apps/engine/src/lib/env';

const text = readFileSync(
  fileURLToPath(new URL('../.env.example', import.meta.url)),
  'utf8',
);

// In development the schema has no required keys (PRIVY_* / master key are
// required only in production), so besides the template only NODE_ENV is
// given
const DEV = { NODE_ENV: 'development' };

/**
 * Secrets in the template that are **left for the deployer to generate**:
 * their value is meant to be empty, and failing to start while empty is a
 * deliberate refusal, not the "key without value" template defect this test
 * catches. The open-source edition's template defaults to AUTH_MODE=local,
 * and local mode requires the master key regardless of NODE_ENV (#895) —
 * without filling this in, this test would be forever red in the public
 * edition while saying nothing about any template problem. Filled in only
 * when the template gives an empty value; if the template has a value, the
 * template wins
 */
const MUST_FILL = {
  CREDENTIALS_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
};
const withMustFill = (vars: Record<string, string>) => {
  const out = { ...vars };
  for (const [k, v] of Object.entries(MUST_FILL)) if (!out[k]) out[k] = v;
  return out;
};

const apps = [
  { name: 'api', schema: apiEnvSchema, parse: apiParseDotenv },
  { name: 'engine', schema: engineEnvSchema, parse: engineParseDotenv },
] as const;

describe.skipIf(PAPER_ONLY_BUILD)(
  '.env.example copied verbatim to .env passes envSchema',
  () => {
    for (const { name, schema, parse } of apps) {
      test(name, () => {
        const vars = parse(text);
        // Guard against a no-op: if the parser recognized no lines at all,
        // safeParse would still succeed
        expect(vars.DATABASE_URL).toBeTruthy();
        const r = schema.safeParse({ ...withMustFill(vars), ...DEV });
        if (!r.success) {
          // On failure print the fields and reasons; easier to debug than a
          // bare false
          expect(
            r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
          ).toEqual([]);
        }
        expect(r.success).toBe(true);
      });
    }
  },
);

/**
 * Commented-out numeric keys (`# KEY=32`) are defaults written for humans
 * and take effect once uncommented — if they drift from the schema default,
 * whoever uncomments one changes production behavior without knowing. Only
 * keys the schema knows are checked.
 */
describe('defaults written in .env.example comments match the schema defaults', () => {
  const commented = [...text.matchAll(/^#\s*([A-Z][A-Z0-9_]*)=(\d+)\s*$/gm)];

  test.skipIf(PAPER_ONLY_BUILD)(
    'finds at least the three WS_MAX_* entries (guards against a regex mismatch passing vacuously)',
    () => {
      const keys = commented.map((m) => m[1]);
      expect(keys).toContain('WS_MAX_CONNECTIONS_PER_IP');
      expect(keys).toContain('WS_MAX_CONNECTIONS_PER_USER');
      expect(keys).toContain('WS_MAX_MD_CHANNELS_PER_USER');
    },
  );

  for (const { name, schema } of apps) {
    test(name, () => {
      const defaults: Record<string, unknown> = schema.parse(DEV);
      for (const [, key, value] of commented) {
        if (!key || !(key in defaults)) continue;
        expect({ key, value: defaults[key] }).toEqual({
          key,
          value: Number(value),
        });
      }
    });
  }
});
