/**
 * Master-key rotation step two: rewrap the DEKs in `exchange_accounts` and
 * `market_data_credentials` (#2282) still on the **old master key** onto the
 * current master key (Issue #675). Only
 * `dek_ciphertext` and `kms_key_id` change; credential ciphertext and AAD
 * version stay put, and plaintext credentials never leave this process
 * (`rewrapDek` from `@hoko/credential-crypto`).
 *
 * ## Full rotation order (ops, done by a human)
 * 1. Generate a new key: `openssl rand -base64 32`, and give it an id
 *    (e.g. `mk-2026-10`);
 * 2. Change both the api and engine environments to:
 *      KMS_KEY_ID=<new id>
 *      CREDENTIALS_MASTER_KEY=<new key>
 *      CREDENTIALS_RETIRED_KEYS=<old id>:<old key>      # old id is local-dev if KMS_KEY_ID was never set
 *    Deploy engine before api (engine only decrypts, never encrypts, so it
 *    learns the new key first; api starts writing with the new key as soon as
 *    it's live);
 * 3. Run this script dry-run → `--apply`, until dry-run reports "合计待重包 0 行"
 *    (0 rows to rewrap, both tables). Its "0" counts only the tables this
 *    script reads: a build that seals further tables with the same master key
 *    ships its own rewrap script for them, and that one must also reach 0
 *    before step 4 (#2289) — a table nobody rewrapped becomes undecryptable
 *    for good once the old key is destroyed;
 * 4. Remove `CREDENTIALS_RETIRED_KEYS`, redeploy engine and api, destroy the
 *    old key.
 *
 * ## No more `--upgrade-aad` (#689)
 * The bulk AAD upgrade (#680 → v3, #828 → v4) has finished in production
 * (#856); decryption accepts only v4, so the upgrade mode was removed; passing
 * the flag exits immediately so it isn't mistaken for "upgrade succeeded". The
 * script only rewraps. Rows that can't be decrypted (old-version leftovers /
 * moved / kms_key_id with no configured key) still count as "failed" and are
 * not written.
 *
 * ## Safety
 * - Dry-run by default: tries the rewrap row by row in memory, reports
 *   rewrappable / failed row counts, doesn't write the DB;
 * - Writes only with `--apply`, which also requires `--confirm-host=<host>`;
 *   when the target is the `.env.prod` production DB, `--allow-prod` is also
 *   needed (guard in `scripts/lib/db-target-guard.ts`);
 * - Conditional update: writes only if the ciphertext is still the value read;
 *   rows rebound in the meantime are skipped;
 * - Failed rows (corrupt credential ciphertext / moved / kms_key_id with no
 *   configured key) are **not written**; only the id and error name are
 *   reported, no key material is printed.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/rewrap-credential-deks.ts
 *   bun --env-file=../../.env run scripts/rewrap-credential-deks.ts --apply --confirm-host=localhost
 */
import { createDb, schema } from '@hoko/db';
import { and, eq, ne } from 'drizzle-orm';
import {
  currentMasterKeyId,
  rewrapCredentialsDek,
  rewrapMarketDataCredentialsDek,
} from '../src/lib/crypto';
import { guardDbTarget } from './lib/db-target-guard';

const APPLY = process.argv.includes('--apply');
if (process.argv.includes('--upgrade-aad')) {
  console.error(
    '--upgrade-aad 已删除（#689）：存量已全部是 AAD v4，解密只认 v4。主密钥轮换直接用本脚本默认模式。',
  );
  process.exit(1);
}
const target = guardDbTarget({ url: process.env.DATABASE_URL, write: APPLY });
const currentId = currentMasterKeyId();
console.log(
  `目标：${target.label}${target.isProd ? '（生产）' : ''} 当前主密钥 id=${currentId} ` +
    `模式=重包 DEK ${APPLY ? '【写入】' : '【dry-run】'}\n`,
);

// One-off caller: holds a single connection (connection budget in
// packages/db/src/client.ts, #382)
const db = createDb(target.url, { max: 1 });

/** One table's pass: what was found and what happened to it */
interface Pass {
  scanned: number;
  tally: Map<string, number>;
  pending: number;
  written: number;
  skipped: number;
  failed: string[];
}

/**
 * Rewraps the rows one table hands over. `rewrap` is that table's own (each
 * kind of ciphertext has its own AAD); `write` is the conditional update —
 * true when the row still held what was read
 */
