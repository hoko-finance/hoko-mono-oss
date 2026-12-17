/**
 * Notification channels are forced off in the paper deployment (#1899).
 *
 * A paper api started with the live `.env` (or a copy of it) would
 * otherwise long-poll the **real** Telegram bot — its leader election runs
 * on the paper Redis, so it competes with the live api for the same
 * updates (seen in #1909's e2e) — and send Web Push / Telegram messages
 * about fake positions to real people. Doing it here, at the env layer,
 * rather than at each call site: `@hoko/notifications` reads `process.env`
 * lazily (its config.ts) and the Telegram adapter reads
 * `TELEGRAM_BOT_USERNAME` on its own, so blanking the variables is the one
 * place every reader goes through.
 *
 * Shared by api (#1899) and engine (#1900) — both send notifications
 * through the same `@hoko/notifications` readers, so one key list. Its own
 * subpath (`@hoko/paper-venue/env`) with **no imports on purpose** (the
 * one exception is the dependency-free `@hoko/schemas/paper-only` flag):
 * each app's env.ts runs this before parsing, without pulling the database
 * layer in, and tests can call it on a plain object.
 */

import { PAPER_ONLY_BUILD } from '@hoko/schemas/paper-only';

/** Every notification credential / channel switch the api's readers use. */
export const PAPER_SCRUBBED_NOTIFICATION_KEYS = [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_BOT_USERNAME',
  'TELEGRAM_WEBHOOK_URL',
  'TELEGRAM_WEBHOOK_SECRET_TOKEN',
  'VITE_VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'VAPID_SUBJECT',
  // Native iOS push (#2342): the same fake-positions-to-real-phones risk.
  // Any one missing turns the channel off; all are blanked for the log line
  'APNS_KEY_ID',
  'APNS_TEAM_ID',
  'APNS_KEY_P8',
  'APNS_KEY_PATH',
  'APNS_BUNDLE_ID',
] as const;

/** The same truthiness rule as env.ts's `HOKO_PAPER`. */
export function paperFlagOn(raw: string | undefined): boolean {
  if (PAPER_ONLY_BUILD) return true;
  const v = raw ?? '';
  return v === '1' || v.toLowerCase() === 'true';
}

/**
 * When `HOKO_PAPER` is on, sets every notification key in `target` to ''
 * (set rather than deleted: an empty value also wins over the root .env
 * loader, which only fills keys that are `undefined`). Returns the keys
 * that held a value, for the startup line. With the flag off it touches
 * nothing and returns [].
 */
export function scrubPaperNotificationEnv(
  target: Record<string, string | undefined>,
): string[] {
  if (!paperFlagOn(target.HOKO_PAPER)) return [];
  const had: string[] = [];
  for (const key of PAPER_SCRUBBED_NOTIFICATION_KEYS) {
    if ((target[key] ?? '').trim()) had.push(key);
    target[key] = '';
  }
  return had;
}
