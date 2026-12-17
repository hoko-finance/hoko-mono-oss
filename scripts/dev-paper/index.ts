/**
 * Local paper stack next to the live one (#2349; env rules in ./env.ts).
 *
 *   bun run dev:api-paper                 # paper api on 3002 (PAPER_API_PORT)
 *   bun run dev:engine-paper              # paper engine
 *   bun scripts/dev-paper/index.ts exec -- bun run db:migrate
 *   bun scripts/dev-paper/index.ts exec -- bun apps/api/scripts/paper/check-instance.ts --stamp paper
 *
 * Reads the root .env like the apps do (values already in the environment
 * win), then starts the target with the paper variables set on top, which
 * the apps' own .env loader never overrides. The first-time setup (create
 * the database, migrate, stamp, start the paper Redis) is in
 * apps/web/AGENTS.md 「开发」.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseDotenv } from '../../apps/api/src/lib/dotenv';
import { resolveDevPaperEnv } from './env';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function loadRootDotenv(): void {
  let text: string;
  try {
    text = readFileSync(`${ROOT}.env`, 'utf8');
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parseDotenv(text))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const USAGE =
  'usage: bun scripts/dev-paper/index.ts api | engine | exec -- <command…>';

async function main(argv: string[]): Promise<number> {
  const [target, ...rest] = argv;
  let cmd: string[];
  if (target === 'api' || target === 'engine') {
    cmd = ['bun', 'run', '--cwd', `apps/${target}`, 'dev'];
  } else if (target === 'exec' && rest[0] === '--' && rest.length > 1) {
    cmd = rest.slice(1);
  } else {
    console.error(USAGE);
    return 2;
  }

  loadRootDotenv();
  const resolved = resolveDevPaperEnv(target, {
    liveDatabaseUrl: process.env.DATABASE_URL,
    liveRedisUrl: process.env.REDIS_URL,
    paperDatabaseUrl: process.env.PAPER_DEV_DATABASE_URL,
    paperRedisUrl: process.env.PAPER_DEV_REDIS_URL,
    paperApiPort: process.env.PAPER_API_PORT,
  });
  if (!resolved.ok) {
    console.error(`[dev-paper] ${resolved.reason}`);
    return 1;
  }
  const { database, redis, port } = resolved.describe;
  console.error(
    `[dev-paper] ${target}: HOKO_PAPER=1 db ${database} redis ${redis}${
      target === 'api' ? ` port ${port}` : ''
    }`,
  );

  const child = Bun.spawn(cmd, {
    cwd: ROOT,
    env: { ...process.env, ...resolved.env },
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  // Ctrl-C reaches the child through the terminal's process group; this
  // covers a plain `kill` of the launcher (e.g. a preview tool stopping it)
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => child.kill(sig));
  }
  return await child.exited;
}

process.exit(await main(process.argv.slice(2)));
