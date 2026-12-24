import { createHash, type KeyObject, sign } from 'node:crypto';
import http2 from 'node:http2';
import type { ApnsEnvironment, NotificationPayload } from '@hoko/schemas';
import { type ApnsConfig, notificationConfig } from './config';
import {
  isSendTimeout,
  SEND_TIMEOUT_MS,
  SendTimeoutError,
  withSendDeadline,
} from './deadline';
import { PUSH_TTL_SECONDS, pushMessageOf } from './push';

/**
 * APNs sender (#2342): HTTP/2 to Apple with token-based auth (an ES256 JWT
 * signed by the `.p8` key).
 *
 * Hand-written rather than a library: the protocol is one POST per
 * notification with five headers, and `node:http2` works under Bun (checked
 * on 1.4.4: h2c and TLS, several streams multiplexed on one session, stream
 * cancel, session close; h2c re-checked by apns.test.ts on 1.5.0, where the
 * stream timeout started firing on time — see the transport). The JWT is
 * `crypto.sign` with `ieee-p1363` encoding — the raw r||s form JOSE wants,
 * not DER.
 */

export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};

/**
 * Apple's rule for provider tokens: refresh **no more than once every 20
 * minutes and no less than once every 60**. Older than 60 → 403
 * ExpiredProviderToken; minted more often → 429 TooManyProviderTokenUpdates.
 * 50 minutes leaves room for clock skew on either end.
 */
export const APNS_JWT_TTL_MS = 50 * 60_000;
/** The "no more than once every 20 minutes" floor, for forced refreshes */
export const APNS_JWT_MIN_AGE_MS = 20 * 60_000;

/** APNs rejects a payload over 4 KB with 413 */
export const APNS_MAX_PAYLOAD_BYTES = 4096;

/** `apns-collapse-id` is capped at 64 bytes */
const COLLAPSE_ID_MAX_BYTES = 64;

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** One ES256 provider token. Pure, for the tests */
export function signApnsJwt(
  config: Pick<ApnsConfig, 'keyId' | 'teamId'> & { key: KeyObject },
  issuedAtMs: number,
): string {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: config.keyId }));
  const claims = base64url(
    JSON.stringify({
      iss: config.teamId,
      iat: Math.floor(issuedAtMs / 1000),
    }),
  );
  const input = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: config.key,
    dsaEncoding: 'ieee-p1363',
  });
  return `${input}.${base64url(signature)}`;
}

interface CachedJwt {
  token: string;
  issuedAtMs: number;
  /** Which key signed it: a rotated key must not reuse the old token */
  keyId: string;
  teamId: string;
}

let cachedJwt: CachedJwt | null = null;

/** The provider token, minted at most once per `APNS_JWT_TTL_MS` */
export function apnsJwt(config: ApnsConfig, nowMs: number): string {
  if (
    cachedJwt &&
    cachedJwt.keyId === config.keyId &&
    cachedJwt.teamId === config.teamId &&
    nowMs - cachedJwt.issuedAtMs < APNS_JWT_TTL_MS &&
    nowMs >= cachedJwt.issuedAtMs
  ) {
    return cachedJwt.token;
  }
  const token = signApnsJwt(config, nowMs);
  cachedJwt = {
    token,
    issuedAtMs: nowMs,
    keyId: config.keyId,
    teamId: config.teamId,
  };
  return token;
}

/**
 * Drop the cached token after Apple called it expired — but only once it is
 * past the 20-minute floor: a fresh token "expired" means a clock problem,
 * and re-minting on every send would turn it into TooManyProviderTokenUpdates
 */
function expireJwt(nowMs: number): void {
  if (cachedJwt && nowMs - cachedJwt.issuedAtMs >= APNS_JWT_MIN_AGE_MS) {
    cachedJwt = null;
  }
}

