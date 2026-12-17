import {
  getAccessToken,
  PrivyProvider,
  type User,
  usePrivy,
} from '@privy-io/react-auth';
import { useEffect } from 'react';
import { publishPrivyAuth } from '@/lib/auth';
import { providePrivyTokenSource } from '@/lib/privy-token';
import { loginMethods } from '@/platform';
import { useUiStore } from '@/stores/ui';

/**
 * Privy's **only** foothold in web (#1117), loaded solely via the dynamic
 * import in providers.tsx.
 *
 * The cost of a static import: `@privy-io/react-auth` plus the viem / ox /
 * solana / walletconnect / coinbase sdk it pulls in make up about half the
 * first screen's modulepreload (~600 kB gzip), while a signed-out visitor's
 * first screen is just a static login page (the #1114 analysis). So
 * PrivyProvider no longer wraps the whole app tree but mounts alongside it:
 * it only handles the login modal and session, handing results out through
 * two exits —
 * - auth state: `publishPrivyAuth` → the store in lib/auth.ts → `useAuth`;
 * - access token: `providePrivyTokenSource` → `getAccessToken` in
 *   lib/privy-token.ts.
 * Apart from these two, no component in the app reads Privy's context, so it
 * needn't be an ancestor.
 */
export function PrivyBridge({ appId }: { appId: string }) {
  // The login modal follows the app theme: the login page is outside Layout
  // with no theme switcher, so it takes the choice saved at the last login
  // (zustand persist), and for new users the store default dark — the same
  // source as the first-screen class hard-coded in index.html, so the modal
  // never clashes with the page beneath
  const theme = useUiStore((s) => s.theme);
  return (
    // Privy: email and Google in browsers, email only in the native shells
    // (reasons on loginMethods in src/platform)
    <PrivyProvider
      appId={appId}
      config={{
        loginMethods: loginMethods(),
        appearance: { theme },
      }}
    >
      <PrivySync />
    </PrivyProvider>
  );
}

function PrivySync() {
  const { ready, authenticated, user, login, logout } = usePrivy();
  const label = user ? displayName(user) : undefined;
  const did = user?.id;

  useEffect(() => {
    publishPrivyAuth({ ready, authenticated, label, did, login, logout });
  }, [ready, authenticated, label, did, login, logout]);

  // Handed out only after the Provider mounts: before the client
  // initializes, Privy's getAccessToken only reads the stale token from
  // storage without refreshing. Calls made before the handoff wait in
  // privy-token.ts
  useEffect(() => {
    providePrivyTokenSource(getAccessToken);
  }, []);

  return null;
}

function displayName(user: User): string {
  return (
    user.email?.address ??
    user.google?.email ??
    user.twitter?.username ??
    // A DID looks like did:privy:xxxxx; the last segment is enough to tell
    // accounts apart
    (user.id.split(':').pop() || user.id)
  );
}
