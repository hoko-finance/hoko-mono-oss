import { schema } from '@hoko/db';
import {
  type AlpacaCredentials,
  entitlementKey,
  MARKET_DATA_KEY_HINT_LEN,
  MARKET_DATA_PROVIDERS,
  type MarketDataAssetClass,
  type MarketDataEntitlements,
  type MarketDataProvider,
  type MarketDataRouting,
  type MarketDataSettings,
  type MassiveCredentials,
  marketDataEntitlements,
  marketDataRouting,
  type PutMarketDataCredentials,
} from '@hoko/schemas';
import { and, eq, sql } from 'drizzle-orm';
import {
  decryptMarketDataCredentials,
  encryptMarketDataCredentials,
} from '../crypto';
import { db } from '../db';

/**
 * Storage of users' own market-data source keys and their per-class source
 * choice (#2282). Keys are envelope-encrypted per row (lib/crypto.ts) and
 * never leave this module as plaintext except to the proxy that calls the
 * vendor (`loadMarketDataCredentials`).
 */

const t = schema.marketDataCredentials;
const s = schema.marketDataSettings;

/** What each provider's stored plaintext looks like */
export interface MarketDataCredentialsOf {
  alpaca: AlpacaCredentials;
  massive: MassiveCredentials;
}

/** The tail of the identifying half: Alpaca's key id, Massive's key */
export function keyHintOf(input: PutMarketDataCredentials): string {
  const id =
    input.provider === 'alpaca'
      ? input.credentials.keyId
      : input.credentials.apiKey;
  return id.slice(-MARKET_DATA_KEY_HINT_LEN);
}

/** The settings page's view: each provider's state and the routing */
export async function readMarketDataSettings(
  userId: string,
): Promise<MarketDataSettings> {
  const [rows, [settings]] = await Promise.all([
    db
      .select({
        provider: t.provider,
        keyHint: t.keyHint,
        verifiedAt: t.verifiedAt,
        entitlements: t.entitlements,
      })
      .from(t)
      .where(eq(t.userId, userId)),
    db
      .select({ routing: s.routing, yahooEnabled: s.yahooEnabled })
      .from(s)
      .where(eq(s.userId, userId)),
  ]);
  const byProvider = new Map(rows.map((r) => [r.provider, r]));
  // A stored choice that no longer parses (coverage changed since) reads as
  // no choice rather than failing the whole page
  const routing = marketDataRouting.safeParse(settings?.routing ?? {});
  return {
    providers: MARKET_DATA_PROVIDERS.map((provider) => {
      const r = byProvider.get(provider);
      return {
        provider,
        configured: r !== undefined,
        keyHint: r?.keyHint ?? null,
        verifiedAt: r?.verifiedAt.toISOString() ?? null,
        // Same tolerance as the routing: a stray value reads as unknown
        entitlements:
          marketDataEntitlements.safeParse(r?.entitlements ?? {}).data ?? {},
      };
    }),
    routing: routing.success ? routing.data : {},
    yahoo: { enabled: settings?.yahooEnabled ?? false },
  };
}

/**
 * Stores an already-verified key, replacing the user's previous one for
 * that provider.
 *
 * The ciphertext is bound to the row id (AAD), so it is sealed for the id of
 * the row it finally lands in: the existing row's when there is one, a fresh
 * id otherwise. Two concurrent first saves both pick fresh ids; the loser's
 * insert hits the unique index, does nothing, and re-seals for the winner's
 * row — never storing a ciphertext sealed for another id.
 */
export async function saveMarketDataCredentials(
  userId: string,
  input: PutMarketDataCredentials,
  now = new Date(),
  /** What the new key's plan includes (`probeEntitlements`); replaces the old */
  entitlements: MarketDataEntitlements = {},
): Promise<void> {
  const { provider, credentials } = input;
  const keyHint = keyHintOf(input);
  const sealFor = (rowId: string) =>
    encryptMarketDataCredentials(credentials, { userId, provider, rowId });
  const updateRow = (rowId: string) =>
    db
      .update(t)
      .set({
        ...sealFor(rowId),
        keyHint,
        verifiedAt: now,
        entitlements,
        updatedAt: now,
      })
      .where(eq(t.id, rowId));

  const existingId = await idOf(userId, provider);
  if (existingId) {
    await updateRow(existingId);
    return;
  }
  const id = crypto.randomUUID();
  const inserted = await db
    .insert(t)
    .values({
      id,
      userId,
      provider,
      ...sealFor(id),
      keyHint,
      verifiedAt: now,
      entitlements,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [t.userId, t.provider] })
    .returning({ id: t.id });
  if (inserted.length) return;
  const winner = await idOf(userId, provider);
  if (winner) await updateRow(winner);
}

