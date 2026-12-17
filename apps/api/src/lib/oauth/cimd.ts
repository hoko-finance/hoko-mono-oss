import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { parseRedirectUri, REDIRECT_URI_MAX_CHARS } from './redirect-uri';

/**
 * OAuth Client ID Metadata Documents (CIMD, draft-ietf-oauth-client-id-
 * metadata-document-03; the MCP 2026-07-28 authorization spec's preferred
 * registration): a client_id that is an https URL is fetched, and the JSON
 * there *is* the registration. Claude (incl. Claude Code), ChatGPT and Codex
 * use it.
 *
 * Fetching a URL an anonymous caller chose is an SSRF primitive, so:
 * - https only, no userinfo / fragment / dot segments, a path other than `/`
 *   (draft §3);
 * - the host is resolved here and **every** address must be public unicast —
 *   loopback, RFC 1918, link-local (169.254.169.254 is the cloud metadata
 *   service), CGNAT, ULA, NAT64 and the other special-use ranges of RFC 6890
 *   are refused (draft §10.7); a literal IP host is refused outright;
 * - the connection goes to the address we checked (the URL carries the IP,
 *   `tls.serverName` the name for SNI and certificate verification), so a
 *   second DNS answer — DNS rebinding — can't point the request elsewhere;
 * - redirects are **not** followed: the draft says MUST NOT (§6), and a
 *   redirect is the classic way past a resolve-then-fetch check;
 * - 5 KB body cap (the draft's recommended maximum, §10.11; Claude Code's
 *   document is ~320 bytes, ChatGPT's ~600), 5 s timeout (Claude gives the
 *   whole discovery 10 s).
 *
 * The ranges come from node's BlockList, not hand-rolled bit twiddling (the
 * MCP security notes warn against manual IP validation); IPv4-mapped IPv6
 * (`::ffff:a.b.c.d`) is unwrapped and checked as IPv4.
 */

const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT (RFC 6598)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64 (embeds an IPv4 we can't see)
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001::', 23], // IETF protocol assignments (incl. Teredo)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds an IPv4)
  ['fc00::', 7], // unique local (incl. AWS IMDS fd00:ec2::254)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv6');
}

const MAPPED_V4_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** true = an address we may connect to on a client's say-so */
export function isPublicAddress(address: string): boolean {
  const mapped = MAPPED_V4_RE.exec(address);
  if (mapped?.[1]) return isPublicAddress(mapped[1]);
  const family = isIP(address);
  if (family === 4) return !BLOCKED.check(address, 'ipv4');
  if (family === 6) {
    // Any other IPv4-mapped spelling (hex form `::ffff:a00:1`): refuse
    // rather than parse — no real client resolves to one
    if (/^::ffff:/i.test(address)) return false;
    return !BLOCKED.check(address, 'ipv6');
  }
  return false;
}

export const CIMD_MAX_BYTES = 5 * 1024;
export const CIMD_TIMEOUT_MS = 5_000;
/** Cache bounds: honour Cache-Control within them (draft §6.2) */
export const CIMD_DEFAULT_TTL_S = 300;
export const CIMD_MAX_TTL_S = 3600;

/**
 * draft §3 checks on the client_id string. Compared later by plain string
 * equality (no normalization, §3), so the URL must already be in the form
 * `new URL` would print — otherwise the document's `client_id` could never
 * equal it unambiguously.
 */
export function validateClientIdUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (raw.length > REDIRECT_URI_MAX_CHARS) {
    return { ok: false, reason: 'client_id URL too long' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'client_id is not a URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'client_id URL must use https' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'client_id URL must not contain userinfo' };
  }
  if (raw.includes('#')) {
    return { ok: false, reason: 'client_id URL must not contain a fragment' };
  }
  if (url.pathname === '/' || url.pathname === '') {
    return { ok: false, reason: 'client_id URL must have a path' };
  }
  if (/(^|\/)\.\.?(\/|$)/.test(raw.slice(url.origin.length))) {
    return { ok: false, reason: 'client_id URL must not contain dot segments' };
  }
  if (url.href !== raw) {
    return { ok: false, reason: 'client_id URL is not in canonical form' };
  }
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) {
    return { ok: false, reason: 'client_id URL host must be a domain name' };
  }
  return { ok: true, url };
}

