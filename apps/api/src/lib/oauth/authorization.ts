import { schema } from '@hoko/db';
import {
  type ApiKeyScope,
  normalizeApiKeyScopes,
  OAUTH_CODE_PREFIX,
  OAUTH_CODE_TTL_S,
  OAUTH_REQUEST_TTL_S,
  type OAuthAuthRequestView,
  type OAuthScope,
  oauthScope,
} from '@hoko/schemas';
import { eq, lt } from 'drizzle-orm';
import { db } from '../db';
import { mcpResourceUrl, oauthIssuer } from '../public-urls';
import { clientDisplay, resolveClient } from './clients';
import {
  isLoopbackRedirect,
  redirectHost,
  redirectUriRegistered,
} from './redirect-uri';
import { hashSecret, mintSecret, S256_CHALLENGE_RE } from './secrets';

const { oauthAuthRequests, oauthClients } = schema;

/**
 * The authorization endpoint and the consent decision (#2201).
 *
 * `/oauth/authorize` validates **everything** before anything else happens,
 * and on any failure answers with an error page — it never redirects back
 * with an error. RFC 6749 §4.1.2.1 would redirect for errors found after the
 * client and redirect_uri check out; the issue chose the stricter rule (no
 * request we didn't fully accept ever bounces the browser anywhere), and MCP
 * clients only ever send well-formed requests, so the cost is a human-
 * readable error instead of a machine-readable one in a case that is a
 * client bug anyway.
 *
 * A valid request becomes a pending row and the browser goes to the web's
 * consent page with only the row id: the parameters the code will be bound
 * to never round-trip through the page, so they can't be edited there.
 */

export type AuthorizeParams = {
  response_type?: string | undefined;
  client_id?: string | undefined;
  redirect_uri?: string | undefined;
  scope?: string | undefined;
  state?: string | undefined;
  code_challenge?: string | undefined;
  code_challenge_method?: string | undefined;
  resource?: string | undefined;
};

export type AuthorizeError = {
  /** RFC 6749 §4.1.2.1 code, shown on the error page */
  error:
    | 'invalid_request'
    | 'invalid_client'
    | 'unsupported_response_type'
    | 'invalid_scope'
    | 'invalid_target';
  description: string;
};

/** `state` is opaque to us but stored; bound it */
const STATE_MAX_CHARS = 2048;

/**
 * Same resource? RFC 8707 resources are compared as URLs: the MCP spec asks
 * servers to accept an upper-case scheme / host, which `URL` lowercases;
 * path, query and trailing slash still have to match exactly
 */
export function sameResource(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** RFC 6749 §3.3: scope-token *( SP scope-token ), token chars %x21 / %x23-5B / %x5D-7E */
const SCOPE_PARAM_RE =
  /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/;

/**
 * `scope` → the scopes we serve, in enum order, always including `read`.
 *
 * Scopes we don't serve (`openid`, `email`, `profile`, a vendor's own …) are
 * **dropped, not refused**: RFC 6749 §3.3 lets the server issue a different
 * scope than requested, and the token response's `scope` tells the client
 * what it got. Refusing would break a connection over a scope that grants
 * nothing here anyway — ChatGPT, for one, asks for OIDC scopes by default.
 * Only a parameter that isn't a scope list at all (§3.3 syntax: one space
 * between tokens, no `"` / `\\` / controls) is an error.
 *
 * `read` is always in: it is what every grant carries (as with API Keys),
 * and it is the answer when nothing recognizable was asked for.
 */
export function parseScopeParam(
  raw: string | undefined,
): { ok: true; scopes: OAuthScope[] } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true, scopes: ['read'] };
  if (raw.length > 1000 || !SCOPE_PARAM_RE.test(raw)) return { ok: false };
  const want = new Set<string>(['read', ...raw.split(' ')]);
  return { ok: true, scopes: oauthScope.options.filter((s) => want.has(s)) };
}