async function idOf(
  userId: string,
  provider: MarketDataProvider,
): Promise<string | undefined> {
  const [row] = await db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.userId, userId), eq(t.provider, provider)));
  return row?.id;
}

/**
 * Records what the vendor just said about one class for the user's key
 * (#2311): a 403 on a real request, or a first success where nothing was
 * known. One key of the jsonb set in place, so a concurrent note for another
 * class isn't overwritten. No row (key deleted meanwhile) = nothing to do.
 *
 * `keyAsOf`: the row's `verifiedAt` when the request that earned this answer
 * read it. Saving a key sets `verifiedAt` and nothing else does, so it names
 * the key: a request still in flight when the user replaced the key (a
 * vendor call may take 10s) must not write the old key's answer onto the
 * new one — a refusal landing there hid the class until the next save
 * (#2315 review). A mismatch is a no-op, like a missing row
 */
export async function noteMarketDataEntitlement(
  userId: string,
  provider: MarketDataProvider,
  cls: MarketDataAssetClass,
  included: boolean,
  keyAsOf: Date,
): Promise<void> {
  await db
    .update(t)
    .set({
      entitlements: sql`${t.entitlements} || jsonb_build_object(${cls}::text, ${included}::boolean)`,
    })
    .where(
      and(
        eq(t.userId, userId),
        eq(t.provider, provider),
        eq(t.verifiedAt, keyAsOf),
      ),
    );
}

/**
 * Records the vendor's answer for one ticker of a per-ticker class (#2311,
 * Massive's indices), and the class flag that follows from all of them
 * (`classFlag`, the caller's: it knows which tickers are offered). Read and
 * written under the row's lock: the flag depends on the other tickers, so a
 * concurrent note for another index must not be lost between the two.
 * `keyAsOf`: as in `noteMarketDataEntitlement`
 */
export async function noteMarketDataTickerEntitlement(
  userId: string,
  provider: MarketDataProvider,
  cls: MarketDataAssetClass,
  ticker: string,
  included: boolean,
  classFlag: (
    tickers: Readonly<Record<string, boolean>>,
  ) => boolean | undefined,
  keyAsOf: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: t.id, entitlements: t.entitlements })
      .from(t)
      .where(
        and(
          eq(t.userId, userId),
          eq(t.provider, provider),
          eq(t.verifiedAt, keyAsOf),
        ),
      )
      .for('update');
    if (!row) return;
    const current =
      marketDataEntitlements.safeParse(row.entitlements).data ?? {};
    const tickers = {
      ...current.tickers,
      [entitlementKey(cls, ticker)]: included,
    };
    const next: MarketDataEntitlements = { ...current, tickers };
    const flag = classFlag(tickers);
    if (flag === undefined) delete next[cls];
    else next[cls] = flag;
    await tx.update(t).set({ entitlements: next }).where(eq(t.id, row.id));
  });
}

/** true = a key was removed */
export async function deleteMarketDataCredentials(
  userId: string,
  provider: MarketDataProvider,
): Promise<boolean> {
  const gone = await db
    .delete(t)
    .where(and(eq(t.userId, userId), eq(t.provider, provider)))
    .returning({ id: t.id });
  return gone.length > 0;
}

/** Replaces the user's per-class choice (already validated) */
export async function saveMarketDataRouting(
  userId: string,
  routing: MarketDataRouting,
  now = new Date(),
): Promise<void> {
  await db
    .insert(s)
    .values({ userId, routing, updatedAt: now })
    .onConflictDoUpdate({
      target: s.userId,
      set: { routing, updatedAt: now },
    });
}

/** Turns Yahoo Finance as a source on or off (#2318) */
export async function saveMarketDataYahoo(
  userId: string,
  enabled: boolean,
  now = new Date(),
): Promise<void> {
  await db
    .insert(s)
    .values({ userId, yahooEnabled: enabled, updatedAt: now })
    .onConflictDoUpdate({
      target: s.userId,
      set: { yahooEnabled: enabled, updatedAt: now },
    });
}

/**
 * The plaintext key for a vendor call (the proxy, #2283), or null when the
 * user has none for that provider. Registered in the redact table on the way
 * out (lib/crypto.ts)
 */
export async function loadMarketDataCredentials<P extends MarketDataProvider>(
  userId: string,
  provider: P,
): Promise<MarketDataCredentialsOf[P] | null> {
  const [row] = await db
    .select()
    .from(t)
    .where(and(eq(t.userId, userId), eq(t.provider, provider)));
  if (!row) return null;
  return decryptMarketDataCredentials<MarketDataCredentialsOf[P]>(row);
}
