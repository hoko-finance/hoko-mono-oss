import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { captureError } from './capture';
import { resetTelemetryClient, scrubEventProperties } from './client';
import { resetTelemetryConfig, telemetryConfig } from './config';
import { scrubConsoleArgs } from './install';
import {
  forgetSecret,
  forgetSecrets,
  isSafeProperty,
  registerSecret,
  registerSecretsIn,
  scrubMeta,
  scrubSecrets,
  scrubTokens,
} from './redact';
import {
  isErrorReported,
  isReportingSuppressed,
  warnLocal,
  warnUnlessReported,
} from './reported';
import { fingerprintMessage, resetThrottle, shouldSend } from './throttle';

describe('throttling: one error flooding must not exhaust the quota', () => {
  beforeEach(() => resetThrottle());

  test('same fingerprint sends only one within 60s; suppressed counts carry over to the next one', () => {
    const t0 = 1_000_000;
    expect(shouldSend('fp', t0)).toMatchObject({ send: true, suppressed: 0 });
    for (let i = 0; i < 9; i++) {
      expect(shouldSend('fp', t0 + i * 1_000).send).toBe(false);
    }
    // After the window, let it through and faithfully carry the 9 suppressed
    // meanwhile — "the same error happened 10 times" is itself diagnostic and
    // must not just be dropped
    expect(shouldSend('fp', t0 + 61_000)).toMatchObject({
      send: true,
      suppressed: 9,
    });
  });

  test('global per-minute cap guards against fingerprint explosion (every message with an order id is a new fingerprint)', () => {
    const t0 = 2_000_000;
    let sent = 0;
    for (let i = 0; i < 200; i++) {
      if (shouldSend(`fp-${i}`, t0).send) sent++;
    }
    expect(sent).toBe(120);
    // Quota resets in the next minute, and last minute's dropped count rides
    // on the first event
    const next = shouldSend('fp-next', t0 + 60_001);
    expect(next.send).toBe(true);
    expect(next.globalDropped).toBe(80);
  });

  test('a persistently recurring fingerprint doubles its dedupe window each time, capped at 1 hour (#405: one bad account sent 1440 a day)', () => {
    const t0 = 3_000_000;
    const sentAt: number[] = [];
    // Once per second for 4 hours — the shape of "revoked key / missing IP
    // allowlist"
    for (let t = t0; t < t0 + 4 * 3_600_000; t += 1_000) {
      if (shouldSend('fp-stuck', t).send) sentAt.push(t);
    }
    const gaps = sentAt.slice(1).map((t, i) => (t - (sentAt[i] ?? 0)) / 1_000);
    expect(gaps.slice(0, 8)).toEqual([
      60, 120, 240, 480, 960, 1920, 3600, 3600,
    ]);
    // 6 in the first hour, then 1 per hour: 9 over 4 hours, versus 240 with a
    // fixed 60s window
    expect(sentAt.length).toBe(9);
  });

  test('allowed events carry the current window width; suppressed ones do not', () => {
    const t0 = 4_000_000;
    expect(shouldSend('fp-w', t0).windowMs).toBe(60_000);
    expect(shouldSend('fp-w', t0 + 30_000)).toMatchObject({
      send: false,
      windowMs: 0,
    });
    expect(shouldSend('fp-w', t0 + 60_000)).toMatchObject({
      send: true,
      suppressed: 1,
      windowMs: 120_000,
    });
  });

  test('a full quiet hour counts as recovered: a recurrence starts over at 60s as a new fault and is reported immediately', () => {
    const t0 = 5_000_000;
    let last = t0;
    for (let t = t0; t < t0 + 3_600_000; t += 1_000) {
      shouldSend('fp-heal', t);
      last = t;
    }
    // The window has backed off wide by now; reappear after a quiet hour
    const back = shouldSend('fp-heal', last + 3_600_000);
    expect(back).toMatchObject({ send: true, windowMs: 60_000 });
  });

  test('sporadic errors (more than 1 hour apart) are not slowed by backoff: each passes with a 60s window', () => {
    const t0 = 6_000_000;
    for (let i = 0; i < 4; i++) {
      expect(shouldSend('fp-rare', t0 + i * 2 * 3_600_000)).toMatchObject({
        send: true,
        windowMs: 60_000,
      });
    }
  });

  test('first report for a new account: another account hitting the same error for the first time within the shared window bypasses dedupe (#411)', () => {
    const t0 = 7_000_000;
    // Account a occupies this fingerprint's window first
    expect(shouldSend('fp-acct', t0, 'a')).toMatchObject({
      send: true,
      firstForSubject: true,
    });
    expect(shouldSend('fp-acct', t0 + 1_000, 'a').send).toBe(false);
    // b's first occurrence: always reported, carrying the 1 suppressed before
    expect(shouldSend('fp-acct', t0 + 2_000, 'b')).toMatchObject({
      send: true,
      suppressed: 1,
      firstForSubject: true,
    });
    // b's later occurrences merge into the shared window
    expect(shouldSend('fp-acct', t0 + 3_000, 'b').send).toBe(false);
    // Without an account (startup etc.) only the shared window applies, as
    // before
    expect(shouldSend('fp-acct', t0 + 4_000).send).toBe(false);
  });

  test('the first report of a new account does not move the shared backoff schedule', () => {
    const t0 = 8_000_000;
    const sentAt: number[] = [];
    for (let t = t0; t < t0 + 3_600_000; t += 1_000) {
      // A new account pops up every 5 minutes; the rest of the time the old
      // account keeps flooding
      const subject = (t - t0) % 300_000 === 150_000 ? `new-${t}` : 'stuck';
      const d = shouldSend('fp-mix', t, subject);
      // Record only the old account's sequence (its own first event is also
      // a first report, so filtering by firstForSubject won't do)
      if (d.send && subject === 'stuck') sentAt.push(t);
    }
    // The old account's sequence is still 60s, 2m, 4m… (new accounts' first
    // reports don't reset it)
    const gaps = sentAt.slice(1).map((t, i) => (t - (sentAt[i] ?? 0)) / 1_000);
    expect(gaps.slice(0, 4)).toEqual([60, 120, 240, 480]);
  });

  test('the same account recurring after a full quiet hour counts as a first report again', () => {
    const t0 = 9_000_000;
    shouldSend('fp-back', t0, 'a');
    // Another account keeps flooding so the shared window stays open
    for (let t = t0; t <= t0 + 2 * 3_600_000; t += 60_000) {
      shouldSend('fp-back', t, 'other');
    }
    const d = shouldSend('fp-back', t0 + 2 * 3_600_000 + 1_000, 'a');
    expect(d).toMatchObject({ send: true, firstForSubject: true });
  });

  test('the first report of a new account is still bound by the global per-minute cap', () => {
    const t0 = 10_000_000;
    let sent = 0;
    for (let i = 0; i < 200; i++) {
      if (shouldSend('fp-storm', t0, `acct-${i}`).send) sent++;
    }
    expect(sent).toBe(120);
  });

  test('message normalization: the same sentence with different parameters maps to one fingerprint', () => {
    expect(fingerprintMessage('order 123 failed: 4.5')).toBe(
      fingerprintMessage('order 456 failed: 9.125'),
    );
    // Same for uuid / hash shapes; otherwise every order is a new fingerprint
    // and dedupe does nothing
    expect(fingerprintMessage('run 0a1b2c3d4e5f stuck')).toBe(
      fingerprintMessage('run f9e8d7c6b5a4 stuck'),
    );
    // Different wording is still a different fingerprint
    expect(fingerprintMessage('order 1 failed')).not.toBe(
      fingerprintMessage('order 1 cancelled'),
    );
  });
});

