/**
 * Target-DB guard for one-off scripts (extracted from
 * `backfill-float-noise.ts`; first used by #675's rewrap script; moving the
 * other full-table-scan diagnostic scripts onto it is #679).
 *
 * - Refuses to run when the target DB is the same as `.env.prod` (same
 *   user@host) unless `--allow-prod` is given explicitly — production runs need
 *   human confirmation and are not allowed by script default;
 * - Writes additionally require `--confirm-host=<host>` and only proceed when it
 *   matches the actually connected host;
 * - `.env.prod` is searched upward level by level: when running in a worktree
 *   the repo root's `.env.*` isn't under the worktree root, and checking only a
 *   fixed relative path **silently skips** this gate (actually happened
 *   2026-09-24). If not found, writes are always refused.
 *
 * Any failure → `process.exit(1)`; returns a printable target description
 * (no password).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface DbTarget {
  url: string;
  host: string;
  /** For printing: keep only the last 4 characters of the user name */
  label: string;
  isProd: boolean;
}

/** user@host:port/db — no password */
function describe(u: string): { id: string; user: string; host: string } {
  const p = new URL(u);
  const user = decodeURIComponent(p.username);
  return {
    id: `${user}@${p.hostname}:${p.port || '5432'}${p.pathname}`,
    user,
    host: p.hostname,
  };
}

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

/**
 * Pure decision (testable): doesn't exit the process or print. When
 * `prodEnvPath` is omitted, searches upward from this file for `.env.prod`;
 * tests pass a temp file.
 */
export function checkDbTarget(opts: {
  url: string | undefined;
  write: boolean;
  argv?: string[];
  prodEnvPath?: string | null;
}): { ok: true; target: DbTarget } | { ok: false; message: string } {
  const argv = opts.argv ?? process.argv;
  const allowProd = argv.includes('--allow-prod');
  const confirmHost = argv
    .find((a) => a.startsWith('--confirm-host='))
    ?.slice('--confirm-host='.length);
  if (!opts.url) return { ok: false, message: 'DATABASE_URL 未设置' };
  const me = describe(opts.url);

  let isProd = false;
  const prodEnv =
    opts.prodEnvPath === undefined
      ? findUp('.env.prod', import.meta.dir)
      : (opts.prodEnvPath ?? undefined);
  if (!prodEnv && opts.write && !allowProd) {
    return {
      ok: false,
      message: '找不到 .env.prod，无法确认目标不是生产库，拒绝写入',
    };
  }
  if (prodEnv) {
    const line = readFileSync(prodEnv, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('DATABASE_URL='));
    const prodUrl = line
      ?.slice('DATABASE_URL='.length)
      .trim()
      .replace(/^"|"$/g, '');
    if (prodUrl) {
      const prod = describe(prodUrl);
      // The same Supabase project on different pooler ports is still the same DB:
      // compare only user and host
      isProd = prod.user === me.user && prod.host === me.host;
    }
  }
  if (isProd && !allowProd) {
    return {
      ok: false,
      message:
        '目标库是 .env.prod 的生产库，拒绝运行（生产执行需人确认后加 --allow-prod）',
    };
  }
  if (opts.write && confirmHost !== me.host) {
    return {
      ok: false,
      message: `写入需要 --confirm-host=${me.host}（与实际连接的主机一致）`,
    };
  }
  const maskedUser = me.user.replace(/^(.*)(.{4})$/, '…$2');
  return {
    ok: true,
    target: {
      url: opts.url,
      host: me.host,
      label: `${maskedUser}@${me.id.split('@')[1]}`,
      isProd,
    },
  };
}

/** For script entry points: on failure prints the reason and `exit(1)`s */
export function guardDbTarget(opts: {
  url: string | undefined;
  write: boolean;
  argv?: string[];
}): DbTarget {
  const r = checkDbTarget(opts);
  if (!r.ok) {
    console.error(r.message);
    process.exit(1);
  }
  return r.target;
}
