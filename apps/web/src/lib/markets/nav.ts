import { useMediaQuery } from '@/hooks/use-media-query';
import { useMarketsAccess } from './access';

/** The page's path: the route, the nav entry and the gate all key on it */
export const MARKETS_PATH = '/markets';

/**
 * "Large screen" for the multi-chart page: Tailwind's `lg` (an iPad mini in
 * landscape is 1133 wide and qualifies). Below it a split of even two charts
 * leaves each one too narrow to read; phones aren't supported for now (the
 * page shows a notice instead of the charts)
 */
export const MARKETS_WIDE_QUERY = '(min-width: 1024px)';

/**
 * Whether the top bar shows 「行情」: allowed (lib/markets/access seam) and
 * on a large screen. Hiding the entry isn't the gate — the page checks too.
 * The gate isn't asked on a narrow screen: the entry wouldn't show anyway,
 * and on the live terminal each answer costs the api a strictly rate-limited
 * Privy lookup (apps/api lib/email-allowlist.ts)
 */
export function useMarketsNavShown(): boolean {
  const wide = useMediaQuery(MARKETS_WIDE_QUERY);
  const allowed = useMarketsAccess({ enabled: wide });
  return allowed === true && wide;
}
