import { z } from 'zod';

/**
 * Hoko API Keys (#2182, Discussion #2180): a read-only credential the user
 * creates for AI assistants (Claude / Codex / Gemini …) to read their own
 * trading records through `/agent/v1/*`. Not to be confused with the
 * exchange API Keys bound under `/exchange-accounts` — the UI calls this one
 * "Hoko API Key" for that reason.
 *
 * Only the sha256 of a key is stored; the plaintext appears exactly once, in
 * the response that created it.
 */

/** Every key starts with this; telemetry's `scrubTokens` masks it by it */
export const API_KEY_PREFIX = 'hk_';
/**
 * Leading characters of the plaintext kept as `prefix` (`hk_` + 9): enough
 * for the user to tell keys apart in the list, far too few to be the key
 */
export const API_KEY_DISPLAY_PREFIX_LEN = 12;
/** 32 random bytes as base64url, unpadded */
export const API_KEY_RANDOM_BYTES = 32;
/** `hk_` + 43 base64url characters */
export const API_KEY_LENGTH =
  API_KEY_PREFIX.length + Math.ceil((API_KEY_RANDOM_BYTES * 4) / 3);
/** The exact shape of a key we issue; anything else is rejected unread */
export const API_KEY_RE = /^hk_[A-Za-z0-9_-]{43}$/;

/** Un-revoked keys per user (409 `api_key_limit` past it) */
export const API_KEY_MAX_PER_USER = 10;
/** Name cap, in characters after trimming */
export const API_KEY_NAME_MAX_CHARS = 60;

/**
 * Scopes. Only reads exist; a write scope, should one ever be added, must be
 * a new value so existing keys never gain it.
 * - `read`: positions, closed-position review, orders, fills. Every key has
 *   it (added on create whether or not the client sent it).
 * - `read:notes`: trade notes and playbooks — the user's own private
 *   writing, so opted into separately and off by default.
 *
 * A closed enum: an unknown scope is a 400, never silently dropped — a
 * client asking for `write` must find out it didn't get it.
 */
export const apiKeyScope = z.enum(['read', 'read:notes']);
export type ApiKeyScope = z.infer<typeof apiKeyScope>;

/** Lifetimes offered; `null` = never expires */
export const API_KEY_EXPIRY_DAYS = [30, 90, 365] as const;
export const API_KEY_DEFAULT_EXPIRY_DAYS = 90;
export const apiKeyExpiresInDays = z.union([
  z.literal(30),
  z.literal(90),
  z.literal(365),
  z.null(),
]);

export const apiKeyName = z
  .string()
  .trim()
  .min(1, { message: 'api_key_name_empty' })
  .refine((s) => Array.from(s).length <= API_KEY_NAME_MAX_CHARS, {
    message: 'api_key_name_too_long',
  });

export const apiKeyCreateRequest = z.strictObject({
  name: apiKeyName,
  /** `read` is added if missing; duplicates collapse */
  scopes: z.array(apiKeyScope).max(apiKeyScope.options.length).optional(),
  /** Omitted = `API_KEY_DEFAULT_EXPIRY_DAYS`; `null` = never */
  expiresInDays: apiKeyExpiresInDays.optional(),
});
export type ApiKeyCreateRequest = z.infer<typeof apiKeyCreateRequest>;

/**
 * Scopes as stored: always `read`, no duplicates, in enum order (so two keys
 * with the same rights store the same array)
 */
export function normalizeApiKeyScopes(
  scopes: readonly ApiKeyScope[] | undefined,
): ApiKeyScope[] {
  const want = new Set<ApiKeyScope>(['read', ...(scopes ?? [])]);
  return apiKeyScope.options.filter((s) => want.has(s));
}

/**
 * A key as listed. Never carries the hash or the plaintext. Times are epoch
 * ms; `expiresAt` / `lastUsedAt` null = never expires / never used.
 */
export const apiKeyView = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  /** First `API_KEY_DISPLAY_PREFIX_LEN` characters of the plaintext */
  prefix: z.string(),
  scopes: z.array(apiKeyScope),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  expiresAt: z.number().nullable(),
});
export type ApiKeyView = z.infer<typeof apiKeyView>;

export const apiKeyList = z.object({ keys: z.array(apiKeyView) });

/** The create response: the view plus the one and only copy of the key */
export const apiKeyCreated = apiKeyView.extend({ key: z.string() });
export type ApiKeyCreated = z.infer<typeof apiKeyCreated>;

export const apiKeyLimit = z.object({
  error: z.literal('api_key_limit'),
  limit: z.number(),
});

/**
 * Rejections of `requireApiKey`. Kept distinct so an agent can tell the user
 * what to do: a typo / deleted key, create a new one after expiry, the user
 * revoked it on purpose.
 */
export const apiKeyAuthError = z.object({
  error: z.enum(['invalid_api_key', 'api_key_expired', 'api_key_revoked']),
});
export type ApiKeyAuthErrorCode = z.infer<typeof apiKeyAuthError>['error'];

export const apiKeyScopeError = z.object({
  error: z.literal('insufficient_scope'),
  /** The scope the endpoint needs */
  required: apiKeyScope,
});
