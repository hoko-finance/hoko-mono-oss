/**
 * `/paper/*` (#1899): the paper deployment's own endpoints. Mounted only
 * when `HOKO_PAPER=1` (paper/mount.ts); on the live api these paths don't
 * exist at all (404), not even as a disabled stub.
 *
 * - `POST /paper/ensure`: the user's wallet + their two paper account rows
 *   (accounts.ts); idempotent, the web calls it on every load.
 * - `POST /paper/reset`: back to the initial balance in a new epoch, then
 *   the **existing** perp sync rewrites the local snapshots so the panels
 *   show the empty account at once instead of at the next sync tick.
 * - `GET /paper/status`: epoch, balances, last reset.
 * - `GET /paper/analytics?epoch=`: one epoch's analysis (#1902) and the
 *   list of epochs; default = the current one.
 *
 * Kept out of the `AppType` chain in app.ts (that chain is the live api's
 * route table, pinned by route-table.test.ts); the web takes these types
 * from `PaperAppType` instead, the same way the hosted frontend takes
 * `CloudAppType`.
 */

import { isIanaTimeZone, PAPER_COIN_CURRENCIES } from '@hoko/paper-exchange';
import {
  ensureWallet,
  PAPER_SOURCES,
  type PaperSource,
} from '@hoko/paper-venue';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { db } from '../lib/db';
import { env } from '../lib/env';
import { ensureUser } from '../lib/users';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import { ensurePaperAccounts } from './accounts';
import { paperEpochAnalytics } from './analytics';
import { paperVenue } from './boot';
import {
  paperWalletStatus,
  resetPaperAccount,
  syncPaperAccounts,
} from './reset';

const paperAccountRef = z.object({
  id: z.uuid(),
  exchange: z.enum(PAPER_SOURCES),
  label: z.string().nullable(),
});

const ensureResponse = z.object({
  epoch: z.number().int(),
  accounts: z.array(paperAccountRef),
  /** Rows created by this call (0 on every call after the first) */
  created: z.number().int(),
});

const paperStatus = z.object({
  epoch: z.number().int(),
  /** The epoch's starting balance (USDT) */
  initialBalance: z.string(),
  /** Ledger balance: initial + realized PnL − fees ± funding */
  balance: z.string(),
  /** balance + unrealized PnL at current marks */
  equity: z.string(),
  /** What a new order may use */
  available: z.string(),
  /** ISO time of the last reset; null = never reset */
  resetAt: z.string().nullable(),
  /**
   * Coin balances (epic #1997): options only, never converted to / from
   * USDT. `balance` is ledger cash, `equity` cash + the open options settled
   * in the coin at their marks, `initial` what the epoch opened with
   */
  coins: z.array(
    z.object({
      currency: z.enum(PAPER_COIN_CURRENCIES),
      balance: z.string(),
      equity: z.string(),
      initial: z.string(),
    }),
  ),
});

const resetResponse = z.object({
  status: paperStatus,
  canceledOrders: z.number().int(),
  closedPositions: z.number().int(),
  /**
   * Per account, the follow-up sync's error code (null = synced). The reset
   * itself is committed either way; a failed sync only means the panels
   * catch up at the next scheduled round
   */
  sync: z.array(
    z.object({
      accountId: z.uuid(),
      exchange: z.enum(PAPER_SOURCES),
      error: z.string().nullable(),
    }),
  ),
});

const equityPoint = z.object({
  ts: z.number(),
  equity: z.number(),
  /**
   * start = the epoch's initial balance; snapshot = the engine's hourly
   * point (real marks); fill = right after a fill (open positions marked at
   * their last fill price); current = live equity now
   */
  kind: z.enum(['start', 'snapshot', 'fill', 'current']),
});

/**
 * Numbers, not decimal strings like the trading endpoints: these are
 * derived statistics for a chart and cards (rounded to 8 dp for money),
 * never fed back into an order or a balance
 */
