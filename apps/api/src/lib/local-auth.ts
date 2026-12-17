/**
 * Fixed identity and per-request gate for AUTH_MODE=local (#895).
 *
 * Pure functions, no env reads: env is fixed at module load, and these
 * criteria need to be testable directly in the same process (the mode
 * switch's own wiring has a child-process test; see
 * middleware/auth-mode.test.ts).
 */

/**
 * Identity of every authenticated request in local mode (written to
 * users.privy_did; bound accounts, templates and preferences all hang off
 * this row).
 *
 * Why fixed rather than configurable like DEV_AUTH_DID:
 * - a different value is a different person — after restart the panel is
 *   empty and all previously bound Keys sit invisibly on the old row; a
 *   self-hosted instance has a single owner with no need to "switch identity
 *   to test a path", so configurability only brings chances to misconfigure;
 * - if configurable it could be set to some real `did:privy:…`, and turning
 *   on local over a DB that once served Privy users would mean taking over
 *   that person's account without logging in.
 *
 * Why not share the dev bypass's `did:privy:dev-local`:
 * - Privy will never issue the `did:local:` namespace, so it can't collide
 *   with real users' rows; dev-local is `did:privy:`-shaped, and that row in
 *   the dev DB carries demo-trading Keys and test data for integration;
 * - a few places in the code **special-case** devAuthDid (rate-limit's
 *   shared identity bucketed by IP, simulated-access's demo-trading
 *   pass-through); those are dev-fallback semantics and shouldn't take effect
 *   along with local.
 */
export const LOCAL_OWNER_DID = 'did:local:owner';

/**
 * Whether a literal IP is loopback (including IPv4-mapped IPv6 forms, common
 * in forwarding headers)
 */
export function isLoopbackAddress(addr: string): boolean {
  const a = addr
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return (
    a === '::1' ||
    /^127(\.\d{1,3}){3}$/.test(a) ||
    /^::ffff:127(\.\d{1,3}){3}$/.test(a)
  );
}

/**
 * Whether a hostname (no port) is loopback: localhost or a loopback literal
 * IP
 */
function isLoopbackHostname(hostname: string): boolean {
  return hostname.toLowerCase() === 'localhost' || isLoopbackAddress(hostname);
}

/**
 * `Host` header with the port stripped: `127.0.0.1:3001` / `[::1]:3001` /
 * `localhost`
 */
function hostnameOfHostHeader(host: string): string {
  const v = host.trim();
  if (v.startsWith('[')) return v.slice(0, v.indexOf(']') + 1);
  return v.replace(/:\d+$/, '');
}

/** `Forwarded: for=1.2.3.4;proto=https, for="[::1]:80"` → each hop's address */
function forwardedForAddresses(v: string): string[] {
  return [...v.matchAll(/for=("?)([^;,"]+)\1/gi)].map((m) =>
    (m[2] ?? '').replace(/^\[([^\]]+)\](?::\d+)?$/, '$1'),
  );
}

/**
 * Decide whether a request may pass as the local identity; returns null to
 * pass, otherwise the rejection reason (returned to the client as is — it
 * contains only headers the client itself sent, nothing of ours).
 *
 * In local mode "can connect" equals "is the owner", and a loopback listener
 * only stops people **on the network**, not two kinds of traffic that detour
 * onto loopback:
 *
 * 1. **Other websites in the browser**. The user runs Hoko locally while
 *    browsing any web page: that page can send a CSRF-style simple request to
 *    127.0.0.1 (in Privy mode there's no Cookie and the token is only in the
 *    Authorization header, so CSRF has nothing to work with; local has no
 *    credentials, which opens this path), or use DNS rebinding to resolve its
 *    own domain to 127.0.0.1 and read/write same-origin. Browsers don't let
 *    pages forge `Host` / `Origin` / `Sec-Fetch-Site`, so these three are a
 *    **real boundary** against this class of attack: Host must be a loopback
 *    name (under rebinding Host is the attacker's domain), Origin if present
 *    must be a loopback origin, and Sec-Fetch-Site must not be cross-site.
 *
 * 2. **Reverse proxies / tunnels** (nginx, Caddy, cloudflared, ngrok…)
 *    forwarding public traffic to the loopback port. This **cannot be
 *    reliably detected** in-process — when the attacker sends the request
 *    every header is theirs, and a bare proxy_pass adding no headers gets
 *    through. This is only a tripwire: reject if the forwarding headers
 *    common proxies add (XFF / X-Real-IP / Forwarded / CF-Connecting-IP)
 *    contain a non-loopback address, so misconfigurations like "put a Caddy
 *    in front so I can view it on my phone" fail on the spot instead of
 *    silently opening up. The real constraint is the "only for local use"
 *    line in the docs and startup log, plus env not allowing TRUST_PROXY and
 *    local together. The machine's own proxies (Vite dev server, local nginx)
 *    forward loopback addresses and are unaffected.
 */
export function localRequestRejection(
  header: (name: string) => string | undefined,
): string | null {
  const host = header('host');
  if (!host || !isLoopbackHostname(hostnameOfHostHeader(host))) {
    return `local 模式只接受经环回地址访问（Host: ${host ?? '缺失'}）`;
  }
  const origin = header('origin');
  if (origin !== undefined) {
    let originHost: string | undefined;
    try {
      originHost = new URL(origin).hostname;
    } catch {
      // `Origin: null` (sandboxed iframe, file://) can't be parsed; treated
      // as non-loopback
    }
    if (!originHost || !isLoopbackHostname(originHost)) {
      return `local 模式只接受本机页面发起的请求（Origin: ${origin}）`;
    }
  }
  if (header('sec-fetch-site') === 'cross-site') {
    return 'local 模式拒绝跨站请求（Sec-Fetch-Site: cross-site）';
  }
  for (const name of ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']) {
    const v = header(name);
    if (v === undefined) continue;
    if (!v.split(',').every((a) => isLoopbackAddress(a))) {
      return `local 模式只适合本机使用，检测到经代理转发的外部请求（${name}）`;
    }
  }
  const forwarded = header('forwarded');
  if (forwarded !== undefined) {
    const hops = forwardedForAddresses(forwarded);
    if (hops.length === 0 || !hops.every((a) => isLoopbackAddress(a))) {
      return 'local 模式只适合本机使用，检测到经代理转发的外部请求（forwarded）';
    }
  }
  return null;
}
