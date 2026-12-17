import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  numeric,
  primaryKey,
  smallint,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { hoko } from './hoko';

/**
 * Closed RTH daily bars of TradFi perps (#1927, epic #1921): one row per
 * contract series and regular-session day, shared by every user.
 *
 * Why stored: the perps trade around the clock, so one US-stock RTH day is
 * built from ~134 15m candles (nights and weekends have to be fetched too;
 * candles only come as a contiguous run). 120 daily bars cost ~55 OKX / ~163
 * Bitget requests, which the chart used to pay per user per load. A closed
 * session never changes, so the api builds each day once
 * (apps/api/src/lib/rth-daily.ts) and serves the rows; today's open session
 * is never stored, it is computed per request.
 *
 * **Key** = exchange × market environment × contract × price basis × session
 * spec id × session day: demo and live are two data sets, and so are last /
 * mark / index (same split as the candle caches in apps/api/src/lib/market.ts).
 *
 * **Staleness**: `spans` is the day's regular spans the bar was cut on
 * (`rthDaySignature`, @hoko/market-hours) and `version` the aggregation
 * version (`RTH_DAILY_VERSION`). A row counts only while both match what the
 * code computes for that day today — a calendar fix (holiday added, early
 * close) changes `spans` of exactly the affected days, which are then rebuilt;
 * rows of days that stopped being sessions are simply never read.
 *
 * `empty` = the session had no candles at all (perp suspended, data hole):
 * stored so the backfill does not ask for it again; the chart gets no bar.
 *
 * Volume: about 250 rows per contract and year.
 */
export const rthDailyBars = hoko.table(
  'rth_daily_bars',
  {
    exchange: text('exchange').notNull(),
    /** `live` | `demo` (adapters' marketEnvFor) */
    env: text('env').notNull(),
    symbol: text('symbol').notNull(),
    /** `last` | `mark` | `index` */
    priceType: text('price_type').notNull(),
    /** TradFiSession.id (`us-equity`, `cme-globex`, …) */
    specId: text('spec_id').notNull(),
    /** The civil day (market zone) the session ends on */
    day: date('day', { mode: 'string' }).notNull(),
    /** Bar time: the session's first open on the 15m grid */
    openTime: timestamp('open_time', {
      withTimezone: true,
      mode: 'date',
    }).notNull(),
    open: numeric('open'),
    high: numeric('high'),
    low: numeric('low'),
    close: numeric('close'),
    volume: numeric('volume'),
    empty: boolean('empty').notNull().default(false),
    spans: text('spans').notNull(),
    version: smallint('version').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'rth_daily_bars_pk',
      columns: [t.exchange, t.env, t.symbol, t.priceType, t.specId, t.day],
    }),
    // A bar has all five prices or none (an empty session)
    check(
      'rth_daily_bars_ohlc_chk',
      sql`(${t.empty} and ${t.open} is null and ${t.close} is null) or (not ${t.empty} and ${t.open} is not null and ${t.high} is not null and ${t.low} is not null and ${t.close} is not null and ${t.volume} is not null)`,
    ),
  ],
);

/**
 * Per series: how far back the exchange has data (#1927). `genesisAt` = no
 * candle is earlier than this instant, recorded once the exchange answered
 * an empty page before it — the backfill stops at the session holding it and
 * reads treat older days as "nothing", not as "missing". Null while the
 * backfill has not reached the start yet.
 *
 * A time, not a session day (#1938 review): the first day is derived with
 * the calendar as it is now (`genesisDayOf` in apps/api lib/rth-daily.ts),
 * so a calendar fix — an early close corrected to a full day, putting the
 * first candle inside the listing session — moves it. The first version
 * stored the day, which froze the old calendar's answer.
 */
export const rthDailySeries = hoko.table(
  'rth_daily_series',
  {
    exchange: text('exchange').notNull(),
    env: text('env').notNull(),
    symbol: text('symbol').notNull(),
    priceType: text('price_type').notNull(),
    specId: text('spec_id').notNull(),
    genesisAt: timestamp('genesis_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'rth_daily_series_pk',
      columns: [t.exchange, t.env, t.symbol, t.priceType, t.specId],
    }),
  ],
);