export async function createAuthorizationRequest(
  p: AuthorizeParams,
  now: Date = new Date(),
): Promise<{ ok: true; requestId: string } | ({ ok: false } & AuthorizeError)> {
  const fail = (error: AuthorizeError['error'], description: string) =>
    ({ ok: false, error, description }) as const;
  // Client and redirect first: until both check out we don't even know the
  // request is from who it claims
  if (!p.client_id) return fail('invalid_request', 'client_id is missing');
  const client = await resolveClient(p.client_id, now);
  if (!client.ok) return fail('invalid_client', client.reason);
  if (!p.redirect_uri)
    return fail('invalid_request', 'redirect_uri is missing');
  if (!redirectUriRegistered(client.client.redirectUris, p.redirect_uri)) {
    return fail(
      'invalid_request',
      'redirect_uri is not registered for this client',
    );
  }
  if (p.response_type !== 'code') {
    return fail('unsupported_response_type', 'response_type must be "code"');
  }
  // PKCE is mandatory and S256 only: a missing method would mean `plain`
  if (p.code_challenge_method !== 'S256') {
    return fail('invalid_request', 'code_challenge_method must be "S256"');
  }
  if (!p.code_challenge || !S256_CHALLENGE_RE.test(p.code_challenge)) {
    return fail('invalid_request', 'code_challenge is missing or malformed');
  }
  // Absent resource → this server's one MCP resource. The MCP spec makes
  // clients send it (RFC 8707), but older clients don't, and with exactly
  // one protected resource here there is nothing to choose between: the
  // grant is bound to mcpResourceUrl() either way (below), so the token's
  // audience is the same as if they had asked for it. A resource that IS
  // sent and names anything else is still refused (#2212 review)
  if (p.resource && !sameResource(p.resource, mcpResourceUrl())) {
    return fail('invalid_target', `resource must be ${mcpResourceUrl()}`);
  }
  const scopes = parseScopeParam(p.scope);
  if (!scopes.ok) {
    return fail(
      'invalid_scope',
      'scope must be a space-separated list of scope tokens (RFC 6749 §3.3)',
    );
  }
  if (p.state !== undefined && p.state.length > STATE_MAX_CHARS) {
    return fail('invalid_request', 'state is too long');
  }
  // Housekeeping: requests are only interesting for a few minutes (the code
  // replay check needs them until the code itself is long dead); one indexed
  // delete per authorize keeps the table bounded without a scheduler
  await db
    .delete(oauthAuthRequests)
    .where(
      lt(oauthAuthRequests.expiresAt, new Date(now.getTime() - 86_400_000)),
    );
  const [row] = await db
    .insert(oauthAuthRequests)
    .values({
      clientPk: client.client.id,
      redirectUri: p.redirect_uri,
      state: p.state ?? null,
      codeChallenge: p.code_challenge,
      resource: mcpResourceUrl(),
      requestedScopes: scopes.scopes,
      status: 'pending',
      createdAt: now,
      expiresAt: new Date(now.getTime() + OAUTH_REQUEST_TTL_S * 1000),
    })
    .returning({ id: oauthAuthRequests.id });
  if (!row) throw new Error('oauth_auth_requests insert returned no row');
  return { ok: true, requestId: row.id };
}

export type ConsentError =
  | 'not_found'
  | 'request_expired'
  | 'request_not_pending';

/** The pending request plus its client, or why it can't be acted on */
async function pendingRequest(
  tx: Pick<typeof db, 'select'>,
  id: string,
  now: Date,
  lock: boolean,
) {
  if (lock) {
    // Lock the request row alone (a separate statement: drizzle renders
    // `FOR UPDATE OF` schema-qualified, which postgres rejects, and a plain
    // FOR UPDATE on the join would also lock the client row every request of
    // that client shares)
    await tx
      .select({ id: oauthAuthRequests.id })
      .from(oauthAuthRequests)
      .where(eq(oauthAuthRequests.id, id))
      .for('update');
  }
  const [row] = await tx
    .select({ req: oauthAuthRequests, client: oauthClients })
    .from(oauthAuthRequests)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthAuthRequests.clientPk))
    .where(eq(oauthAuthRequests.id, id));
  if (!row) return { ok: false as const, error: 'not_found' as const };
  if (row.req.status !== 'pending') {
    return { ok: false as const, error: 'request_not_pending' as const };
  }
  if (row.req.expiresAt.getTime() <= now.getTime()) {
    return { ok: false as const, error: 'request_expired' as const };
  }
  return { ok: true as const, ...row };
}

