import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { OAUTH_TOKEN_RANDOM_BYTES } from '@hoko/schemas';

/**
 * Opaque credentials of the authorization server (#2201): codes, access and
 * refresh tokens are `<prefix>` + 32 random bytes as base64url. Only
 * `sha256(plaintext)` is stored — 256 bits need no slow hash, and a slow one
 * would cost CPU on every `/mcp` call (same reasoning as API Keys).
 */
export function mintSecret(prefix: string): string {
  return prefix + randomBytes(OAUTH_TOKEN_RANDOM_BYTES).toString('base64url');
}

export function hashSecret(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

/** A DCR client_id: an identifier, not a secret (public clients only) */
export function mintDcrClientId(): string {
  return `dcr_${randomBytes(16).toString('base64url')}`;
}

/** RFC 7636 §4.1: 43–128 characters of [A-Z a-z 0-9 - . _ ~] */
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** base64url(sha256(verifier)), unpadded: always 43 characters */
export const S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/** RFC 7636 §4.6 with S256 (the only method we accept) */
export function pkceS256Matches(verifier: string, challenge: string): boolean {
  if (!VERIFIER_RE.test(verifier)) return false;
  const derived = Buffer.from(
    createHash('sha256').update(verifier).digest('base64url'),
  );
  const expected = Buffer.from(challenge);
  return (
    derived.length === expected.length && timingSafeEqual(derived, expected)
  );
}
