/**
 * HOKO_PAPER in the engine (#1900): what the flag switches and what it must
 * leave alone.
 *
 * - Flag off: the identity check only reads, no paper venue comes back,
 *   and index.ts adds the matcher only when one did — so the live engine's
 *   module list is exactly what it was.
 * - Identity: a paper engine never runs on an unstamped / live database, a
 *   live engine never on a paper one.
 * - Notifications: with the flag on, the Telegram / Web Push variables are
 *   blank before anything reads them, and env.ts does it right after the
 *   root .env load.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PAPER_SCRUBBED_NOTIFICATION_KEYS,
  scrubPaperNotificationEnv,
} from '@hoko/paper-venue/env';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { bootEngineInstance, InstanceIdentityError } from './boot';

/** Just enough of drizzle's `select().from().limit()` for readInstanceKind */
function fakeDb(stamp: 'live' | 'paper' | null) {
  return {
    select: () => ({
      from: () => ({
        limit: async () => (stamp ? [{ kind: stamp }] : []),
      }),
    }),
  } as never;
}

const fakeRedis = {} as never;

function source(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
}

describe('engine boot (#1900)', () => {
  test('flag off: no paper venue, so no matcher', async () => {
    const lines: string[] = [];
    const venue = await bootEngineInstance({
      paper: false,
      db: fakeDb(null),
      redis: fakeRedis,
      log: (l) => lines.push(l),
    });
    expect(venue).toBeUndefined();
    expect(lines.join('\n')).toContain('no instance stamp');
    expect(
      await bootEngineInstance({
        paper: false,
        db: fakeDb('live'),
        redis: fakeRedis,
        log: () => {},
      }),
    ).toBeUndefined();
  });

  test('index.ts adds the matcher only for an installed paper venue', () => {
    const index = source('../index.ts');
    const pushes = index.match(/modules\.push\([^)]*\)/g) ?? [];
    expect(pushes).toEqual([
      'modules.push(createPaperMatcherModule(paperVenue)',
    ]);
    expect(index).toContain(
      'if (paperVenue) modules.push(createPaperMatcherModule(paperVenue));',
    );
    // The identity check runs before any module is constructed
    expect(index.indexOf('bootEngineInstance({')).toBeLessThan(
      index.indexOf('new PriceBus()'),
    );
  });

  test('identity: paper only on a paper-stamped database, live never on one', async () => {
    const run = (paper: boolean, stamp: 'live' | 'paper' | null) =>
      bootEngineInstance({
        paper,
        db: fakeDb(stamp),
        redis: fakeRedis,
        log: () => {},
      });
    await expect(run(true, null)).rejects.toBeInstanceOf(InstanceIdentityError);
    await expect(run(true, 'live')).rejects.toBeInstanceOf(
      InstanceIdentityError,
    );
    await expect(run(false, 'paper')).rejects.toBeInstanceOf(
      InstanceIdentityError,
    );
  });

  test('live: an unreadable stamp does not keep the engine from starting', async () => {
    const lines: string[] = [];
    const broken = {
      select: () => ({
        from: () => ({
          limit: async () => {
            throw new Error('connection refused');
          },
        }),
      }),
    } as never;
    expect(
      await bootEngineInstance({
        paper: false,
        db: broken,
        redis: fakeRedis,
        log: (l) => lines.push(l),
      }),
    ).toBeUndefined();
    expect(lines.join('\n')).toContain('could not read the instance stamp');
  });

  test.skipIf(PAPER_ONLY_BUILD)(
    'paper: notification variables are blanked, flag off touches nothing',
    () => {
      const on: Record<string, string | undefined> = { HOKO_PAPER: '1' };
      const off: Record<string, string | undefined> = {};
      for (const k of PAPER_SCRUBBED_NOTIFICATION_KEYS) {
        on[k] = 'real-value';
        off[k] = 'real-value';
      }
      expect(scrubPaperNotificationEnv(on)).toEqual([
        ...PAPER_SCRUBBED_NOTIFICATION_KEYS,
      ]);
      for (const k of PAPER_SCRUBBED_NOTIFICATION_KEYS) expect(on[k]).toBe('');
      expect(scrubPaperNotificationEnv(off)).toEqual([]);
      for (const k of PAPER_SCRUBBED_NOTIFICATION_KEYS) {
        expect(off[k]).toBe('real-value');
      }
    },
  );

  test('env.ts scrubs right after the root .env load, before parsing', () => {
    const env = source('../lib/env.ts');
    const load = env.indexOf('\nloadRootDotenv();');
    const scrub = env.indexOf('scrubPaperNotificationEnv(\n  process.env,');
    const parse = env.indexOf('envSchema.parse(process.env)');
    expect(load).toBeGreaterThan(0);
    expect(scrub).toBeGreaterThan(load);
    expect(parse).toBeGreaterThan(scrub);
  });
});
