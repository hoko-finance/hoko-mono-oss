import { schema } from '@hoko/db';
import { getAdapter, OrderGoneError } from '@hoko/exchange-adapters';
import type { InstrumentRef } from '@hoko/schemas';
import { and, asc, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import {
  type AccountRow,
  marketEnvFor,
  ownedAccount,
  privateClientFor,
} from '../lib/clients';
import { db } from '../lib/db';
import { measureTask } from '../lib/metrics';
import { notifyEngineOrderFill } from '../lib/notify-events';
import { inAccountContext } from '../lib/telemetry-context';
import { errMsg, withTimeout } from '../lib/util';
import type { PriceBus } from '../market-data/price-bus';
import type { ChasePolicy } from './policies';

const { exchangeAccounts, orders } = schema;

type OrderRow = typeof orders.$inferSelect;

/**
 * Order price chasing (policy-driven; the two instances are in index.ts):
 * - Simple option order price option `ask_chase`: buys chase the
 *   **counterparty** best ask (take immediately);
 * - Perp "追单" (chase order): buys follow the best bid, sells the best ask
 *   (**our own side's** top level — queue, don't take).
 * Sweep the DB for in-flight orders → subscribe to the book (ticker best
 * bid/ask) → the policy decides whether to reprice → amendOrder to follow →
 * stop once filled / cancelled / the flag is deleted. Where to chase, which
 * direction and where to stop all live in policies.ts's pure functions; this
 * is just the machinery.
 *
 * Constraints (shared by both policies):
 * - Amend throttling (≥1.5s between amends per order) + a chase cap relative
 *   to the starting price (beyond it, stop chasing and leave the order,
 *   preventing a one-sided market from chasing the user into an absurd
 *   price; the cap % is per policy);
 * - Post-amend status confirmation uses REST polling of getOrder (TODO
 *   settled decision: revisit private WS only if measured cadence proves
 *   insufficient); OKX / Deribit / Bitget all support native amend
 *   (capabilities.orders.amend); exchanges without amend support will use
 *   cancel-and-replace when onboarded (see TODO).
 */

const SCAN_MS = 3_000;
const MIN_AMEND_INTERVAL_MS = 1_500;
/** Polling interval for post-amend status confirmation */
const ORDER_CHECK_MS = 8_000;
/** DB sweep page size (keyset pagination ascending by id) */
const SCAN_PAGE_SIZE = 200;
/**
 * Fallback cap on rows per scan round; hitting it marks this round
 * incomplete (see loadChaseable)
 */
const SCAN_MAX_ROWS = 5_000;

interface Chase {
  order: OrderRow;
  account: AccountRow;
  unsub: () => void;
  /**
   * Starting price (at placement / when chasing began): the basis for the
   * chase cap
   */
  initialPrice: number;
  currentPrice: number;
  lastAmendAt: number;
  lastCheckAt: number;
  busy: boolean;
  capReached: boolean;
}

export class OrderChaser {
  private chases = new Map<string, Chase>();
  private scanTimer?: ReturnType<typeof setInterval>;
  private scanning = false;
  private stopping = false;
  private readonly tag: string;

  constructor(
    private readonly bus: PriceBus,
    private readonly policy: ChasePolicy,
  ) {
    this.tag = `[chaser:${policy.name}]`;
  }

  async start(): Promise<void> {
    await this.scan().catch((e) => {
      console.warn(`${this.tag} initial scan failed: ${errMsg(e)}`);
    });
    this.scanTimer = setInterval(() => {
      void this.scan().catch((e) => {
        console.warn(`${this.tag} scan failed: ${errMsg(e)}`);
      });
    }, SCAN_MS);
    console.log(`${this.tag} started`);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.scanTimer) clearInterval(this.scanTimer);
    for (const chase of this.chases.values()) chase.unsub();
    this.chases.clear();
    console.log(`${this.tag} stopped`);
  }

  private async scan(): Promise<void> {
    if (this.scanning || this.stopping) return;
    this.scanning = true;
    try {
      const { rows, complete } = await this.loadChaseable();
      const seen = new Set<string>();
      for (const row of rows) {
        seen.add(row.id);
        let chase = this.chases.get(row.id);
        if (chase) {
          // Pick up fill progress / price / qty written back by reconciliation
          chase.order = row;
          continue;
        }
        if (!getAdapter(row.exchange).capabilities.orders.amend) {
          // No exchange on the cancel-and-replace path is onboarded yet (all
          // three current exchanges support amend)
          console.warn(
            `${this.tag} ${row.exchange} amend unsupported, skip order=${row.id}`,
          );
          continue;
        }
        const account = ownedAccount(
          await db.query.exchangeAccounts.findFirst({
            where: eq(exchangeAccounts.id, row.exchangeAccountId),
          }),
          row,
        );
        if (account?.status !== 'active') continue;
        chase = this.startChase(row, account);
        this.chases.set(row.id, chase);
      }
      /**
       * Stop chasing those outside the in-flight set (filled / cancelled /
       * invalid; for perps also "stop chasing", which deletes the flag).
       *
       * Audit R4-9: this step is only safe **when the scan is complete**.
       * "Not in the results" used to be concluded from a `limit: 100` query
       * with no ordering — once in-flight chased orders exceeded 100, PG made
       * no guarantee which 100 came back, the batch could change every round,
       * and still-resting orders got randomly judged final, unsubscribed from
       * the book and never chased again (nor properly picked back up: if one
       * reappeared next round it became a "new chase" — the starting price
       * reset to the current order price, silently raising the cap basis).
       * When the scan is truncated by the cap, better to keep them one more
       * round: truly final orders get removed by the next complete scan,
       * while wrongly stopping a still in-flight order has no compensating
       * path.
       */
      if (complete) {
        for (const [id, chase] of this.chases) {
          if (!seen.has(id)) {
            chase.unsub();
            this.chases.delete(id);
          }
        }
      }
    } finally {
      this.scanning = false;
    }
  }

  /**
   * Fetch all in-flight chased orders (keyset pagination, advancing stably by
   * ascending id).
   *
   * `complete=false` means the SCAN_MAX_ROWS fallback cap was hit and this
   * round didn't get the full set — callers then **must not** treat "absent"
   * as final. The cap only guards against runaway growth (tens of thousands
   * of in-flight orders on one account would cripple every scan), and
   * hitting it alerts.
   */
  private async loadChaseable(): Promise<{
    rows: OrderRow[];
    complete: boolean;
  }> {
    const out: OrderRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page: OrderRow[] = await db.query.orders.findMany({
        where: and(
          eq(orders.marketType, this.policy.marketType),
          inArray(orders.status, ['pending', 'open', 'partiallyFilled']),
          isNotNull(orders.exchangeOrderId),
          ...this.policy.where,
          ...(cursor ? [gt(orders.id, cursor)] : []),
        ),
        orderBy: asc(orders.id),
        limit: SCAN_PAGE_SIZE,
      });
      out.push(...page);
      if (page.length < SCAN_PAGE_SIZE) return { rows: out, complete: true };
      if (out.length >= SCAN_MAX_ROWS) {
        console.error(
          `[ALERT]${this.tag} scan hit row cap ${SCAN_MAX_ROWS}; not stopping unseen chases this round`,
        );
        return { rows: out, complete: false };
      }
      cursor = page[page.length - 1]?.id;
      if (!cursor) return { rows: out, complete: true };
    }
  }

  private startChase(row: OrderRow, account: AccountRow): Chase {
    const ref: InstrumentRef = {
      exchange: row.exchange,
      marketType: this.policy.marketType,
      symbol: row.symbol,
    };
    const marketEnv = marketEnvFor(row.exchange, account.simulated);
    const initial = Number(row.price ?? 0);
    const chase: Chase = {
      order: row,
      account,
      unsub: () => {},
      initialPrice: initial,
      currentPrice: initial,
      lastAmendAt: 0,
      lastCheckAt: Date.now(),
      busy: false,
      capReached: false,
    };
    chase.unsub = this.bus.subscribeTicker(marketEnv, ref, (ticker) => {
      void this.onTick(chase, ref, { bid: ticker.bid, ask: ticker.ask });
    });
    console.log(
      `${this.tag} chasing order=${row.id} symbol=${row.symbol} side=${row.side} from=${row.price}`,
    );
    return chase;
  }

  private async onTick(
    chase: Chase,
    ref: InstrumentRef,
    book: { bid: string; ask: string },
  ): Promise<void> {
    if (this.stopping || chase.busy) return;
    const now = Date.now();

    // Periodic status confirmation: only an order lookup knows whether an
    // amended order filled (REST polling; see the module comment)
    if (now - chase.lastCheckAt >= ORDER_CHECK_MS) {
      chase.lastCheckAt = now;
      chase.busy = true;
      try {
        // The per-account reporting context (#418) wraps only these two
        // exchange calls: ticks are high-frequency and the decision itself
        // reports nothing; busy is set before entering the context, so
        // concurrency semantics are unchanged
        await inAccountContext(chase.account, () =>
          this.refreshOrder(chase, ref),
        );
      } finally {
        chase.busy = false;
      }
      if (!this.chases.has(chase.order.id)) return;
    }

    const decision = this.policy.decide(
      {
        side: chase.order.side,
        currentPrice: chase.currentPrice,
        initialPrice: chase.initialPrice,
      },
      book,
    );
    if (decision.kind === 'hold') return;
    if (decision.kind === 'cap') {
      if (!chase.capReached) {
        chase.capReached = true;
        console.warn(
          `${this.tag} chase cap reached order=${chase.order.id} target=${decision.target} cap=${decision.cap}，停止追价、留单等待`,
        );
      }
      return;
    }
    chase.capReached = false;
    if (now - chase.lastAmendAt < MIN_AMEND_INTERVAL_MS) return;

    chase.busy = true;
    chase.lastAmendAt = now;
    try {
      await inAccountContext(chase.account, () =>
        this.amend(chase, ref, String(decision.target)),
      );
    } finally {
      chase.busy = false;
    }
  }

  /**
   * Chase amend: a high-frequency operation every 1.5s, only aggregated into
   * the heartbeat, never one event per call
   */
  private async amend(
    chase: Chase,
    ref: InstrumentRef,
    newPrice: string,
  ): Promise<void> {
    return measureTask('order_chasing', 'order_chase_amend', () =>
      this.amendInner(chase, ref, newPrice),
    );
  }

  private async amendInner(
    chase: Chase,
    ref: InstrumentRef,
    newPrice: string,
  ): Promise<void> {
    const row = chase.order;
    const client = privateClientFor(chase.account);
    try {
      const rounding = this.policy.priceRounding?.(row.side);
      await withTimeout(
        client.amendOrder({
          ref,
          orderId: row.exchangeOrderId ?? undefined,
          newPrice,
          ...(rounding ? { priceRounding: rounding } : {}),
        }),
        10_000,
      );
      chase.currentPrice = Number(newPrice);
      await db
        .update(orders)
        .set({ price: newPrice, updatedAt: new Date() })
        .where(eq(orders.id, row.id))
        .catch(() => {});
      console.log(
        `[audit] ${this.policy.name} amended order=${row.id} symbol=${row.symbol} side=${row.side} -> ${newPrice}`,
      );
    } catch (err) {
      if (err instanceof OrderGoneError) {
        // Already filled / cancelled: confirm the final state and stop chasing
        await this.refreshOrder(chase, ref);
        return;
      }
      console.warn(`${this.tag} amend failed order=${row.id}: ${errMsg(err)}`);
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * Confirm the current state via getOrder; on a final state, write back
   * locally and stop chasing
   */
  private async refreshOrder(chase: Chase, ref: InstrumentRef): Promise<void> {
    const row = chase.order;
    if (!row.exchangeOrderId) return;
    const client = privateClientFor(chase.account);
    try {
      const o = await withTimeout(
        client.getOrder(ref, { orderId: row.exchangeOrderId }),
        8_000,
      );
      await db
        .update(orders)
        .set({
          status: o.status,
          filledQuantity: o.filledQuantity,
          avgFillPrice: o.avgFillPrice ?? null,
          price: o.price ?? row.price,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, row.id))
        .catch(() => {});
      /**
       * The chase checks the order every 8 seconds, almost always seeing fills
       * before api's 60s reconciliation — once it writes the filled qty,
       * reconciliation no longer sees "0 → N" and the fill would get no
       * notification (#428). chase.order is the snapshot from the last DB
       * read; after notifying, advance its filled qty so the next partial
       * fill is computed as a delta
       */

      notifyEngineOrderFill(row, {
        status: o.status,
        filledQuantity: o.filledQuantity,
        avgFillPrice: o.avgFillPrice,
        filledAt: o.updatedTs,
      });
      if (Number(o.filledQuantity) > Number(row.filledQuantity ?? '0')) {
        chase.order = { ...row, filledQuantity: o.filledQuantity };
      }
      if (
        o.status === 'filled' ||
        o.status === 'canceled' ||
        o.status === 'rejected' ||
        o.status === 'expired'
      ) {
        chase.unsub();
        this.chases.delete(row.id);
        console.log(
          `${this.tag} chase finished order=${row.id} status=${o.status} filled=${o.filledQuantity}`,
        );
      } else if (o.price) {
        chase.currentPrice = Number(o.price);
      }
    } catch (err) {
      if (err instanceof OrderGoneError) {
        chase.unsub();
        this.chases.delete(row.id);
        await db
          .update(orders)
          .set({ status: 'canceled', updatedAt: new Date() })
          .where(eq(orders.id, row.id))
          .catch(() => {});
        return;
      }
      console.warn(
        `${this.tag} order check failed order=${row.id}: ${errMsg(err)}`,
      );
    } finally {
      await client.close().catch(() => {});
    }
  }
}
