import { schema } from '@hoko/db';
import {
  type ApiKeyScope,
  normalizeApiKeyScopes,
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_ACCESS_TOKEN_RE,
  OAUTH_ACCESS_TOKEN_TTL_S,
  OAUTH_CODE_RE,
  OAUTH_REFRESH_TOKEN_PREFIX,
  OAUTH_REFRESH_TOKEN_RE,
  OAUTH_REFRESH_TOKEN_TTL_S,
  type OAuthGrantView,
} from '@hoko/schemas';
import { and, desc, eq, gt, isNull, lt, ne, type SQL, sql } from 'drizzle-orm';
import { db } from '../db';
import { mcpResourceUrl } from '../public-urls';
import { parseScopeParam, sameResource } from './authorization';
import { clientDisplay } from './clients';
import { redirectHost } from './redirect-uri';
import { hashSecret, mintSecret, pkceS256Matches } from './secrets';

const { oauthAuthRequests, oauthClients, oauthGrants, oauthTokens, users } =
  schema;

/**
 * The token endpoint, revocation and the resource side's token check
 * (#2201).
 *
 * Grants are token families: the code exchange creates one, every access /
 * refresh token hangs off it, and revoking it (user, refresh-token replay,
 * code replay, RFC 7009 revocation of a refresh token) ends all of them at
 * once because validity is checked against the grant on every use.
 */

/** RFC 6749 §5.2 (+ RFC 8707 `invalid_target`) */
export type TokenError = {
  error:
    | 'invalid_request'
    | 'invalid_client'
    | 'invalid_grant'
    | 'invalid_scope'
    | 'invalid_target'
    | 'unsupported_grant_type';
  error_description: string;
};

export type TokenResponse = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * `SELECT id … FOR UPDATE` on one table, as its own statement: drizzle
 * renders `FOR UPDATE OF` schema-qualified (`"hoko"."t"`), which postgres
 * rejects, and a plain FOR UPDATE on a join would lock the joined grant /
 * client rows too
 */
async function lockRow(
  tx: Tx,
  table: typeof oauthAuthRequests | typeof oauthTokens,
  where: SQL | undefined,
): Promise<void> {
  await tx.select({ id: table.id }).from(table).where(where).for('update');
}

const err = (
  error: TokenError['error'],
  error_description: string,
): { ok: false } & TokenError => ({ ok: false, error, error_description });

/**
 * Mint an access and a refresh token for a grant, inside the caller's tx.
 *
 * A refresh token is issued **always**, whether or not the client asked for
 * `offline_access`: which hosted clients request it is unverifiable (claude.ai,
 * Cursor, Gemini don't document it), and without one the user would be sent
 * back to the consent page every hour — the product breaks. OAuth 2.1 §4.3.1
 * allows refresh tokens for public clients provided they are sender-
 * constrained or rotated; ours rotate on every use and a replay revokes the
 * family. `offline_access` stays published and accepted (Claude appends it,
 * ChatGPT asks for it) but gates nothing; the response's `scope` lists it so
 * a client that asked sees it granted.
 */
async function issueTokens(
  tx: Tx,
  grant: { id: string; scopes: ApiKeyScope[] },
  accessScopes: ApiKeyScope[],
  now: Date,
): Promise<TokenResponse> {
  const access = mintSecret(OAUTH_ACCESS_TOKEN_PREFIX);
  const refresh = mintSecret(OAUTH_REFRESH_TOKEN_PREFIX);
  await tx.insert(oauthTokens).values([
    {
      grantId: grant.id,
      kind: 'access',
      tokenHash: hashSecret(access),
      scopes: accessScopes,
      createdAt: now,
      expiresAt: new Date(now.getTime() + OAUTH_ACCESS_TOKEN_TTL_S * 1000),
    },
    {
      grantId: grant.id,
      kind: 'refresh',
      tokenHash: hashSecret(refresh),
      scopes: grant.scopes,
      createdAt: now,
      // Sliding: each rotation starts a fresh 30 days
      expiresAt: new Date(now.getTime() + OAUTH_REFRESH_TOKEN_TTL_S * 1000),
    },
  ]);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TOKEN_TTL_S,
    refresh_token: refresh,
    scope: [...accessScopes, 'offline_access'].join(' '),
  };
}

