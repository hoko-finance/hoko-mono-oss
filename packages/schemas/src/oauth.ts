import { z } from 'zod';
import { apiKeyScope } from './api-key';

/**
 * The remote MCP's OAuth 2.1 authorization server (#2201, epic #2187): the
 * shapes shared by api and the web's consent / connected-apps pages. The
 * protocol endpoints themselves (authorize / token / register / revoke /
 * metadata) speak RFC wire formats and are described in api's routes.
 */

/**
 * Token prefixes. Distinct from each other and from `hk_` (API Keys) so a
 * token is only ever looked up in the store that issued it, and telemetry's
 * `scrubTokens` masks every one of them by shape (#2201).
 * - `hkoa_`: access token, presented to `/mcp`
 * - `hkor_`: refresh token, presented to `/oauth/token` only
 * - `hkoc_`: authorization code, lives 60 s inside a redirect URL
 */
export const OAUTH_ACCESS_TOKEN_PREFIX = 'hkoa_';
export const OAUTH_REFRESH_TOKEN_PREFIX = 'hkor_';
export const OAUTH_CODE_PREFIX = 'hkoc_';
/** Every one of the above is the prefix + 32 random bytes as base64url */
export const OAUTH_TOKEN_RANDOM_BYTES = 32;
export const OAUTH_ACCESS_TOKEN_RE = /^hkoa_[A-Za-z0-9_-]{43}$/;
export const OAUTH_REFRESH_TOKEN_RE = /^hkor_[A-Za-z0-9_-]{43}$/;
export const OAUTH_CODE_RE = /^hkoc_[A-Za-z0-9_-]{43}$/;

/**
 * Lifetimes. Access tokens are short (the spec's SHOULD for public clients;
 * Claude refreshes 5 min before expiry), refresh tokens slide: each rotation
 * gets a fresh 30 days, so a client used at least monthly stays connected.
 */
export const OAUTH_ACCESS_TOKEN_TTL_S = 3600;
export const OAUTH_REFRESH_TOKEN_TTL_S = 30 * 86_400;
/** Authorization code: single use, exchanged within this */
export const OAUTH_CODE_TTL_S = 60;
/** A pending authorization request waits this long for the consent page */
export const OAUTH_REQUEST_TTL_S = 600;

/**
 * Scopes published in the authorization server metadata. `read` /
 * `read:notes` are the API Key scopes with the same meaning (`read:notes`
 * implies nothing beyond itself, `read` is always granted). `offline_access`
 * is published so clients that key on it (Claude appends it, ChatGPT asks
 * for it) find it, but refresh tokens are issued with or without it. No
 * `openid` / `email` / `profile`: ChatGPT requests every OIDC scope a server
 * publishes, and we issue no ID tokens (requested anyway, they are dropped).
 */
export const oauthScope = z.enum(['read', 'read:notes', 'offline_access']);
export type OAuthScope = z.infer<typeof oauthScope>;
export const OAUTH_SCOPES_SUPPORTED = oauthScope.options;

/**
 * `GET /oauth/requests/{id}`: what the consent page shows. Everything a
 * phishing client could lie about is labelled by provenance:
 * - `cimd`: the client is identified by the **host of its client_id URL**
 *   (`clientIdHost`) — that host served the metadata, so it is verified;
 *   `clientName` is still self-declared;
 * - `dcr`: anyone can register any name, so `verified` is false and the page
 *   must say so.
 *
 * `redirectHost` is where the user's browser — and the authorization code —
 * goes next; the page MUST show it (MCP authorization spec).
 */
export const oauthAuthRequestView = z.strictObject({
  id: z.uuid(),
  client: z.strictObject({
    kind: z.enum(['cimd', 'dcr']),
    /** true only for CIMD: the metadata came from the client_id URL */
    verified: z.boolean(),
    /** Self-declared, truncated; never the only thing identifying a client */
    name: z.string(),
    /** CIMD: host of the client_id URL. DCR: null */
    clientIdHost: z.string().nullable(),
    /** Self-declared homepage (https only), display only; may be null */
    clientUri: z.string().nullable(),
  }),
  /** The exact redirect_uri of this request */
  redirectUri: z.string(),
  /** Its host (with port when not default) — show it prominently */
  redirectHost: z.string(),
  /** This request redirects to the user's own machine (localhost / 127.0.0.1 / [::1]) */
  redirectIsLoopback: z.boolean(),
  /**
   * Every redirect URI the client registered is loopback: any program on the
   * user's machine could claim to be it — the spec says to warn
   */
  loopbackOnly: z.boolean(),
  /**
   * What the client asked for that we serve, in enum order: always `read`;
   * unknown scopes were dropped; `offline_access` may appear but changes
   * nothing (every connection gets refresh tokens)
   */
  requestedScopes: z.array(oauthScope),
  /** The MCP resource the token will be valid for */
  resource: z.string(),
  /** Epoch ms; after it the request can no longer be approved */
  expiresAt: z.number(),
});
export type OAuthAuthRequestView = z.infer<typeof oauthAuthRequestView>;

/**
 * `POST /oauth/requests/{id}/approve`. `read` is added if missing;
 * `read:notes` may be granted even if the client didn't ask (the user opts
 * in, see the scope docs above). `offline_access` is accepted and ignored:
 * every grant gets a rotating refresh token, so the page has nothing to
 * offer about it — "stays connected until you disconnect it here or it goes
 * unused for 30 days" is true of every connection.
 */
export const oauthApproveRequest = z.strictObject({
  scopes: z.array(oauthScope).max(oauthScope.options.length),
});
export type OAuthApproveRequest = z.infer<typeof oauthApproveRequest>;

/**
 * Approve / deny result: the URL the page sends the browser to
 * (`location.assign`). Approve: `code`, `state`, `iss`; deny:
 * `error=access_denied`, `state`, `iss`.
 */
export const oauthConsentRedirect = z.strictObject({
  redirectTo: z.string(),
});

/**
 * Consent API refusals: `not_found` (unknown id — or not yours, after
 * approval), `request_expired` (past the 10-minute window),
 * `request_not_pending` (already approved / denied)
 */
export const oauthConsentError = z.object({
  error: z.enum(['not_found', 'request_expired', 'request_not_pending']),
});

/** A connected app as the settings page lists it (`GET /oauth/grants`) */
export const oauthGrantView = z.strictObject({
  id: z.uuid(),
  client: z.strictObject({
    kind: z.enum(['cimd', 'dcr']),
    verified: z.boolean(),
    name: z.string(),
    clientIdHost: z.string().nullable(),
  }),
  redirectHost: z.string(),
  scopes: z.array(apiKeyScope),
  createdAt: z.number(),
  /** Last time one of its access tokens was accepted (minute resolution) */
  lastUsedAt: z.number().nullable(),
});
export type OAuthGrantView = z.infer<typeof oauthGrantView>;

export const oauthGrantList = z.object({ grants: z.array(oauthGrantView) });