export type ClientMetadata = {
  clientName: string;
  clientUri: string | null;
  /** Only the https / loopback ones; the others could never be used */
  redirectUris: string[];
};

export type CimdFetchResult =
  | { ok: true; metadata: ClientMetadata; ttlSeconds: number }
  | { ok: false; reason: string };

/**
 * Network seam: tests substitute DNS and fetch (no test may depend on what a
 * real domain resolves to). Production uses the OS resolver and Bun's fetch.
 */
export type CimdTransport = {
  lookup: (host: string) => Promise<{ address: string; family: number }[]>;
  fetch: (url: string, init: BunFetchRequestInit) => Promise<Response>;
};

const realTransport: CimdTransport = {
  lookup: (host) => dnsLookup(host, { all: true, verbatim: true }),
  fetch: (url, init) => fetch(url, init),
};
let transport = realTransport;

/** Tests only: replace the network; no argument restores the real one */
export function setCimdTransportForTests(t?: CimdTransport): void {
  transport = t ?? realTransport;
}

function ttlFrom(cacheControl: string | null): number {
  if (!cacheControl) return CIMD_DEFAULT_TTL_S;
  const cc = cacheControl.toLowerCase();
  if (/\b(no-store|no-cache)\b/.test(cc)) return 0;
  const m = /\bmax-age=(\d+)/.exec(cc);
  if (!m?.[1]) return CIMD_DEFAULT_TTL_S;
  return Math.min(Number(m[1]), CIMD_MAX_TTL_S);
}

/** Reads at most `max` bytes; null = the body is larger */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * `application/json`, or a `+json` structured suffix (RFC 6839), with any
 * parameters (`; charset=utf-8`). Exported for tests
 */
export function isJsonMediaType(contentType: string | null): boolean {
  if (!contentType) return false;
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    type === 'application/json' ||
    (type.startsWith('application/') && type.endsWith('+json'))
  );
}

const SECRET_AUTH_METHODS = new Set([
  'client_secret_post',
  'client_secret_basic',
  'client_secret_jwt',
]);

/** draft §4–5 + the MCP spec's required fields */
export function parseClientMetadataDocument(
  clientId: string,
  body: string,
): { ok: true; metadata: ClientMetadata } | { ok: false; reason: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'metadata document is not JSON' };
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return { ok: false, reason: 'metadata document is not a JSON object' };
  }
  const d = doc as Record<string, unknown>;
  if (d.client_id !== clientId) {
    return {
      ok: false,
      reason: 'metadata document client_id does not match the URL',
    };
  }
  if ('client_secret' in d || 'client_secret_expires_at' in d) {
    return { ok: false, reason: 'metadata document must not carry a secret' };
  }
  if (
    typeof d.token_endpoint_auth_method === 'string' &&
    SECRET_AUTH_METHODS.has(d.token_endpoint_auth_method)
  ) {
    return {
      ok: false,
      reason: 'metadata document declares a shared-secret auth method',
    };
  }
  if (typeof d.client_name !== 'string' || d.client_name.trim() === '') {
    return { ok: false, reason: 'metadata document has no client_name' };
  }
  if (!Array.isArray(d.redirect_uris) || d.redirect_uris.length === 0) {
    return { ok: false, reason: 'metadata document has no redirect_uris' };
  }
  const redirectUris = d.redirect_uris
    .filter((u): u is string => typeof u === 'string')
    .filter((u) => parseRedirectUri(u).ok)
    .slice(0, 20);
  if (redirectUris.length === 0) {
    return {
      ok: false,
      reason: 'metadata document has no usable https / loopback redirect_uri',
    };
  }
  const clientUri =
    typeof d.client_uri === 'string' && d.client_uri.startsWith('https://')
      ? d.client_uri.slice(0, REDIRECT_URI_MAX_CHARS)
      : null;
  return {
    ok: true,
    metadata: {
      clientName: truncateName(d.client_name),
      clientUri,
      redirectUris,
    },
  };
}

