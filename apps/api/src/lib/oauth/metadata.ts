import { OAUTH_SCOPES_SUPPORTED } from '@hoko/schemas';
import { oauthEndpointUrl, oauthIssuer } from '../public-urls';

/**
 * Authorization server metadata (RFC 8414), served at both
 * `/.well-known/oauth-authorization-server` and
 * `/.well-known/openid-configuration` — the MCP spec has clients try both,
 * and some only the OIDC one. It is the same document: we are not an OpenID
 * Provider (no ID tokens, no jwks_uri), so the OIDC path carries the OAuth
 * fields only; clients use it purely for endpoint discovery.
 *
 * Every field below is load-bearing for some client:
 * - `code_challenge_methods_supported`: without it MCP clients MUST refuse
 *   to proceed;
 * - `client_id_metadata_document_supported` **and** `none` in
 *   `token_endpoint_auth_methods_supported`: Claude only uses CIMD when both
 *   are present (else it falls back to DCR);
 * - `authorization_response_iss_parameter_supported`: ChatGPT's stable
 *   callback URL requires RFC 9207, and the MCP spec asks for it;
 * - `scopes_supported` has `offline_access` so Claude appends it and ChatGPT
 *   asks for it (refresh tokens); no OIDC scopes, which ChatGPT would
 *   otherwise request by default.
 */
export function authorizationServerMetadata() {
  return {
    issuer: oauthIssuer(),
    authorization_endpoint: oauthEndpointUrl('authorize'),
    token_endpoint: oauthEndpointUrl('token'),
    registration_endpoint: oauthEndpointUrl('register'),
    revocation_endpoint: oauthEndpointUrl('revoke'),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [...OAUTH_SCOPES_SUPPORTED],
  };
}
