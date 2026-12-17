/**
 * The flags the trading charts need — kept out of `flags.ts` so the perp and
 * option chart bundles don't carry the Markets page's 127-flag table (81 KB;
 * #2315 review). One today: Japan's, the no-client-ID stand-in for the JP225
 * perp's index-provider logo (`symbol-logo.ts`'s `orFlag`).
 *
 * Same source, version and license as `flags.ts` (circle-flags 2.8.3, MIT,
 * copied verbatim); `flags.ts` spreads this table into its own, so a flag
 * lives in exactly one of the two files. A trading-chart logo that needs
 * another flag moves it here from there.
 */
export const CORE_FLAGS: Readonly<Record<string, string>> = {
  jp: '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><mask id="a"><circle cx="256" cy="256" r="256" fill="#fff"/></mask><g mask="url(#a)"><path fill="#eee" d="M0 0h512v512H0z"/><circle cx="256" cy="256" r="111.3" fill="#d80027"/></g></svg>',
};

/**
 * A currency's flag out of this table. ISO 4217's first two letters are the
 * country (JPY → jp); none of `flags.ts`'s exceptions (EUR, XPF, CNH) is
 * here, and a currency whose flag isn't answers undefined
 */
export function coreFlag(currency: string): string | undefined {
  if (!/^[A-Z]{3}$/.test(currency)) return undefined;
  return CORE_FLAGS[currency.slice(0, 2).toLowerCase()];
}
