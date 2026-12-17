import type { ApiKeyScope } from '@hoko/schemas';
import { index, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * The remote MCP's OAuth 2.1 authorization server (#2201, epic #2187):
 * clients, pending authorization requests / codes, grants and tokens. The
 * protocol lives in apps/api/src/lib/oauth/; this file is only the storage.
 *
 * Like `api_keys`, **no secret is stored in the clear**: authorization codes,
 * access and refresh tokens are 32 random bytes each, and only their sha256
 * reaches the database (a fast hash is enough for 256 bits of entropy).
 *
 * Open-source object (not under schema/cloud/).
 */

/**
 * Registered clients. Two sources, one table, so grants and requests can
 * reference a client by one FK whatever its kind:
 * - `cimd`: `client_id` is an https URL and its metadata document (Client ID
 *   Metadata Document) was fetched from there — this row is the cached copy,
 *   refreshed once `metadata_expires_at` passes;
 * - `dcr`: registered through RFC 7591 Dynamic Client Registration; the
 *   metadata is whatever the registrant claimed, so the consent page labels
 *   it unverified.
 */
export const oauthClients = hoko.table(
  'oauth_clients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The OAuth `client_id`: the CIMD URL, or the generated DCR id */
    clientId: text('client_id').notNull(),
    kind: text('kind').$type<'cimd' | 'dcr'>().notNull(),
    /** Display only, truncated; never trusted to identify the client */
    clientName: text('client_name').notNull(),
    clientUri: text('client_uri'),
    /**
     * Exact strings the authorize request's `redirect_uri` is compared
     * against (loopback ones ignoring the port, RFC 8252 §7.3)
     */
    redirectUris: text('redirect_uris').array().notNull(),
    /**
     * Where a DCR registration came from (client IP and User-Agent, both
     * truncated) — the trail to follow if the table gets flooded. null for
     * CIMD, whose origin is the URL itself
     */
    registeredIp: text('registered_ip'),
    registeredUserAgent: text('registered_user_agent'),
    /** CIMD: when the document was last fetched / when to fetch it again */
    metadataFetchedAt: timestamp('metadata_fetched_at', { withTimezone: true }),
    metadataExpiresAt: timestamp('metadata_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex('oauth_clients_client_id_uq').on(t.clientId)],
);

/**
 * One authorization request, from `/oauth/authorize` to the code exchange.
 * The row is created before anyone has logged in (the client sends the
 * browser here first), so `user_id` is only set on approval.
 *
 * `status`: `pending` (waiting on the consent page, 10 min) → `approved`
 * (a code was issued: `code_hash`, valid 60 s) → `exchanged` (the code was
 * presented to /token; single use) — or `denied`.
 *
 * Every parameter the code is bound to (client, redirect_uri, PKCE
 * challenge, resource, scopes) is stored here at authorize time and never
 * taken from the consent page, which only says yes / no and which scopes.
 */
export const oauthAuthRequests = hoko.table(
  'oauth_auth_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clientPk: uuid('client_pk')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    /** The client's `state`, echoed back verbatim; null = not sent */
    state: text('state'),
    /** PKCE S256 challenge (the only method we accept) */
    codeChallenge: text('code_challenge').notNull(),
    /** RFC 8707 resource the token will be bound to */
    resource: text('resource').notNull(),
    /** As requested (`read`, `read:notes`, `offline_access`) */
    requestedScopes: text('requested_scopes').array().notNull(),
    status: text('status')
      .$type<'pending' | 'approved' | 'denied' | 'exchanged'>()
      .notNull(),
    /** Set on approval; cascade: nothing outlives its user */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** What the user approved (`read` always, `read:notes` if ticked) */
    grantedScopes: text('granted_scopes').array().$type<ApiKeyScope[]>(),
    /** sha256 of the authorization code, set on approval */
    codeHash: text('code_hash'),
    codeExpiresAt: timestamp('code_expires_at', { withTimezone: true }),
    /**
     * The grant the code was exchanged for: a second presentation of the
     * same code revokes it (RFC 6749 §4.1.2)
     */
    grantId: uuid('grant_id').references(() => oauthGrants.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** End of the pending window (created + 10 min) */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('oauth_auth_requests_code_hash_uq').on(t.codeHash),
    // Opportunistic purge of old rows (createAuthorizationRequest in
    // apps/api/src/lib/oauth/authorization.ts)
    index('oauth_auth_requests_expires_idx').on(t.expiresAt),
  ],
);

/**
 * A grant: one user's consent to one client, created when a code is
 * exchanged. It is the **token family** — every access and refresh token
 * minted from that code and its refreshes hangs off it, so revoking the
 * grant (the user in settings, or refresh-token replay detection) kills
 * them all at once.
 */
export const oauthGrants = hoko.table(
  'oauth_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientPk: uuid('client_pk')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    /** Same vocabulary and normalization as API Keys: always has `read` */
    scopes: text('scopes').array().$type<ApiKeyScope[]>().notNull(),
    /** RFC 8707 audience every token of the grant is bound to */
    resource: text('resource').notNull(),
    /** The redirect_uri the consent was given for (display) */
    redirectUri: text('redirect_uri').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Throttled to once a minute per grant per process, like API Keys */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    // superseded: the same user connected the same client to the same
    // redirect URI again (a re-consent, e.g. to add read:notes) — the newer
    // grant replaces it (#2212 review)
    revokedReason: text('revoked_reason').$type<
      'user' | 'refresh_reuse' | 'code_reuse' | 'client_revoke' | 'superseded'
    >(),
  },
  (t) => [index('oauth_grants_user_idx').on(t.userId)],
);

/**
 * Access and refresh tokens (opaque; looked up by hash). Validity is the
 * conjunction of the token's own `expires_at` / `revoked_at` and its grant's
 * `revoked_at`.
 *
 * A refresh token is single use: `rotated_at` is written when it is
 * exchanged, and presenting it again is replay — the grant is revoked.
 */
export const oauthTokens = hoko.table(
  'oauth_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    grantId: uuid('grant_id')
      .notNull()
      .references(() => oauthGrants.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'access' | 'refresh'>().notNull(),
    /** sha256(plaintext) as lowercase hex */
    tokenHash: text('token_hash').notNull(),
    /**
     * Access tokens: the scopes this token carries (a refresh may ask for
     * fewer than the grant has). Refresh tokens: the grant's
     */
    scopes: text('scopes').array().$type<ApiKeyScope[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Refresh tokens: when it was exchanged for its successor */
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('oauth_tokens_token_hash_uq').on(t.tokenHash),
    index('oauth_tokens_grant_idx').on(t.grantId),
  ],
);
