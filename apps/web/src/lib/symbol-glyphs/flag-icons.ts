import { currencyFlag } from './flags';
import { cachedSvgUrl } from './glyphs';

/**
 * Currency flags and pairs as `data:` URLs (#2307), over the full flag table
 * — **the Markets page's**: importing this file pulls in `flags.ts` (81 KB,
 * 19 KB gzipped). The trading charts use `glyphs.ts`'s `coreFlagUrl`.
 */

export function flagUrl(currency: string): string | undefined {
  const svg = currencyFlag(currency);
  return svg === undefined
    ? undefined
    : cachedSvgUrl(`f:${currency}`, () => svg);
}

/**
 * A flag's markup for nesting in another SVG: its ids prefixed, since two
 * flags in one document would otherwise share circle-flags' `id="a"` mask
 * and both draw through the first one
 */
function nested(svg: string, prefix: string): string {
  return svg
    .replace(/^<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '')
    .replace(/id="([\w-]+)"/g, `id="${prefix}$1"`)
    .replace(/url\(#([\w-]+)\)/g, `url(#${prefix}$1)`);
}

/**
 * A currency pair (TradingView's look): the base flag top-left, the quote
 * flag bottom-right over it, a gap cut around the quote. Both sit inside the
 * avatar's circle — centers on the diagonal at 0.36 / 0.64 of the side,
 * radius 0.28 — or the round clip would shave their outer edges
 */
export function pairUrl(base: string, quote: string): string | undefined {
  const a = currencyFlag(base);
  const b = currencyFlag(quote);
  if (a === undefined || b === undefined) return undefined;
  return cachedSvgUrl(`p:${base}${quote}`, () =>
    [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">',
      '<defs><mask id="cut"><rect width="512" height="512" fill="#fff"/>',
      '<circle cx="328" cy="328" r="160" fill="#000"/></mask></defs>',
      '<g mask="url(#cut)"><svg x="41" y="41" width="286" height="286" viewBox="0 0 512 512">',
      nested(a, 'b'),
      '</svg></g>',
      '<svg x="185" y="185" width="286" height="286" viewBox="0 0 512 512">',
      nested(b, 'q'),
      '</svg></svg>',
    ].join(''),
  );
}
