/**
 * Paper mode forces notifications off at the env layer (#1899): with
 * HOKO_PAPER on, a token in the input env reaches neither the parsed api env
 * nor `@hoko/notifications` (which reads process.env itself); with the flag
 * off, nothing changes.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  notificationConfig,
  resetNotificationConfig,
} from '@hoko/notifications';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { envSchema } from './env';
import {
  PAPER_SCRUBBED_NOTIFICATION_KEYS,
  scrubPaperNotificationEnv,
} from './paper-env';

const TOKEN = '123456:paper-env-test-token-not-real';
const notifyEnv = {
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_BOT_USERNAME: 'SomeBot',
  VITE_VAPID_PUBLIC_KEY: 'vapid-public-test',
  VAPID_PRIVATE_KEY: 'vapid-private-test',
  VAPID_SUBJECT: 'mailto:test@example.com',
  APNS_KEY_ID: 'KEYID00000',
  APNS_TEAM_ID: 'TEAM000000',
  APNS_KEY_P8: 'not-a-real-p8-key',
  APNS_BUNDLE_ID: 'finance.hoko.terminal',
};

describe('scrubPaperNotificationEnv + envSchema', () => {
  test('flag on: every notification key is blanked and the parsed env has no token', () => {
    const input: Record<string, string | undefined> = {
      ...process.env,
      ...notifyEnv,
      HOKO_PAPER: '1',
    };
    const had = scrubPaperNotificationEnv(input);
    expect(had).toEqual(Object.keys(notifyEnv));
    for (const key of PAPER_SCRUBBED_NOTIFICATION_KEYS) {
      expect(input[key]).toBe('');
    }
    const parsed = envSchema.parse(input);
    expect(parsed.HOKO_PAPER).toBe(true);
    expect(parsed.TELEGRAM_BOT_TOKEN).toBe('');
  });

  test.skipIf(PAPER_ONLY_BUILD)(
    'flag off: input untouched, the parsed env keeps the token',
    () => {
      const input: Record<string, string | undefined> = {
        ...process.env,
        ...notifyEnv,
        HOKO_PAPER: '',
      };
      const before = { ...input };
      expect(scrubPaperNotificationEnv(input)).toEqual([]);
      expect(input).toEqual(before);
      expect(envSchema.parse(input).TELEGRAM_BOT_TOKEN).toBe(TOKEN);
    },
  );
});

describe('@hoko/notifications sees the scrubbed process.env', () => {
  const keys = [...PAPER_SCRUBBED_NOTIFICATION_KEYS, 'HOKO_PAPER'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetNotificationConfig();
  });

  const run = (paper: string) => {
    Object.assign(process.env, notifyEnv, { HOKO_PAPER: paper });
    scrubPaperNotificationEnv(process.env);
    resetNotificationConfig();
    return notificationConfig();
  };

  test('flag on: Telegram poller and push sender read as unconfigured', () => {
    const cfg = run('1');
    expect(cfg.telegram).toBeNull();
    expect(cfg.vapid).toBeNull();
    expect(cfg.apns).toBeNull();
  });

  test.skipIf(PAPER_ONLY_BUILD)('flag off: configured as before', () => {
    const cfg = run('');
    expect(cfg.telegram?.botToken).toBe(TOKEN);
    expect(cfg.vapid?.publicKey).toBe('vapid-public-test');
  });
});
