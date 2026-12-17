/**
 * The instance identity stamp (`hoko.instance_identity`, #1897).
 *
 * The paper deployment is the same code with `HOKO_PAPER=1` and its own
 * database. A process pointed at the wrong database is the failure this
 * exists for: a paper process on the live database would read real
 * accounts; a live process on the paper database would trade real keys
 * against fake positions. Each process calls `assertInstanceKind` at boot
 * with what its own config says it is, and refuses to start on a mismatch.
 *
 * **Stamping is an explicit deploy step, never automatic.** The live
 * database carries no row (it predates the table, and the migration cannot
 * seed one: the paper database runs the same migrations). If a paper process
 * stamped an unstamped database on boot, a paper process misconfigured
 * onto the live database would stamp it `paper` and carry on — the exact
 * mix-up the stamp is meant to stop. So an absent row reads as `live`, and
 * a paper database is stamped once by an operator (`stampInstanceKind`).
 */

import type { Db, Tx } from '@hoko/db';
import { instanceIdentity } from '@hoko/db/paper';

export type InstanceKind = 'live' | 'paper';

type Conn = Db | Tx;

export interface InstanceKindReading {
  kind: InstanceKind;
  /**
   * false = no row; `kind` is then the `live` default. Callers decide
   * whether that deserves a warning (a live process: no; tooling that
   * expects a stamp: yes)
   */
  stamped: boolean;
}

export class InstanceKindMismatchError extends Error {
  constructor(
    readonly expected: InstanceKind,
    readonly actual: InstanceKindReading,
  ) {
    super(
      `instance kind mismatch: this process is '${expected}', the database is '${actual.kind}'${
        actual.stamped ? '' : ' (unstamped, read as live)'
      }`,
    );
    this.name = 'InstanceKindMismatchError';
  }
}

export async function readInstanceKind(
  conn: Conn,
): Promise<InstanceKindReading> {
  const [row] = await conn
    .select({ kind: instanceIdentity.kind })
    .from(instanceIdentity)
    .limit(1);
  return row
    ? { kind: row.kind, stamped: true }
    : { kind: 'live', stamped: false };
}

/** Throws `InstanceKindMismatchError` unless the database is `expected`. */
export async function assertInstanceKind(
  conn: Conn,
  expected: InstanceKind,
): Promise<InstanceKindReading> {
  const reading = await readInstanceKind(conn);
  if (reading.kind !== expected) {
    throw new InstanceKindMismatchError(expected, reading);
  }
  return reading;
}

/**
 * Stamps the database (once). Idempotent for the same kind; a different
 * existing stamp is never overwritten — it throws, because re-stamping a
 * database is exactly the mistake this table catches.
 */
export async function stampInstanceKind(
  conn: Conn,
  kind: InstanceKind,
): Promise<void> {
  await conn.insert(instanceIdentity).values({ kind }).onConflictDoNothing();
  await assertInstanceKind(conn, kind);
}

export type IdentityVerdict =
  | { ok: true; note?: string }
  | { ok: false; reason: string };

/**
 * Whether a process may run against the database it reads — the one table
 * api (#1899) and engine (#1900) both boot by. Pure, so it is pinned by
 * unit tests without a database:
 *
 * | process | DB stamp   | verdict |
 * | ---     | ---        | ---     |
 * | paper   | `paper`    | ok |
 * | paper   | `live`     | refuse |
 * | paper   | (none)     | refuse — an unstamped DB reads as live, and a paper process must never run on what may be the live DB |
 * | live    | `paper`    | refuse — real keys must never trade against fake positions |
 * | live    | `live`     | ok |
 * | live    | (none)     | ok + note — the live DB predates the stamp and is never auto-stamped |
 *
 * Never stamps (see the header: auto-stamping defeats the check).
 */
export function judgeInstanceIdentity(
  paper: boolean,
  reading: InstanceKindReading,
): IdentityVerdict {
  if (paper) {
    if (reading.stamped && reading.kind === 'paper') return { ok: true };
    return {
      ok: false,
      reason: reading.stamped
        ? `HOKO_PAPER=1 but the database is stamped '${reading.kind}': refusing to run a paper process on it`
        : 'HOKO_PAPER=1 but the database carries no instance stamp (reads as live): stamp the paper database once (`bun apps/api/scripts/paper/check-instance.ts --stamp paper`, #1903) before starting',
    };
  }
  if (reading.kind === 'paper') {
    return {
      ok: false,
      reason:
        "the database is stamped 'paper' but HOKO_PAPER is not set: refusing to run a live process on the paper database",
    };
  }
  return reading.stamped
    ? { ok: true }
    : {
        ok: true,
        note: 'database carries no instance stamp; running as live',
      };
}
