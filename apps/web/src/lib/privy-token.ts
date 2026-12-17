/**
 * Module-level holder for `getAccessToken` — the single entry point for
 * fetching the token in REST / WS / notifications.
 *
 * Why not import Privy's function of the same name directly: that one static
 * import drags the whole `@privy-io/react-auth` (along with the viem / ox /
 * solana / walletconnect wallet stack, about half the first-screen JS) into the
 * entry chunk, while a logged-out visitor's first screen only needs a static
 * login page (#1117). Privy now appears only in the lazily loaded
 * privy-bridge.tsx; this module waits for it to mount and then delegates.
 *
 * This module **must not import anything from Privy** (types excepted),
 * otherwise the lazy loading is wasted — the privy-lazy test in apps/web
 * guards this against the source.
 */

type TokenSource = () => Promise<string | null>;

let resolveSource: (source: TokenSource | null) => void = () => {};
const source = new Promise<TokenSource | null>((resolve) => {
  resolveSource = resolve;
});

/**
 * Called once after the bridge mounts PrivyProvider, handing over Privy's
 * getAccessToken. Passing null = the bridge failed to load (chunk 404 / network
 * blocked); from then on the token is always treated as unavailable. The
 * Promise only honors the first resolve, so repeated calls (StrictMode double
 * mount) have no side effects.
 */
export function providePrivyTokenSource(next: TokenSource | null): void {
  resolveSource(next);
}

/**
 * Get the current Privy access token (including renewal); null when logged out
 * or when the bridge failed to load.
 *
 * Calls before the bridge mounts **wait** instead of returning null right away:
 * AuthGate doesn't render the app shell before `ready`, so on the normal path
 * the bridge is long mounted by the time we get here; if a wait does happen,
 * all three callers have their own cap (api.ts's TOKEN_TIMEOUT_MS,
 * notifications' LEDGER_FETCH_TIMEOUT_MS, the WS server disconnecting after
 * 10s unauthenticated and then reconnecting), so hanging never blocks anyone
 * forever.
 */
export async function getAccessToken(): Promise<string | null> {
  const get = await source;
  return get ? get() : null;
}