const analyticsSchema = z.object({
  epoch: z.number().int(),
  initialBalance: z.number(),
  startTs: z.number(),
  endEquity: z.number(),
  curve: z.array(equityPoint),
  returnPct: z.number(),
  maxDrawdown: z.object({
    pct: z.number(),
    usd: z.number(),
    peakTs: z.number().nullable(),
    troughTs: z.number().nullable(),
  }),
  maxDailyDrawdown: z.object({
    pct: z.number(),
    usd: z.number(),
    /** Start of the worst day, in the requested zone (default UTC) */
    day: z.number().nullable(),
  }),
  trades: z.object({
    count: z.number().int(),
    wins: z.number().int(),
    losses: z.number().int(),
    winRatePct: z.number().nullable(),
    profitFactor: z.number().nullable(),
    expectancy: z.number().nullable(),
    avgHoldingMs: z.number().nullable(),
    grossProfit: z.number(),
    grossLoss: z.number(),
  }),
  costs: z.object({
    fees: z.number(),
    funding: z.number(),
    slippage: z.number(),
    slippageFills: z.number().int(),
  }),
  risk: z.object({
    stopLossSharePct: z.number().nullable(),
    withStopLoss: z.number().int(),
    avgRiskPct: z.number().nullable(),
    maxRiskPct: z.number().nullable(),
  }),
  openPositions: z.number().int(),
  tradeList: z.array(
    z.object({
      positionId: z.string(),
      source: z.string(),
      symbol: z.string(),
      side: z.enum(['long', 'short']),
      openedAt: z.number(),
      closedAt: z.number(),
      holdingMs: z.number(),
      closeReason: z.enum(['closed', 'flipped', 'liquidated']),
      peakQty: z.number(),
      netPnl: z.number(),
      fees: z.number(),
      funding: z.number(),
      hadStopLoss: z.boolean(),
      riskPct: z.number().nullable(),
    }),
  ),
  resetClosed: z.array(
    z.object({
      positionId: z.string(),
      source: z.string(),
      symbol: z.string(),
      side: z.enum(['long', 'short']),
      openedAt: z.number(),
      closedAt: z.number(),
      peakQty: z.number(),
      netPnlBeforeReset: z.number(),
    }),
  ),
});

const analyticsResponse = z.object({
  epochs: z.array(
    z.object({
      epoch: z.number().int(),
      startedAt: z.number(),
      endedAt: z.number().nullable(),
      startEquity: z.number(),
      endEquity: z.number(),
      current: z.boolean(),
    }),
  ),
  analytics: analyticsSchema,
});

const limitError = z.object({
  error: z.literal('account_limit'),
  limit: z.object({ scope: z.enum(['exchange', 'user']), max: z.number() }),
});

const ensureRoute = createRoute({
  method: 'post',
  path: '/ensure',
  responses: {
    200: {
      description: '模拟盘钱包与两个账户（okx / bitget）已就绪（幂等）',
      content: { 'application/json': { schema: ensureResponse } },
    },
    409: {
      description: '账户数达到上限，两个账户都没有创建',
      content: { 'application/json': { schema: limitError } },
    },
  },
});

const resetRoute = createRoute({
  method: 'post',
  path: '/reset',
  responses: {
    200: {
      description:
        '已重置：撤掉全部挂单、清掉全部持仓，余额回到初始值，进入新一轮',
      content: { 'application/json': { schema: resetResponse } },
    },
  },
});

const statusRoute = createRoute({
  method: 'get',
  path: '/status',
  responses: {
    200: {
      description: '模拟盘钱包状态（钱包不存在时先建）',
      content: { 'application/json': { schema: paperStatus } },
    },
  },
});