async function revokeGrant(
  tx: Tx,
  grantId: string,
  reason: NonNullable<typeof oauthGrants.$inferSelect.revokedReason>,
  now: Date,
): Promise<void> {
  await tx
    .update(oauthGrants)
    .set({ revokedAt: now, revokedReason: reason })
    .where(and(eq(oauthGrants.id, grantId), isNull(oauthGrants.revokedAt)));
}

export async function exchangeAuthorizationCode(
  p: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string | undefined;
  },
  now: Date = new Date(),
): Promise<{ ok: true; tokens: TokenResponse } | ({ ok: false } & TokenError)> {
  if (!OAUTH_CODE_RE.test(p.code)) return err('invalid_grant', 'unknown code');
  return db.transaction(async (tx) => {
    const codeHash = hashSecret(p.code);
    // Row lock first, alone (see lockRow): two concurrent presentations of
    // one code serialize here, and the second sees `exchanged`
    await lockRow(
      tx,
      oauthAuthRequests,
      eq(oauthAuthRequests.codeHash, codeHash),
    );
    const [row] = await tx
      .select({ req: oauthAuthRequests, clientId: oauthClients.clientId })
      .from(oauthAuthRequests)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthAuthRequests.clientPk))
      .where(eq(oauthAuthRequests.codeHash, codeHash));
    if (!row) return err('invalid_grant', 'unknown code');
    const { req } = row;
    if (req.status === 'exchanged') {
      // RFC 6749 §4.1.2: a code used twice — whoever holds it now may not be
      // the client it was issued to; revoke what the first use produced
      if (req.grantId) await revokeGrant(tx, req.grantId, 'code_reuse', now);
      return err('invalid_grant', 'code already used');
    }
    if (req.status !== 'approved' || !req.userId || !req.grantedScopes) {
      return err('invalid_grant', 'unknown code');
    }
    // Burned on first presentation, whatever happens next: a code shown with
    // a wrong verifier was shown by someone, and it must not stay usable
    // while they keep guessing
    await tx
      .update(oauthAuthRequests)
      .set({ status: 'exchanged' })
      .where(eq(oauthAuthRequests.id, req.id));
    if (!req.codeExpiresAt || req.codeExpiresAt.getTime() <= now.getTime()) {
      return err('invalid_grant', 'code expired');
    }
    if (row.clientId !== p.clientId) {
      return err('invalid_grant', 'code was issued to another client');
    }
    if (req.redirectUri !== p.redirectUri) {
      return err('invalid_grant', 'redirect_uri does not match');
    }
    if (!pkceS256Matches(p.codeVerifier, req.codeChallenge)) {
      return err('invalid_grant', 'code_verifier does not match');
    }
    if (p.resource !== undefined && !sameResource(p.resource, req.resource)) {
      return err('invalid_target', 'resource does not match');
    }
    const [grant] = await tx
      .insert(oauthGrants)
      .values({
        userId: req.userId,
        clientPk: req.clientPk,
        scopes: req.grantedScopes,
        resource: req.resource,
        redirectUri: req.redirectUri,
        createdAt: now,
      })
      .returning();
    if (!grant) throw new Error('oauth_grants insert returned no row');
    // A re-connection replaces the previous grant of the same user + client
    // + redirect URI (#2212 review). Without this every re-consent — the
    // 403 step-up to add read:notes is the common one — left the old grant
    // alive: its refresh token good for up to 30 more days, and the same
    // app listed twice under 已授权的应用. Keyed on the exact redirect URI,
    // not just the client: a CIMD client like Claude Code is one client_id
    // for every installation, and its loopback callback differs per run
    // (random port), so two machines don't knock each other out; a hosted
    // client (claude.ai, ChatGPT) has one fixed callback, so a second
    // connection from it supersedes the first.
    await tx
      .update(oauthGrants)
      .set({ revokedAt: now, revokedReason: 'superseded' })
      .where(
        and(
          eq(oauthGrants.userId, req.userId),
          eq(oauthGrants.clientPk, req.clientPk),
          eq(oauthGrants.redirectUri, req.redirectUri),
          isNull(oauthGrants.revokedAt),
          ne(oauthGrants.id, grant.id),
        ),
      );
    await tx
      .update(oauthAuthRequests)
      .set({ grantId: grant.id })
      .where(eq(oauthAuthRequests.id, req.id));
    return {
      ok: true as const,
      tokens: await issueTokens(tx, grant, grant.scopes, now),
    };
  });
}

