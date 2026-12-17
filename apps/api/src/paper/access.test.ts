/**
 * The paper api's `PAPER_ALLOWED_EMAILS` gate (#2350), on its own: unset /
 * listed / off the list / email lookup failed, and the two identities with
 * no email to look up (dev bypass, AUTH_MODE=local owner). That requireAuth
 * runs it before `/paper/ensure` is in access-ensure.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { paperNotAllowedError } from '@hoko/schemas';
import { LOCAL_OWNER_DID } from '../lib/local-auth';
import { devAuthDid } from '../middleware/auth';
import { createPaperAccessGate, PAPER_ALLOWED_EMAILS_ENV } from './access';

const ORIGINAL = process.env[PAPER_ALLOWED_EMAILS_ENV];

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env[PAPER_ALLOWED_EMAILS_ENV];
  else process.env[PAPER_ALLOWED_EMAILS_ENV] = ORIGINAL;
});

const DID = 'did:privy:paper-access-2350';

function gateWith(answer: string[] | null, local = false) {
  const asked: string[] = [];
  const gate = createPaperAccessGate(async (did) => {
    asked.push(did);
    return answer;
  }, local);
  return { gate, asked };
}

describe('PAPER_ALLOWED_EMAILS', () => {
  test.each([undefined, '', ' , '])(
    'unset / empty (%p) = everyone, without asking Privy',
    async (raw) => {
      if (raw === undefined) delete process.env[PAPER_ALLOWED_EMAILS_ENV];
      else process.env[PAPER_ALLOWED_EMAILS_ENV] = raw;
      const { gate, asked } = gateWith(['someone@x.io']);
      expect(await gate(DID)).toBeNull();
      expect(asked).toEqual([]);
    },
  );

  test('listed (case / spaces ignored) → allowed', async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = ' A@x.io , b@y.io';
    const { gate } = gateWith(['a@X.io']);
    expect(await gate(DID)).toBeNull();
  });

  test('a Google email on the list counts too', async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = 'g@y.io';
    const { gate } = gateWith(['other@x.io', 'g@y.io']);
    expect(await gate(DID)).toBeNull();
  });

  test('off the list → 403 paper_not_allowed', async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = 'a@x.io';
    const { gate } = gateWith(['outsider@x.io']);
    const rejection = await gate(DID);
    expect(rejection?.status).toBe(403);
    expect(paperNotAllowedError.parse(rejection?.body)).toEqual({
      error: 'paper_not_allowed',
    });
  });

  test('a person with no email at all → refused', async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = 'a@x.io';
    const { gate } = gateWith([]);
    expect((await gate(DID))?.status).toBe(403);
  });

  test('email lookup failed → refused, and asked again next time', async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = 'a@x.io';
    let answer: string[] | null = null;
    let calls = 0;
    const gate = createPaperAccessGate(async () => {
      calls++;
      return answer;
    }, false);
    expect((await gate(DID))?.status).toBe(403);
    answer = ['a@x.io'];
    expect(await gate(DID)).toBeNull();
    expect(calls).toBe(2);
  });

  test('AUTH_MODE=local owner is admitted with a list set (no Privy to ask)', async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = 'a@x.io';
    const { gate, asked } = gateWith(null, true);
    expect(await gate(LOCAL_OWNER_DID)).toBeNull();
    expect(asked).toEqual([]);
    // The exemption is for that identity in that mode only
    expect((await gateWith(null, false).gate(LOCAL_OWNER_DID))?.status).toBe(
      403,
    );
  });

  test('the dev bypass identity follows the shared allowlist rule', async () => {
    process.env[PAPER_ALLOWED_EMAILS_ENV] = 'a@x.io';
    const { gate } = gateWith(null);
    const { devFallbacksEnabled } = await import('../lib/env');
    // Admitted exactly when the dev bypass is on (email-allowlist.ts)
    expect((await gate(devAuthDid)) === null).toBe(devFallbacksEnabled);
  });
});
