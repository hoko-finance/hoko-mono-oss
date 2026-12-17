import type { Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import { env } from './env';

/**
 * Client IP for public endpoints: by default the socket peer address (Bun
 * server.requestIP, unforgeable); x-forwarded-for is parsed only when
 * explicitly declared to be behind a trusted reverse proxy (TRUST_PROXY=1),
 * and only the rightmost hop is taken (appended by the nearest trusted proxy).
 * Rate limiting, the /ws pre-upgrade guard (audit L-6) and the hosted
 * edition's device / network signal collection (#869) share this one
 * definition.
 * Its own module: it used to live in middleware/rate-limit, and
 * auth → signal collection → rate-limit → auth formed an import cycle.
 */
export function clientIp(c: Context): string {
  if (env.TRUST_PROXY) {
    const hop = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (hop) return hop;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    // When bun test calls app.fetch directly there's no server instance, so
    // the socket address is unavailable
    return 'unknown';
  }
}
