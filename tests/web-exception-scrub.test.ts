/**
 * Locks down redaction of frontend exception messages (before_send in
 * apps/web/src/lib/telemetry.ts).
 *
 * posthog-js puts exceptions in `$exception_list`, while before_send skipped
 * all `$`-prefixed properties wholesale to avoid touching PostHog's protocol
 * fields — so frontend exception messages were **not redacted at all**. The
 * server's posthog-node side had scrubException doing the same job all
 * along, while the frontend had nothing.
 *
 * This gap fails silently: normally exception messages contain no
 * credentials and nothing looks wrong; the day one does, plaintext goes
 * straight into a third-party dashboard. Hence mechanized here.
 *
 * Lives in the repo-root tests/ for the same reasons as
 * web-telemetry-policy.test.ts (web has no test setup).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Build-time constants are injected by vite's define; under bun they must be
// provided manually, or module evaluation throws
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
mock.module('posthog-js', () => ({
  default: { init: () => {}, capture: () => {} },
}));

const { scrubExceptionList } = await import('../apps/web/src/lib/telemetry');
const { forgetSecrets, registerSecret } = await import(
  '../packages/telemetry/src/redact'
);

beforeEach(() => forgetSecrets());

describe('$exception_list must be redacted', () => {
  test('long token shapes in exception messages are masked', () => {
    const props = {
      $exception_list: [
        {
          type: 'Error',
          value: 'okx auth failed: key=0123456789abcdef0123456789abcdef',
        },
      ],
    };
    scrubExceptionList(props);
    expect(props.$exception_list[0]?.value).toBe('okx auth failed: key=***');
  });

  test('registered credential material is masked (short passphrases miss the 24-char threshold; only this layer catches them)', () => {
    registerSecret('Hoko2026!');
    const props = {
      $exception_list: [{ type: 'Error', value: 'bad passphrase Hoko2026!' }],
    };
    scrubExceptionList(props);
    expect(props.$exception_list[0]?.value).toBe('bad passphrase ***');
  });

  /**
   * The server side tripped on this once: TOKEN_RE's character class includes
   * `/`, and an absolute path happens to look like "a 24+ char token", so
   * redacting everything turned filenames into `***.ts`, ruining the stack.
   */
  test('stack frames are untouched — redacting the whole thing would turn file names into ***', () => {
    const frames = [
      { filename: 'https://app.hoko.finance/assets/index-Chphai9M.js' },
    ];
    const props = {
      $exception_list: [
        { type: 'Error', value: 'boom', stacktrace: { frames } },
      ],
    };
    scrubExceptionList(props);
    expect(props.$exception_list[0]?.stacktrace.frames[0]?.filename).toBe(
      'https://app.hoko.finance/assets/index-Chphai9M.js',
    );
  });

  test('does nothing without $exception_list (regular analytics events as usual)', () => {
    const props: Record<string, unknown> = { exchange: 'okx' };
    scrubExceptionList(props);
    expect(props).toEqual({ exchange: 'okx' });
  });
});
