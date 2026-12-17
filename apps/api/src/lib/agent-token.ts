import type { ApiKeyScope } from '@hoko/schemas';
import { API_KEY_PREFIX, OAUTH_ACCESS_TOKEN_PREFIX } from '@hoko/schemas';
import { authenticateApiKey } from './api-keys';
import { touchGrantLastUsed, verifyOAuthAccessToken } from './oauth/tokens';

/**
 * Who a bearer token presented to the remote MCP endpoint (#2187) acts for.
 *
 * Two kinds of token reach `/mcp`, both read-only by construction:
 * - `api_key`: a Hoko API Key (`hk_…`, #2182) — for clients configured with a
 *   static header (Claude Code, Codex, Cursor, claude.ai's static headers);
 * - `oauth`: an access token minted by our authorization server (#2201) — for
 *   clients that only speak OAuth (ChatGPT) or prefer it (claude.ai).
 *
 * Like `requireApiKey`, a principal carries the platform user id and never a
 * Privy DID usable for login; `ownerDid` is for error reports only.
 */
export type AgentPrincipal = {
  kind: 'api_key' | 'oauth';
  /** hoko.users.id */
  userId: string;
  scopes: readonly ApiKeyScope[];
  /** For error reports only (see ApiKeyPrincipal.ownerDid) */
  ownerDid: string;
  /** Epoch ms; absent = doesn't expire (an API Key created with "never") */
  expiresAt?: number;
  /** The api_keys row (kind api_key) */
  apiKeyId?: string;
  /** The oauth grant the token belongs to (kind oauth) */
  grantId?: string;
};

export type AgentTokenError =
  | 'invalid_token'
  | 'token_expired'
  | 'token_revoked'
  | 'invalid_audience';

export type VerifyAgentTokenResult =
  | { ok: true; principal: AgentPrincipal }
  | { ok: false; error: AgentTokenError };

/**
 * Resolve a bearer token for `/mcp`. Dispatch is by prefix, so a token is
 * only ever looked up in the store that could have issued it.
 *
 * OAuth access tokens (`hkoa_`, #2201) are audience-bound: the grant's
 * `resource` must equal `mcpResourceUrl()` (RFC 8707; the MCP spec's "MUST
 * only accept tokens valid for its own resources"). The OAuth branch also
 * records the grant's `last_used_at` (throttled, see touchGrantLastUsed) so
 * the connected-apps list can show it — callers needn't.
 *
 * Why `/agent/v1` does **not** accept OAuth tokens (its `requireApiKey`
 * only parses `hk_`): the token's audience is the MCP resource, and `/agent/
 * v1` is a different resource — accepting it there is exactly the
 * cross-resource reuse audience binding exists to stop. A client that wants
 * the REST API uses an API Key, whose holder chose to create it.
 */
export async function verifyAgentToken(
  token: string | undefined,
): Promise<VerifyAgentTokenResult> {
  if (!token) return { ok: false, error: 'invalid_token' };
  if (token.startsWith(API_KEY_PREFIX)) {
    const r = await authenticateApiKey(token);
    if (!r.ok) {
      return {
        ok: false,
        error:
          r.error === 'api_key_expired'
            ? 'token_expired'
            : r.error === 'api_key_revoked'
              ? 'token_revoked'
              : 'invalid_token',
      };
    }
    return {
      ok: true,
      principal: {
        kind: 'api_key',
        userId: r.userId,
        scopes: r.scopes,
        ownerDid: r.ownerDid,
        apiKeyId: r.apiKeyId,
      },
    };
  }
  if (token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
    const r = await verifyOAuthAccessToken(token);
    if (!r.ok) return r;
    await touchGrantLastUsed(r.grantId);
    return {
      ok: true,
      principal: {
        kind: 'oauth',
        userId: r.userId,
        scopes: r.scopes,
        ownerDid: r.ownerDid,
        expiresAt: r.expiresAt,
        grantId: r.grantId,
      },
    };
  }
  return { ok: false, error: 'invalid_token' };
}
