/**
 * Which build is this page running (#1853, Discussion #1773)?
 *
 * The PWA keeps serving an old bundle until the user accepts the update
 * (`registerType: 'prompt'`), so "the screen doesn't match what we shipped"
 * starts with "which build is this". Before this the only tell was whether
 * the bundle carried a Privy appId. Now the commit and build time are baked
 * in by `define` (vite.config.ts) and shown in the desktop status bar.
 *
 * Both halves live here: `buildInfoDefines` runs in vite.config.ts (Node),
 * the readers below run in the page. Kept free of Node imports so the page
 * side can import it; vite.config.ts passes in how to read git.
 */

/** Shown when no commit was baked in: `vite dev`, or a tree without git */
export const DEV_VERSION = 'dev';

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The `define` entries for a build.
 *
 * - Only `vite build` reads git. Under `vite dev` the server outlives
 *   commits (HEAD moves while the page keeps hot-reloading), so a hash there
 *   would name a build that doesn't exist; it says `dev` instead.
 * - A tree without git — the source-available export (`oss:export`) is
 *   built from a plain directory with no `.git` — must still build: any
 *   failure to read HEAD, or an answer that isn't a full SHA, falls back to
 *   `dev` rather than failing the build or shipping garbage. (Inside some
 *   other repo's work tree git answers with that repo's HEAD; for the public
 *   repo that is the right commit anyway.)
 */
export function buildInfoDefines(input: {
  command: 'build' | 'serve';
  readHead: () => string;
  now: () => Date;
}): Record<'__BUILD_COMMIT__' | '__BUILD_TIME__', string> {
  let commit = '';
  let time = '';
  if (input.command === 'build') {
    try {
      const head = input.readHead().trim();
      if (FULL_SHA.test(head)) commit = head;
    } catch {
      // No git binary / not a repository: fall back to `dev`, see above
    }
    time = input.now().toISOString();
  }
  return {
    __BUILD_COMMIT__: JSON.stringify(commit),
    __BUILD_TIME__: JSON.stringify(time),
  };
}

/** The slice of Node's `execFileSync` used below (injected: no Node here) */
export type ExecFileSync = (
  file: string,
  args: string[],
  options: {
    cwd: string;
    encoding: 'utf8';
    stdio: ['ignore', 'pipe', 'ignore'];
  },
) => string;

/**
 * `git rev-parse HEAD` in `cwd`. Throws when git is missing or `cwd` isn't
 * in a repository (stderr is dropped: a build log full of "fatal: not a git
 * repository" reads like a failure when the fallback is intended).
 */
export function readGitHead(exec: ExecFileSync, cwd: string): string {
  return exec('git', ['rev-parse', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/*
  Declared here rather than in vite-env.d.ts, with `| undefined` and typeof
  guards below: `bun test` and the root tests/ have no `define`, and an
  unguarded read would throw ReferenceError at module evaluation (same
  pattern as __EXCHANGE_SIGNUP_LINKS__ in lib/exchange-signup.ts).
*/
declare const __BUILD_COMMIT__: string | undefined;
declare const __BUILD_TIME__: string | undefined;

export interface BuildVersion {
  /** 7-char commit, or `dev` */
  short: string;
  /** Full commit hash; '' when none was baked in */
  commit: string;
  /** Build time (epoch ms); null when none was baked in */
  builtAt: number | null;
}

export function buildVersionOf(commit: string, builtAt: string): BuildVersion {
  const sha = FULL_SHA.test(commit) ? commit : '';
  const ms = builtAt ? Date.parse(builtAt) : Number.NaN;
  return {
    short: sha ? sha.slice(0, 7) : DEV_VERSION,
    commit: sha,
    builtAt: Number.isFinite(ms) ? ms : null,
  };
}

export const BUILD_VERSION: BuildVersion = buildVersionOf(
  typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : '',
  typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : '',
);
