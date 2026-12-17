/**
 * Page size for paginated lists — **one global setting**, not one per table.
 *
 * Default 10 rather than the server's 50: these tables are all embedded in
 * tabs or bottom panels with stat cards or a market chart above them, so a
 * screen can't fit 50 rows anyway — of a first page of 50, 40 need a long
 * scroll to reach, and the pagination buttons get pushed off screen. An
 * explicit choice for the user beats guessing a "big enough" default for
 * them.
 *
 * Why global: the same data appears in three places (the position page's
 * history tab, the perp panel and the option panel read the same SQL and
 * queryKey). With a per-page setting, the same query would split into two
 * caches by limit — two pages each fetching the same history, without
 * seeing each other's pagination progress.
 */
export const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

export const DEFAULT_PAGE_SIZE = 10;

/**
 * A persisted value may come from an older version or be hand-edited;
 * anything not among the options is treated as the default
 */
export function isPageSize(n: unknown): n is number {
  return (PAGE_SIZE_OPTIONS as readonly unknown[]).includes(n);
}
