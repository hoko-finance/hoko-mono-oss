/**
 * Booting the engine as the paper deployment (#1900, epic #1904). Mirrors
 * the api's apps/api/src/paper/boot.ts — same identity table (shared from
 * `@hoko/paper-venue`), same install, same notification line.
 *
 * Everything `HOKO_PAPER` switches in the engine, in one list:
 * - telemetry: service `engine-paper`, events tagged `paper: true`
 *   (index.ts);
 * - the instance identity check below (both modes; live only reads);
 * - `installPaperAdapters` below: every private client the existing modules
 *   build (`privateClientFor`) becomes a PaperTradingClient, and one built
 *   from anything else throws;
 * - the paper matcher module (paper/matcher.ts), added to index.ts's
 *   module list;
 * - Telegram / Web Push credentials blanked before anything reads them
 *   (lib/env.ts → `@hoko/paper-venue/env`).
 *
 * With the flag unset the identity read is the only new step.
 */

import {
  type InstalledPaperVenue,
  type InstanceKindReading,
  installPaperAdapters,
  judgeInstanceIdentity,
  type RedisLike,
  readInstanceKind,
} from '@hoko/paper-venue';
import type { db as engineDb } from '../lib/db';

export class InstanceIdentityError extends Error {
  constructor(reason: string) {
    super(`[instance] ${reason}`);
    this.name = 'InstanceIdentityError';
  }
}

/**
 * Same reasoning as the api's: the live engine used to start without this
 * read, so a slow database at boot only costs a warning there. Paper has no
 * such fallback — unverified identity means no start.
 */
const LIVE_IDENTITY_READ_TIMEOUT_MS = 10_000;

/**
 * Verifies the identity stamp and, in paper mode, installs the paper
 * adapters. Returns the installed venue (paper) or undefined (live).
 * Throws `InstanceIdentityError` when the process must not start.
 */
export async function bootEngineInstance(params: {
  paper: boolean;
  db: typeof engineDb;
  redis: RedisLike;
  scrubbedNotificationKeys?: readonly string[];
  log?: (line: string) => void;
}): Promise<InstalledPaperVenue | undefined> {
  const log = params.log ?? console.log;
  let reading: InstanceKindReading;
  if (params.paper) {
    reading = await readInstanceKind(params.db);
  } else {
    const read = await Promise.race([
      readInstanceKind(params.db).catch((e: unknown) => e as Error),
      new Promise<'timeout'>((r) =>
        setTimeout(() => r('timeout'), LIVE_IDENTITY_READ_TIMEOUT_MS).unref?.(),
      ),
    ]);
    if (read === 'timeout' || read instanceof Error) {
      // console.log, not warn: the warn hook reports to PostHog
      log(
        `[instance] warning: could not read the instance stamp (${read === 'timeout' ? 'timed out' : read.message}); running as live`,
      );
      return undefined;
    }
    reading = read;
  }
  const verdict = judgeInstanceIdentity(params.paper, reading);
  if (!verdict.ok) throw new InstanceIdentityError(verdict.reason);
  if (verdict.note) log(`[instance] warning: ${verdict.note}`);
  if (!params.paper) return undefined;
  const venue = installPaperAdapters({ db: params.db, redis: params.redis });
  log(
    '[instance] paper deployment: paper adapters installed (okx, bitget, deribit)',
  );
  const ignored = params.scrubbedNotificationKeys ?? [];
  log(
    `[instance] paper deployment: notifications forced off (Telegram / Web Push / APNs)${
      ignored.length ? `; ignored from env: ${ignored.join(', ')}` : ''
    }`,
  );
  return venue;
}
