/**
 * The local paper stack's environment (#2349, scripts/dev-paper/env.ts):
 * its own database and its own Redis instance, on this machine, or it
 * doesn't start.
 */
import { describe, expect, test } from 'bun:test';
import {
  type DevPaperInput,
  resolveDevPaperEnv,
} from '../scripts/dev-paper/env';

const BASE: DevPaperInput = {
  liveDatabaseUrl: 'postgres://hoko:secret@localhost:5432/hoko',
  liveRedisUrl: 'redis://localhost:6379',
  paperDatabaseUrl: undefined,
  paperRedisUrl: undefined,
  paperApiPort: undefined,
};

describe('resolveDevPaperEnv', () => {
  test('defaults: hoko_paper next to the live db, Redis on 6380, api on 3002', () => {
    const r = resolveDevPaperEnv('api', BASE);
    if (!r.ok) throw new Error(r.reason);
    expect(r.env).toEqual({
      HOKO_PAPER: '1',
      DATABASE_URL: 'postgres://hoko:secret@localhost:5432/hoko_paper',
      REDIS_URL: 'redis://localhost:6380',
      ENGINE_HEALTH_FILE: '',
      PORT: '3002',
    });
    // The start line never carries the password
    expect(r.describe.database).toBe('hoko@localhost:5432/hoko_paper');
  });

  test('only the api gets a port', () => {
    const r = resolveDevPaperEnv('engine', BASE);
    if (!r.ok) throw new Error(r.reason);
    expect('PORT' in r.env).toBe(false);
    const e = resolveDevPaperEnv('exec', BASE);
    if (!e.ok) throw new Error(e.reason);
    expect('PORT' in e.env).toBe(false);
  });

  test('refuses the live database', () => {
    const r = resolveDevPaperEnv('api', {
      ...BASE,
      paperDatabaseUrl: 'postgres://other:x@127.0.0.1:5432/hoko',
    });
    expect(r.ok).toBe(false);
  });

  test('refuses the live Redis instance, whatever the db index', () => {
    for (const paperRedisUrl of [
      'redis://localhost:6379/1',
      'redis://127.0.0.1:6379',
      'redis://localhost',
    ]) {
      expect(resolveDevPaperEnv('engine', { ...BASE, paperRedisUrl }).ok).toBe(
        false,
      );
    }
    // Live Redis unset = its default, localhost:6379
    expect(
      resolveDevPaperEnv('engine', {
        ...BASE,
        liveRedisUrl: undefined,
        paperRedisUrl: 'redis://localhost:6379/2',
      }).ok,
    ).toBe(false);
  });

  test('refuses anything off this machine', () => {
    expect(
      resolveDevPaperEnv('api', {
        ...BASE,
        paperDatabaseUrl: 'postgres://u:p@db.example.supabase.co:5432/postgres',
      }).ok,
    ).toBe(false);
    expect(
      resolveDevPaperEnv('api', {
        ...BASE,
        paperRedisUrl: 'redis://cache.example.com:6380',
      }).ok,
    ).toBe(false);
  });

  test('no database at all is a clear refusal, not a crash', () => {
    const r = resolveDevPaperEnv('api', {
      ...BASE,
      liveDatabaseUrl: undefined,
    });
    expect(r.ok).toBe(false);
  });
});
