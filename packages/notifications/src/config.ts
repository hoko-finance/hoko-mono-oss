import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ApnsEnvironment } from '@hoko/schemas';
import { registerSecret } from '@hoko/telemetry';

/**
 * Notification module config.
 *
 * Reads `process.env` entirely **lazily**: this package is used by three
 * hosts (api / engine / jobs), and the root `.env` is loaded into
 * `process.env` by each host's own `lib/env.ts` at module load. Reading at
 * this package's module top level would race the host's load order — under
 * some import orders it reads empty values, showing up as "token configured
 * but reported as unconfigured", reproducible only from some entry points.
 * Lazy reads don't have this problem.
 */

let cached: NotificationConfig | null = null;

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  /** The VAPID JWT `sub`; must be mailto: or https: */
  subject: string;
}

export interface TelegramConfig {
  botToken: string;
  /**
   * @username (without @), used to build the `t.me/<bot>?start=<code>` deep
   * link
   */
  botUserName: string | null;
  /** Production webhook callback URL; empty means long-polling */
  webhookUrl: string | null;
  /** The `x-telegram-bot-api-secret-token` Telegram sends with callbacks */
  webhookSecret: string | null;
}

/**
 * APNs token-based auth (#2342). All of key id, team id, key and bundle id
 * must be present, or the channel is off — half a config can't sign
 * anything, same rule as VAPID.
 */
export interface ApnsConfig {
  /** The 10-character Key ID of the `.p8` auth key (JWT `kid`) */
  keyId: string;
  /** The Apple Developer Team ID (JWT `iss`) */
  teamId: string;
  /** The parsed ES256 private key; the PEM text itself is not kept */
  key: KeyObject;
  /** `apns-topic`: the app's bundle id, e.g. `finance.hoko.terminal` */
  bundleId: string;
  /**
   * Host for a token registered without an environment. The app (#2343)
   * always states one; this is only the fallback
   */
  defaultEnvironment: ApnsEnvironment;
}

export interface NotificationConfig {
  vapid: VapidConfig | null;
  apns: ApnsConfig | null;
  telegram: TelegramConfig | null;
  /**
   * For building absolute in-app URLs (Telegram messages accept only absolute
   * URLs)
   */
  webOrigin: string;
}

function trimmed(key: string): string {
  return (process.env[key] ?? '').trim();
}

/**
 * Bot username normalization: what's hand-entered in `.env` may be
 * `@HokoTerminalBot` or `t.me/HokoTerminalBot`, or mistakenly a display name
 * (with spaces). Anything with spaces is treated as unset — a deep link built
 * from it is broken, and a broken deep link is harder to debug than no deep
 * link (the user taps and nothing happens).
 *
 * ⚠️ This check **can't stop the adapter from reading the env var itself**:
 * `createTelegramAdapter`'s constructor does
 * `config.userName ?? process.env.TELEGRAM_BOT_USERNAME`.
 * So `buildChat` in `telegram.ts` must **explicitly pass** `userName` (even
 * an empty string), otherwise returning null here is useless: the bad value
 * still reaches the adapter and `/start@Bot` in groups gets silently dropped.
 * See the comment there.
 */
export function normalizeBotUserName(raw: string): string | null {
  const value = raw
    .trim()
    .replace(/^https?:\/\/(?:t|telegram)\.me\//i, '')
    .replace(/^@/, '');
  if (!value || /\s/.test(value)) return null;
  return value;
}

/**
 * `.env` can't hold a multi-line value on every host's loader, so the key is
 * accepted three ways: the PEM with real newlines, the PEM with literal
 * `\n`, or just the base64 body (what's between the BEGIN / END lines, on
 * one line). `APNS_KEY_PATH` points at the `.p8` file instead.
 */
export function normalizeP8(raw: string): string {
  const text = raw.trim().replace(/\\n/g, '\n');
  if (text.includes('-----BEGIN')) return `${text}\n`;
  const body = text.replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
}

/**
 * Reads the APNs config. Never throws: a bad key turns the channel off with
 * one warning that names the variable, not the value — startup of api /
 * engine must not depend on an optional channel.
 */
function readApnsConfig(): ApnsConfig | null {
  const keyId = trimmed('APNS_KEY_ID');
  const teamId = trimmed('APNS_TEAM_ID');
  const bundleId = trimmed('APNS_BUNDLE_ID');
  const inline = trimmed('APNS_KEY_P8');
  const path = trimmed('APNS_KEY_PATH');
  if (!inline && !path) return null;
  let pem: string;
  try {
    pem = normalizeP8(inline || readFileSync(path, 'utf8'));
  } catch (error) {
    console.warn(
      `[notify] APNs off: APNS_KEY_PATH unreadable (${
        (error as { code?: string } | null)?.code ?? 'error'
      })`,
    );
    return null;
  }
  // Registered before parsing: a parse error message must not be the one
  // place the key text slips into a log. The body alone too — a log that
  // reflowed the PEM would still carry it
  registerSecret(pem.trim());
  registerSecret(pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''));
  if (!keyId || !teamId || !bundleId) {
    console.warn(
      '[notify] APNs off: APNS_KEY_ID / APNS_TEAM_ID / APNS_BUNDLE_ID must all be set with the key',
    );
    return null;
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    console.warn('[notify] APNs off: the APNs key is not a valid .p8 key');
    return null;
  }
  if (key.asymmetricKeyType !== 'ec') {
    console.warn('[notify] APNs off: the APNs key is not an EC (P-256) key');
    return null;
  }
  const env = trimmed('APNS_ENV').toLowerCase();
  return {
    keyId,
    teamId,
    key,
    bundleId,
    defaultEnvironment: env === 'sandbox' ? 'sandbox' : 'production',
  };
}

