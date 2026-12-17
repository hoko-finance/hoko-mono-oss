import { type SQL, sql } from 'drizzle-orm';

/**
 * The position grouping, as CTEs `l, s, g, lp` (no leading `with`): every lot
 * matched by `lotWhere` (aliased `l`) with its position's id `pid` (= the
 * position's first lot). Shared with the trade-note anchor of open positions
 * (lib/trade-notes.ts): a note written on a held position must land on the
 * very id its review row will carry, so both read one definition.
 * `lotWhere` must keep each (account, market type, symbol, side, margin mode)
 * group whole — cutting a group's earlier lots off would move its
 * boundaries.
 *
 * Gaps-and-islands: `prev_end` is the latest end among **earlier** lots of
 * the group (an open lot counts as `infinity`); a lot opened after it starts
 * a new position. `>` not `>=`: a lot opened in the very millisecond the
 * previous one closed joins it — two positions can't share an instant, and
 * merging is the reading that never invents a zero-length one.
 *
 * A lot's end is its last close row's time (the same clock the close-order
 * rows show), falling back to `closed_at` — the reconciler stamps that with
 * the reconciliation time when it has no close row of its own.
 */
export function lotGroupsSql(lotWhere: SQL): SQL {
  return sql`
    l as (
      select l.id, l.exchange_account_id as acc, l.exchange, l.market_type,
             l.symbol, l.side, l.margin_mode, l.simulated,
             l.open_qty::numeric as qty, l.entry_price::numeric as entry_price,
             l.opened_at, l.source, l.template_id, l.order_id,
             case when l.remaining_qty::numeric > 0 then null
                  else coalesce(
                    (select max(c.closed_at) from hoko.position_lot_closes c
                      where c.lot_id = l.id),
                    l.closed_at, l.opened_at)
             end as ended_at
        from hoko.position_lots l
       where ${lotWhere}
    ),
    s as (
      select l.*,
             max(coalesce(ended_at, 'infinity'::timestamptz)) over (
               partition by acc, market_type, symbol, side, margin_mode
               order by opened_at, id
               rows between unbounded preceding and 1 preceding) as prev_end
        from l
    ),
    g as (
      select s.*,
             sum(case when prev_end is null or opened_at > prev_end then 1 else 0 end)
               over (partition by acc, market_type, symbol, side, margin_mode
                     order by opened_at, id) as pos_no
        from s
    ),
    lp as (
      select g.*,
             first_value(id) over (
               partition by acc, market_type, symbol, side, margin_mode, pos_no
               order by opened_at, id) as pid
        from g
    )`;
}