describe('account_id allowed: our row ids are not masked, but only standard uuids qualify (#411)', () => {
  test('uuids pass unchanged, other shapes do not', () => {
    expect(
      isSafeProperty('account_id', 'b70dca9b-344c-4afc-b9ea-30340f1739cd'),
    ).toBe(true);
    // 32-char hex is the shape of an OKX/Bitget Secret; it must never ride
    // out under this key
    expect(isSafeProperty('account_id', 'a'.repeat(32))).toBe(false);
    expect(isSafeProperty('account_id', 'acct_1')).toBe(false);
    expect(isSafeProperty('account_id', 42)).toBe(false);
  });
});

describe('one failure is reported only once (#405)', () => {
  const realWarn = console.warn;
  afterEach(() => {
    console.warn = realWarn;
  });

  /**
   * Records, per console.warn call, whether the hook was in "log only" mode
   */
  function spyWarn(): Array<{ text: string; suppressed: boolean }> {
    const calls: Array<{ text: string; suppressed: boolean }> = [];
    console.warn = (...args: unknown[]) => {
      calls.push({
        text: String(args[0]),
        suppressed: isReportingSuppressed(),
      });
    };
    return calls;
  }

  test('error objects passed through captureError are marked reported — including throttled ones (marked even when disabled)', () => {
    const err = new Error('deribit auth failed: 13009');
    expect(isErrorReported(err)).toBe(false);
    captureError(err, { source: 'exchange' });
    expect(isErrorReported(err)).toBe(true);
  });

  test('recognized along the cause chain: an error wrapped and rethrown also counts as reported', () => {
    const inner = new Error('inner');
    captureError(inner);
    const outer = new Error('sync failed', { cause: inner });
    expect(isErrorReported(outer)).toBe(true);
    // Another object with the same message doesn't count — dedupe is by
    // object, not by text
    expect(isErrorReported(new Error('inner'))).toBe(false);
    expect(isErrorReported('inner')).toBe(false);
  });

  test('warnUnlessReported: reported ones only go to stdout, unreported ones are reported via the hook as usual', () => {
    const calls = spyWarn();
    const reported = new Error('reported');
    captureError(reported);
    warnUnlessReported(reported, '[option-sync] failed account=a: reported');
    warnUnlessReported(
      new Error('db down'),
      '[option-sync] failed account=a: db',
    );
    expect(calls).toEqual([
      { text: '[option-sync] failed account=a: reported', suppressed: true },
      { text: '[option-sync] failed account=a: db', suppressed: false },
    ]);
    // Suppression applies only during that one call and doesn't leak into
    // later logs
    expect(isReportingSuppressed()).toBe(false);
  });

  test('warnLocal throwing does not leave the suppression state in the process', () => {
    console.warn = () => {
      throw new Error('stdout broken');
    };
    expect(() => warnLocal('x')).toThrow('stdout broken');
    expect(isReportingSuppressed()).toBe(false);
  });
});

