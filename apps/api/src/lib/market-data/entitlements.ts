import {
  entitlementKey,
  type MarketDataAssetClass,
  type MarketDataEntitlements,
  type MassiveCredentials,
  type PutMarketDataCredentials,
} from '@hoko/schemas';
import { INDICES } from './massive';
import type { Fetch } from './types';
import { MASSIVE_BASE, massiveHeaders, massivePlanRefusal } from './verify';

/**
 * What a key's plan includes, asked as it's saved (#2311): Massive sells
 * data by class, and its free Indices Basic only by ticker ("limited index
 * tickers") — without this the symbol search listed every index for every
 * Massive key and only refused them once a window opened. Corrected
 * afterwards by the vendor's answers to real requests (`service.ts`'s
 * `noting`), in one direction only:
 *
 * - **Downgrade** (or a class the probes didn't ask): the first refusal of a
 *   request shaped like these probes marks it not included, no re-save
 *   needed. Other refusals aren't recorded — a plan also refuses timeframes
 *   and recency (`refusalSpeaksForClass`).
 * - **Upgrade**: needs the key **saved again**. A class marked not included
 *   is routed around (`resolveMarketDataSource` skips the source; a refused
 *   index is answered without a vendor call), so no request reaches the
 *   vendor to learn the plan changed. The search's "not in your plan" hint
 *   tells the user to re-save (`markets-search-plan-lacks-why`). Asking
 *   again on a timer would spend the key's 5 calls a minute on refusals.
 *
 * One previous-day bar per ask (`/v2/aggs/ticker/{T}/prev`; measured with a
 * free key 2026-12-15: C:EURUSD 200, I:NDX and I:COMP 200, I:SPX, I:DJI and
 * I:VIX 403 NOT_AUTHORIZED). Only the status is read.
 *
 * - Stocks / ETFs: the save's key check is a stocks request already
 *   (`verify.ts`'s `observed`), for both vendors — not asked again here.
 * - Massive forex: one ask. Indices: the three leading ones, by ticker; the
 *   rest (RUT, VIX, COMP) are learnt as a window asks for them. Futures are a
 *   separate API family whose bars need a contract first: learnt likewise.
 *
 * With the key check that's 5 calls, the free plan's whole minute. Each ask
 * spends one through `spend` (`spendMassiveCall`); when that runs out, or the
 * vendor answers anything but 2xx / 403 (429, 5xx, timeout), the ask stays
 * **unknown**, never "not included". Indices first: they're the ones a free
 * plan partly lacks.
 */

const PROBE_TIMEOUT_MS = 8_000;

const MASSIVE_PROBES: readonly {
  vendorTicker: string;
  cls: MarketDataAssetClass;
  /** Per-ticker classes: the ticker the answer is recorded under */
  ticker?: string;
}[] = [
  { vendorTicker: 'I:SPX', cls: 'index', ticker: 'SPX' },
  { vendorTicker: 'I:NDX', cls: 'index', ticker: 'NDX' },
  { vendorTicker: 'I:DJI', cls: 'index', ticker: 'DJI' },
  { vendorTicker: 'C:EURUSD', cls: 'forex' },
];

/**
 * 2xx → true, the plan's refusal (`massivePlanRefusal`) → false, anything
 * else — another 403 included — → unknown
 */
async function probe(
  fetchImpl: Fetch,
  creds: MassiveCredentials,
  vendorTicker: string,
): Promise<boolean | undefined> {
  let res: Response;
  try {
    res = await fetchImpl(
      `${MASSIVE_BASE}/v2/aggs/ticker/${encodeURIComponent(vendorTicker)}/prev`,
      {
        headers: { ...massiveHeaders(creds), Accept: 'application/json' },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      },
    );
  } catch {
    return undefined;
  }
  if (res.status === 403) {
    return (await massivePlanRefusal(res)) ? false : undefined;
  }
  await res.body?.cancel().catch(() => {});
  return res.ok ? true : undefined;
}

/**
 * The index class's flag from its tickers: any included → included; every
 * offered index refused → not; otherwise unknown (absent)
 */
export function indexClassFlag(
  tickers: Readonly<Record<string, boolean>>,
): boolean | undefined {
  const states = INDICES.map((i) => tickers[entitlementKey('index', i.ticker)]);
  if (states.some((v) => v === true)) return true;
  if (states.every((v) => v === false)) return false;
  return undefined;
}

export async function probeEntitlements(
  input: PutMarketDataCredentials,
  opts: {
    /** Spends one of the key's calls, or throws (rate limited) */
    spend: () => Promise<void>;
    fetchImpl?: Fetch;
  },
): Promise<MarketDataEntitlements> {
  // Alpaca sells stocks and ETFs only: the key check answered both
  if (input.provider === 'alpaca') return {};
  const { spend, fetchImpl = fetch } = opts;
  const out: MarketDataEntitlements = {};
  const tickers: Record<string, boolean> = {};
  for (const p of MASSIVE_PROBES) {
    try {
      await spend();
    } catch {
      // Out of calls this minute: the rest stay unknown
      break;
    }
    const ok = await probe(fetchImpl, input.credentials, p.vendorTicker);
    if (ok === undefined) continue;
    if (p.ticker) tickers[entitlementKey(p.cls, p.ticker)] = ok;
    else out[p.cls] = ok;
  }
  if (Object.keys(tickers).length) {
    out.tickers = tickers;
    const index = indexClassFlag(tickers);
    if (index !== undefined) out.index = index;
  }
  return out;
}
