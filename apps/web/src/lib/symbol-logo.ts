import { coinIconUrl } from './coin-icon';
import { isTradFiBase } from './coin-names';
import { resolveBrandfetchClientId } from './runtime-config';
import { coreFlagUrl, type GlyphId, glyphUrl } from './symbol-glyphs/glyphs';

/**
 * Symbol logos: Brandfetch's Logo API when the build carries a client ID,
 * the pinned crypto icon set (`coin-icon.ts`) otherwise.
 *
 * **Why Brandfetch**: one source for every class the pages show — coins
 * (`crypto/BTC`), US stocks and ETFs (`ticker/AAPL`, an ETF gets its
 * issuer's mark) — where the old set stopped at 2021's coins and had no
 * stocks at all. Free up to 1M requests a month, no attribution.
 *
 * **Its rules, which shape this file** (docs.brandfetch.com/logo-api):
 * - The URL goes straight into an `<img>`: hotlinked from the browser,
 *   never fetched, proxied or cached by our servers (requests that look
 *   programmatic are redirected and the client gets blocked). The CDN wants
 *   the page's origin as `Referer`: our `Referrer-Policy` is
 *   `strict-origin-when-cross-origin`, which sends it.
 * - The client ID is public by design (`?c=` in every URL), so it's a
 *   `VITE_` key in the bundle; the Brand API key (`BRANDFETCH_API_KEY`) is
 *   a different credential and never reaches the frontend.
 * - `fallback/404`: a missing logo is an empty 404. Vela's status line then
 *   drops the image for initials, which our chart styles hide
 *   (`.vela-sl-avatar:not(:has(img))`); the symbol search shows its own
 *   initials badge. Brandfetch's own fallbacks (a lettermark, its logo)
 *   would put a mark that isn't the symbol's next to it.
 * - The CDN answers with `Access-Control-Allow-Origin`, so Vela's
 *   `crossOrigin = 'anonymous'` image doesn't taint the screenshot export
 *   (checked in the browser, 2026-12-15).
 *
 * **Which lookup**: a wrong logo next to a contract in a trading UI is worse
 * than none (coin-icon.ts's header). Tickers collide across classes —
 * `crypto/ANT` is Aragon, while Bitget's ANT perp is Anthropic — so a TradFi
 * base never falls through to the crypto lookup: equities go to `ticker/`
 * through the hand-checked tables below. Everything else is a coin.
 *
 * **What has no brand gets our own icon** (#2307, `symbol-glyphs/`):
 * currencies are flags (a pair is two), metals / energy / grains are drawn
 * discs — Brandfetch has nothing for gold or a euro, and its nearest hits
 * are other companies' marks. Indices and index futures take their index
 * provider's mark by domain (S&P DJI, Nasdaq, FTSE Russell, Cboe, JPX), the
 * country's flag when the build has no client ID. These never depend on the
 * key and never take the plate below.
 *
 * **Two files, by who loads them** (#2315 review): this one is on the perp
 * and option charts' import path, so it holds only what a venue's base
 * needs and must not import the 127-flag table (`symbol-glyphs/flags.ts`,
 * 81 KB) — its one flag comes from `core-flags.ts`. The Markets page's
 * market-data windows (forex pairs, futures, indices) are
 * `lib/markets/data-logos.ts`, which passes the full flag lookup in.
 *
 * **By domain where the ticker route answers badly** (`domain/…`, checked in
 * the browser 2026-12-15): a company with no listing has no `ticker/` entry
 * (Anthropic), and `crypto/ETH` is a black diamond on a transparent ground,
 * next to invisible on the dark theme, where `domain/ethereum.org` is the
 * familiar violet mark. Every logo also sits on a white plate
 * (`.hoko-logo-plate` in index.css, where the inset is explained): other
 * coins' marks are black on transparent too (Aptos, Worldcoin) and vanish
 * on the dark theme.
 */

const CDN = 'https://cdn.brandfetch.io';

/** Twice the largest place we draw one (the search dialog's 24px), retina */
const SIZE_PX = 64;

/** Runtime config first (the docker paper image, #2323), then the build */
const CLIENT_ID = resolveBrandfetchClientId();

/**
 * Where a symbol's icon comes from: Brandfetch by US ticker or by company
 * domain (`orFlag`: the currency whose flag stands in without a client ID),
 * or one of ours — a drawn glyph, a currency's flag, a coin's logo
 */
export type LogoSource =
  | { ticker: string }
  | { domain: string; orFlag?: string }
  | { glyph: GlyphId }
  | { flag: string }
  | { coin: string };

// JPX rather than Nikkei: nikkei.com's mark is dark-blue lettering that
// reads as a smudge at 18px. `orFlag` must be a flag `core-flags.ts` carries
const JPX: LogoSource = { domain: 'jpx.co.jp', orFlag: 'JPY' };

/**
 * TradFi perp bases (coin-names' TRADFI_NAMES) → where their logo is,
 * `null` for none. Every TradFi base must be listed here
 * (symbol-logo.test.ts): adding a base forces deciding its logo, as
 * TRADFI_NAMES forces deciding its hours. Checked one by one against the
 * CDN, 2026-12-15.
 */
