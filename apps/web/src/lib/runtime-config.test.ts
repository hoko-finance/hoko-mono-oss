import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type HokoRuntimeConfig,
  resolveBrandfetchClientId,
  resolvePrivyAppId,
  resolveServices,
} from './runtime-config';

describe('resolvePrivyAppId', () => {
  test('runtime config wins over the build-time value', () => {
    expect(resolvePrivyAppId({ privyAppId: 'rt-app' }, 'build-app')).toBe(
      'rt-app',
    );
  });

  test('no runtime config falls back to the build-time value', () => {
    expect(resolvePrivyAppId(undefined, 'build-app')).toBe('build-app');
    expect(resolvePrivyAppId({}, 'build-app')).toBe('build-app');
  });

  test('an empty runtime value turns login off, even over a build-time one', () => {
    expect(resolvePrivyAppId({ privyAppId: '' }, 'build-app')).toBeUndefined();
    expect(resolvePrivyAppId({ privyAppId: '  ' }, '')).toBeUndefined();
  });

  test('nothing configured anywhere = undefined', () => {
    // (passing undefined would pick up the defaults, i.e. this machine's .env)
    expect(resolvePrivyAppId({}, '')).toBeUndefined();
  });
});

describe('resolveBrandfetchClientId (#2323)', () => {
  test('runtime config wins; empty means none; absent falls back to the build', () => {
    expect(
      resolveBrandfetchClientId({ brandfetchClientId: 'rt-id' }, 'build-id'),
    ).toBe('rt-id');
    expect(
      resolveBrandfetchClientId({ brandfetchClientId: ' ' }, 'build-id'),
    ).toBe('');
    expect(resolveBrandfetchClientId({}, ' build-id ')).toBe('build-id');
    // (passing undefined would pick up the default, i.e. this machine's .env)
    expect(resolveBrandfetchClientId({}, '')).toBe('');
  });
});

describe('resolveServices (#2375)', () => {
  test('absent: not declared (the hosted site, dev, the placeholder file)', () => {
    expect(resolveServices(undefined)).toBeUndefined();
    expect(resolveServices({})).toBeUndefined();
  });

  test('the three values', () => {
    expect(resolveServices({ services: 'paper' })).toBe('paper');
    expect(resolveServices({ services: 'live' })).toBe('live');
    expect(resolveServices({ services: 'both' })).toBe('both');
  });

  test('case and spaces from an env var are forgiven', () => {
    const raw = { services: ' Both ' } as unknown as HokoRuntimeConfig;
    expect(resolveServices(raw)).toBe('both');
  });

  test('anything else: not declared, never a guess', () => {
    for (const services of ['', 'all', 'paper,live', 'none', 1, true, null, {}])
      expect(
        resolveServices({ services } as unknown as HokoRuntimeConfig),
      ).toBeUndefined();
  });
});

describe('config.js wiring', () => {
  const web = join(import.meta.dir, '../..');

  test('index.html loads /config.js synchronously before boot.js and the entry module', () => {
    const html = readFileSync(join(web, 'index.html'), 'utf8');
    const config = html.indexOf('<script src="/config.js"></script>');
    expect(config).toBeGreaterThan(-1);
    expect(config).toBeLessThan(html.indexOf('<script src="/boot.js">'));
    expect(config).toBeLessThan(
      html.indexOf('<script type="module" src="/src/main.tsx">'),
    );
  });

  test('the Service Worker never precaches config.js', () => {
    const vite = readFileSync(join(web, 'vite.config.ts'), 'utf8');
    const ignores = vite.match(/globIgnores:\s*\[([^\]]*)\]/)?.[1] ?? '';
    expect(ignores).toContain("'config.js'");
  });
});