/** Test-only */
export function resetApnsJwt(): void {
  cachedJwt = null;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * `apns-collapse-id`: the APNs counterpart of the Web Push `tag` (same tag
 * = the later one replaces the earlier). Tags are dedupe keys and can run
 * past the 64-byte cap; those are hashed rather than cut, so two long tags
 * that share a prefix don't start replacing each other.
 */
export function apnsCollapseId(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  if (utf8Bytes(tag) <= COLLAPSE_ID_MAX_BYTES) return tag;
  return createHash('sha256').update(tag).digest('hex');
}

/**
 * The APNs body, built from Web Push's message (`pushMessageOf`, the object
 * the Service Worker reads): title and body become `aps.alert`, the rest
 * (`url`, `category`, `tag`, `timestamp`) ride as custom keys beside `aps`,
 * so the app's tap handler reads `url` exactly as the SW does. Title and
 * body are not repeated as custom keys — they would only double the size.
 *
 * A body that would push the payload past 4 KB is clipped (413 would lose
 * the whole notification); the in-app row keeps the full text.
 */
export function apnsPayloadOf(payload: NotificationPayload): string {
  const { title, body: fullBody, ...custom } = pushMessageOf(payload);
  const build = (body: string | undefined) =>
    JSON.stringify({
      aps: {
        alert: { title, ...(body ? { body } : {}) },
        sound: 'default',
      },
      ...custom,
    });
  const full = build(fullBody);
  if (utf8Bytes(full) <= APNS_MAX_PAYLOAD_BYTES || !fullBody) return full;
  // Longest prefix that fits, by bisection: bytes per character vary (CJK
  // is 3, an escaped newline 2), so the cut can't be computed up front
  let lo = 0;
  let hi = fullBody.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (
      utf8Bytes(build(`${fullBody.slice(0, mid)}…`)) <= APNS_MAX_PAYLOAD_BYTES
    ) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return build(lo > 0 ? `${fullBody.slice(0, lo)}…` : undefined);
}

export interface ApnsRequest {
  /** `https://api.push.apple.com` or the sandbox; tests point elsewhere */
  origin: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsResponse {
  status: number;
  /** Apple's `{"reason": "..."}`, when there is one */
  body: string;
}

/**
 * Sends one request. Must reject on a transport error and settle (or be
 * abandoned by the caller's deadline) — it never resends.
 */
export type ApnsTransport = (
  request: ApnsRequest,
  timeoutMs: number,
) => Promise<ApnsResponse>;

/**
 * The real transport: one HTTP/2 session per host, reused — Apple asks
 * providers to keep connections open rather than connect per notification
 * (frequent reconnects are treated as a denial-of-service attempt).
 *
 * A session that closes, errors or receives GOAWAY is dropped and the next
 * send opens a fresh one; a request already on it fails and is **not**
 * resent (deadline.ts: an APNs request has no idempotency key either).
 * Sessions are `unref`'d so an idle connection never holds a process open
 * at shutdown.
 */
export function createHttp2Transport(
  connectOptions: http2.SecureClientSessionOptions = {},
): ApnsTransport & { close(): void } {
  const sessions = new Map<string, http2.ClientHttp2Session>();

  const sessionFor = (origin: string): http2.ClientHttp2Session => {
    const existing = sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = http2.connect(origin, connectOptions);
    session.unref();
    const drop = () => {
      if (sessions.get(origin) === session) sessions.delete(origin);
    };
    session.on('close', drop);
    session.on('goaway', drop);
    // Without a listener an 'error' event would crash the process; the
    // request on it rejects through its own stream error
    session.on('error', drop);
    sessions.set(origin, session);
    return session;
  };

  const transport = (request: ApnsRequest, timeoutMs: number) =>
    new Promise<ApnsResponse>((resolve, reject) => {
      let stream: http2.ClientHttp2Stream;
      try {
        stream = sessionFor(request.origin).request({
          ':method': 'POST',
          ':path': request.path,
          ...request.headers,
        });
      } catch (error) {
        reject(error);
        return;
      }
      // Actually cancel the stream when the deadline passes:
      // withSendDeadline only stops waiting, and a stream Apple never
      // answers would otherwise stay open on the shared session.
      // Reject as a timeout here, before closing, rather than count on
      // withSendDeadline's timer winning: both run for the same time, and
      // which fires first is up to the runtime. On Bun 1.4.4 this one fired
      // late (100ms → ~205ms) so the deadline always won; on 1.5.0 it fires
      // on time, first, and the cancelled stream's immediate 'end' settled
      // the send as an ordinary `http_0` failure — losing `timedOut`, which
      // is what keeps a timeout out of destructive failure counters
      // (deadline.ts). Measured on both versions, #2450
      stream.setTimeout(timeoutMs, () => {
        reject(new SendTimeoutError('apns_send', timeoutMs));
        stream.close(http2.constants.NGHTTP2_CANCEL);
      });
      let status = 0;
      let body = '';
      stream.setEncoding('utf8');
      stream.on('response', (headers) => {
        status = Number(headers[':status'] ?? 0);
      });
      stream.on('data', (chunk: string) => {
        // Apple's error bodies are one short JSON object; cap anyway
        if (body.length < 4096) body += chunk;
      });
      // 'end' with no response headers is a stream that died, not an
      // answer from Apple: never report it as an HTTP status
      stream.on('end', () => {
        if (status === 0) reject(new Error('apns_stream_closed'));
        else resolve({ status, body });
      });
      stream.on('error', reject);
      // A stream reset after the headers never emits 'end': settle on
      // close with what arrived (no-ops once already settled)
      stream.on('close', () => {
        if (status === 0) reject(new Error('apns_stream_closed'));
        else resolve({ status, body });
      });
      stream.end(request.body);
    });

  return Object.assign(transport, {
    close() {
      for (const session of sessions.values()) session.close();
      sessions.clear();
    },
  });
}

let defaultTransport: (ApnsTransport & { close(): void }) | null = null;

function realTransport(): ApnsTransport {
  defaultTransport ??= createHttp2Transport();
  return defaultTransport;
}

/** Closes the shared sessions (process shutdown, tests) */
export function closeApnsSessions(): void {
  defaultTransport?.close();
  defaultTransport = null;
}

export function apnsConfigured(): boolean {
  return notificationConfig().apns !== null;
}

export interface ApnsTarget {
  token: string;
  environment: ApnsEnvironment;
}

export type ApnsOutcome =
  | { ok: true }
  | {
      ok: false;
      /**
       * The token will never work again — delete the row now. Only 410
       * (Unregistered) and BadDeviceToken: everything else may be our own
       * misconfiguration (wrong topic, wrong key), and deleting on those
       * would wipe every user's device in one bad deploy.
       */
      dead: boolean;
      status: number | null;
      /** Apple's reason (`BadDeviceToken`, …) or ours; no token in it */
      reason: string;
      /** Timed out — may well have been delivered; never resent */
      timedOut?: boolean;
    };

/** Apple's reasons that mean "this token is gone for good" */
const DEAD_REASONS = new Set(['BadDeviceToken', 'Unregistered']);

function reasonOf(body: string): string | null {
  try {
    const reason = (JSON.parse(body) as { reason?: unknown }).reason;
    return typeof reason === 'string' && reason.length <= 64 ? reason : null;
  } catch {
    return null;
  }
}

export interface ApnsDeps {
  transport?: ApnsTransport;
  /** Overrides the host (tests point at a local server) */
  origin?: string;
  now?: () => number;
  /** Tests shorten it; production is SEND_TIMEOUT_MS like every channel */
  timeoutMs?: number;
}

/**
 * Sends one alert to one device. Never throws.
 *
 * Headers per Apple: `apns-push-type: alert` (required since iOS 13),
 * `apns-priority: 10` (deliver now — these are fills and stop-losses),
 * `apns-topic` = the bundle id, `apns-expiration` = the Web Push TTL (a
 * fill report from half an hour ago popping up reads as a new fill), and
 * `apns-collapse-id` from the tag.
 */
export async function sendApns(
  target: ApnsTarget,
  payload: NotificationPayload,
  deps: ApnsDeps = {},
): Promise<ApnsOutcome> {
  const config = notificationConfig().apns;
  if (!config) {
    return {
      ok: false,
      dead: false,
      status: null,
      reason: 'apns_not_configured',
    };
  }
  const now = (deps.now ?? Date.now)();
  const collapseId = apnsCollapseId(payload.tag);
  const request: ApnsRequest = {
    origin: deps.origin ?? APNS_HOSTS[target.environment],
    path: `/3/device/${target.token}`,
    headers: {
      authorization: `bearer ${apnsJwt(config, now)}`,
      'apns-topic': config.bundleId,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(now / 1000) + PUSH_TTL_SECONDS),
      ...(collapseId ? { 'apns-collapse-id': collapseId } : {}),
      'content-type': 'application/json',
    },
    body: apnsPayloadOf(payload),
  };
  try {
    const timeoutMs = deps.timeoutMs ?? SEND_TIMEOUT_MS;
    const response = await withSendDeadline(
      (deps.transport ?? realTransport())(request, timeoutMs),
      'apns_send',
      timeoutMs,
    );
    if (response.status === 200) return { ok: true };
    const reason = reasonOf(response.body) ?? `http_${response.status}`;
    if (response.status === 403 && reason === 'ExpiredProviderToken') {
      expireJwt(now);
    }
    return {
      ok: false,
      dead: response.status === 410 || DEAD_REASONS.has(reason),
      status: response.status,
      reason,
    };
  } catch (error) {
    return {
      ok: false,
      dead: false,
      status: null,
      reason: isSendTimeout(error)
        ? 'timeout'
        : error instanceof Error
          ? error.message
          : String(error),
      ...(isSendTimeout(error) ? { timedOut: true as const } : {}),
    };
  }
}

/** For logs: a token is a delivery address; its tail is enough to match */
export function tokenTail(token: string): string {
  return `…${token.slice(-8)}`;
}
