import { schema } from '@hoko/db';
import type { PositionChange, Subscription } from '@hoko/exchange-adapters';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { noteEngineAuthFailure } from '../lib/account-fault';
import { type AccountRow, privateClientFor } from '../lib/clients';
import { db } from '../lib/db';
import { publisher, redis } from '../lib/redis';
import { inAccountContext } from '../lib/telemetry-context';
import { errMsg } from '../lib/util';

const { exchangeAccounts, users } = schema;

/**
 * On-demand private WS · position change notifications (Issue #353, plan in
 * Discussion #349).
 *
 * ## It does only two things
 *
 * While the frontend sits on the "当前仓位" (Current positions) tab, the api
 * hub writes a demand key for **the account selected in the frontend**,
 * `acct:demand:positions-acct:{accountId}` (#837; TTL 30s, renewed while
 * present, not deleted on unsubscribe). This module scans demand keys and
 * opens one private WS per such account (limited to syncable perp accounts:
 * OKX / Bitget) subscribed to the positions channel;
 *
 * The old per-user demand key `acct:demand:positions:{privyDid}` (one stream
 * for each of that user's accounts) is still recognized: during a release the
 * old frontend cached by the PWA still subscribes to the old channel. With
 * multiple keys, one person watching per user means up to 10 streams, and
 * reconnecting them all on engine restart would hit Bitget's 300 connections
 * per IP per 5 minutes, so the new frontend asks per account only. The old
 * key is kept for one release, then removed (the hub removes the branch that
 * writes it at the same time). Any frame received only publishes
 * `perp-positions:changed`, letting api trigger a read-only getPositions fast
 * sync (#352) and push to the frontend. **WS frames are never written to the
 * DB**: the snapshot remains the sole authority, and this doesn't even look
 * at the quantities in frames — avoiding double writes to the snapshot
 * alongside the full sync (the reason this plan replaced the apply.ts route of
 * Tpsl Amend & Account Stream Plan Phase 2; see the alternatives in Discussion
 * #349).
 *
 * ## Lifecycle
 *
 * - **On demand, not resident**: connections = people watching × accounts,
 *   not all bound accounts; a resident listener for copy-trading leaders is a
 *   separate future matter that can reuse this manager.
 * - **Hysteresis**: after a demand key disappears, keep alive for LINGER_MS
 *   before closing. Switching tabs/windows is frequent, and really
 *   disconnecting/reconnecting every time would hit the exchange's per-IP
 *   connection limit (Bitget: 300 per IP per 5 minutes).
 * - **Connect only on the leader**: a Redis lease (SET NX PX + renewal); with
 *   each instance connecting separately that's N private connections per
 *   account. Losing the lease closes all connections immediately.
 * - **Backoff on login failure**: a subscription that ended without us
 *   closing it (login rejected, etc.) → no retry for that account within
 *   AUTH_FAIL_BACKOFF_MS; reconnecting a revoked key every 30s just hammers
 *   the exchange's login rate limit.
 * - **Unbinding closes the stream**: an account no longer active / unbound
 *   isn't in the "wanted" set and is closed on the next sweep. Plaintext keys
 *   live only in the adapter client's memory and are released when the
 *   stream closes.
 *
 * Reconnect backfill: after a (re)connect and successful subscribe the
 * adapter emits a `resync` frame, which is published as usual, and api's fast
 * sync re-checks the whole account — changes missed while disconnected are
 * made up by this frame.
 */
const DEMAND_KEY_PREFIX = 'acct:demand:positions:';
/**
 * Per-account demand key prefix (#837). Note it is not an extension of the
 * prefix above: `positions-acct:` ≠ `positions:`
 */
const ACCOUNT_DEMAND_KEY_PREFIX = 'acct:demand:positions-acct:';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SWEEP_MS = 5_000;
/** Keep-alive duration after demand disappears */
const LINGER_MS = 150_000;
/** Backoff after a subscription ends abnormally (login rejected, etc.) */
const AUTH_FAIL_BACKOFF_MS = 10 * 60_000;
const LEADER_KEY = 'lock:account-stream:leader';
/**
 * 30s lease / 5s sweep: when the old leader stalls >30s, a new leader has
 * already taken over and the old one only learns it isn't leader on its next
 * sweep, so **up to 30s of dual leaders during handover** (2026-09-25 review
 * item 10, known and accepted): each side opens its own private connection,
 * api dedupes by (account, kind, ts, symbol) NX 10s, duplicate frames have no
 * side effects, and it just costs one extra private connection. A shorter TTL
 * would make leadership flap during Redis blips, costlier than one extra
 * connection.
 */