/**
 * Refresh-token grant with rotation (OAuth 2.1 §4.3.1: mandatory for public
 * clients). The presented token is marked rotated and a new one issued; a
 * rotated token presented again means two parties hold it, and we can't tell
 * which one is the client — the whole grant is revoked (both must log in
 * again; only the real user can).
 *
 * No grace window for a client that lost the response and retries: rare, its
 * cost is one re-consent, and a window is exactly what a thief would use.
 */
export async function refreshAccessToken(
  p: {
    refreshToken: string;
    clientId: string;
    scope: string | undefined;
    resource: string | undefined;
  },
  now: Date = new Date(),
): Promise<{ ok: true; tokens: TokenResponse } | ({ ok: false } & TokenError)> {
  if (!OAUTH_REFRESH_TOKEN_RE.test(p.refreshToken)) {
    return err('invalid_grant', 'unknown refresh token');
  }
  return db.transaction(async (tx) => {
    const match = and(
      eq(oauthTokens.tokenHash, hashSecret(p.refreshToken)),
      eq(oauthTokens.kind, 'refresh'),
    );
    // Two concurrent refreshes with one token serialize here: the second
    // sees `rotated_at` and is treated as replay
    await lockRow(tx, oauthTokens, match);
    const [row] = await tx
      .select({
        token: oauthTokens,
        grant: oauthGrants,
        clientId: oauthClients.clientId,
      })
      .from(oauthTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
      .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientPk))
      .where(match);
    if (!row) return err('invalid_grant', 'unknown refresh token');
    const { token, grant } = row;
    if (row.clientId !== p.clientId) {
      return err('invalid_grant', 'refresh token was issued to another client');
    }
    if (token.rotatedAt) {
      await revokeGrant(tx, grant.id, 'refresh_reuse', now);
      return err('invalid_grant', 'refresh token already used');
    }
    if (grant.revokedAt || token.revokedAt) {
      return err('invalid_grant', 'refresh token revoked');
    }
    if (token.expiresAt.getTime() <= now.getTime()) {
      return err('invalid_grant', 'refresh token expired');
    }
    if (p.resource !== undefined && !sameResource(p.resource, grant.resource)) {
      return err('invalid_target', 'resource does not match');
    }
    let accessScopes = grant.scopes;
    if (p.scope !== undefined && p.scope.trim() !== '') {
      const parsed = parseScopeParam(p.scope);
      const allowed = new Set<string>([...grant.scopes, 'offline_access']);
      if (!parsed.ok || !parsed.scopes.every((s) => allowed.has(s))) {
        return err('invalid_scope', 'scope exceeds what was granted');
      }
      // RFC 6749 §6: a narrower scope applies to the new access token only
      accessScopes = normalizeApiKeyScopes(
        parsed.scopes.filter((s): s is ApiKeyScope => s !== 'offline_access'),
      );
    }
    await tx
      .update(oauthTokens)
      .set({ rotatedAt: now })
      .where(eq(oauthTokens.id, token.id));
    // Housekeeping: dead rows of this family. Rotated refresh tokens are kept
    // until they expire — they are what replay detection looks up
    await tx
      .delete(oauthTokens)
      .where(
        and(eq(oauthTokens.grantId, grant.id), lt(oauthTokens.expiresAt, now)),
      );
    return {
      ok: true as const,
      tokens: await issueTokens(tx, grant, accessScopes, now),
    };
  });
}

