import type { Db, Tx } from '@hoko/db';
import { schema } from '@hoko/db';
import { lotsOpenFeeRate } from '@hoko/schemas';
import { and, eq, gt } from 'drizzle-orm';

const { positionLots } = schema;

/** Which lots a perp breakeven fee basis reads (engine `breakevenLotBasis`) */
export type BreakevenLotQuery =
  | { by: 'lot'; lotId: string }
  | { by: 'order'; orderId: string }
  | {
      by: 'position';
      marketType: 'option' | 'perp';
      exchangeAccountId: string;
      symbol: string;
      side: 'long' | 'short';
      marginMode?: 'cross' | 'isolated' | undefined;
    };

/**
 * The open side's actual fee rate for a basis (`lotsOpenFeeRate` over the
 * lots it names); undefined = unreadable (the caller's fee falls back to
 * the constant). Throws on a DB error; callers decide what unreadable means
 * for them.
 */
export async function breakevenLotsOpenRate(
  handle: Db | Tx,
  basis: BreakevenLotQuery,
  ccys: string | readonly string[],
): Promise<number | undefined> {
  const lots =
    basis.by === 'lot'
      ? await handle.query.positionLots.findMany({
          where: eq(positionLots.id, basis.lotId),
        })
      : basis.by === 'order'
        ? await handle.query.positionLots.findMany({
            where: eq(positionLots.orderId, basis.orderId),
          })
        : await handle.query.positionLots.findMany({
            where: and(
              eq(positionLots.exchangeAccountId, basis.exchangeAccountId),
              eq(positionLots.marketType, basis.marketType),
              eq(positionLots.symbol, basis.symbol),
              eq(positionLots.side, basis.side),
              ...(basis.marginMode
                ? [eq(positionLots.marginMode, basis.marginMode)]
                : []),
              gt(positionLots.remainingQty, '0'),
            ),
          });
  return lotsOpenFeeRate(lots, ccys);
}