export function notificationConfig(): NotificationConfig {
  if (cached) return cached;
  const publicKey = trimmed('VITE_VAPID_PUBLIC_KEY');
  const privateKey = trimmed('VAPID_PRIVATE_KEY');
  const botToken = trimmed('TELEGRAM_BOT_TOKEN');
  const webhookSecret = trimmed('TELEGRAM_WEBHOOK_SECRET_TOKEN');
  // These three appearing in logs is the worst case, so they're registered in
  // the redaction registry the moment they're read (#683).
  // The bot token matters most: it's embedded in the Telegram request URL
  // (/bot<token>/…), and when a fetch fails the error object's `path` field
  // carries the whole URL into logs (same as #676). Done here rather than in
  // each app's env.ts: api and engine both read through this one place, so
  // registering here covers both processes
  for (const secret of [privateKey, botToken, webhookSecret]) {
    registerSecret(secret);
  }
  cached = {
    // Public and private keys must come in pairs: with only half configured,
    // no push can be signed — equivalent to unconfigured, so treat it as such
    vapid:
      publicKey && privateKey
        ? {
            publicKey,
            privateKey,
            subject: trimmed('VAPID_SUBJECT') || 'mailto:support@hoko.finance',
          }
        : null,
    apns: readApnsConfig(),
    telegram: botToken
      ? {
          botToken,
          botUserName: normalizeBotUserName(trimmed('TELEGRAM_BOT_USERNAME')),
          webhookUrl: trimmed('TELEGRAM_WEBHOOK_URL') || null,
          webhookSecret: webhookSecret || null,
        }
      : null,
    webOrigin: (
      trimmed('PUBLIC_WEB_ORIGIN') || 'http://localhost:5173'
    ).replace(/\/+$/, ''),
  };
  return cached;
}

/**
 * Test-only: clear the cache so the next notificationConfig() rereads env
 */
export function resetNotificationConfig(): void {
  cached = null;
}

/**
 * Builds an absolute in-app URL (the "在 Hoko 中查看" (View in Hoko) link in
 * Telegram messages)
 */
export function absoluteUrl(path: string | null | undefined): string {
  const { webOrigin } = notificationConfig();
  if (!path) return `${webOrigin}/notifications`;
  return `${webOrigin}${path}`;
}

/**
 * Whether Telegram will actually turn this URL into a link.
 *
 * For URLs it can't link, Telegram **silently drops the entity** rather than
 * erroring: the message still goes out with `ok: true`, but the returned
 * `entities` is an empty array, and the "在 Hoko 中查看" (View in Hoko) line
 * is unclickable plain text for the user. Verified (same bot, same message
 * format):
 *   http://localhost:5173/perps      → entities: []
 *   https://app.hoko.finance/perps   → entities: [{ type: 'text_link', … }]
 *
 * So in local dev (`PUBLIC_WEB_ORIGIN` defaults to localhost) that line is
 * never rendered — an unclickable "View in Hoko" is worse than none. With a
 * public domain configured the link renders as usual.
 *
 * The criterion is "does Telegram accept this host", not "can we reach it":
 * it never links loopback or private addresses (its servers are on the
 * public internet and couldn't reach them anyway); same for dotless short
 * hostnames.
 */
export function telegramLinkable(): boolean {
  try {
    const u = new URL(notificationConfig().webOrigin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname;
    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    if (host === '::1' || host === '[::1]' || host === '0.0.0.0') return false;
    // Loopback and RFC1918 private ranges
    if (/^127\./.test(host)) return false;
    if (/^10\./.test(host) || /^192\.168\./.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    // Telegram doesn't link intranet short names (no TLD) either
    return host.includes('.');
  } catch {
    return false;
  }
}