/**
 * RFC 7009 revocation. Always "200 OK" for a token we don't know (§2.2), and
 * also — silently — for one issued to another client: the RFC lets the
 * server refuse there, but answering identically leaks nothing and harms no
 * one. A refresh token takes its whole grant down (§2.1: SHOULD invalidate
 * the access tokens of the same grant); an access token only itself.
 */
export async function revokeToken(
  p: { token: string; clientId: string },
  now: Date = new Date(),
): Promise<void> {
  if (
    !OAUTH_ACCESS_TOKEN_RE.test(p.token) &&
    !OAUTH_REFRESH_TOKEN_RE.test(p.token)
  ) {
    return;
  }
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ token: oauthTokens, clientId: oauthClients.clientId })
      .from(oauthTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
      .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientPk))
      .where(eq(oauthTokens.tokenHash, hashSecret(p.token)));
    if (!row || row.clientId !== p.clientId) return;
    if (row.token.kind === 'refresh') {
      await revokeGrant(tx, row.token.grantId, 'client_revoke', now);
      return;
    }
    await tx
      .update(oauthTokens)
      .set({ revokedAt: now })
      .where(
        and(eq(oauthTokens.id, row.token.id), isNull(oauthTokens.revokedAt)),
      );
  });
}

export type OAuthAccessCheck =
  | {
      ok: true;
      userId: string;
      scopes: ApiKeyScope[];
      ownerDid: string;
      expiresAt: number;
      grantId: string;
    }
  | {
      ok: false;
      error:
        | 'invalid_token'
        | 'token_expired'
        | 'token_revoked'
        | 'invalid_audience';
    };

/**
 * The resource side (`/mcp` via verifyAgentToken): one indexed lookup joined
 * to the grant, so a revoked grant fails the very next request. The audience
 * check compares the grant's resource with this deployment's MCP resource —
 * a token minted by paper's server (a different issuer, database and
 * resource) can't be replayed against live, and vice versa.
 */
export async function verifyOAuthAccessToken(
  presented: string,
  now: Date = new Date(),
): Promise<OAuthAccessCheck> {
  if (!OAUTH_ACCESS_TOKEN_RE.test(presented)) {
    return { ok: false, error: 'invalid_token' };
  }
  const [row] = await db
    .select({
      kind: oauthTokens.kind,
      scopes: oauthTokens.scopes,
      expiresAt: oauthTokens.expiresAt,
      tokenRevokedAt: oauthTokens.revokedAt,
      grantId: oauthGrants.id,
      grantRevokedAt: oauthGrants.revokedAt,
      resource: oauthGrants.resource,
      userId: oauthGrants.userId,
      ownerDid: users.privyDid,
    })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
    .innerJoin(users, eq(users.id, oauthGrants.userId))
    .where(eq(oauthTokens.tokenHash, hashSecret(presented)));
  // A refresh token is not a bearer credential for the resource
  if (row?.kind !== 'access') return { ok: false, error: 'invalid_token' };
  if (row.grantRevokedAt || row.tokenRevokedAt) {
    return { ok: false, error: 'token_revoked' };
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, error: 'token_expired' };
  }
  if (!sameResource(row.resource, mcpResourceUrl())) {
    return { ok: false, error: 'invalid_audience' };
  }
  return {
    ok: true,
    userId: row.userId,
    scopes: row.scopes,
    ownerDid: row.ownerDid,
    expiresAt: row.expiresAt.getTime(),
    grantId: row.grantId,
  };
}

