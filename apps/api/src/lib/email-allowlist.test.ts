import { afterAll, describe, expect, it } from 'bun:test';
import { createEmailAllowlist } from './email-allowlist';

const KEY = 'EMAIL_ALLOWLIST_TEST_EMAILS';

describe('createEmailAllowlist', () => {
  afterAll(() => {
    delete process.env[KEY];
  });

  // The hosted Markets gate asks on every live page load, and Privy's
  // getUserById is strictly rate-limited: an empty list (nobody) must
  // answer without a lookup
  it('an empty list answers without looking up the email', async () => {
    const asked: string[] = [];
    const list = createEmailAllowlist(KEY, async (did) => {
      asked.push(did);
      return ['a@x.io'];
    });
    for (const raw of ['', ' , ']) {
      process.env[KEY] = raw;
      expect(await list.isAllowed('did:privy:someone')).toBe(false);
    }
    expect(asked).toEqual([]);

    process.env[KEY] = 'a@x.io';
    expect(await list.isAllowed('did:privy:someone')).toBe(true);
    expect(asked).toEqual(['did:privy:someone']);
  });

  it('a failed lookup is not allowed and not cached', async () => {
    let answer: string[] | null = null;
    let calls = 0;
    const list = createEmailAllowlist(KEY, async () => {
      calls++;
      return answer;
    });
    process.env[KEY] = 'a@x.io';
    expect(await list.isAllowed('did:privy:other')).toBe(false);
    answer = ['A@x.io'];
    expect(await list.isAllowed('did:privy:other')).toBe(true);
    expect(calls).toBe(2);
  });
});
