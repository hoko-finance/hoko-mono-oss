/**
 * Reads, and once stamps, the instance identity of the database in
 * `DATABASE_URL` (#1903, epic #1904; the table and why it exists:
 * packages/paper-venue/src/instance.ts).
 *
 * Usage (from the repo root; the root `.env` is loaded, values already in
 * the process environment win):
 *   bun apps/api/scripts/paper/check-instance.ts               # prints paper | live | unstamped
 *   bun apps/api/scripts/paper/check-instance.ts --stamp paper # stamps an UNSTAMPED database
 *   bun apps/api/scripts/paper/check-instance.ts --stamp live
 *
 * stdout is exactly one word (`paper` / `live` / `unstamped`) so a deploy
 * script can compare it before starting paper processes; everything else
 * goes to stderr.
 * Exit 0 = read / stamped (or already carried that stamp), 1 = refused,
 * 2 = usage.
 *
 * ## What `--stamp` refuses
 * - **An existing, different stamp.** Never overwritten: re-stamping is the
 *   mistake the table exists to catch. Same stamp = no-op.
 * - **`--stamp paper` on a database that has ever had a user.** The check is
 *   "`hoko.users` is empty", nothing finer. Why that is both cheap and
 *   enough: neither a paper api nor a paper engine starts on an unstamped
 *   database (judgeInstanceIdentity), so a genuine new paper database
 *   reaches this step with no user rows at all. Any row means a live
 *   process (or a restore of a live dump) has been here — the one case
 *   where stamping `paper` would let paper processes read real accounts.
 *   A finer rule ("only paper-looking exchange_accounts rows") would have
 *   to guess what live data looks like; empty-or-refuse does not guess.
 *   Rows in `exchange_accounts` that are not paper rows are counted in the
 *   refusal message (every such row hangs off a user, so the users check
 *   already covers them; the count just says how bad it is).
 * - `--stamp live` has no data check: the live database is full by
 *   definition, and an unstamped database already reads as live.
 *
 * Reads only plaintext columns and counts; never decrypts anything.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDb, type Db, schema, type Tx } from '@hoko/db';
import {
  type InstanceKind,
  type InstanceKindReading,
  readInstanceKind,
  stampInstanceKind,
} from '@hoko/paper-venue';
import { count, isNull, ne, or } from 'drizzle-orm';
import { parseDotenv } from '../../src/lib/dotenv';

// Same value as apps/api/src/paper/accounts.ts' PAPER_ACCOUNT_REF; not
// imported because that module pulls in the api's env (it validates the
// whole api config on import), which this tool must not need
const PAPER_ACCOUNT_REF = 'paper';

export type InstanceWord = InstanceKind | 'unstamped';

export type CheckInstanceResult =
  | { ok: true; kind: InstanceWord; stamped: boolean }
  | { ok: false; reason: string };

export interface DataCounts {
  users: number;
  /** exchange_accounts rows whose ref is not the paper account's */
  nonPaperAccounts: number;
}

export async function readDataCounts(db: Db | Tx): Promise<DataCounts> {
  const t = schema.exchangeAccounts;
  const [users] = await db.select({ n: count() }).from(schema.users);
  const [nonPaper] = await db
    .select({ n: count() })
    .from(t)
    .where(
      or(
        isNull(t.exchangeAccountRef),
        ne(t.exchangeAccountRef, PAPER_ACCOUNT_REF),
      ),
    );
  return { users: users?.n ?? 0, nonPaperAccounts: nonPaper?.n ?? 0 };
}

export type StampPlan =
  | { action: 'none'; kind: InstanceWord }
  | { action: 'stamp'; kind: InstanceKind }
  | { action: 'refuse'; reason: string };

/**
 * The whole decision, pure (pinned by tests without emptying a shared
 * database). `counts` is only consulted for `--stamp paper` on an
 * unstamped database; see the header for why "no users at all" is the rule.
 */
export function planStamp(
  reading: InstanceKindReading,
  stamp: InstanceKind | undefined,
  counts: DataCounts,
): StampPlan {
  const word: InstanceWord = reading.stamped ? reading.kind : 'unstamped';
  if (!stamp) return { action: 'none', kind: word };
  if (reading.stamped) {
    return reading.kind === stamp
      ? { action: 'none', kind: word }
      : {
          action: 'refuse',
          reason: `数据库已盖章为 '${reading.kind}'，拒绝改成 '${stamp}'（身份戳一经写入永不改写）`,
        };
  }
  if (stamp === 'paper' && counts.users > 0) {
    const lines = [
      `hoko.users 有 ${counts.users} 行（新的模拟盘库在盖章前不可能有用户：api / engine 都拒绝以 paper 身份在未盖章的库上启动）`,
      ...(counts.nonPaperAccounts > 0
        ? [
            `hoko.exchange_accounts 有 ${counts.nonPaperAccounts} 行不是模拟交易账户（真实绑定的 Key）`,
          ]
        : []),
    ];
    return {
      action: 'refuse',
      reason: `拒绝给这个库盖 'paper'：它是实盘库或被用过的库\n  - ${lines.join('\n  - ')}`,
    };
  }
  return { action: 'stamp', kind: stamp };
}

/**
 * Reads the stamp; with `stamp`, stamps an unstamped database when
 * `planStamp` allows. Never changes an existing stamp.
 */
export async function checkInstance(
  db: Db | Tx,
  stamp?: InstanceKind,
): Promise<CheckInstanceResult> {
  const reading = await readInstanceKind(db);
  const counts =
    stamp === 'paper' && !reading.stamped
      ? await readDataCounts(db)
      : { users: 0, nonPaperAccounts: 0 };
  const plan = planStamp(reading, stamp, counts);
  if (plan.action === 'refuse') return { ok: false, reason: plan.reason };
  if (plan.action === 'none') {
    return { ok: true, kind: plan.kind, stamped: false };
  }
  // Throws on a concurrent different stamp (stampInstanceKind asserts after
  // its insert), so a race cannot end with the wrong word printed
  await stampInstanceKind(db, plan.kind);
  return { ok: true, kind: plan.kind, stamped: true };
}

/** user@host:port/db, no password */
function describeTarget(url: string): string {
  const u = new URL(url);
  return `${decodeURIComponent(u.username)}@${u.hostname}:${u.port || '5432'}${u.pathname}`;
}

export function loadRootDotenv(): void {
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

const USAGE =
  '用法：bun apps/api/scripts/paper/check-instance.ts [--stamp paper|live]';

async function main(argv: string[]): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.error(USAGE);
    return 0;
  }
  // Accepted shapes: nothing, `--stamp <kind>`, `--stamp=<kind>`
  const joined = argv.join('=');
  let stamp: InstanceKind | undefined;
  if (joined === '--stamp=paper' || joined === '--stamp=live') {
    stamp = joined === '--stamp=paper' ? 'paper' : 'live';
  } else if (argv.length) {
    console.error(`参数不对：${argv.join(' ')}\n${USAGE}`);
    return 2;
  }

  loadRootDotenv();
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL 未设置（读仓库根 .env）');
    return 2;
  }
  console.error(`[check-instance] 目标库 ${describeTarget(url)}`);
  const db = createDb(url, { max: 1 });
  try {
    const result = await checkInstance(db, stamp);
    if (!result.ok) {
      console.error(`[check-instance] ${result.reason}`);
      return 1;
    }
    if (result.stamped) {
      console.error(`[check-instance] 已盖章：${result.kind}`);
    }
    console.log(result.kind);
    return 0;
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
