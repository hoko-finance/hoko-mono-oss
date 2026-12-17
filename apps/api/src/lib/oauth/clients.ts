import { schema } from '@hoko/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import {
  fetchClientMetadataDocument,
  truncateName,
  validateClientIdUrl,
} from './cimd';
import { parseRedirectUri, REDIRECT_URI_MAX_CHARS } from './redirect-uri';
import { mintDcrClientId } from './secrets';

const { oauthClients } = schema;

export type OAuthClientRow = typeof oauthClients.$inferSelect;

/**
 * Find the client an authorize request names (#2201).
 * - https URL → CIMD: served from the cached row while it is fresh,
 *   otherwise fetched again. A failed refetch fails the request rather than
 *   falling back to the stale copy (the draft forbids caching errors, and a
 *   client that changed its redirect URIs must not keep the old ones alive).
 * - anything else → a DCR registration, looked up by id.
 */
export async function resolveClient(
  clientId: string,
  now: Date = new Date(),
): Promise<
  { ok: true; client: OAuthClientRow } | { ok: false; reason: string }
> {
  if (!clientId.startsWith('https://')) {
    const [row] = await db
      .select()
      .from(oauthClients)
      .where(
        and(eq(oauthClients.clientId, clientId), eq(oauthClients.kind, 'dcr')),
      );
    return row
      ? { ok: true, client: row }
      : { ok: false, reason: 'unknown client_id' };
  }
  const v = validateClientIdUrl(clientId);
  if (!v.ok) return v;
  const [cached] = await db
    .select()
    .from(oauthClients)
    .where(eq(oauthClients.clientId, clientId));
  if (
    cached?.kind === 'cimd' &&
    cached.metadataExpiresAt &&
    cached.metadataExpiresAt.getTime() > now.getTime()
  ) {
    return { ok: true, client: cached };
  }
  const fetched = await fetchClientMetadataDocument(v.url);
  if (!fetched.ok) return fetched;
  const m = fetched.metadata;
  const values = {
    clientName: m.clientName,
    clientUri: m.clientUri,
    redirectUris: m.redirectUris,
    metadataFetchedAt: now,
    metadataExpiresAt: new Date(now.getTime() + fetched.ttlSeconds * 1000),
  };
  // Upsert on client_id: the row id must stay stable across refetches, the
  // grants and pending requests point at it
  const [row] = await db
    .insert(oauthClients)
    .values({ clientId, kind: 'cimd', ...values })
    .onConflictDoUpdate({ target: oauthClients.clientId, set: values })
    .returning();
  if (!row) throw new Error('oauth_clients upsert returned no row');
  return { ok: true, client: row };
}

/** RFC 7591 §3.2.2 error codes */
export type DcrError = {
  error: 'invalid_redirect_uri' | 'invalid_client_metadata';
  error_description: string;
};

export type DcrRequest = {
  redirect_uris: string[];
  client_name?: string | undefined;
  client_uri?: string | undefined;
  token_endpoint_auth_method?: string | undefined;
  grant_types?: string[] | undefined;
  response_types?: string[] | undefined;
};

export type DcrResponse = {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  client_uri?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: ['code'];
  token_endpoint_auth_method: 'none';
};

const SUPPORTED_GRANTS = ['authorization_code', 'refresh_token'];

/**
 * Dynamic Client Registration (RFC 7591), public clients only: no secret is
 * issued or stored, so `token_endpoint_auth_method` other than `none` is
 * refused rather than silently downgraded (a client expecting a secret would
 * fail later at /token with a far less useful error).
 *
 * Everything a registrant says is unverified — the consent page labels DCR
 * clients as such and shows the redirect host. Unsupported grant types are
 * dropped from the answer (RFC 7591 §3.2.1 lets the server replace values;
 * ChatGPT-style registrations list extra grants we don't serve).
 */
export async function registerDcrClient(
  req: DcrRequest,
  source: { ip: string; userAgent: string | undefined },
  now: Date = new Date(),
): Promise<{ ok: true; client: DcrResponse } | ({ ok: false } & DcrError)> {
  for (const uri of req.redirect_uris) {
    const p = parseRedirectUri(uri);
    if (!p.ok) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        error_description: `${p.reason}: ${uri.slice(0, 200)}`,
      };
    }
  }
  if (
    req.token_endpoint_auth_method !== undefined &&
    req.token_endpoint_auth_method !== 'none'
  ) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      error_description:
        'only public clients are registered: token_endpoint_auth_method must be "none"',
    };
  }
  const grantTypes = req.grant_types
    ? req.grant_types.filter((g) => SUPPORTED_GRANTS.includes(g))
    : SUPPORTED_GRANTS;
  if (!grantTypes.includes('authorization_code')) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      error_description: 'grant_types must include authorization_code',
    };
  }
  if (req.response_types && !req.response_types.includes('code')) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      error_description: 'response_types must include code',
    };
  }
  const redirectUris = [...new Set(req.redirect_uris)];
  const name = truncateName(req.client_name ?? '');
  const clientName =
    name || new URL(redirectUris[0] ?? 'https://unknown').host || 'unknown';
  const clientUri =
    req.client_uri?.startsWith('https://') &&
    req.client_uri.length <= REDIRECT_URI_MAX_CHARS
      ? req.client_uri
      : null;
  const clientId = mintDcrClientId();
  await db.insert(oauthClients).values({
    clientId,
    kind: 'dcr',
    clientName,
    clientUri,
    redirectUris,
    registeredIp: source.ip.slice(0, 64),
    registeredUserAgent: source.userAgent?.slice(0, 200) ?? null,
    createdAt: now,
  });
  return {
    ok: true,
    client: {
      client_id: clientId,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: clientName,
      ...(clientUri ? { client_uri: clientUri } : {}),
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  };
}

/** What the consent page / grants list shows about a client */
export function clientDisplay(row: OAuthClientRow) {
  return {
    kind: row.kind,
    verified: row.kind === 'cimd',
    name: row.clientName,
    clientIdHost: row.kind === 'cimd' ? new URL(row.clientId).host : null,
  };
}