const LEADER_TTL_MS = 30_000;
/**
 * Internal channel api subscribes to
 * (apps/api/src/lib/perp-positions-stream.ts)
 */
export const POSITIONS_CHANGED_CHANNEL = 'perp-positions:changed';
/**
 * The two exchanges that feed the perp positions panel (same definition as
 * api isPerpSyncable)
 */
const STREAM_EXCHANGES = ['okx', 'bitget'] as const;

const RENEW_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0
`;
const RELEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`;

export interface PositionsChangedEvent {
  userId: string;
  accountId: string;
  exchange: string;
  kind: PositionChange['kind'];
  symbol?: string;
  ts: number;
}

interface Stream {
  account: AccountRow;
  sub: Subscription<PositionChange>;
  close: () => Promise<void>;
  /** Closed by us: iteration ending isn't a fault */
  stopping: boolean;
}

/**
 * Pure decision of "which to open, which to close" (exported for unit tests):
 * - wanted = accounts of users whose demand is present or still within
 *   hysteresis;
 * - accounts in backoff aren't opened;
 * - open streams no longer wanted are closed.
 */
export function planStreams(input: {
  wantedAccountIds: readonly string[];
  streaming: readonly string[];
  retryAt: ReadonlyMap<string, number>;
  now: number;
}): { open: string[]; close: string[] } {
  const wanted = new Set(input.wantedAccountIds);
  const streaming = new Set(input.streaming);
  const open = [...wanted].filter(
    (id) => !streaming.has(id) && (input.retryAt.get(id) ?? 0) <= input.now,
  );
  const close = [...streaming].filter((id) => !wanted.has(id));
  return { open, close };
}

/**
 * Identity of a demand: per user (old key, opens all of that user's
 * accounts) or per account (#837). lastSeen is keyed by it, with the same
 * hysteresis for both. Encoded as one string so both fit in one Map.
 */
export type Demand =
  | { kind: 'user'; did: string }
  | { kind: 'account'; id: string };

export function demandId(d: Demand): string {
  return d.kind === 'user' ? `user:${d.did}` : `account:${d.id}`;
}

/**
 * Demand key → demand; other keys return undefined. Exported to unit-test
 * "both old and new keys are recognized"
 */
export function parseDemandKey(key: string): Demand | undefined {
  if (key.startsWith(ACCOUNT_DEMAND_KEY_PREFIX)) {
    const id = key.slice(ACCOUNT_DEMAND_KEY_PREFIX.length);
    // Only accept uuids: one non-uuid in `id in (...)` makes the whole query
    // error and the whole sweep come up empty
    return UUID_RE.test(id) ? { kind: 'account', id } : undefined;
  }
  if (key.startsWith(DEMAND_KEY_PREFIX)) {
    const did = key.slice(DEMAND_KEY_PREFIX.length);
    return did ? { kind: 'user', did } : undefined;
  }
  return undefined;
}

/** Inverse of demandId: split active demands back into the two groups */
export function splitDemands(ids: readonly string[]): {
  dids: string[];
  accountIds: string[];
} {
  const dids: string[] = [];
  const accountIds: string[] = [];
  for (const id of ids) {
    if (id.startsWith('user:')) dids.push(id.slice('user:'.length));
    else if (id.startsWith('account:'))
      accountIds.push(id.slice('account:'.length));
  }
  return { dids, accountIds };
}

/**
 * Users / accounts whose demand is still active (hysteresis included, keyed
 * by demandId): exported to unit-test the hysteresis criterion
 */
export function activeDemands(
  lastSeen: ReadonlyMap<string, number>,
  now: number,
  lingerMs: number = LINGER_MS,
): string[] {
  return [...lastSeen.entries()]
    .filter(([, at]) => now - at <= lingerMs)
    .map(([did]) => did);
}

/**
 * "Wanted" accounts: for per-user demand = all of that user's streamable
 * accounts; for per-account demand = that one (likewise only active, not
 * unbound, on a streamable exchange — demand keys are written by the
 * hub with ownership checked at subscribe time, and status is filtered again
 * here: after unbinding, the key only disappears once its TTL passes). The
 * union of both groups.
 * Exported so real-DB tests can pin "streams open only for accounts with
 * demand".
 */
