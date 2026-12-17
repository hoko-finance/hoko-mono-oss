import {
  isKnownPushEndpoint,
  type NotificationPayload,
} from '@hoko/schemas/notification-payload';
import webpush from 'web-push';
import { notificationConfig } from './config';
import { isSendTimeout, SEND_TIMEOUT_MS, withSendDeadline } from './deadline';

/**
 * Web Push sender (VAPID + aes128gcm).
 *
 * Uses `web-push` rather than signing ourselves: beyond the VAPID JWT there's
 * a whole ECDH + HKDF + AES-GCM payload encryption scheme, and implementing
 * it ourselves means maintaining our own cryptography code. Verified working
 * on Bun (generateVAPIDKeys / sendNotification end to end; push services
 * accept and respond with codes according to endpoint validity).
 */

export function pushConfigured(): boolean {
  return notificationConfig().vapid !== null;
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushOutcome =
  | { ok: true }
  | {
      ok: false;
      /**
       * Endpoint is dead (410 Gone / 404): **delete the subscription row
       * immediately**. Otherwise we'd keep retrying the same dead endpoint
       * against the push service, and eventually get throttled or even
       * banned.
       */
      dead: boolean;
      status: number | null;
      reason: string;
      /**
       * This was a **timeout**, not a rejection from the push service.
       *
       * Must be kept apart from ordinary failures: a timeout only means "we
       * couldn't wait any longer", and the request may have been delivered
       * (see deadline.ts). Feeding it into `failureCount` would delete a
       * **live** endpoint after 5 strikes during a few minutes of upstream
       * jitter, and the user silently goes dark from then on.
       */
      timedOut?: boolean;
    };

/**
 * How long a push may wait for an offline device. Past this there's no
 * point delivering late — a fill report from 30 minutes ago popping up only
 * makes people think another fill just happened. Shared with APNs
 * (`apns-expiration`).
 */
export const PUSH_TTL_SECONDS = 1800;

/**
 * The message a pushed notification carries — **one builder for every push
 * channel**: Web Push sends it as the encrypted body (fields match the
 * frontend's `parseNotificationPayload`), APNs maps it into `aps` + custom
 * keys (apns.ts). A second formatter would drift: a field added to one
 * would silently never reach the other platform's tap handler.
 */
export function pushMessageOf(payload: NotificationPayload): {
  title: string;
  body?: string;
  category?: NotificationPayload['category'];
  url?: string;
  tag?: string;
  timestamp: number;
} {
  return {
    title: payload.title,
    ...(payload.body ? { body: payload.body } : {}),
    ...(payload.category ? { category: payload.category } : {}),
    ...(payload.url ? { url: payload.url } : {}),
    ...(payload.tag ? { tag: payload.tag } : {}),
    timestamp: payload.timestamp ?? Date.now(),
  };
}

let configured: string | null = null;

/**
 * `setVapidDetails` is global state in web-push, and setting the same key
 * again is idempotent; remembering the public key already set is only so it
 * can be reset once when keys are rotated.
 */
function ensureVapid(): boolean {
  const { vapid } = notificationConfig();
  if (!vapid) return false;
  if (configured !== vapid.publicKey) {
    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
    configured = vapid.publicKey;
  }
  return true;
}

/**
 * Pushes one notification. Never throws — a delivery failure shouldn't take
 * down the event source's transaction.
 *
 * Payload fields match the frontend's `parseNotificationPayload`; `url` must
 * be a same-origin relative path (the SW's `safeNotificationUrl` drops
 * cross-site URLs as a fallback, but that's a line of defense, not a license
 * — callers should sanitize before writing to the DB).
 */
export async function sendPush(
  target: PushTarget,
  payload: NotificationPayload,
): Promise<PushOutcome> {
  // Re-check the allowlist on egress: the ingress schema guards new
  // registrations, but endpoints registered earlier can only be stopped here;
  // judging them dead makes the caller delete the row (rationale in
  // isKnownPushEndpoint)
  if (!isKnownPushEndpoint(target.endpoint)) {
    return {
      ok: false,
      dead: true,
      status: null,
      reason: 'endpoint_not_allowed',
    };
  }
  if (!ensureVapid()) {
    return {
      ok: false,
      dead: false,
      status: null,
      reason: 'vapid_not_configured',
    };
  }
  try {
    // Same timeout gate as the Telegram channel (see deadline.ts): a stuck
    // send would stall the sync path calling it. Timeouts are likewise **not
    // resent** — the push service may have accepted it, and resending would
    // give the user two
    await withSendDeadline(
      webpush.sendNotification(
        {
          endpoint: target.endpoint,
          keys: { p256dh: target.p256dh, auth: target.auth },
        },
        JSON.stringify(pushMessageOf(payload)),
        // TTL: see PUSH_TTL_SECONDS.
        // timeout makes web-push actually abort the socket: withSendDeadline
        // only stops waiting when time's up and doesn't cancel the request,
        // so an endpoint that "accepts the connection but never responds"
        // would leave sockets hanging and piling up
        { TTL: PUSH_TTL_SECONDS, timeout: SEND_TIMEOUT_MS },
      ),
      'web_push_send',
    );
    return { ok: true };
  } catch (error) {
    const status =
      typeof (error as { statusCode?: unknown } | null)?.statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : null;
    return {
      ok: false,
      // 410 Gone = subscription revoked by the browser; 404 = the endpoint
      // doesn't exist at the push service at all.
      // 403 is the **signature** being rejected (most likely the VAPID key
      // pair was rotated without clearing old rows) — equally hopeless
      dead: status === 410 || status === 404 || status === 403,
      status,
      reason: error instanceof Error ? error.message : String(error),
      ...(isSendTimeout(error) ? { timedOut: true as const } : {}),
    };
  }
}
