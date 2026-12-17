import type { PrivateTradingClient } from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import {
  breakevenFloorOnGrid,
  breakevenTriggerPrice,
  groupHeldFloor,
  ladderTarget,
  perpBreakevenFeePct,
  perpBreakevenHold,
  perpBreakevenLine,
  stopLineCrossed,
  withHeldFloor,
} from '@hoko/schemas';
import { breakevenLotsOpenRate } from '@hoko/tpsl-domain';
import { db } from './db';
import { withTimeout } from './option-order';
import type { PositionScope } from './perp-backstop';

/** Reading the taker rate must not hold the submit (engine's own timeout) */
const TAKER_FEE_TIMEOUT_MS = 5_000;

/**
 * Where engine's breakeven ratchet will put the stops this protection-set
 * submit writes, and whether that line is already past the price (#1586,
 * #1539 third review 2).
 *
 * After a TP of the position filled, every stop the submit stores with
 * breakeven carries the TP-filled marker, and the sweep raises it straight
 * away to the breakeven of the **current** average — after an add, that
 * line can sit on the other side of the price, and the stop fired on the
 * spot (the review's case: avg 104, mark 103.5, a 98 stop raised to 104.1).
 *
 * The line comes from the ratchet's own arithmetic (`perpBreakevenLine`,
 * `perpBreakevenFeePct`, `groupHeldFloor` in @hoko/schemas; the fee basis
 * read the way engine reads it: the position's open lots + the account's
 * taker rate, each falling back to the same constant), so the check and the
 * ratchet can't disagree on where the line is. `hold` is engine's rule C
 * (`perpBreakevenHold`): with a line already held in the group, engine
 * keeps it instead of raising past the price.
 */
export async function perpBreakevenAhead(args: {
  client: Pick<PrivateTradingClient, 'getTakerFeeRate'>;
  exchange: ExchangeId;
  scope: PositionScope;
  /** Position average (the anchor the submit writes) */
  avgPrice: number;
  tickSize: number;
  /** The stop / backstop rows the new group will hold (spec + state) */
  heldRows: readonly { spec: unknown; state: unknown }[];
  /** The price each raised stop triggers on (its source's current price) */
  price: number | undefined;
  /**
   * The set is a breakeven ladder (#2232): the position's rungs, filled and
   * still ahead. With a rung past TP1 filled the sweep raises to that
   * rung's line (`ladderTarget`), not to breakeven — the check has to look
   * where the ratchet will.
   */
  ladderRungs?: readonly { price: number; filled: boolean }[] | undefined;
}): Promise<{
  /** The breakeven line the sweep computes for the new average */
  line: number;
  /** The line the group already holds; 0 = none */
  held: number;
  /** Engine keeps `held` instead of raising to `line` (rule C) */
  hold: boolean;
  /** The line in effect after the submit: `held` when held, else `line` */
  effective: number;
  /**
   * The submit has to be refused: the line in effect is past the price, so
   * the new stop would fire as soon as it lands. `'line'` = nothing held,
   * the raise itself goes past the price; `'floor'` = the line the group
   * already holds is past it (that protection is firing as we speak)
   */
  refuse: 'line' | 'floor' | undefined;
}> {
  const favorableUp = args.scope.side === 'long';
  const quoteCcy = args.scope.symbol.split('-')[1] ?? '';
  const [openRate, closeRate] = await Promise.all([
    breakevenLotsOpenRate(
      db,
      {
        by: 'position',
        marketType: 'perp',
        exchangeAccountId: args.scope.accountId,
        symbol: args.scope.symbol,
        side: args.scope.side,
        marginMode: args.scope.marginMode,
      },
      quoteCcy,
    ).catch(() => undefined),
    takerRate(args.client, args.exchange, args.scope.symbol),
  ]);
  const held = groupHeldFloor(args.heldRows, favorableUp);
  const feePct = perpBreakevenFeePct({ openRate, closeRate });
  // Engine's ladder arithmetic (breakeven.ts applyBreakeven): rung ≥ 2 =
  // the rung's line, raised from the held floor the favorable way
  const rung = args.ladderRungs
    ? ladderTarget({
        rungs: args.ladderRungs,
        anchor: args.avgPrice,
        favorableUp,
        tick: args.tickSize,
        breakeven: breakevenTriggerPrice(args.avgPrice, 0, feePct, favorableUp),
      })
    : undefined;
  const line = Number(
    rung && rung.rung >= 2
      ? breakevenFloorOnGrid(
          withHeldFloor(held, rung.line, favorableUp),
          favorableUp,
          args.tickSize,
        )
      : perpBreakevenLine({
          anchor: args.avgPrice,
          current: held,
          feePct,
          favorableUp,
          tick: args.tickSize,
        }),
  );
  const hold = perpBreakevenHold({
    current: held,
    next: line,
    price: args.price,
    favorableUp,
  });
  const effective = hold ? held : line;
  const crossed =
    args.price !== undefined &&
    stopLineCrossed({ line: effective, price: args.price, favorableUp });
  return {
    line,
    held,
    hold,
    effective,
    refuse: !crossed ? undefined : hold ? 'floor' : 'line',
  };
}

async function takerRate(
  client: Pick<PrivateTradingClient, 'getTakerFeeRate'>,
  exchange: ExchangeId,
  symbol: string,
): Promise<number | undefined> {
  if (!client.getTakerFeeRate) return undefined;
  try {
    return await withTimeout(
      client.getTakerFeeRate({ exchange, marketType: 'perp', symbol }),
      TAKER_FEE_TIMEOUT_MS,
    );
  } catch {
    // Unreadable → the constant, as engine does
    return undefined;
  }
}