export async function loadWantedAccounts(demands: {
  dids: readonly string[];
  accountIds: readonly string[];
}): Promise<Map<string, AccountRow>> {
  const { dids, accountIds } = demands;
  if (dids.length === 0 && accountIds.length === 0) return new Map();
  const live = and(
    eq(exchangeAccounts.status, 'active'),
    isNull(exchangeAccounts.unboundAt),
    inArray(exchangeAccounts.exchange, [...STREAM_EXCHANGES]),
  );
  const [byUser, byAccount] = await Promise.all([
    dids.length
      ? db
          .select({ account: exchangeAccounts })
          .from(exchangeAccounts)
          .innerJoin(users, eq(exchangeAccounts.userId, users.id))
          .where(and(inArray(users.privyDid, [...dids]), live))
      : Promise.resolve([]),
    accountIds.length
      ? db
          .select({ account: exchangeAccounts })
          .from(exchangeAccounts)
          .where(and(inArray(exchangeAccounts.id, [...accountIds]), live))
      : Promise.resolve([]),
  ]);
  return new Map(
    [...byUser, ...byAccount].map((r) => [r.account.id, r.account]),
  );
}

export class AccountStreamManager {
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  private readonly streams = new Map<string, Stream>();
  /**
   * demandId (per user or per account) → when its demand key was last seen
   */
  private readonly lastSeen = new Map<string, number>();
  /** accountId → don't try to open a stream before this time */
  private readonly retryAt = new Map<string, number>();
  private leaderToken: string | null = null;