const analyticsRoute = createRoute({
  method: 'get',
  path: '/analytics',
  request: {
    query: z.object({
      epoch: z.coerce.number().int().positive().optional(),
      /**
       * IANA zone the daily drawdown cuts days in — the user's display
       * zone (#1877); absent = UTC. Refused (400) when the runtime doesn't
       * know it, rather than silently falling back to UTC
       */
      tz: z
        .string()
        .max(64)
        .refine(isIanaTimeZone, { message: 'unknown time zone' })
        .optional(),
    }),
  },
  responses: {
    200: {
      description: '某一轮的资金分析与全部轮次列表（缺省为当前轮）',
      content: { 'application/json': { schema: analyticsResponse } },
    },
    404: {
      description: '没有这一轮',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('epoch_not_found') }),
        },
      },
    },
  },
});

const router = new OpenAPIHono<AuthEnv>();
router.use('*', requireAuth);
router.use('*', rateLimit({ windowMs: 60_000, max: 60, methods: ['GET'] }));
router.use('*', rateLimit({ windowMs: 60_000, max: 30, methods: ['POST'] }));
// Reset rewrites the whole account and runs a full sync per paper account:
// a tighter quota of its own on top (limiters are keyed by their own quota,
// so the two don't share a bucket — middleware/rate-limit.ts)
router.use(
  '/reset',
  rateLimit({ windowMs: 60_000, max: 5, methods: ['POST'] }),
);

export const paperRoutes = router
  .openapi(ensureRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const wallet = await ensureWallet(db, user.id);
    const result = await ensurePaperAccounts(db, user.id, {
      perExchange: env.MAX_ACCOUNTS_PER_EXCHANGE,
      perUser: env.MAX_ACCOUNTS_PER_USER,
    });
    if (!result.ok) {
      return c.json(
        { error: 'account_limit' as const, limit: result.limit },
        409,
      );
    }
    if (result.created > 0) {
      console.log(
        `[audit] paper accounts provisioned user=${user.id} created=${result.created}`,
      );
      // New rows carry "synced, nothing open" stamps (freshPaperRowSyncStamps);
      // a real sync right away replaces them instead of waiting for the next
      // stale read or scheduler pass. Not awaited: first sign-in shouldn't
      // wait on it, and the stamps already answer the dashboard's first read
      void syncPaperAccounts(db, user.id)
        .then((out) => {
          for (const s of out) {
            if (s.error === null) continue;
            console.warn(
              `[paper] first sync failed account=${s.accountId} exchange=${s.exchange}: ${s.error}`,
            );
          }
        })
        .catch((e) => {
          console.warn(
            `[paper] first sync failed user=${user.id}: ${e instanceof Error ? e.message : String(e)}`,
          );
        });
    }
    return c.json(
      {
        epoch: wallet.epoch,
        accounts: result.accounts.map((r) => ({
          id: r.id,
          exchange: r.exchange as PaperSource,
          label: r.label,
        })),
        created: result.created,
      },
      200,
    );
  })
  .openapi(resetRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const outcome = await resetPaperAccount(db, user.id, paperVenue().bus);
    return c.json(
      {
        status: await paperWalletStatus(db, user.id),
        canceledOrders: outcome.canceledOrders,
        closedPositions: outcome.closedPositions,
        sync: outcome.sync,
      },
      200,
    );
  })
  .openapi(statusRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await paperWalletStatus(db, user.id), 200);
  })
  .openapi(analyticsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { epoch, tz } = c.req.valid('query');
    const result = await paperEpochAnalytics(db, user.id, {
      ...(epoch === undefined ? {} : { epoch }),
      ...(tz === undefined ? {} : { timeZone: tz }),
      // Same number the wallet cards show, so the curve ends where they do
      liveEquity: async () =>
        Number((await paperWalletStatus(db, user.id)).equity),
    });
    if (!result) return c.json({ error: 'epoch_not_found' as const }, 404);
    return c.json(result, 200);
  });

/**
 * The paper routes at their full path. A separate app so `PaperAppType`
 * carries the `/paper` prefix (the web's `hc<PaperAppType>` is created on
 * the api base URL, like `hc<AppType>`).
 */
export const paperApp = new OpenAPIHono().route('/paper', paperRoutes);
export type PaperAppType = typeof paperApp;
