import type { DefaultOptions } from '@tanstack/react-query';
import { sessionUnusable } from '@/lib/auth';

/**
 * Global QueryClient defaults (attached to `defaultOptions` in
 * `providers.tsx`).
 *
 * A separate file only for **testability**: `providers.tsx` pulls in Privy and
 * posthog-js at the top, and the latter reads Vite's injected
 * `__POSTHOG_TOKEN__` at module evaluation, so importing it under `bun test`
 * throws ReferenceError. The checks are in `query-defaults.test.ts`.
 */
export const queryClientDefaults: DefaultOptions = {
  queries: {
    // Stop retrying once the session is judged expired. 401 can't be fixed by
    // retrying: the default 3 retries turn every query into 4 requests
    // (console spam, the server takes a pointless round), and also delay "back
    // to the login page" until all retries finish. The expiry flag is
    // notifyUnauthorized in lib/auth.ts. A deleted account (#2333) is the
    // same: every authenticated query answers 401 account_deleted.
    retry: (failureCount: number) => !sessionUnusable() && failureCount < 3,
    /**
     * All read-only queries site-wide ignore `navigator.onLine` (Issue #330,
     * field case in #329).
     *
     * react-query's default `networkMode: 'online'` **pauses** queries when the
     * browser reports offline instead of failing them: `fetchStatus` becomes
     * `'paused'`, `status` stays at the previous `'success'`, old data stays on
     * screen, and `isError` is always false. So "the data froze" has no way
     * out in code — no inline error row, no top summary bar, no Cache-level
     * report; the user sees **stale market data that looks normal**.
     *
     * And the browser's offline signal is unreliable on mobile / PWA anyway:
     * switching networks, entering a tunnel, waking from lock screen all
     * misreport, while an established WebSocket is unaffected and keeps
     * pushing. The #329 field case was exactly this combination: the order
     * book ticking level by level (WS still alive), the last / mark price in
     * the middle frozen (the REST path was paused).
     *
     * With 'always', a real network loss = real request failures = the
     * existing `lib/load-errors.tsx` path (an inline "暂时取不到" (temporarily
     * unavailable) row + retry, escalating to the top summary bar only when ≥2
     * sections fail at once). **Silently holding stale data is more dangerous
     * than an error** — these tables are how users judge "what positions do I
     * have, what orders are resting".
     *
     * Why a global default rather than per query: none of the 40+ queries in
     * apps/web is an exception (all read server state; the only POST,
     * `novice-match`, is also a replayable matching computation). Per-query
     * would be "enumeration, not a criterion" — missing one raises no error,
     * and every future query defaults back to the dangerous setting. To
     * reverse this, change this comment along with it.
     */
    networkMode: 'always',
  },
  mutations: {
    /**
     * Mutations also use 'always', but for the opposite reason: for mutations
     * the default 'online' isn't just "pause" but **queue while offline and
     * auto-resend once back online**.
     *
     * In a trading terminal that's a different order of risk: the user presses
     * "下单" (Place order), the browser happens to misreport offline → the
     * button stays pending (`isPaused`; no `onError`, no toast, no funnel
     * `*_failed`), minutes later the network recovers and this **order filled
     * in at the price of minutes ago** flies out on its own. The user never
     * confirmed it at that moment and had no chance to take it back. The
     * repo's "accepted ≠ filled" is about the exchange side; here even
     * "sending" isn't decided by the user's press, which is worse.
     *
     * 'always' means send now, fail now: errors go through MutationCache's
     * onError as usual (report + each caller's toast), and whether to try
     * again is the user's own press.
     *
     * This is an intentional rule, not changed incidentally along with
     * queries; see also apps/web/AGENTS.md.
     */
    networkMode: 'always',
    /**
     * No auto-resend. Resending a place / cancel / amend once can produce an
     * extra order (the idempotency key only covers the part the server already
     * accepted); on failure the user presses again themselves. Written as an
     * explicit value rather than relying on react-query's default 0: the
     * 'always' above only guarantees "no queueing"; what actually blocks
     * "flying out on its own" is this one — read the two together.
     */
    retry: 0,
  },
};