export const TRADFI_LOGO: Readonly<Record<string, LogoSource | null>> = {
  AAPL: { ticker: 'AAPL' },
  AMD: { ticker: 'AMD' },
  AMZN: { ticker: 'AMZN' },
  // Pre-IPO, no listing: `ticker/ANT` has nothing (and `crypto/ANT` is
  // another project's mark); the company's domain has it
  ANT: { domain: 'anthropic.com' },
  COIN: { ticker: 'COIN' },
  CRCL: { ticker: 'CRCL' },
  GOOGL: { ticker: 'GOOGL' },
  META: { ticker: 'META' },
  MSFT: { ticker: 'MSFT' },
  MSTR: { ticker: 'MSTR' },
  MU: { ticker: 'MU' },
  NVDA: { ticker: 'NVDA' },
  SKHY: { ticker: 'SKHY' },
  // The Seoul share: same company as the Nasdaq ADR, whose ticker Brandfetch
  // resolves
  SKHYNIX: { ticker: 'SKHY' },
  SNDK: { ticker: 'SNDK' },
  TSLA: { ticker: 'TSLA' },
  QQQ: { ticker: 'QQQ' },
  SOXL: { ticker: 'SOXL' },
  SOXS: { ticker: 'SOXS' },
  SQQQ: { ticker: 'SQQQ' },
  TQQQ: { ticker: 'TQQQ' },
  BZ: { glyph: 'brent' },
  CL: { glyph: 'wti' },
  JP225: JPX,
  NG: { glyph: 'natgas' },
  XAG: { glyph: 'silver' },
  XAU: { glyph: 'gold' },
  XCU: { glyph: 'copper' },
  XPD: { glyph: 'palladium' },
  XPT: { glyph: 'platinum' },
};

/**
 * Coins whose `crypto/` mark is a poor fit, by the project's domain (see the
 * header: ETH's is black on transparent)
 */
export const COIN_LOGO_DOMAIN: Readonly<Record<string, string>> = {
  ETH: 'ethereum.org',
};

/** Upper-case letters and digits, as the crypto and ticker routes take them */
const ID_RE = /^[A-Z0-9]{1,15}$/;
const DOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/**
 * A contract's multiplied base → the coin: `1000PEPE` → `PEPE`, `1MBABYDOGE`
 * → `BABYDOGE`. Only the venues' multiplier spellings — a bare leading `1`
 * is part of the name (`1INCH`)
 */
function unmultiplied(base: string): string {
  return base.replace(/^(?:1000+|1M)(?=[A-Z])/, '');
}

/**
 * The lookups for a client ID (empty = no Brandfetch). Split from the
 * build's key so the tests pin both editions without touching the env.
 * `flagOf`: a currency's flag icon — the few `core-flags.ts` carries unless
 * the caller brings the full set (`lib/markets/data-logos.ts`)
 */
export function symbolLogos(
  clientId: string,
  flagOf: (currency: string) => string | undefined = coreFlagUrl,
) {
  const brandfetchUrl = (
    route: 'crypto' | 'ticker' | 'domain',
    id: string,
  ): string | undefined => {
    if (!clientId) return undefined;
    const ok =
      route === 'domain'
        ? DOMAIN_RE.test(id)
        : ID_RE.test(id.replace(/-/g, ''));
    if (!ok) return undefined;
    return `${CDN}/${route}/${id}/w/${SIZE_PX}/h/${SIZE_PX}/fallback/404/icon?c=${encodeURIComponent(clientId)}`;
  };

  /**
   * A US stock or ETF ticker → its logo (the market-data stock / ETF
   * windows, #2285). Class shares spell with a dash on Brandfetch: `BRK.B`
   * → `BRK-B`
   */
  const equityLogoUrl = (ticker: string): string | undefined =>
    brandfetchUrl('ticker', ticker.trim().toUpperCase().replace(/\./g, '-'));

  /**
   * A perp / spot base → its logo. `prefixed`: the venue named it under a
   * sub-market (Hyperliquid's builder dexes, `xyz:AAPL`) — those list stocks
   * and commodities, so an unknown base there is no coin and gets none
   */
  const baseLogoUrl = (
    base: string,
    opts: { prefixed?: boolean } = {},
  ): string | undefined => {
    const b = base.trim().toUpperCase();
    if (isTradFiBase(b)) {
      const src = TRADFI_LOGO[b];
      return src ? sourceUrl(src) : undefined;
    }
    if (opts.prefixed) return undefined;
    if (!clientId) return coinIconUrl(b);
    const coin = unmultiplied(b);
    const domain = COIN_LOGO_DOMAIN[coin];
    return domain
      ? brandfetchUrl('domain', domain)
      : brandfetchUrl('crypto', coin);
  };

  function sourceUrl(src: LogoSource): string | undefined {
    if ('ticker' in src) return equityLogoUrl(src.ticker);
    if ('domain' in src) {
      return clientId
        ? brandfetchUrl('domain', src.domain)
        : src.orFlag
          ? flagOf(src.orFlag)
          : undefined;
    }
    if ('glyph' in src) return glyphUrl(src.glyph);
    if ('flag' in src) return flagOf(src.flag);
    return baseLogoUrl(src.coin);
  }

  return { equityLogoUrl, baseLogoUrl, sourceUrl };
}

export const { equityLogoUrl, baseLogoUrl } = symbolLogos(CLIENT_ID);

/** The build's client ID ('' = none), for `lib/markets/data-logos.ts` */
export const BRANDFETCH_CLIENT_ID = CLIENT_ID;

/** Whether this build shows Brandfetch logos (it carries a client ID) */
export const BRANDFETCH_LOGOS = CLIENT_ID !== '';

/**
 * A Vela built-in venue's ticker → its logo: Binance `BTCUSDT.P` /
 * `BTCUSDT`, Hyperliquid `BTC` / `xyz:AAPL` (same reading as venue-picker's
 * `venueBase`)
 */
export function venueLogoUrl(ticker: string): string | undefined {
  const prefixed = ticker.includes(':');
  const bare = prefixed ? (ticker.split(':').pop() ?? ticker) : ticker;
  const base = bare.replace(/\.P$/, '').replace(/(USDT|USDC|USD)$/, '') || bare;
  return baseLogoUrl(base, { prefixed });
}