describe('redaction: secret material must never leave the process with an event', () => {
  test('sensitive key names are masked whole; other long token shapes are masked too', () => {
    const meta = {
      apiKey: 'abc',
      passphrase: 'x',
      note: 'sig=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==',
      symbol: 'BTC-USDT',
      nested: { secret: 'y', code: '51010' },
    };
    expect(scrubMeta(meta)).toEqual({
      apiKey: '***',
      passphrase: '***',
      // Value masked, but **the field name `sig=` stays**: `=` has been moved
      // out of TOKEN_RE's body character class and is swallowed only as
      // trailing base64 padding (otherwise it'd become a meaningless `***`)
      note: 'sig=***',
      // Short strings (symbol, error codes) stay as is, or logs are unreadable
      symbol: 'BTC-USDT',
      nested: { secret: '***', code: '51010' },
    });
  });

  test('scrubTokens only masks contiguous token shapes of 24+ chars', () => {
    expect(scrubTokens('code=51010 ok')).toBe('code=51010 ok');
    expect(scrubTokens('key=0123456789abcdef0123456789abcdef')).toBe('key=***');
  });

  test('field names must not be swallowed along with values — otherwise the dashboard shows only a lone ***', () => {
    // Regression: `=` used to share a character class with alphanumerics,
    // so `field=value` got glued into one token and masked wholesale. In a
    // real audit log two field names vanished along with their values,
    // leaving the reader no way to tell what those two *** used to be. This
    // test uses the non-allowlisted `note=` (value masked, field name kept) —
    // uuids of allowlisted fields are now kept as is, see the next group
    const line =
      'perp order placed note=3f8a1c2e-9b4d-4a1f-8e6c-7d2b5a9f1e3c clOrdId=hk8f3a2b1c9d4e exOrdId=1234567890123456789 symbol=BTC-USDT-SWAP';
    expect(scrubTokens(line)).toBe(
      // uuid masked, but the field names, the exchange order id (19 chars,
      // below the threshold) and symbol all stay
      'perp order placed note=*** clOrdId=hk8f3a2b1c9d4e exOrdId=1234567890123456789 symbol=BTC-USDT-SWAP',
    );
  });

  test('row ids in audit logs must survive — masked, there is no telling whose order it was', () => {
    // Regression: the console hook reports the whole log line as a string,
    // and every inline uuid (36 chars) got masked. On this event they have
    // no second carrier (ALS holds only trace_id, distinct_id falls back to
    // service:api), so the dashboard shows two lonely ***
    const line =
      '[order] place failed user=8f14e45f-ceea-467a-9a3e-1b2c3d4e5f60 order=3f8a1c2e-9b4d-4a11-8f2c-77aa0c1d2e3f outcome=rejected';
    expect(scrubTokens(line)).toBe(line);
    // Other row ids covered by the list are kept too
    expect(scrubTokens('account=550e8400-e29b-41d4-a716-446655440000')).toBe(
      'account=550e8400-e29b-41d4-a716-446655440000',
    );
  });

  test('exemption keys on the field name: names off the list and non-uuid values are always masked', () => {
    const uuid = '8f14e45f-ceea-467a-9a3e-1b2c3d4e5f60';
    // ① Non-allowlisted field name — OKX's apiKey is itself uuid-shaped; this
    //    is the one that must be blocked
    expect(scrubTokens(`apiKey=${uuid}`)).toBe('apiKey=***');
    expect(scrubTokens(`note=${uuid}`)).toBe('note=***');
    // ② Allowlisted but the value isn't a uuid: exchange Secrets are 32-char
    //    hex; relaxing to "bounded identifier" would let this exemption carry
    //    them out verbatim
    expect(scrubTokens('account=0123456789abcdef0123456789abcdef')).toBe(
      'account=***',
    );
    // ③ Anything with base64 padding can't be a row id
    expect(scrubTokens('order=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==')).toBe(
      'order=***',
    );
    // ④ Not in "fieldName=" form (no preceding equals sign): masked
    expect(scrubTokens(`order ${uuid}`)).toBe('order ***');
  });

  test('long snake_case field name + equals sign still exempt (exemption checks the body only, not the trailing equals sign)', () => {
    expect(scrubTokens('global_dropped_last_window=0')).toBe(
      'global_dropped_last_window=0',
    );
  });

  test('snake_case business enums must be exempt — otherwise the "why was it rejected" dimension becomes all ***', () => {
    // Regression: `_` is in TOKEN_RE's character class, and reject codes
    // over 24 chars used to be masked wholesale
    for (const code of [
      'inverse_contract_not_supported',
      'trade_permission_missing',
      'insufficient_margin',
      'clear_confirm_required',
    ]) {
      expect(scrubTokens(code)).toBe(code);
    }
    expect(
      scrubMeta({ reject_reason: 'inverse_contract_not_supported' }),
    ).toEqual({ reject_reason: 'inverse_contract_not_supported' });
  });

  test('SCREAMING_SNAKE reject codes are exempt too — exchange reject reasons are uppercase', () => {
    // Regression: with only lowercase exempt, uppercase reject codes of 24+
    // chars were masked wholesale, wiping out both the frontend funnel
    // event's error_code and reject_reason= in log text
    for (const code of [
      'OPTION_TRADING_NOT_ACTIVATED',
      'DUPLICATE_CLIENT_ORDER_ID',
      'PLAN_MARGIN_MODE_UNSUPPORTED',
      'ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP',
      'ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE',
    ]) {
      expect(scrubTokens(code)).toBe(code);
      expect(scrubTokens(`reject_reason=${code}`)).toBe(
        `reject_reason=${code}`,
      );
    }
    expect(scrubMeta({ error_code: 'OPTION_TRADING_NOT_ACTIVATED' })).toEqual({
      error_code: 'OPTION_TRADING_NOT_ACTIVATED',
    });
  });

  test('mixed case is not an identifier — the norm for base64 secret material, still masked', () => {
    // The two exemption branches must each stay pure: merging them into one
    // case-insensitive rule opens a hole for base64
    for (const secret of [
      'Ab_cDeFgHiJkLmNoPqRsTuVwXyZ012345',
      'sk_LiveAbCdEfGhIjKlMnOpQrStUvWx',
    ]) {
      expect(scrubTokens(secret)).toBe('***');
    }
  });

  test('trace_id must pass unchanged — masked, frontend and backend can no longer be correlated', () => {
    // Regression: both forms of trace_id are inherently token-shaped — api's
    // randomUUID() (36 chars) and the frontend idempotency key
    // randomUUID().replace(/-/g,'') (32-char hex), and **both used to be
    // masked as `***`**. So every event's trace_id was the same literal,
    // searching by it matched every event, and the whole purpose of the
    // middleware/trace.ts middleware was defeated
    for (const id of [
      '550e8400-e29b-41d4-a716-446655440000',
      '111be7b23d7a46df9649a2ce1c9088fc',
    ]) {
      expect(scrubMeta({ trace_id: id })).toEqual({ trace_id: id });
    }
  });

  test('error_type must pass unchanged — otherwise the three class names most worth monitoring are lost', () => {
    // Regression: 24 chars is the threshold, and these three class names
    // just cross it
    for (const name of [
      'ExchangeUnavailableError', // 24
      'AuthTokenUnavailableError', // 25
      'CredentialsUnreadableError', // 26
    ]) {
      expect(scrubMeta({ error_type: name })).toEqual({ error_type: name });
    }
  });

  test('the allowlist is not a backdoor: right key name but a value that does not look like an identifier is still masked', () => {
    // Shape check as a fallback — in case someone someday puts something
    // else under these two keys
    expect(scrubMeta({ trace_id: 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==' })).toEqual(
      { trace_id: '***' },
    );
    // Over TRACE_ID_RE's 64-char limit: not exempt
    expect(scrubMeta({ trace_id: 'a'.repeat(65) })).toEqual({
      trace_id: '***',
    });
    // Sensitive key names take precedence; the allowlist can't rescue them
    expect(scrubMeta({ trace_id: 'ok-1', apiKey: 'ok-1' })).toEqual({
      trace_id: 'ok-1',
      apiKey: '***',
    });
  });

  test('narrow exemption: real secret material still masked', () => {
    // hex has no underscores / base64 mixes case and has +/= / uuid is
    // `-`-separated: none matches the identifier shape
    expect(scrubTokens('0123456789abcdef0123456789abcdef')).toBe('***');
    expect(scrubTokens('Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==')).toBe('***');
    expect(scrubTokens('550e8400-e29b-41d4-a716-446655440000')).toBe('***');
    // Underscore strings with mixed-in uppercase aren't exempt either
    expect(scrubTokens('Secret_Key_Material_12345678')).toBe('***');
  });
});

describe('exact-value scrubbing: credential material the process has seen must never go outbound', () => {
  beforeEach(() => forgetSecrets());

  /**
   * The whole reason this layer exists: passphrases are **user-chosen**, too
   * short to reach the 24-char threshold, so the pattern layer can't mask a
   * single char. And exchanges do echo them (the OKX 50105 family).
   */
  test('a short passphrase (beyond reach of the pattern layer) is scrubbed too', () => {
    registerSecret('Hoko2026!');
    expect(
      scrubTokens('okx auth failed 50105: passphrase Hoko2026! is wrong'),
    ).toBe('okx auth failed 50105: passphrase *** is wrong');
    // Before registration it went out verbatim — exactly the behavior before
    // this layer was added
    forgetSecrets();
    expect(scrubTokens('passphrase Hoko2026! is wrong')).toBe(
      'passphrase Hoko2026! is wrong',
    );
  });

  test('the registry collects recursively by credential key name, no per-field listing needed', () => {
    registerSecretsIn({
      exchange: 'okx',
      apiKey: 'aaaaaaaa-1111-2222-3333-444444444444',
      apiSecret: 'SECRET-VALUE-32-CHARS-LONG-XXXXX',
      nested: { passphrase: 'PassPhrase1' },
      symbol: 'BTC-USDT', // not a credential key: registering it would mask every symbol
    });
    expect(scrubSecrets('key=aaaaaaaa-1111-2222-3333-444444444444')).toBe(
      'key=***',
    );
    expect(scrubSecrets('sec=SECRET-VALUE-32-CHARS-LONG-XXXXX')).toBe(
      'sec=***',
    );
    expect(scrubSecrets('pass=PassPhrase1')).toBe('pass=***');
    expect(scrubSecrets('symbol=BTC-USDT')).toBe('symbol=BTC-USDT');
  });

  test('longest first: a short string ahead would split a long one, leaving a plaintext tail', () => {
    registerSecret('abcdef');
    registerSecret('abcdefghijkl');
    expect(scrubSecrets('v=abcdefghijkl')).toBe('v=***');
  });

  test('regex metacharacters are taken literally (passphrases with . * + are common)', () => {
    registerSecret('a.b*c+d?e');
    expect(scrubSecrets('pass=a.b*c+d?e')).toBe('pass=***');
    expect(scrubSecrets('pass=aXbYcZdWe')).toBe('pass=aXbYcZdWe');
  });

  test('values that are too short are not collected — otherwise every identical few letters in the logs would be masked', () => {
    registerSecret('abc');
    registerSecret('');
    registerSecret(undefined);
    expect(scrubSecrets('abc def abc')).toBe('abc def abc');
  });

  test('the registry is bounded with LRU eviction: an entry in constant use is not pushed out by newcomers (#681)', () => {
    registerSecret('hot-secret-in-use');
    for (let i = 0; i < 1100; i++) {
      registerSecret(`secret-value-${i}`);
      // Keep "re-decrypting" the hot one along the way — re-registering
      // moves it to the tail
      if (i % 100 === 0) registerSecret('hot-secret-in-use');
    }
    expect(scrubSecrets('v=secret-value-1099')).toBe('v=***');
    expect(scrubSecrets('v=hot-secret-in-use')).toBe('v=***');
    // The least recently used one gets evicted
    expect(scrubSecrets('v=secret-value-0')).toBe('v=secret-value-0');
  });

  test('structured meta goes through this layer too (scrubMeta string values end up in scrubTokens)', () => {
    registerSecret('Hoko2026!');
    expect(scrubMeta({ note: 'passphrase=Hoko2026!' })).toEqual({
      note: 'passphrase=***',
    });
  });
});

describe('sensitive key names: signatures and auth headers count as credential material', () => {
  test('signature / Authorization / Cookie values are always masked whole', () => {
    expect(
      scrubMeta({
        'OK-ACCESS-SIGN': 'abc',
        okAccessSign: 'abc',
        signature: 'abc',
        Authorization: 'Bearer abc',
        cookie: 'sid=abc',
        mnemonic: 'word word word',
      }),
    ).toEqual({
      'OK-ACCESS-SIGN': '***',
      okAccessSign: '***',
      signature: '***',
      Authorization: '***',
      cookie: '***',
      mnemonic: '***',
    });
  });

  test('`sign` matches only as a suffix: words like signal / assigned are unaffected', () => {
    expect(scrubMeta({ signal: 'aborted', assignedTo: 'engine' })).toEqual({
      signal: 'aborted',
      assignedTo: 'engine',
    });
  });
});

describe('switch: when not to report', () => {
  const snapshot = { ...process.env };
  /**
   * The reset must happen **both before and after**; the `afterEach` half
   * isn't decorative symmetry.
   *
   * This block changes both `process.env` and the process-level cache of
   * `telemetryConfig()`, and a `bun test` run shares one process and one
   * module registry. Resetting only in `beforeEach` means **nobody cleans up
   * after the last test**: the rest of the run then executes on
   * `NODE_ENV=development` + `POSTHOG_PROJECT_TOKEN=phc_x` + the cached
   * `enabled: true`.
   *
   * The consequences show up not in this file but dozens of files away: the
   * adapter layer's `NormalizedError` base constructor does
   * `queueMicrotask(captureError)` (core/errors.ts), so every exchange
   * rejection under test really gets queued for PostHog, and every 20 events
   * or 10s a real request goes to `https://us.i.posthog.com/batch/`, with
   * failures retried per the SDK's backoff. These **stray in-flight
   * requests** land in other tests' stubs on `globalThis.fetch` and get
   * counted as that path's own calls — on CI this showed up as two Deribit
   * tests occasionally failing together ("get_instruments called only once"
   * became twice, `{auths:1,calls:1}` became `calls:2`), while locally it
   * stayed green no matter how many runs, because the local run finished
   * before any flush.
   *
   * The client is reset too: once config flips to enabled, the real client
   * built by `telemetryClient()` is a singleton locked by the `created` flag,
   * and clearing the config alone won't replace it.
   */
  const restore = () => {
    process.env = { ...snapshot };
    resetTelemetryConfig();
    resetTelemetryClient();
  };
  beforeEach(restore);
  afterEach(restore);

  test('no token configured = no-op (must run locally without it)', () => {
    process.env.POSTHOG_PROJECT_TOKEN = '';
    process.env.NODE_ENV = 'production';
    expect(telemetryConfig().enabled).toBe(false);
  });

  test('TELEMETRY_DISABLED=1 forces it off', () => {
    process.env.POSTHOG_PROJECT_TOKEN = 'phc_x';
    process.env.NODE_ENV = 'production';
    process.env.TELEMETRY_DISABLED = '1';
    expect(telemetryConfig().enabled).toBe(false);
  });

  test('NODE_ENV=test turns it off automatically — expected errors in tests must not reach the production project', () => {
    process.env.POSTHOG_PROJECT_TOKEN = 'phc_x';
    process.env.NODE_ENV = 'test';
    expect(telemetryConfig().enabled).toBe(false);
  });

  test('dev environments with a token configured **report as usual**: off by default, nobody could verify it works', () => {
    process.env.POSTHOG_PROJECT_TOKEN = 'phc_x';
    process.env.NODE_ENV = 'development';
    process.env.TELEMETRY_DISABLED = '';
    const cfg = telemetryConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.environment).toBe('development');
  });
});

describe('outbound event redaction: scrub clean without wiping the stack', () => {
  const event = () => ({
    source: 'perp-order',
    apiSecret: 'should-be-masked',
    error_message: 'boom',
    $exception_list: [
      {
        type: 'Error',
        value: 'sign failed key=0123456789abcdef0123456789abcdef',
        stacktrace: {
          type: 'raw',
          frames: [
            {
              filename: '/Users/dev/hoko-mono/apps/api/src/lib/perp-order.ts',
              function: 'submitPerpOrder',
              lineno: 412,
              in_app: true,
              context_line: '  const sig = sign(secret);',
              pre_context: ['function submitPerpOrder() {', '  // …'],
              post_context: ['}'],
            },
          ],
        },
      },
    ],
  });

  test('ordinary properties masked as usual', () => {
    const out = scrubEventProperties(event());
    expect(out.apiSecret).toBe('***');
    expect(out.source).toBe('perp-order');
  });

  test('stack filename / lineno must be preserved unchanged', () => {
    // Regression: properties used to go through scrubMeta wholesale, and
    // TOKEN_RE's character class includes `/`, so an absolute path looked
    // exactly like a "24+ char token" and was masked to `***.ts` — errors
    // couldn't be traced to a file and PostHog's grouping collapsed into one
    // blob
    const frame = (
      (scrubEventProperties(event()).$exception_list as any)[0].stacktrace
        .frames as any[]
    )[0];
    expect(frame.filename).toBe(
      '/Users/dev/hoko-mono/apps/api/src/lib/perp-order.ts',
    );
    expect(frame.function).toBe('submitPerpOrder');
    expect(frame.lineno).toBe(412);
  });

  test('source lines around the failing line are kept (no longer eaten into [depth-limit] by the scrubMeta depth cap)', () => {
    const frame = (
      (scrubEventProperties(event()).$exception_list as any)[0].stacktrace
        .frames as any[]
    )[0];
    expect(frame.pre_context).toEqual([
      'function submitPerpOrder() {',
      '  // …',
    ]);
    expect(frame.post_context).toEqual(['}']);
    expect(frame.context_line).toBe('  const sig = sign(secret);');
  });

  test('secret material in exception messages is still masked', () => {
    const ex = (scrubEventProperties(event()).$exception_list as any)[0];
    expect(ex.value).toBe('sign failed key=***');
  });

  test('trace_id / error_type on outbound events are carried unchanged', () => {
    // scrubEventProperties is the last line and goes through scrubMeta — the
    // exemption for these two keys must survive all the way to egress, or
    // everything before it is wasted
    const out = scrubEventProperties({
      trace_id: '550e8400-e29b-41d4-a716-446655440000',
      error_type: 'ExchangeUnavailableError',
      apiSecret: 'nope',
    });
    expect(out.trace_id).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(out.error_type).toBe('ExchangeUnavailableError');
    expect(out.apiSecret).toBe('***');
  });

  test('non-exception events never gain a $exception_list key out of nowhere', () => {
    expect('$exception_list' in scrubEventProperties({ a: 1 })).toBe(false);
  });
});

/**
 * stdout scrubbing (#678): regardless of whether reporting is enabled, log /
 * info / debug / warn / error are all hooked, and object and Error arguments
 * are scrubbed too. Triggered by #676: Deribit's client_secret, inside a
 * fetch error's `path` field, was printed whole to stdout via
 * `console.error(…, err)` — while the previous scrubbing touched only string
 * arguments and was installed only when reporting was enabled.
 */
describe('stdout scrubbing: console arguments (#678)', () => {
  const SECRET = 'FAKE-SECRET-678-do-not-print';
  beforeEach(() => forgetSecrets());
  afterEach(() => forgetSecrets());

  test('empty registry: returns the same array unchanged, no formatting at all', () => {
    const args = ['x', { a: 1 }];
    expect(scrubConsoleArgs(args)).toBe(args);
  });

  test('scrubs strings, nested objects, and enumerable fields along the cause chain of an Error', () => {
    registerSecret(SECRET);
    const err = new Error('deribit request failed: public/auth', {
      cause: Object.assign(new TypeError('Unable to connect'), {
        code: 'ConnectionRefused',
        path: `https://x.test/api/v2/public/auth?client_secret=${SECRET}`,
      }),
    });
    const out = scrubConsoleArgs([
      `leak ${SECRET}`,
      { deep: { deeper: { v: SECRET } } },
      err,
    ]);
    const printed = out
      .map((a) => (typeof a === 'string' ? a : Bun.inspect(a)))
      .join('\n');
    expect(printed).not.toContain(SECRET);
    expect(printed).toContain('***');
    // After the Error is replaced with scrubbed text, the debugging info is
    // still there
    expect(String(out[2])).toContain('deribit request failed: public/auth');
    expect(String(out[2])).toContain('ConnectionRefused');
  });

  test('objects without credentials are handed back unchanged (same reference: colors, %o and other placeholders still work)', () => {
    registerSecret(SECRET);
    const obj = { symbol: 'BTC-USDT-PERP', qty: 1 };
    const err = new Error('nothing secret here');
    const out = scrubConsoleArgs(['%o', obj, err, 42, null, undefined]);
    expect(out[1]).toBe(obj);
    expect(out[2]).toBe(err);
    expect(out.slice(3)).toEqual([42, null, undefined]);
  });
});

describe('stdout scrubbing: installed even when reporting is off (#678, measured in a subprocess)', () => {
  const SECRET = 'FAKE-SECRET-678-subprocess';
  const run = async (body: string) => {
    const proc = Bun.spawn(
      [
        'bun',
        '-e',
        `import { installErrorTelemetry, registerSecret } from '${import.meta.dir}/index.ts';
installErrorTelemetry({ service: 'api' });
registerSecret('${SECRET}');
${body}`,
      ],
      {
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'development',
          POSTHOG_PROJECT_TOKEN: '',
          TELEMETRY_DISABLED: '1',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out: stdout + stderr, code };
  };

  test('log / info / debug / warn / error: both string and object arguments scrubbed', async () => {
    const { out, code } = await run(`
console.log('log ${SECRET}');
console.info({ k: '${SECRET}' });
console.debug('debug', ['${SECRET}']);
console.warn('warn ${SECRET}');
console.error('error', new Error('e', { cause: Object.assign(new TypeError('t'), { path: 'https://x.test/?s=${SECRET}' }) }));
`);
    expect(code).toBe(0);
    expect(out).not.toContain(SECRET);
    expect(out.match(/\*\*\*/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
  });

  test('uncaught exception: printed through the takeover (scrubbed), process still exits with 1', async () => {
    const { out, code } = await run(`
setTimeout(() => {
  throw Object.assign(new Error('boom'), { path: 'https://x.test/?s=${SECRET}' });
}, 0);
`);
    expect(code).toBe(1);
    expect(out).toContain('boom');
    expect(out).not.toContain(SECRET);
  });
});

/**
 * Gaps in the redaction registry (#681): encoded variants, bg_ apiKey
 * exempted by the snake rule, the client_id key name, and withdrawal of
 * scoped temporary registrations.
 */
describe('redaction table gaps (#681)', () => {
  beforeEach(() => forgetSecrets());
  afterEach(() => forgetSecrets());

  test('JSON-escaped and URL-encoded spellings are scrubbed too (OKX passphrases always contain symbols)', () => {
    const pass = 'Ab1!"x\\yz9';
    registerSecret(pass);
    expect(scrubSecrets(JSON.stringify({ passphrase: pass }))).not.toContain(
      JSON.stringify(pass).slice(1, -1),
    );
    expect(scrubSecrets(`p=${encodeURIComponent(pass)}`)).toBe('p=***');
    expect(scrubSecrets(`p=${pass}`)).toBe('p=***');
  });

  test('Bitget apiKey (bg_<32 hex chars>) is masked by the pattern layer even when unregistered', () => {
    const key = `bg_${'0123456789abcdef'.repeat(2)}`;
    expect(scrubTokens(`key=${key}`)).toBe('key=***');
    // Our own enum codes stay exempt as before
    expect(scrubTokens('reason=inverse_contract_not_supported')).toBe(
      'reason=inverse_contract_not_supported',
    );
    expect(scrubTokens('code=ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP')).toBe(
      'code=ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP',
    );
  });

  test('Hoko API Keys (hk_…, #2182) are masked by their prefix, even when the random part looks like a snake_case code', () => {
    const random = 'Q2xhdWRlLWNvZGUtcmVhZHMtdHJhZGVzLWZvci1yZXZp';
    expect(scrubTokens(`Authorization: Bearer hk_${random.slice(0, 43)}`)).toBe(
      'Authorization: Bearer ***',
    );
    // All-lowercase random part: TOKEN_RE alone would exempt it as one of
    // our snake_case codes
    const lower = `hk_${'abcdefghij_klmnopqrst_uvwxyz0123_456789abcd'}`;
    expect(lower).toHaveLength(46);
    expect(scrubTokens(`key ${lower} rejected`)).toBe('key *** rejected');
    // A truncated key is still masked
    expect(scrubTokens(`hk_${random.slice(0, 25)}`)).toBe('***');
    // The 12-char display prefix the user sees in their list stays readable
    expect(scrubTokens('prefix=hk_AbCdEfGhI')).toBe('prefix=hk_AbCdEfGhI');
    expect(scrubMeta({ note: `hk_${lower.slice(3)}` })).toEqual({
      note: '***',
    });
  });

  test('OAuth access / refresh tokens and codes (hkoa_ / hkor_ / hkoc_, #2201) are masked by their prefix', () => {
    // All-lowercase random parts: the shape TOKEN_RE would exempt
    const body = 'abcdefghij_klmnopqrst_uvwxyz0123_456789abcd';
    expect(body).toHaveLength(43);
    for (const prefix of ['hkoa_', 'hkor_', 'hkoc_']) {
      expect(scrubTokens(`Authorization: Bearer ${prefix}${body}`)).toBe(
        'Authorization: Bearer ***',
      );
      expect(scrubMeta({ note: `${prefix}${body}` })).toEqual({ note: '***' });
      // Truncated still masked
      expect(scrubTokens(`${prefix}${body.slice(0, 22)}`)).toBe('***');
    }
    // A code inside a logged callback URL
    expect(
      scrubTokens(
        `GET https://example.com/cb?code=hkoc_${body}&state=xyz&iss=https%3A%2F%2Fapp.hoko.finance`,
      ),
    ).toBe(
      'GET https://example.com/cb?code=***&state=xyz&iss=https%3A%2F%2Fapp.hoko.finance',
    );
  });

  test('client_id as a whole key name counts as a credential; clientOrderId / client_ref unaffected', () => {
    expect(
      scrubMeta({
        client_id: 'hz8EabcD',
        clientOrderId: 'c1',
        client_ref: 'r',
      }),
    ).toEqual({ client_id: '***', clientOrderId: 'c1', client_ref: 'r' });
  });

  test('registerSecretsIn returns the newly added values; forgetSecret withdraws only those', () => {
    registerSecret('already-there-1');
    const added = registerSecretsIn({
      apiKey: 'already-there-1',
      passphrase: 'fresh-pass-681',
    });
    expect(added).toEqual(['fresh-pass-681']);
    for (const v of added) forgetSecret(v);
    expect(scrubSecrets('already-there-1 fresh-pass-681')).toBe(
      '*** fresh-pass-681',
    );
  });
});