async function rewrapRows<
  R extends { id: string; kmsKeyId: string; dekCiphertext: string },
>(
  rows: R[],
  label: (r: R) => string,
  rewrap: (r: R) => { dekCiphertext: string; kmsKeyId: string } | null,
  write: (
    r: R,
    next: { dekCiphertext: string; kmsKeyId: string },
  ) => Promise<boolean>,
): Promise<Pass> {
  const pass: Pass = {
    scanned: rows.length,
    tally: new Map(),
    pending: 0,
    written: 0,
    skipped: 0,
    failed: [],
  };
  for (const r of rows) {
    let next: ReturnType<typeof rewrap>;
    try {
      pass.tally.set(r.kmsKeyId, (pass.tally.get(r.kmsKeyId) ?? 0) + 1);
      next = rewrap(r);
    } catch (err) {
      pass.failed.push(
        `${r.id} ${label(r)} kms_key_id=${r.kmsKeyId}: ${(err as Error).name}`,
      );
      continue;
    }
    if (!next) continue;
    pass.pending += 1;
    if (!APPLY) continue;
    if (await write(r, next)) pass.written += 1;
    else pass.skipped += 1;
  }
  return pass;
}

// —— exchange_accounts ——
const ea = schema.exchangeAccounts;
const exchangePass = await rewrapRows(
  await db
    .select({
      id: ea.id,
      userId: ea.userId,
      exchange: ea.exchange,
      kmsKeyId: ea.kmsKeyId,
      credentialsCiphertext: ea.credentialsCiphertext,
      dekCiphertext: ea.dekCiphertext,
    })
    .from(ea)
    // Unbound rows have their ciphertext cleared; nothing to rewrap
    .where(and(ne(ea.kmsKeyId, currentId), ne(ea.dekCiphertext, ''))),
  (r) => r.exchange,
  rewrapCredentialsDek,
  async (r, next) =>
    (
      await db
        .update(ea)
        .set(next)
        .where(
          and(
            eq(ea.id, r.id),
            eq(ea.dekCiphertext, r.dekCiphertext),
            eq(ea.credentialsCiphertext, r.credentialsCiphertext),
          ),
        )
        .returning({ id: ea.id })
    ).length > 0,
);

// —— market_data_credentials (#2282): users' own Alpaca / Massive keys,
// sealed with the same master key under an AAD of their own. Left out, the
// old key's retirement would make every one of them undecryptable ——
const md = schema.marketDataCredentials;
const marketDataPass = await rewrapRows(
  await db
    .select({
      id: md.id,
      userId: md.userId,
      provider: md.provider,
      kmsKeyId: md.kmsKeyId,
      credentialsCiphertext: md.credentialsCiphertext,
      dekCiphertext: md.dekCiphertext,
    })
    .from(md)
    .where(ne(md.kmsKeyId, currentId)),
  (r) => r.provider,
  rewrapMarketDataCredentialsDek,
  async (r, next) =>
    (
      await db
        .update(md)
        .set(next)
        .where(
          and(
            eq(md.id, r.id),
            eq(md.dekCiphertext, r.dekCiphertext),
            eq(md.credentialsCiphertext, r.credentialsCiphertext),
          ),
        )
        .returning({ id: md.id })
    ).length > 0,
);

let failedTotal = 0;
for (const [name, pass] of [
  ['exchange_accounts', exchangePass],
  ['market_data_credentials', marketDataPass],
] as const) {
  console.log(
    `${name}：扫描 ${pass.scanned} 行（按原 kms_key_id：${
      [...pass.tally]
        .sort()
        .map(([k, n]) => `${k}=${n}`)
        .join(', ') || '—'
    }）`,
  );
  console.log(`  待重包 ${pass.pending} 行，失败 ${pass.failed.length} 行`);
  for (const f of pass.failed) console.log(`  ✗ ${f}`);
  if (APPLY) {
    console.log(
      `  已写入 ${pass.written} 行，期间被改动而跳过 ${pass.skipped} 行`,
    );
  }
  failedTotal += pass.failed.length;
}
// "待重包 0 行" across both tables is the signal step 4 waits for
console.log(`合计待重包 ${exchangePass.pending + marketDataPass.pending} 行`);
process.exit(failedTotal ? 1 : 0);
