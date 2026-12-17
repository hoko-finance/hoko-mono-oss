import { describe, expect, test } from 'bun:test';
import { fetchErrorCause } from './errors';

describe('fetchErrorCause (#676)', () => {
  test('keeps only name / message / code; drops path (with the full URL) and other fields', () => {
    // Shape copied from the TypeError Bun 1.4.2's fetch throws on connection
    // refused (tested)
    const raw = Object.assign(
      new TypeError(
        'Unable to connect. Is the computer able to access the url?',
      ),
      {
        code: 'ConnectionRefused',
        path: 'https://x.test/api/v2/public/auth?client_secret=s3cr3t',
        errno: 0,
      },
    );
    const safe = fetchErrorCause(raw);
    expect(safe?.name).toBe('TypeError');
    expect(safe?.message).toBe(raw.message);
    expect((safe as { code?: unknown }).code).toBe('ConnectionRefused');
    expect(Object.keys(safe ?? {}).sort()).toEqual(['code', 'name']);
    expect(Bun.inspect(safe).includes('s3cr3t')).toBe(false);
  });

  test('URLs in message replaced with <url> (UnexpectedRedirect text carries the full request URL)', () => {
    // Text copied verbatim from Bun 1.4.2 when redirect: 'error' hits a 302
    // (tested, #677)
    const raw = Object.assign(
      new TypeError(
        'UnexpectedRedirect fetching "https://www.okx.com/api/v5/account/config?apiKey=user-key-677". For more information, pass `verbose: true` in the second argument to fetch()',
      ),
      { code: 'UnexpectedRedirect' },
    );
    const safe = fetchErrorCause(raw);
    expect(safe?.message).toBe(
      'UnexpectedRedirect fetching "<url>". For more information, pass `verbose: true` in the second argument to fetch()',
    );
    expect((safe as { code?: unknown }).code).toBe('UnexpectedRedirect');
  });

  test('AbortError name kept (callers use it to pick the timeout message)', () => {
    const raw = new Error('The operation was aborted.');
    raw.name = 'AbortError';
    expect(fetchErrorCause(raw)?.name).toBe('AbortError');
  });

  test('non-Error causes are not attached (the string itself may be a URL)', () => {
    expect(fetchErrorCause('https://x.test/?client_secret=s3cr3t')).toBe(
      undefined,
    );
  });
});
