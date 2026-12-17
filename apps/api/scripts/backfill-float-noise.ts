/**
 * One-off backfill: strip **binary floating-point tails** from prices/
 * quantities persisted before #399 (Issue #413).
 *
 * ## Background
 * Before #399 / PR #400, three mutually copied formatting functions
 * stringified at 12-digit fixed point, turning the exchange's clean read-back
 * price `84471.13` into `84471.130000000005` in the DB. #400 only covers new
 * writes; this cleans the existing data. The tails **don't affect trading**
 * (the adapter re-stringifies to the step size before sending, and local
 * comparisons all compare values via `Number()`); it's a data hygiene issue.
 *
 * ## One criterion only: more than 15 significant digits
 * A double reliably represents at most 15 significant digits; exchange
 * prices/quantities never get that long, so anything beyond 15 digits can
 * only be a float tail. The rewrite basis matches #400's `formatDecimal`:
 * round to 15 significant digits, strip trailing zeros. **No tick guessing,
 * no band changes**; values ≤ 15 digits are never touched (including legal
 * strings with trailing zeros like `0.10` — just a different spelling, not
 * noise).
 *
 * - numeric columns: `trim_scale(round(x, 15 − integer digits))` in SQL; only
 *   rows whose value actually changes are updated;
 * - jsonb columns: read row by row; only rewrite decimal strings with more
 *   than 15 significant digits under **allowlisted key names** (price/
 *   quantity fields); no regex replacement over whole jsonb values.
 *
 * Every change asserts `|new − old| / |old| < 1e-14` (15-digit rounding has a
 * relative error ≤ 5e-15) and aborts otherwise — this guarantees the backfill
 * only strips tails and never changes numbers.
 *
 * ## Scope
 * Only the price/quantity columns listed in #413. **Accounting columns** like
 * fees, PnL, and USD amounts are left alone: they're computed to 8 decimals,
 * so extra length is real precision, and rounding would change the books.
 * `notifications` bodies are left alone (sent messages are history).
 * `perp_positions.tpsl` is rebuilt wholesale every sync round and self-heals.
 *
 * ## Safety
 * - dry-run by default: only prints how many rows per table would change,
 *   with before/after samples; writes only with `--apply`;
 * - batched by primary key, one short transaction per batch, no whole-table
 *   UPDATE (orders is a hot table; see 0019);
 * - jsonb rows are updated conditionally on "the original value read": rows
 *   changed by another process in the meantime are skipped, not overwritten;
 * - **refuses to run when the target DB is the same as `.env.prod` (same
 *   user@host)** unless `--allow-prod` is explicit — production runs need
 *   human confirmation, not a default pass from the script;
 * - `--apply` also requires `--confirm-host=<host>`, and writes only if it
 *   matches the host actually connected to.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-float-noise.ts
 *   bun --env-file=../../.env run scripts/backfill-float-noise.ts --apply --confirm-host=localhost
 *   bun --env-file=../../.env.claude run scripts/backfill-float-noise.ts [--apply --confirm-host=…]
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createDb } from '@hoko/db';
import { sql } from 'drizzle-orm';
import {
  type JsonChange,
  MAX_REL_DIFF,
  rewriteJson,
  SIG_DIGITS,
} from '../src/lib/float-noise-backfill';

const APPLY = process.argv.includes('--apply');
const ALLOW_PROD = process.argv.includes('--allow-prod');
const CONFIRM_HOST = process.argv
  .find((a) => a.startsWith('--confirm-host='))
  ?.slice('--confirm-host='.length);
const BATCH = 500;

// ─────────────────────────── Target DB guardrails ───────────────────────────

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL 未设置');
  process.exit(1);
}
/** user@host:port/db — without the password; for comparing and printing */
function target(u: string): { id: string; host: string } {
  const p = new URL(u);
  return {
    id: `${decodeURIComponent(p.username)}@${p.hostname}:${p.port || '5432'}${p.pathname}`,
    host: p.hostname,
  };
}
const me = target(url);
/**
 * Search upward for `.env.prod`: when run in a worktree, the repo root's
 * `.env.*` files aren't at the worktree root (they're at the main checkout
 * root), so looking only at `../../../.env.prod` would **silently skip** this
 * gate — exactly what happened on the first worktree run on 2026-09-24. If
 * not found, `--apply` is always refused.
 */
