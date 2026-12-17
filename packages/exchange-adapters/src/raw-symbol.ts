import type { InstrumentRef } from '@hoko/schemas';
import { perpSymbolToBitget } from './adapters/bitget/map';
import { refToDeribitInstrumentName } from './adapters/deribit/map';
import { refToOkxInstId } from './adapters/okx/map';

/**
 * Unified ref → the exchange's own instrument id (`InstrumentMeta.rawSymbol`
 * basis): OKX `BTC-USDT-SWAP` / `BTC-USD-260327-70000-C`, Bitget `BTCUSDT`,
 * Deribit `BTC-PERPETUAL` / `BTC-27MAR26-70000-C`.
 *
 * Dispatches to the converters each adapter already uses for its own
 * requests — not a second mapping: a copy would drift the first time an
 * adapter's symbol rule changes (OKX's `_UM` family, Deribit's `d` strikes),
 * and the drift would be silent.
 *
 * Pure string mapping, not an instruments lookup: history rows name expired
 * options and delisted perps that no instruments endpoint lists anymore,
 * and the id is still what the exchange's history endpoints answer to.
 *
 * `undefined` when there's no rule — an exchange without an adapter, a
 * market type the adapter doesn't trade (Bitget options, Deribit spot), or a
 * symbol the converter rejects. Never a guess: callers hand this id to
 * exchange APIs, and a made-up one fetches some other instrument's data.
 */
export function rawSymbolOf(ref: InstrumentRef): string | undefined {
  try {
    switch (ref.exchange) {
      case 'okx':
        return refToOkxInstId(ref);
      case 'bitget':
        return ref.marketType === 'perp'
          ? perpSymbolToBitget(ref.symbol)
          : undefined;
      case 'deribit':
        return refToDeribitInstrumentName(ref);
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}
