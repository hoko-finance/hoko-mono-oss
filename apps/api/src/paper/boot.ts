/**
 * Booting the api as the paper deployment (#1899, epic #1904, Discussion
 * #1895). `HOKO_PAPER=1` + its own database + its own Redis = the same api
 * with Hoko's own matching behind the OKX / Bitget adapters.
 *
 * Everything `HOKO_PAPER` switches in this process, in one list (each site
 * says why on the spot):
 * - telemetry: service `api-paper`, every event tagged `paper: true`
 *   (index.ts), so paper errors never land in the live service's charts;
 * - the instance identity check below (both modes);
 * - `installPaperAdapters` below: every private client becomes a
 *   PaperTradingClient, and a client built from anything else throws;
 * - routes (app.ts → paper/mount.ts): `/paper/*` mounted, real-key binding
 *   closed, the edition's commercial routes not mounted;
 * - dev platform-key hosting off (lib/platform-credentials.ts);
 * - Telegram / Web Push credentials blanked before anything reads them
 *   (lib/paper-env.ts, called from env.ts).
 *
 * With the flag unset none of these run: the identity check is the only
 * new step, and on a live database it only reads.
 */

import {
  type IdentityVerdict,
  type InstalledPaperVenue,
  type InstanceKindReading,
  installPaperAdapters,
  judgeInstanceIdentity,
  type RedisLike,
  readInstanceKind,
} from '@hoko/paper-venue';
import type { db as apiDb } from '../lib/db';

/**
 * The identity table (paper / live process × DB stamp) moved to
 * `@hoko/paper-venue` (instance.ts) when the engine needed the same check
 * (#1900); re-exported so the api's tests and call sites stay as they were.
 */
export { type IdentityVerdict, judgeInstanceIdentity };

export class InstanceIdentityError extends Error {
  constructor(reason: string) {
    super(`[instance] ${reason}`);
    this.name = 'InstanceIdentityError';
  }
}

/**
 * How long the live process waits for the stamp before carrying on. The
 * live api used to start without touching the database; a slow or
 * unreachable database at boot must not now keep it from starting (or
 * from serving what it can). Paper has no such fallback: unverified
 * identity there means no start.
 */
const LIVE_IDENTITY_READ_TIMEOUT_MS = 10_000;

let installed: InstalledPaperVenue | undefined;

/**
 * The paper venue this process installed; throws outside paper mode (the
 * `/paper/*` routes are only mounted in paper mode, so reaching this
 * without it is a wiring bug).
 */
export function paperVenue(): InstalledPaperVenue {
  if (!installed) throw new Error('paper venue not installed (HOKO_PAPER off)');
  return installed;
}

/**
 * Runs once at boot, after telemetry and before any scheduler, route or
 * client: verifies the identity stamp, then (paper only) installs the
 * paper adapters. Throws `InstanceIdentityError` when the process must not
 * start; index.ts exits on it.
 */
export async function bootInstance(params: {
  paper: boolean;
  db: typeof apiDb;
  redis: RedisLike;
  /** env.ts's `paperScrubbedNotificationKeys`, for the startup line */
  scrubbedNotificationKeys?: readonly string[];
  log?: (line: string) => void;
}): Promise<void> {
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
      // console.log, not warn: the warn hook reports to PostHog as an
      // exception, and an unreachable DB at boot is already reported by
      // every request that needs it
      log(
        `[instance] warning: could not read the instance stamp (${read === 'timeout' ? 'timed out' : read.message}); running as live`,
      );
      return;
    }
    reading = read;
  }
  const verdict = judgeInstanceIdentity(params.paper, reading);
  if (!verdict.ok) throw new InstanceIdentityError(verdict.reason);
  // Same reason as above for log over warn: on today's live database this
  // line prints on every restart, and it is a fact, not an incident
  if (verdict.note) log(`[instance] warning: ${verdict.note}`);
  if (!params.paper) return;
  installed = installPaperAdapters({ db: params.db, redis: params.redis });
  log(
    '[instance] paper deployment: paper adapters installed (okx, bitget, deribit)',
  );
  // The blanking itself happened in env.ts (lib/paper-env.ts), before any
  // reader; this is the one line saying so, with what it ignored
  const ignored = params.scrubbedNotificationKeys ?? [];
  log(
    `[instance] paper deployment: notifications forced off (Telegram / Web Push / APNs)${
      ignored.length ? `; ignored from env: ${ignored.join(', ')}` : ''
    }`,
  );
}
