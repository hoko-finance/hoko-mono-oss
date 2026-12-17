/**
 * The two gates of dev platform-credential escrow (resolveOptionAccount in
 * api `lib/option-order.ts`) (#683):
 *
 * 1. The platform key is **live** while CREDENTIALS_MASTER_KEY isn't set →
 *    refuse escrow. Otherwise the live key would be encrypted and stored
 *    with a derived key publicly derivable from the source; the binding
 *    entry has long blocked this combination (audit M-4), while the escrow
 *    path used to just log a warning at startup and write anyway;
 * 2. The caller **specified an account id** that didn't match → must not
 *    fall back to escrow and create a new row (the reconcile scheduler is
 *    looking for a specific row; a new row would only match that batch of
 *    orders to an unrelated account).
 *
 * Both depend on `devFallbacksEnabled` and the master key fixed at process
 * start, so they can only be tested in a subprocess. The subprocess queries
 * a nonexistent user: if a gate fails to block, it reaches the insert and
 * throws on the users FK — so "returns no_exchange_account" and "throws"
 * tell the two behaviors apart, and no row is ever actually written.
 */
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL, { max: 1 }) : undefined;
const DB_UP = await infraUp({
  tag: 'dev-escrow-guards',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'dev 托管闸的子进程测试',
});

const NOBODY = '00000000-0000-4000-8000-0000000683ff';
const OPTION_ORDER = `${import.meta.dir}/../apps/api/src/lib/option-order.ts`;

async function resolveInChild(
  env: Record<string, string>,
  accountId?: string,
): Promise<{ result: string; stderr: string }> {
  const code = `
import { resolveOptionAccount } from '${OPTION_ORDER}';
try {
  const r = await resolveOptionAccount('${NOBODY}', 'okx', ${accountId ? `'${accountId}'` : 'undefined'});
  console.log('RESULT=' + JSON.stringify({ ok: 'ok' in r ? r.ok : true, error: 'error' in r ? r.error : undefined }));
} catch (e) {
  console.log('RESULT=' + JSON.stringify({ threw: (e as Error).name }));
}
process.exit(0);
`;
  const proc = Bun.spawn(['bun', '-e', code], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      TRUST_PROXY: '',
      ALLOW_DEV_FALLBACKS: '1',
      TELEMETRY_DISABLED: '1',
      KMS_KEY_ID: '',
      CREDENTIALS_RETIRED_KEYS: '',
      OKX_API_KEY: 'fake-okx-key-683',
      OKX_API_SECRET: 'fake-okx-secret-683',
      OKX_API_PASSPHRASE: 'fake-pass-683',
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT='));
  return { result: line?.slice(7) ?? `(no result) ${stdout}`, stderr };
}

describe.skipIf(!DB_UP)('the two gates on dev escrow (#683)', () => {
  test.skipIf(PAPER_ONLY_BUILD)(
    'live platform Key + no master key configured → escrow refused, reason logged',
    async () => {
      const { result, stderr } = await resolveInChild({
        OKX_SIMULATED: '',
        CREDENTIALS_MASTER_KEY: '',
      });
      expect(JSON.parse(result)).toEqual({
        ok: false,
        error: 'no_exchange_account',
      });
      expect(stderr).toContain('dev 托管拒绝');
    },
    30_000,
  );

  test('account id given but not matched → does not fall back to escrow creating a new row', async () => {
    const { result } = await resolveInChild(
      {
        OKX_SIMULATED: '1',
        CREDENTIALS_MASTER_KEY: randomBytes(32).toString('base64'),
      },
      '00000000-0000-4000-8000-0000000683aa',
    );
    expect(JSON.parse(result)).toEqual({
      ok: false,
      error: 'no_exchange_account',
    });
  }, 30_000);
});
