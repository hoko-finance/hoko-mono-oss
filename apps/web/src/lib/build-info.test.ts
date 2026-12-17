import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  BUILD_VERSION,
  buildInfoDefines,
  buildVersionOf,
  DEV_VERSION,
  readGitHead,
} from './build-info';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const NOW = () => new Date('2026-12-01T06:32:05.000Z');

function defines(command: 'build' | 'serve', readHead: () => string) {
  const d = buildInfoDefines({ command, readHead, now: NOW });
  return {
    commit: JSON.parse(d.__BUILD_COMMIT__) as string,
    time: JSON.parse(d.__BUILD_TIME__) as string,
  };
}

describe('buildInfoDefines', () => {
  test('build: bakes in the full commit and the build time', () => {
    expect(defines('build', () => `${SHA}\n`)).toEqual({
      commit: SHA,
      time: '2026-12-01T06:32:05.000Z',
    });
  });

  test('dev server: never reads git, says nothing', () => {
    let asked = false;
    const d = defines('serve', () => {
      asked = true;
      return SHA;
    });
    expect(asked).toBe(false);
    expect(d).toEqual({ commit: '', time: '' });
  });

  test('build without git: falls back instead of failing the build', () => {
    expect(
      defines('build', () => {
        throw new Error('spawnSync git ENOENT');
      }).commit,
    ).toBe('');
  });

  test('build: an answer that is not a full SHA is not shipped', () => {
    expect(defines('build', () => 'fatal: not a git repository').commit).toBe(
      '',
    );
    expect(defines('build', () => SHA.slice(0, 7)).commit).toBe('');
  });

  /*
    The real fallback path of the source-available export: `oss:export`
    builds from a plain directory without `.git`. Run the same reader
    vite.config.ts uses against a fresh temp dir (GIT_CEILING_DIRECTORIES
    stops git from finding a repo in a parent) and check the build still
    gets `dev`.
  */
  test('a tree without .git: real git call throws, build falls back to dev', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hoko-build-info-'));
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
    try {
      expect(() => readGitHead(execFileSync, dir)).toThrow();
      const d = defines('build', () => readGitHead(execFileSync, dir));
      expect(buildVersionOf(d.commit, d.time).short).toBe(DEV_VERSION);
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Only meaningful inside a git checkout: the open-source export
  // (`oss:export --verify`) runs the suite in a plain directory with no
  // `.git`, where this can't hold — that case is the test above
  test.skipIf(!insideGitCheckout())(
    'this checkout: the real git call yields a commit',
    () => {
      const d = defines('build', () =>
        readGitHead(execFileSync, import.meta.dirname),
      );
      expect(d.commit).toMatch(/^[0-9a-f]{40}$/);
    },
  );
});

function insideGitCheckout(): boolean {
  try {
    return (
      execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: import.meta.dirname,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim() === 'true'
    );
  } catch {
    return false;
  }
}

describe('buildVersionOf', () => {
  test('short commit + parsed build time', () => {
    expect(buildVersionOf(SHA, '2026-12-01T06:32:05.000Z')).toEqual({
      short: '0123456',
      commit: SHA,
      builtAt: Date.parse('2026-12-01T06:32:05.000Z'),
    });
  });

  test('nothing baked in reads as dev', () => {
    expect(buildVersionOf('', '')).toEqual({
      short: DEV_VERSION,
      commit: '',
      builtAt: null,
    });
  });

  test('a malformed time is dropped, not shown as Invalid Date', () => {
    expect(buildVersionOf(SHA, 'yesterday').builtAt).toBeNull();
  });

  // bun test has no `define`: the module must load, and read as dev
  test('without define the constants are absent and the build is dev', () => {
    expect(BUILD_VERSION.short).toBe(DEV_VERSION);
  });
});