export async function getAuthorizationRequestView(
  id: string,
  now: Date = new Date(),
): Promise<
  { ok: true; view: OAuthAuthRequestView } | { ok: false; error: ConsentError }
> {
  const r = await pendingRequest(db, id, now, false);
  if (!r.ok) return r;
  const display = clientDisplay(r.client);
  return {
    ok: true,
    view: {
      id: r.req.id,
      client: { ...display, clientUri: r.client.clientUri },
      redirectUri: r.req.redirectUri,
      redirectHost: redirectHost(r.req.redirectUri),
      redirectIsLoopback: isLoopbackRedirect(r.req.redirectUri),
      loopbackOnly: r.client.redirectUris.every(isLoopbackRedirect),
      requestedScopes: oauthScope.options.filter((s) =>
        r.req.requestedScopes.includes(s),
      ),
      resource: r.req.resource,
      expiresAt: r.req.expiresAt.getTime(),
    },
  };
}

/**
 * Append the response parameters to the client's redirect URI (keeping any
 * query it registered). `iss` goes on every response, errors included
 * (RFC 9207 §2; ChatGPT's stable callback requires it)
 */
function redirectWith(
  redirectUri: string,
  params: Record<string, string | null>,
) {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== null) url.searchParams.append(k, v);
  }
  url.searchParams.append('iss', oauthIssuer());
  return url.toString();
}

/**
 * The user said yes. `chosen` is what the page sent: `read` is always
 * granted, `read:notes` only if ticked (even if the client didn't ask — the
 * page may offer it, saving a step-up later). `offline_access` in it is
 * ignored: every grant gets refresh tokens (see issueTokens in tokens.ts).
 *
 * The code is bound to everything stored at authorize time plus the user;
 * it is valid for 60 s and single use (see tokens.ts).
 */
export async function approveAuthorizationRequest(
  id: string,
  userId: string,
  chosen: readonly OAuthScope[],
  now: Date = new Date(),
): Promise<
  { ok: true; redirectTo: string } | { ok: false; error: ConsentError }
> {
  const code = mintSecret(OAUTH_CODE_PREFIX);
  return db.transaction(async (tx) => {
    const r = await pendingRequest(tx, id, now, true);
    if (!r.ok) return r;
    const granted: ApiKeyScope[] = normalizeApiKeyScopes(
      chosen.filter((s): s is ApiKeyScope => s !== 'offline_access'),
    );
    await tx
      .update(oauthAuthRequests)
      .set({
        status: 'approved',
        userId,
        grantedScopes: granted,
        codeHash: hashSecret(code),
        codeExpiresAt: new Date(now.getTime() + OAUTH_CODE_TTL_S * 1000),
      })
      .where(eq(oauthAuthRequests.id, id));
    return {
      ok: true as const,
      redirectTo: redirectWith(r.req.redirectUri, { code, state: r.req.state }),
    };
  });
}

/** The user said no: `access_denied` back to the client (RFC 6749 §4.1.2.1) */
export async function denyAuthorizationRequest(
  id: string,
  now: Date = new Date(),
): Promise<
  { ok: true; redirectTo: string } | { ok: false; error: ConsentError }
> {
  return db.transaction(async (tx) => {
    const r = await pendingRequest(tx, id, now, true);
    if (!r.ok) return r;
    await tx
      .update(oauthAuthRequests)
      .set({ status: 'denied' })
      .where(eq(oauthAuthRequests.id, id));
    return {
      ok: true as const,
      redirectTo: redirectWith(r.req.redirectUri, {
        error: 'access_denied',
        state: r.req.state,
      }),
    };
  });
}