/**
 * `last_used_at` for the connected-apps list, at most once a minute per
 * grant per process — the same trade-off as API Keys' (a write per `/mcp`
 * call would turn every read into a write). Never throws.
 */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;
const lastUsedWrites = new Map<string, number>();

export async function touchGrantLastUsed(
  grantId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const last = lastUsedWrites.get(grantId);
  if (last !== undefined && now - last < LAST_USED_WRITE_INTERVAL_MS) {
    return false;
  }
  lastUsedWrites.set(grantId, now);
  if (lastUsedWrites.size > 10_000) {
    for (const [k, t] of lastUsedWrites) {
      if (now - t >= LAST_USED_WRITE_INTERVAL_MS) lastUsedWrites.delete(k);
    }
  }
  try {
    await db
      .update(oauthGrants)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(oauthGrants.id, grantId));
  } catch (e) {
    lastUsedWrites.delete(grantId);
    console.error(
      `[oauth] last_used_at 写入失败 grant=${grantId}：${e instanceof Error ? e.message : e}`,
    );
  }
  return true;
}

/**
 * The user's connected apps: un-revoked grants that can still do something
 * — a live access token or an un-rotated live refresh token. A grant whose
 * tokens all ran out (refresh unused for 30 days) is dead weight, so
 * it drops off the list rather than asking the user to "revoke" nothing.
 */
export async function listGrants(
  userId: string,
  now: Date = new Date(),
): Promise<OAuthGrantView[]> {
  const live = db
    .select({ one: sql`1` })
    .from(oauthTokens)
    .where(
      and(
        eq(oauthTokens.grantId, oauthGrants.id),
        gt(oauthTokens.expiresAt, now),
        isNull(oauthTokens.revokedAt),
        isNull(oauthTokens.rotatedAt),
      ),
    );
  const rows = await db
    .select({ grant: oauthGrants, client: oauthClients })
    .from(oauthGrants)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientPk))
    .where(
      and(
        eq(oauthGrants.userId, userId),
        isNull(oauthGrants.revokedAt),
        sql`exists (${live})`,
      ),
    )
    .orderBy(desc(oauthGrants.createdAt), desc(oauthGrants.id));
  return rows.map(toGrantView);
}

/**
 * One grant of the user's as the list shows it, whatever its state — for
 * `/mcp`'s `get_me` (#2200), which describes the connection making the call.
 * undefined = not this user's
 */
export async function getGrantView(
  userId: string,
  grantId: string,
): Promise<OAuthGrantView | undefined> {
  const [row] = await db
    .select({ grant: oauthGrants, client: oauthClients })
    .from(oauthGrants)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientPk))
    .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)));
  return row ? toGrantView(row) : undefined;
}

function toGrantView({
  grant,
  client,
}: {
  grant: typeof oauthGrants.$inferSelect;
  client: typeof oauthClients.$inferSelect;
}): OAuthGrantView {
  return {
    id: grant.id,
    client: clientDisplay(client),
    redirectHost: redirectHost(grant.redirectUri),
    scopes: grant.scopes,
    createdAt: grant.createdAt.getTime(),
    lastUsedAt: grant.lastUsedAt?.getTime() ?? null,
  };
}

/**
 * The user disconnects an app: every token of the grant stops working on the
 * next request. false = not this user's un-revoked grant (unknown, someone
 * else's, already revoked — answered alike, so ids can't be probed)
 */
export async function revokeGrantForUser(
  userId: string,
  grantId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(oauthGrants)
    .set({ revokedAt: now, revokedReason: 'user' })
    .where(
      and(
        eq(oauthGrants.id, grantId),
        eq(oauthGrants.userId, userId),
        isNull(oauthGrants.revokedAt),
      ),
    )
    .returning({ id: oauthGrants.id });
  return rows.length > 0;
}
