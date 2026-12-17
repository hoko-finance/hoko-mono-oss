import type { MarketDataAssetClass } from '@hoko/schemas';
import { flagUrl, pairUrl } from '../symbol-glyphs/flag-icons';
import { type GlyphId, glyphUrl } from '../symbol-glyphs/glyphs';
import {
  BRANDFETCH_CLIENT_ID,
  type LogoSource,
  symbolLogos,
} from '../symbol-logo';

/**
 * Icons for the Markets page's market-data windows (#2285 / #2307): stocks,
 * ETFs, forex pairs, CME futures, indices. The rules — which lookup, why
 * flags and drawn discs — are `lib/symbol-logo.ts`'s header.
 *
 * Its own file because of what it imports (#2315 review): a forex pair is
 * two flags out of 127 (`symbol-glyphs/flags.ts`, 81 KB / 19 KB gzipped).
 * In `symbol-logo.ts` that table rode along with every perp and option
 * chart, which never show a pair. **Only the Markets page imports this
 * file** (data-logos.test.ts holds the line).
 */

/** The index providers' marks (checked on the CDN 2026-12-15) */
const SP_DJI: LogoSource = { domain: 'spglobal.com', orFlag: 'USD' };
const NASDAQ: LogoSource = { domain: 'nasdaq.com', orFlag: 'USD' };
const FTSE_RUSSELL: LogoSource = { domain: 'ftserussell.com', orFlag: 'USD' };
const CBOE: LogoSource = { domain: 'cboe.com', orFlag: 'USD' };

/**
 * CME futures roots (the api's market-data FUTURES list, `ES1!` → `ES`) →
 * their icon. Index futures share their index's mark, currency futures the
 * currency's flag, Treasuries the US flag
 */
export const FUTURES_LOGO: Readonly<Record<string, LogoSource>> = {
  ES: SP_DJI,
  MES: SP_DJI,
  YM: SP_DJI,
  NQ: NASDAQ,
  MNQ: NASDAQ,
  RTY: FTSE_RUSSELL,
  CL: { glyph: 'wti' },
  NG: { glyph: 'natgas' },
  GC: { glyph: 'gold' },
  SI: { glyph: 'silver' },
  HG: { glyph: 'copper' },
  ZB: { flag: 'USD' },
  ZN: { flag: 'USD' },
  ZF: { flag: 'USD' },
  ZC: { glyph: 'corn' },
  ZS: { glyph: 'soybeans' },
  ZW: { glyph: 'wheat' },
  '6E': { flag: 'EUR' },
  '6J': { flag: 'JPY' },
  '6B': { flag: 'GBP' },
  BTC: { coin: 'BTC' },
  ETH: { coin: 'ETH' },
};

/** The market-data indices (`SPX`… as the api lists them) → their provider */
export const INDEX_LOGO: Readonly<Record<string, LogoSource>> = {
  SPX: SP_DJI,
  DJI: SP_DJI,
  NDX: NASDAQ,
  COMP: NASDAQ,
  RUT: FTSE_RUSSELL,
  VIX: CBOE,
};

/** Metals quoted as forex pairs (`XAUUSD`) → their disc, not two flags */
const FX_METAL: Readonly<Record<string, GlyphId>> = {
  XAU: 'gold',
  XAG: 'silver',
  XPT: 'platinum',
  XPD: 'palladium',
};

/**
 * The lookup for a client ID (empty = no Brandfetch), as `symbolLogos`: the
 * tests pin both editions without touching the env
 */
export function dataLogos(clientId: string) {
  const { equityLogoUrl, sourceUrl } = symbolLogos(clientId, flagUrl);

  /**
   * A market-data window's symbol → its icon, by class (#2285 / #2307):
   * stocks and ETFs by ticker, forex as its pair's flags (a metal's disc
   * for `XAUUSD`), futures and indices through the tables above
   */
  function dataLogo(
    cls: MarketDataAssetClass,
    ticker: string,
  ): string | undefined {
    const t = ticker.trim().toUpperCase();
    switch (cls) {
      case 'stock':
      case 'etf':
        return equityLogoUrl(t);
      case 'forex': {
        const metal = FX_METAL[t.slice(0, 3)];
        if (metal) return glyphUrl(metal);
        return /^[A-Z]{6}$/.test(t)
          ? pairUrl(t.slice(0, 3), t.slice(3))
          : undefined;
      }
      case 'futures': {
        const root = /^([A-Z0-9]{1,4})1!$/.exec(t)?.[1];
        const src = root ? FUTURES_LOGO[root] : undefined;
        return src ? sourceUrl(src) : undefined;
      }
      case 'index': {
        const src = INDEX_LOGO[t];
        return src ? sourceUrl(src) : undefined;
      }
    }
  }

  return { dataLogoUrl: dataLogo };
}

export const { dataLogoUrl } = dataLogos(BRANDFETCH_CLIENT_ID);
