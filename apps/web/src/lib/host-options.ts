import {
  type ExchangeId,
  type OptionExchange,
  type OptionSettle,
  type OptionUnderlying,
  optionSettlesOf,
  optionUnderlyingsOf,
} from '@hoko/schemas';
import { IS_PAPER_MODE } from './paper-mode';

/**
 * Which option chains this host offers (epic #1997).
 *
 * The live host offers every chain the exchange lists
 * (`OPTION_SETTLES_BY_EXCHANGE`). Paper trading only trades **coin-margined**
 * options settling in a coin the paper wallet holds (BTC / ETH; paper-exchange
 * `toPaperOptionInstrument`): the wallet has no USDC, so a USD-margined order
 * there could only come back refused. The pages ask these two instead of the
 * schema's lists, so paper never shows a chain it cannot trade. Follows the
 * mode, not the host: a live host switched to paper trades against the
 * paper wallet just the same (epic #2346). `paper` is a parameter so tests
 * can ask for both modes.
 */
const PAPER_OPTION_COINS: readonly OptionUnderlying[] = ['BTC', 'ETH'];

export function hostOptionUnderlyings(
  exchange: OptionExchange,
  paper: boolean = IS_PAPER_MODE,
): OptionUnderlying[] {
  const all = optionUnderlyingsOf(exchange);
  return paper
    ? all.filter(
        (u) =>
          PAPER_OPTION_COINS.includes(u) &&
          optionSettlesOf(exchange, u).includes('coin'),
      )
    : all;
}

export function hostOptionSettles(
  exchange: ExchangeId,
  underlying: string,
  paper: boolean = IS_PAPER_MODE,
): readonly OptionSettle[] {
  const all = optionSettlesOf(exchange, underlying);
  return paper ? all.filter((s) => s === 'coin') : all;
}