function findUp(name: string, from: string): string | undefined {
  let dir = from;
  for (;;) {
    const f = resolve(dir, name);
    if (existsSync(f)) return f;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
const prodEnv = findUp('.env.prod', import.meta.dir);
if (!prodEnv && APPLY && !ALLOW_PROD) {
  console.error('找不到 .env.prod，无法确认目标不是生产库，拒绝写入');
  process.exit(1);
}
if (prodEnv) {
  const line = readFileSync(prodEnv, 'utf8')
    .split('\n')
    .find((l) => l.startsWith('DATABASE_URL='));
  const prodUrl = line?.slice('DATABASE_URL='.length).replace(/^"|"$/g, '');
  if (prodUrl) {
    const prod = target(prodUrl);
    // The same Supabase project on different pooler ports is still the same
    // DB: compare only user and host
    const same =
      prod.id.split(':')[0] === me.id.split(':')[0] && prod.host === me.host;
    if (same && !ALLOW_PROD) {
      console.error(
        '目标库是 .env.prod 的生产库，拒绝运行（生产执行需人确认后加 --allow-prod）',
      );
      process.exit(1);
    }
  }
}
if (APPLY && CONFIRM_HOST !== me.host) {
  console.error(
    `--apply 需要 --confirm-host=${me.host}（与实际连接的主机一致）才写入`,
  );
  process.exit(1);
}
const maskedUser = me.id.split('@')[0]?.replace(/^(.*)(.{4})$/, '…$2');
console.log(
  `目标：${maskedUser}@${me.id.split('@')[1]} ${APPLY ? '【写入】' : '【dry-run】'}\n`,
);

// One-off caller: takes a single connection (connection budget in
// packages/db/src/client.ts, #382)
const db = createDb(url, { max: 1 });

// The criterion and rewrite (> 15 significant digits, allowlisted key names,
// relative error assertion) live in src/lib, which is typechecked and has
// tests; this file only reads the DB, batches, and writes
// ───────────────────────────── Two column kinds ─────────────────────────────

/**
 * `orders.avg_fill_price` is **deliberately excluded**: measured on the dev
 * DB, its rows over 15 digits are all weighted averages of multiple fills
 * (`77861.6333333333333334`, `75960.8666666666666667`) — the real precision of
 * numeric division, not binary tails; rounding to 15 digits would alter a
 * computed true value.
 */
const NUMERIC: [table: string, cols: string[]][] = [
  ['orders', ['price', 'quantity', 'filled_quantity']],
  ['fills', ['price', 'quantity']],
  ['position_lots', ['open_qty', 'remaining_qty', 'entry_price']],
  ['position_lot_closes', ['qty', 'close_price']],
];

const JSONB: [table: string, col: string][] = [
  ['orders', 'raw'],
  ['conditional_orders', 'spec'],
  ['conditional_orders', 'state'],
  ['perp_plan_order_requests', 'request'],
  ['perp_tpsl_amendments', 'after'],
  ['perp_tpsl_amendments', 'before'],
];

/** Expression rounding a numeric to 15 significant digits (x ≠ 0) */
const rounded = (col: string) =>
  `trim_scale(round(${col}, ${SIG_DIGITS} - (floor(log(abs(${col}))) + 1)::int))`;

type Summary = { target: string; rows: number };
const summary: Summary[] = [];

async function numericColumn(table: string, col: string): Promise<void> {
  const cond = `${col} is not null and ${col} <> 0 and ${rounded(col)} <> ${col}`;
  const [{ n } = { n: 0 }] = (await db.execute(
    sql.raw(`select count(*)::int as n from hoko.${table} where ${cond}`),
  )) as unknown as { n: number }[];
  const sample = (await db.execute(
    sql.raw(
      `select ${col}::text as old, ${rounded(col)}::text as new,
              abs(${rounded(col)} - ${col}) / abs(${col}) as rel
         from hoko.${table} where ${cond} limit 3`,
    ),
  )) as unknown as { old: string; new: string; rel: string }[];
  console.log(`  ${table}.${col}: ${n} 行`);
  for (const s of sample) console.log(`      ${s.old} → ${s.new}`);
  // Whole-table assertion: one out-of-bounds row aborts everything (stopped
  // before any write)
  const [{ worst } = { worst: null }] = (await db.execute(
    sql.raw(
      `select max(abs(${rounded(col)} - ${col}) / abs(${col}))::float8 as worst
         from hoko.${table} where ${cond}`,
    ),
  )) as unknown as { worst: number | null }[];
  if (worst !== null && !(worst < MAX_REL_DIFF)) {
    throw new Error(`${table}.${col} 相对误差越界：${worst}`);
  }
  summary.push({ target: `${table}.${col}`, rows: n });
  if (!APPLY || n === 0) return;
  let done = 0;
  for (;;) {
    const res = (await db.execute(
      sql.raw(
        `update hoko.${table} set ${col} = ${rounded(col)}
          where id in (select id from hoko.${table} where ${cond} limit ${BATCH})
          returning id`,
      ),
    )) as unknown as unknown[];
    if (res.length === 0) break;
    done += res.length;
  }
  console.log(`      已写 ${done} 行`);
}

async function jsonbColumn(table: string, col: string): Promise<void> {
  /**
   * Prefilter: only rows whose text contains "a quoted decimal with ≥ 16
   * digits in total" are read out for the detailed check. Can't look only at
   * digits after the decimal point — `84471.130000000005` has 17 significant
   * digits but only 12 decimal places. A looser prefilter is fine (leading
   * zeros count too); the final criterion is in denoise.
   */
  const pre = `${col}::text ~ '"-?(\\d\\.?){16,}"'`;
  let after = '00000000-0000-0000-0000-000000000000';
  let rows = 0;
  let written = 0;
  let skipped = 0;
  const byPath = new Map<string, number>();
  const samples: string[] = [];
  for (;;) {
    const batch = (await db.execute(
      sql.raw(
        `select id::text as id, ${col} as v from hoko.${table}
          where ${pre} and id > '${after}'::uuid order by id limit ${BATCH}`,
      ),
    )) as unknown as { id: string; v: unknown }[];
    if (batch.length === 0) break;
    after = batch[batch.length - 1]?.id ?? after;
    for (const r of batch) {
      const changes: JsonChange[] = [];
      const next = rewriteJson(r.v, col, changes);
      if (changes.length === 0) continue;
      rows++;
      for (const c of changes) {
        const key = c.path.replace(/\[\d+\]/g, '[]');
        byPath.set(key, (byPath.get(key) ?? 0) + 1);
        if (samples.length < 3) samples.push(`${c.path}: ${c.from} → ${c.to}`);
      }
      if (!APPLY) continue;
      // Conditional update: rows changed by another process after the read
      // aren't overwritten (handled on the next run)
      const res = (await db.execute(sql`
        update ${sql.raw(`hoko.${table}`)} set ${sql.raw(col)} = ${JSON.stringify(next)}::jsonb
         where id = ${r.id}::uuid and ${sql.raw(col)} = ${JSON.stringify(r.v)}::jsonb
         returning id
      `)) as unknown as unknown[];
      if (res.length) written++;
      else skipped++;
    }
  }
  console.log(`  ${table}.${col}（jsonb）: ${rows} 行`);
  for (const [p, n] of [...byPath].sort()) console.log(`      ${p}: ${n}`);
  for (const s of samples) console.log(`      例 ${s}`);
  if (APPLY && rows) {
    console.log(
      `      已写 ${written} 行${skipped ? `，并发改动跳过 ${skipped} 行` : ''}`,
    );
  }
  summary.push({ target: `${table}.${col}`, rows });
}

try {
  console.log('numeric 列');
  for (const [t, cols] of NUMERIC)
    for (const c of cols) await numericColumn(t, c);
  console.log('\njsonb 列');
  for (const [t, c] of JSONB) await jsonbColumn(t, c);
  const total = summary.reduce((s, x) => s + x.rows, 0);
  console.log(
    `\n合计 ${total} 行${APPLY ? '（已写入）' : '（dry-run，未写入）'}`,
  );
  process.exit(0);
} catch (e) {
  console.error(`\n中止：${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
