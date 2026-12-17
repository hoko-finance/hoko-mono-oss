import { env } from './env';

/**
 * Public URLs of the remote MCP server and its OAuth authorization server
 * (#2187). One place, because clients compare them **byte for byte**: the
 * Protected Resource Metadata's `resource` must equal the URL the user typed
 * into their client, the token's audience must equal that resource (RFC
 * 8707), and the authorization server metadata's `issuer` must equal the
 * origin the client discovered it from (RFC 8414 §3.3). A trailing slash or
 * an http/https mix-up anywhere is a failed connection with no useful error
 * on the client side.
 *
 * Two layouts, chosen by `PUBLIC_MCP_ORIGIN` (lib/env.ts):
 * - **dedicated host** (production: `https://mcp.hoko.finance`): MCP at
 *   `<mcp>/mcp`, issuer `<mcp>`, protocol endpoints `<mcp>/oauth/…`,
 *   discovery `<mcp>/.well-known/…`. nginx forwards those paths to the api
 *   unchanged, and the api mounts them at its own root.
 *   The resource has a path (`/mcp`) on purpose: a bare origin is
 *   ambiguous — URL parsers turn `https://mcp.hoko.finance` into
 *   `https://mcp.hoko.finance/`, and a client comparing the PRM `resource`
 *   with what the user typed would see two different strings.
 * - **same host** (unset; self-hosted / paper): everything on
 *   `PUBLIC_WEB_ORIGIN` under `/api/…` (nginx strips `/api`), discovery at
 *   that host's root.
 *
 * The consent page is on `PUBLIC_WEB_ORIGIN` in both: it needs the user's
 * Privy session, which lives on the web app's origin.
 */

export type PublicUrlConfig = {
  /** `PUBLIC_WEB_ORIGIN` — the web app (consent page) */
  web: string;
  /** `PUBLIC_MCP_ORIGIN` — '' = same-host layout */
  mcp: string;
};

/** The URL set for a configuration (pure, so both layouts are testable) */
export function buildPublicUrls({ web, mcp }: PublicUrlConfig) {
  // Where the protocol lives, and the path prefix nginx strips on the way in
  const host = mcp || web;
  const prefix = mcp ? '' : '/api';
  const resource = `${host}${prefix}/mcp`;
  return {
    /** The OAuth issuer: a bare origin, so issuer discovery has no path */
    issuer: host,
    /** The MCP endpoint URL, which is also the OAuth `resource` / audience */
    mcpResource: resource,
    /**
     * Protected Resource Metadata for the MCP endpoint (RFC 9728 §3.1: the
     * well-known suffix goes between the host and the resource's path)
     */
    protectedResourceMetadata: `${host}/.well-known/oauth-protected-resource${prefix}/mcp`,
    oauthEndpoint: (name: OAuthEndpointName) =>
      `${host}${prefix}/oauth/${name}`,
    consent: (requestId: string) =>
      `${web}/oauth/consent?req=${encodeURIComponent(requestId)}`,
  };
}

export type OAuthEndpointName = 'authorize' | 'token' | 'register' | 'revoke';

/**
 * Unset = the dev web (Vite on 5173 proxies /api on the same origin). env.ts
 * refuses to start with PUBLIC_MCP_ORIGIN set and this unset, so the
 * fallback only ever serves local development and the same-host layout
 */
const DEV_WEB_ORIGIN = 'http://localhost:5173';

function urls() {
  return buildPublicUrls({
    web: publicOrigin(),
    mcp: env.PUBLIC_MCP_ORIGIN,
  });
}

/** The web app's origin (`https://app.hoko.finance`) */
export function publicOrigin(): string {
  return env.PUBLIC_WEB_ORIGIN || DEV_WEB_ORIGIN;
}

export function oauthIssuer(): string {
  return urls().issuer;
}

export function mcpResourceUrl(): string {
  return urls().mcpResource;
}

export function protectedResourceMetadataUrl(): string {
  return urls().protectedResourceMetadata;
}

/** authorize, token, register, revoke */
export function oauthEndpointUrl(name: OAuthEndpointName): string {
  return urls().oauthEndpoint(name);
}

/** The web consent page an authorization request is sent to */
export function oauthConsentUrl(requestId: string): string {
  return urls().consent(requestId);
}