  async start(): Promise<void> {
    this.timer = setInterval(() => {
      void this.sweep();
    }, SWEEP_MS);
    void this.sweep();
    console.log('[account-stream] started');
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.closeAll();
    await this.releaseLeader();
  }

  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      if (!(await this.holdLeader())) {
        if (this.streams.size) await this.closeAll();
        return;
      }
      const now = Date.now();
      for (const d of await this.scanDemands())
        this.lastSeen.set(demandId(d), now);
      for (const [id, at] of this.lastSeen) {
        if (now - at > LINGER_MS) this.lastSeen.delete(id);
      }
      const accounts = await this.wantedAccounts(
        splitDemands(activeDemands(this.lastSeen, now)),
      );
      const plan = planStreams({
        wantedAccountIds: [...accounts.keys()],
        streaming: [...this.streams.keys()],
        retryAt: this.retryAt,
        now,
      });
      for (const id of plan.close) await this.closeStream(id);
      for (const id of plan.open) {
        const account = accounts.get(id);
        if (!account) continue;
        // Per-account reporting context (#418): the stream is opened inside
        // it and the pump starts from there, so the stream's whole lifecycle
        // (every frame's publish, the backoff after it ends) inherits it
        await inAccountContext(account, async () => this.openStream(account));
      }
    } catch (e) {
      console.warn(`[account-stream] sweep failed: ${errMsg(e)}`);
    } finally {
      this.sweeping = false;
    }
  }

  // ---- leader lease ----

  private async holdLeader(): Promise<boolean> {
    try {
      if (this.leaderToken) {
        const renewed = await redis.eval(
          RENEW_LUA,
          1,
          LEADER_KEY,
          this.leaderToken,
          String(LEADER_TTL_MS),
        );
        if (renewed === 1) return true;
        this.leaderToken = null; // someone else took the lease
      }
      const token = `${process.pid}:${Math.random().toString(36).slice(2)}`;
      const set = await redis.set(LEADER_KEY, token, 'PX', LEADER_TTL_MS, 'NX');
      if (set === 'OK') {
        this.leaderToken = token;
        return true;
      }
      return false;
    } catch (e) {
      // Redis unavailable: better not to connect (fail-closed). Private
      // connections are scarce, and each instance connecting separately is
      // worse than a few seconds without pushes (the frontend has 3s polling
      // as fallback)
      console.warn(`[account-stream] leader lease failed: ${errMsg(e)}`);
      return false;
    }
  }

  private async releaseLeader(): Promise<void> {
    if (!this.leaderToken) return;
    try {
      await redis.eval(RELEASE_LUA, 1, LEADER_KEY, this.leaderToken);
    } catch {
      // Leave it to the TTL
    }
    this.leaderToken = null;
  }

  // ---- demand → accounts ----

  private async scanDemands(): Promise<Demand[]> {
    const out: Demand[] = [];
    // Scan each prefix separately: a single MATCH 'acct:demand:positions*'
    // would also pick up other keys sharing the prefix
    for (const prefix of [DEMAND_KEY_PREFIX, ACCOUNT_DEMAND_KEY_PREFIX]) {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(
          cursor,
          'MATCH',
          `${prefix}*`,
          'COUNT',
          100,
        );
        cursor = next;
        for (const key of keys) {
          const d = parseDemandKey(key);
          if (d) out.push(d);
        }
      } while (cursor !== '0');
    }
    return out;
  }

  /**
   * A method indirection: tests stub it per method
   * (manager.context.test.ts) without touching a real DB
   */
  private wantedAccounts(demands: {
    dids: readonly string[];
    accountIds: readonly string[];
  }): Promise<Map<string, AccountRow>> {
    return loadWantedAccounts(demands);
  }

  // ---- streams ----

  private openStream(account: AccountRow): void {
    let client: ReturnType<typeof privateClientFor>;
    try {
      client = privateClientFor(account);
    } catch (e) {
      // Decryption failure, etc.: back off like a login failure instead of
      // blowing up every 5s
      console.warn(
        `[account-stream] client for account=${account.id} failed: ${errMsg(e)}`,
      );
      this.retryAt.set(account.id, Date.now() + AUTH_FAIL_BACKOFF_MS);
      return;
    }
    if (!client.watchPositionChanges) {
      // This exchange has no private position stream: record it in the
      // backoff table (never expiring), or every 5s sweep would decrypt the
      // credentials again only to discard them. Both exchanges in
      // STREAM_EXCHANGES implement it today; this is for whoever adds the
      // next exchange to the list
      void client.close().catch(() => {});
      this.retryAt.set(account.id, Number.POSITIVE_INFINITY);
      console.warn(
        `[account-stream] ${account.exchange} has no watchPositionChanges, account=${account.id} skipped`,
      );
      return;
    }
    const sub = client.watchPositionChanges();
    const stream: Stream = {
      account,
      sub,
      close: () => client.close(),
      stopping: false,
    };
    this.streams.set(account.id, stream);
    console.log(
      `[account-stream] open account=${account.id} exchange=${account.exchange}`,
    );
    void this.pump(stream);
  }

  private async pump(stream: Stream): Promise<void> {
    const { account } = stream;
    try {
      for await (const change of stream.sub) {
        await this.publish(account, change);
      }
    } catch (e) {
      console.warn(
        `[account-stream] pump failed account=${account.id}: ${errMsg(e)}`,
      );
      /**
       * The adapter throws login rejections that "really are about the key
       * itself" as AuthError (#420; code table and verification in the
       * adapters' auth-codes.ts): record the account fault window, and api's
       * auto sync backs off accordingly.
       * background: false — private streams are only open while the user is
       * watching, so they're present and api's sync shows the error on the
       * spot; another notification here would be a duplicate. Unexplained
       * login failures (60009 / 30005, can't tell whether the IP was
       * rejected) and ack timeouts aren't AuthError, and as before only back
       * off without recording.
       */
      noteEngineAuthFailure(account.id, e, { background: false });
    }
    // Not closed by us: login rejected / key revoked → retry after backoff
    if (!stream.stopping && this.streams.get(account.id) === stream) {
      this.streams.delete(account.id);
      await stream.close().catch(() => {});
      this.retryAt.set(account.id, Date.now() + AUTH_FAIL_BACKOFF_MS);
      console.warn(
        `[account-stream] stream ended account=${account.id}, backoff ${AUTH_FAIL_BACKOFF_MS}ms`,
      );
    }
  }

  private async publish(
    account: AccountRow,
    change: PositionChange,
  ): Promise<void> {
    const event: PositionsChangedEvent = {
      userId: account.userId,
      accountId: account.id,
      exchange: account.exchange,
      kind: change.kind,
      ...(change.kind === 'update' ? { symbol: change.ref.symbol } : {}),
      ts: change.ts,
    };
    try {
      // One line per frame: position events are sparse anyway (open/close,
      // stopped out), and this log is the first stop when debugging "did the
      // push actually reach api"

      console.log(
        `[account-stream] change account=${account.id} exchange=${account.exchange} kind=${change.kind}${event.symbol ? ` symbol=${event.symbol}` : ''}`,
      );
      await publisher.publish(POSITIONS_CHANGED_CHANNEL, JSON.stringify(event));
    } catch (e) {
      console.warn(`[account-stream] publish failed: ${errMsg(e)}`);
    }
  }

  private async closeStream(accountId: string): Promise<void> {
    const stream = this.streams.get(accountId);
    if (!stream) return;
    stream.stopping = true;
    this.streams.delete(accountId);
    stream.sub.unsubscribe();
    await stream.close().catch(() => {});
    console.log(`[account-stream] close account=${accountId}`);
  }

  private async closeAll(): Promise<void> {
    for (const id of [...this.streams.keys()]) await this.closeStream(id);
  }
}
