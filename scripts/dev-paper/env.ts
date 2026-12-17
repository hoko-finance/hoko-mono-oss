/**
 * Environment of the local paper stack (#2349): a paper api / engine next
 * to the live ones on one machine, so a live-host page switched to paper
 * (epic #2346) can be developed end to end. Pure, so the guards are tested
 * without starting anything (tests/dev-paper-env.test.ts).
 *
 * What makes it paper is the same as on a paper server: `HOKO_PAPER=1`
 * plus its **own** database and its **own** Redis.
 * - Database: `hoko_paper` on the live dev server by default
 *   (`PAPER_DEV_DATABASE_URL` overrides). Must be a different database —
 *   the instance stamp (packages/paper-venue/src/instance.ts) refuses a
 *   paper process on an unstamped / live one anyway, but this refuses
 *   before anything boots, with a message that says what to set.
 * - Redis: a separate **instance** (`PAPER_DEV_REDIS_URL`, default
 *   `redis://localhost:6380` = docker-compose.yml's `redis-paper`), not
 *   another db index: Pub/Sub channels are server-wide, so a paper api on
 *   db 1 would still receive the live engine's market and account fan-out
 *   (and vice versa), and the Telegram / engine leader locks would be the
 *   only thing keyed apart.
 * - Loopback only: this is a dev tool, and a typo pointing it at a hosted
 *   database (Supabase, the paper server) must not start a process there.
 */

export type DevPaperTarget = 'api' | 'engine';

export interface DevPaperInput {
  /** The live DATABASE_URL (root .env / environment) */
  liveDatabaseUrl: string | undefined;
  liveRedisUrl: string | undefined;
  paperDatabaseUrl: string | undefined;
  paperRedisUrl: string | undefined;
  paperApiPort: string | undefined;
}

export type DevPaperEnv =
  | {
      ok: true;
      /** Variables set on the child process (they win over the root .env) */
      env: Record<string, string>;
      /** user@host:port/db and host:port, for the start line (no password) */
      describe: { database: string; redis: string; port: string };
    }
  | { ok: false; reason: string };

export const PAPER_DEV_DATABASE_NAME = 'hoko_paper';
export const PAPER_DEV_REDIS_URL = 'redis://localhost:6380';
export const PAPER_DEV_API_PORT = '3002';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function parse(url: string, what: string): URL | string {
  try {
    return new URL(url);
  } catch {
    return `${what} is not a URL`;
  }
}

function hostPort(u: URL, defaultPort: string): string {
  // localhost / 127.0.0.1 / ::1 are the same server for "is it the same
  // instance": compare them as one
  const host = LOOPBACK.has(u.hostname) ? 'loopback' : u.hostname;
  return `${host}:${u.port || defaultPort}`;
}

function databaseName(u: URL): string {
  return decodeURIComponent(u.pathname.replace(/^\//, ''));
}

/** The paper database URL: explicit, or the live one with the db renamed */
function paperDatabaseUrlOf(input: DevPaperInput): string | undefined {
  if (input.paperDatabaseUrl) return input.paperDatabaseUrl;
  if (!input.liveDatabaseUrl) return undefined;
  const u = parse(input.liveDatabaseUrl, 'DATABASE_URL');
  if (typeof u === 'string') return undefined;
  u.pathname = `/${PAPER_DEV_DATABASE_NAME}`;
  return u.toString();
}

export function resolveDevPaperEnv(
  target: DevPaperTarget | 'exec',
  input: DevPaperInput,
): DevPaperEnv {
  const dbUrl = paperDatabaseUrlOf(input);
  if (!dbUrl) {
    return {
      ok: false,
      reason:
        'no paper database: set PAPER_DEV_DATABASE_URL, or DATABASE_URL so hoko_paper can be derived from it',
    };
  }
  const redisUrl = input.paperRedisUrl || PAPER_DEV_REDIS_URL;
  const db = parse(dbUrl, 'the paper database URL');
  const redis = parse(redisUrl, 'PAPER_DEV_REDIS_URL');
  if (typeof db === 'string') return { ok: false, reason: db };
  if (typeof redis === 'string') return { ok: false, reason: redis };

  for (const [u, what] of [
    [db, 'paper database'],
    [redis, 'paper Redis'],
  ] as const) {
    if (!LOOPBACK.has(u.hostname)) {
      return {
        ok: false,
        reason: `the ${what} must be on this machine (got ${u.hostname}): this is a local dev tool`,
      };
    }
  }

  if (input.liveDatabaseUrl) {
    const live = parse(input.liveDatabaseUrl, 'DATABASE_URL');
    if (
      typeof live !== 'string' &&
      hostPort(live, '5432') === hostPort(db, '5432') &&
      databaseName(live) === databaseName(db)
    ) {
      return {
        ok: false,
        reason: `the paper database is the live one (${databaseName(db)}): set PAPER_DEV_DATABASE_URL to another database`,
      };
    }
  }

  const liveRedis = parse(
    input.liveRedisUrl || 'redis://localhost:6379',
    'REDIS_URL',
  );
  if (
    typeof liveRedis !== 'string' &&
    hostPort(liveRedis, '6379') === hostPort(redis, '6379')
  ) {
    return {
      ok: false,
      reason:
        'the paper Redis is the live instance: Pub/Sub is server-wide, a different db index is not enough. Start `docker compose up -d redis-paper` (port 6380) or set PAPER_DEV_REDIS_URL',
    };
  }

  const port = input.paperApiPort || PAPER_DEV_API_PORT;
  const env: Record<string, string> = {
    HOKO_PAPER: '1',
    DATABASE_URL: dbUrl,
    REDIS_URL: redisUrl,
    // The live engine's health file (if configured) is the live one's
    ENGINE_HEALTH_FILE: '',
  };
  // Only the api listens; PORT is left alone for the engine and for `exec`
  // so a one-off command can't inherit a meaning it doesn't have
  if (target === 'api') env.PORT = port;
  return {
    ok: true,
    env,
    describe: {
      database: `${decodeURIComponent(db.username)}@${db.hostname}:${db.port || '5432'}/${databaseName(db)}`,
      redis: `${redis.hostname}:${redis.port || '6379'}`,
      port,
    },
  };
}