/** Display names are self-declared: bounded and single-line */
export function truncateName(raw: string): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return Array.from(oneLine).slice(0, 100).join('');
}

/** Fetch and validate the document at `url` (already `validateClientIdUrl`ed) */
export async function fetchClientMetadataDocument(
  url: URL,
): Promise<CimdFetchResult> {
  const host = url.hostname;
  let addresses: { address: string; family: number }[];
  try {
    addresses = await transport.lookup(host);
  } catch {
    return { ok: false, reason: 'client_id host does not resolve' };
  }
  if (addresses.length === 0) {
    return { ok: false, reason: 'client_id host does not resolve' };
  }
  // All, not any: a name answering with one public and one private address
  // would otherwise be a coin flip away from an internal fetch
  if (!addresses.every((a) => isPublicAddress(a.address))) {
    return {
      ok: false,
      reason: 'client_id host resolves to a non-public address',
    };
  }
  // Try the checked addresses in turn, IPv4 first: a host without IPv6
  // egress (EC2 by default) would otherwise time out on a AAAA answer that
  // `verbatim` ordering put first. One deadline for all attempts
  const ordered = [...addresses]
    .sort((a, b) => a.family - b.family)
    .slice(0, 4);
  const signal = AbortSignal.timeout(CIMD_TIMEOUT_MS);
  let res: Response | undefined;
  for (const a of ordered) {
    const ipHost = a.family === 6 ? `[${a.address}]` : a.address;
    const pinned = `https://${ipHost}${url.port ? `:${url.port}` : ''}${url.pathname}${url.search}`;
    try {
      res = await transport.fetch(pinned, {
        method: 'GET',
        headers: {
          Host: url.host,
          Accept: 'application/json',
          'User-Agent': 'Hoko-OAuth/1.0 (client metadata fetch)',
        },
        redirect: 'manual',
        signal,
        tls: { serverName: host },
      });
      break;
    } catch {
      if (signal.aborted) break;
    }
  }
  if (!res) {
    return { ok: false, reason: 'client metadata document fetch failed' };
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return {
      ok: false,
      reason:
        res.status >= 300 && res.status < 400
          ? 'client metadata document redirects (not followed)'
          : `client metadata document answered ${res.status}`,
    };
  }
  // A JSON media type is required (#2212 review). "Verified host" only
  // proves that host served this document, so a host where anyone can
  // publish a file would lend its name to an attacker's client — the
  // consent page shows that name big, with a shield. Requiring
  // application/json (or +json) shuts out the cheap version of that: raw
  // file hosts (raw.githubusercontent.com, gists, pastebins) answer
  // text/plain. Measured 2026-12-11: claude.ai's Claude Code document and
  // chatgpt.com/oauth/client.json are both application/json. Not a full
  // defence (object stores let the uploader pick the type); the consent
  // page's redirect-host warning is the other half
  if (!isJsonMediaType(res.headers.get('content-type'))) {
    await res.body?.cancel().catch(() => {});
    return {
      ok: false,
      reason: 'client metadata document is not served as application/json',
    };
  }
  let body: string | null;
  try {
    body = await readCapped(res, CIMD_MAX_BYTES);
  } catch {
    return { ok: false, reason: 'client metadata document fetch failed' };
  }
  if (body === null) {
    return { ok: false, reason: 'client metadata document is too large' };
  }
  const parsed = parseClientMetadataDocument(url.href, body);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    metadata: parsed.metadata,
    ttlSeconds: ttlFrom(res.headers.get('cache-control')),
  };
}
