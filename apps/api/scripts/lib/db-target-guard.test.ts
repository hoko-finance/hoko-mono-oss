import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDbTarget } from './db-target-guard';

/**
 * Target DB guardrails for scripts (extracted in #675, extended to all
 * decrypting scripts in #679). Uses a temporary .env.prod; doesn't read the
 * repo's copy and doesn't connect to any DB.
 */
const dir = mkdtempSync(join(tmpdir(), 'guard-679-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const prodEnv = join(dir, '.env.prod');
writeFileSync(
  prodEnv,
  'NODE_ENV=production\nDATABASE_URL="postgresql://postgres.prodref:pw@aws-1.pooler.test:6543/postgres"\n',
);
const PROD_OTHER_PORT =
  'postgresql://postgres.prodref:other@aws-1.pooler.test:5432/postgres';
const LOCAL = 'postgres://hoko:hoko@localhost:5432/hoko';

describe('checkDbTarget', () => {
  test('production DB (same user and host, even on a different port): rejected without --allow-prod', () => {
    const r = checkDbTarget({
      url: PROD_OTHER_PORT,
      write: false,
      argv: [],
      prodEnvPath: prodEnv,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('生产库');
  });

  test('production DB is allowed with --allow-prod and flagged isProd', () => {
    const r = checkDbTarget({
      url: PROD_OTHER_PORT,
      write: false,
      argv: ['--allow-prod'],
      prodEnvPath: prodEnv,
    });
    expect(r.ok && r.target.isProd).toBe(true);
  });

  test('local DB: read-only is allowed; writes require --confirm-host to match the actual host', () => {
    expect(
      checkDbTarget({
        url: LOCAL,
        write: false,
        argv: [],
        prodEnvPath: prodEnv,
      }).ok,
    ).toBe(true);
    expect(
      checkDbTarget({ url: LOCAL, write: true, argv: [], prodEnvPath: prodEnv })
        .ok,
    ).toBe(false);
    expect(
      checkDbTarget({
        url: LOCAL,
        write: true,
        argv: ['--confirm-host=elsewhere'],
        prodEnvPath: prodEnv,
      }).ok,
    ).toBe(false);
    expect(
      checkDbTarget({
        url: LOCAL,
        write: true,
        argv: ['--confirm-host=localhost'],
        prodEnvPath: prodEnv,
      }).ok,
    ).toBe(true);
  });

  test('no .env.prod: read-only is allowed, writes are rejected (cannot tell whether it is production)', () => {
    expect(
      checkDbTarget({ url: LOCAL, write: false, argv: [], prodEnvPath: null })
        .ok,
    ).toBe(true);
    expect(
      checkDbTarget({
        url: LOCAL,
        write: true,
        argv: ['--confirm-host=localhost'],
        prodEnvPath: null,
      }).ok,
    ).toBe(false);
  });

  test('the printable label contains no password', () => {
    const r = checkDbTarget({
      url: PROD_OTHER_PORT,
      write: false,
      argv: ['--allow-prod'],
      prodEnvPath: prodEnv,
    });
    expect(r.ok && r.target.label.includes('other')).toBe(false);
  });
});
