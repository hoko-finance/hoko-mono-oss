import { describe, expect, test } from 'bun:test';

/**
 * Two behaviors of the token holder (#1117): calls before the bridge mounts
 * **wait** for it rather than returning null on the spot (that would send a
 * logged-in user's first-screen requests without a token, costing a needless
 * round of 401 retries); after a failed bridge load hands over null, both
 * waiting and later calls get null instead of hanging until the caller's cap
 * timeout.
 *
 * Each test takes a fresh module instance: the holder is a module-level
 * singleton that only honors the first hand-over.
 */
async function freshHolder() {
  return import(`./privy-token?case=${Math.random()}`) as Promise<
    typeof import('./privy-token')
  >;
}

describe('privy-token', () => {
  test('calls before the bridge hands over wait, and are forwarded to Privy afterwards', async () => {
    const holder = await freshHolder();
    let settled = false;
    const pending = holder.getAccessToken().then((t) => {
      settled = true;
      return t;
    });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    holder.providePrivyTokenSource(async () => 'tok');
    expect(await pending).toBe('tok');
    expect(await holder.getAccessToken()).toBe('tok');
  });

  test('only the first handover counts (StrictMode double mount does not switch source)', async () => {
    const holder = await freshHolder();
    holder.providePrivyTokenSource(async () => 'first');
    holder.providePrivyTokenSource(async () => 'second');
    expect(await holder.getAccessToken()).toBe('first');
  });

  test('bridge fails to load: waiting and later callers all get null', async () => {
    const holder = await freshHolder();
    const pending = holder.getAccessToken();
    holder.providePrivyTokenSource(null);
    expect(await pending).toBeNull();
    expect(await holder.getAccessToken()).toBeNull();
  });
});
