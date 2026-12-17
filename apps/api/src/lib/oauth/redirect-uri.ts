/**
 * Redirect URI rules of the authorization server (#2201).
 *
 * Acceptable: `https://…`, or `http://` on a loopback host (`localhost`,
 * `127.0.0.1`, `[::1]`) for native clients that listen on a random port
 * (Claude Code, Codex, Gemini CLI). The MCP authorization spec allows only
 * these two — custom schemes such as `cursor://…` are refused, which some
 * Cursor builds still register (known incompatibility, see the PR).
 *
 * Matching is exact string comparison (OAuth 2.1 / MCP: the defence against
 * open redirects), with one relaxation: for loopback URIs the port is
 * ignored (RFC 8252 §7.3) — Claude Code's metadata document registers
 * `http://localhost/callback` and then redirects to `:3118/callback`. Scheme,
 * host, path and query still have to match.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Longer than any real callback; bounds what a registration can store */
export const REDIRECT_URI_MAX_CHARS = 2000;

export type ParsedRedirectUri =
  | { ok: true; url: URL; loopback: boolean }
  | { ok: false; reason: string };

export function parseRedirectUri(raw: string): ParsedRedirectUri {
  if (raw.length === 0 || raw.length > REDIRECT_URI_MAX_CHARS) {
    return { ok: false, reason: 'redirect_uri is empty or too long' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'redirect_uri is not an absolute URL' };
  }
  // RFC 6749 §3.1.2: the endpoint URI MUST NOT include a fragment
  if (url.hash || raw.includes('#')) {
    return { ok: false, reason: 'redirect_uri must not contain a fragment' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'redirect_uri must not contain credentials' };
  }
  if (url.protocol === 'https:') return { ok: true, url, loopback: false };
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: true, url, loopback: true };
  }
  return {
    ok: false,
    reason:
      'redirect_uri must use https, or http on localhost / 127.0.0.1 / [::1]',
  };
}

/**
 * Whether `requested` is one of `registered`. Both sides are full strings
 * the client supplied; nothing is normalized except the loopback port.
 */
export function redirectUriRegistered(
  registered: readonly string[],
  requested: string,
): boolean {
  if (registered.includes(requested)) return true;
  const req = parseRedirectUri(requested);
  if (!req.ok || !req.loopback) return false;
  return registered.some((r) => {
    const reg = parseRedirectUri(r);
    return (
      reg.ok &&
      reg.loopback &&
      reg.url.hostname === req.url.hostname &&
      reg.url.pathname === req.url.pathname &&
      reg.url.search === req.url.search
    );
  });
}

export function isLoopbackRedirect(raw: string): boolean {
  const p = parseRedirectUri(raw);
  return p.ok && p.loopback;
}

/** `host[:port]` of a redirect URI for display; the raw string if unparsable */
export function redirectHost(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}
