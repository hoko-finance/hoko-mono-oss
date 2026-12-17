/**
 * The instance identity decision (#1899): which process may run on which
 * database. Pure table first, then bootInstance's two non-table behaviors
 * (live tolerates an unreadable stamp, paper does not; neither ever
 * stamps).
 */
import { describe, expect, test } from 'bun:test';
import type { InstanceKindReading } from '@hoko/paper-venue';
import {
  bootInstance,
  InstanceIdentityError,
  judgeInstanceIdentity,
} from './boot';

const stamped = (kind: 'live' | 'paper'): InstanceKindReading => ({
  kind,
  stamped: true,
});
const unstamped: InstanceKindReading = { kind: 'live', stamped: false };

describe('judgeInstanceIdentity', () => {
  test('paper runs only on a database stamped paper', () => {
    expect(judgeInstanceIdentity(true, stamped('paper'))).toEqual({ ok: true });
    expect(judgeInstanceIdentity(true, stamped('live')).ok).toBe(false);
    // Unstamped reads as live: a paper process there may be on the live DB
    const v = judgeInstanceIdentity(true, unstamped);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain('no instance stamp');
  });

  test('live refuses a paper database, runs on live, notes unstamped', () => {
    expect(judgeInstanceIdentity(false, stamped('paper')).ok).toBe(false);
    expect(judgeInstanceIdentity(false, stamped('live'))).toEqual({ ok: true });
    const v = judgeInstanceIdentity(false, unstamped);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.note).toBeDefined();
  });
});

/**
 * A db stand-in for `readInstanceKind`'s one query
 * (`select … from instance_identity limit 1`); any write would throw,
 * which is how "never stamps" is asserted.
 */
function fakeDb(read: () => Promise<{ kind: 'live' | 'paper' }[]>) {
  const select = () => ({ from: () => ({ limit: read }) });
  const forbidden = () => {
    throw new Error('bootInstance must not write');
  };
  return {
    select,
    insert: forbidden,
    update: forbidden,
    delete: forbidden,
  } as unknown as Parameters<typeof bootInstance>[0]['db'];
}

const redis = {} as Parameters<typeof bootInstance>[0]['redis'];

describe('bootInstance', () => {
  test('live on a paper-stamped database refuses to start', async () => {
    const lines: string[] = [];
    await expect(
      bootInstance({
        paper: false,
        db: fakeDb(async () => [{ kind: 'paper' }]),
        redis,
        log: (l) => lines.push(l),
      }),
    ).rejects.toBeInstanceOf(InstanceIdentityError);
  });

  test('paper on an unstamped database refuses to start (and does not stamp)', async () => {
    await expect(
      bootInstance({
        paper: true,
        db: fakeDb(async () => []),
        redis,
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(InstanceIdentityError);
  });

  test('live on an unstamped database starts with a warning line', async () => {
    const lines: string[] = [];
    await bootInstance({
      paper: false,
      db: fakeDb(async () => []),
      redis,
      log: (l) => lines.push(l),
    });
    expect(lines.join('\n')).toContain('no instance stamp');
  });

  test('live starts when the stamp cannot be read (as before the stamp existed)', async () => {
    const lines: string[] = [];
    await bootInstance({
      paper: false,
      db: fakeDb(async () => {
        throw new Error('relation "hoko.instance_identity" does not exist');
      }),
      redis,
      log: (l) => lines.push(l),
    });
    expect(lines.join('\n')).toContain('could not read the instance stamp');
  });

  test('paper does not start when the stamp cannot be read', async () => {
    await expect(
      bootInstance({
        paper: true,
        db: fakeDb(async () => {
          throw new Error('connection refused');
        }),
        redis,
        log: () => {},
      }),
    ).rejects.toThrow('connection refused');
  });
});
