import { z } from 'zod';
import {
  activityFill,
  activityFillsQuery,
  activityFillsResult,
  activityListQuery,
  activityOrder,
  activityOrderHistoryQuery,
  activityOrderHistoryResult,
  activityOrdersResult,
} from './activity';
import { apiKeyScope } from './api-key';
import { historyRangeQuery } from './common';
import { conditionalOrderView } from './conditional-order';
import { exchangeId, marketType } from './exchange';
import {
  portfolioPositionRow,
  positionHistoryQuery,
  positionHistoryResult,
  positionHistoryRow,
  positionsSummaryResult,
} from './position';
import { tradeNoteView } from './trade-note';
import { tradePlaybookView } from './trade-playbook';

/**
 * Response and query shapes of the **read-only agent API** `/agent/v1`
 * (#2183, Discussion #2180): what AI assistants read with a Hoko API Key.
 *
 * Every list reuses the shape the web reads for the same data and only
 * **adds** fields — the agent sees the same numbers the user sees, and a
 * change to the web contract reaches the agent without a second schema to
 * keep in step.
 *
 * ## What's added to every record (`agentRecordContext`)
 * An assistant reading a mixed list (several exchanges, several accounts on
 * one exchange, perps and options) has to tell rows apart without joining
 * anything, and to call the exchange's public API for the same instrument.
 * The web rows answer that only partly: the market sits inside `ref` on some
 * rows and at the top on others, review rows carry no account at all, and
 * every symbol is Hoko's unified format, which no exchange accepts. So every
 * record carries the same flat fields, whatever its native shape.
 */

/** The flat identity every `/agent/v1` record carries */
export const agentRecordContext = {
  exchange: exchangeId,
  marketType,
  /**
   * Hoko's unified symbol (`BTC-USDT-PERP`, `BTC-27MAR26-70000-C`) — the
   * value the `symbol` query filters take
   */
  symbol: z.string(),
  /**
   * The exchange's own instrument id (OKX `BTC-USDT-SWAP`, Bitget
   * `BTCUSDT`, Deribit `BTC-27MAR26-70000-C`) — pass this to the exchange's
   * public API. **Omitted when there's no mapping rule** for that exchange /
   * market type; never guessed
   */
  rawSymbol: z.string().optional(),
  /** `exchange_accounts.id`: which bound account the record belongs to */
  accountId: z.uuid(),
  /**
   * The account's display name: the user's own label, else
   * `<exchange> <first 6 of accountId>` (several accounts on one exchange
   * must stay distinguishable)
   */
  accountName: z.string(),
};

/** `exchange` filter added to every `/agent/v1` list */
export const agentExchangeFilter = {
  /** Only one exchange; omitted = every exchange */
  exchange: exchangeId.optional(),
};

/** Opaque cursor pagination, same basis as every web list */
const agentPage = {
  /** Default 50, max 200 */
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /** `nextCursor` of the previous page, passed back as is */
  cursor: z.string().max(128).optional(),
};

// ---------- /me ----------

/** One bound exchange account, as `/agent/v1/me` lists them */
export const agentAccount = z.object({
  accountId: z.uuid(),
  accountName: z.string(),
  exchange: exchangeId,
  /** Demo trading account (the exchange's simulated environment) */
  simulated: z.boolean(),
  /**
   * `active` = synced now; `invalid` = the exchange rejects its key;
   * `unbound` = removed by the user — its history still appears in the
   * history lists, its open orders / positions don't
   */
  status: z.enum(['active', 'invalid', 'unbound']),
});
export type AgentAccount = z.infer<typeof agentAccount>;

export const agentMeResult = z.object({
  /** The key making this request (never the key itself) */
  key: z.object({
    id: z.uuid(),
    name: z.string(),
    /** First 12 characters of the key, as the settings page shows them */
    prefix: z.string(),
    scopes: z.array(apiKeyScope),
    createdAt: z.number(),
    /** null = never expires */
    expiresAt: z.number().nullable(),
  }),
  /**
   * `live` = the real-trading deployment; `paper` = the paper-trading
   * deployment (simulated venues, its own database). Keys of one never work
   * on the other
   */
  deployment: z.enum(['live', 'paper']),
  accounts: z.array(agentAccount),
});
export type AgentMeResult = z.infer<typeof agentMeResult>;

// ---------- /positions ----------

export const agentPositionsQuery = z.object(agentExchangeFilter);
export type AgentPositionsQuery = z.infer<typeof agentPositionsQuery>;

export const agentPositionRow = portfolioPositionRow.extend(agentRecordContext);
export type AgentPositionRow = z.infer<typeof agentPositionRow>;

export const agentPositionsResult = positionsSummaryResult.extend({
  positions: z.array(agentPositionRow),
  accounts: z.array(
    positionsSummaryResult.shape.accounts.element.extend({
      accountName: z.string(),
    }),
  ),
});
export type AgentPositionsResult = z.infer<typeof agentPositionsResult>;

// ---------- /positions/history ----------

export const agentPositionHistoryQuery =
  positionHistoryQuery.extend(agentExchangeFilter);
export type AgentPositionHistoryQuery = z.infer<
  typeof agentPositionHistoryQuery
>;

export const agentPositionHistoryRow =
  positionHistoryRow.extend(agentRecordContext);
export type AgentPositionHistoryRow = z.infer<typeof agentPositionHistoryRow>;

export const agentPositionHistoryResult = positionHistoryResult.extend({
  rows: z.array(agentPositionHistoryRow),
});
export type AgentPositionHistoryResult = z.infer<
  typeof agentPositionHistoryResult
>;

// ---------- /orders, /orders/history ----------

export const agentOrdersQuery = activityListQuery.extend(agentExchangeFilter);
export type AgentOrdersQuery = z.infer<typeof agentOrdersQuery>;

export const agentOrderHistoryQuery =
  activityOrderHistoryQuery.extend(agentExchangeFilter);
export type AgentOrderHistoryQuery = z.infer<typeof agentOrderHistoryQuery>;

export const agentOrder = activityOrder.extend(agentRecordContext);
export type AgentOrder = z.infer<typeof agentOrder>;

export const agentConditionalOrder =
  conditionalOrderView.extend(agentRecordContext);
export type AgentConditionalOrder = z.infer<typeof agentConditionalOrder>;

export const agentOrdersResult = activityOrdersResult.extend({
  orders: z.array(agentOrder),
});
export type AgentOrdersResult = z.infer<typeof agentOrdersResult>;

export const agentOrderHistoryResult = activityOrderHistoryResult.extend({
  orders: z.array(agentOrder),
  conditionals: z.array(agentConditionalOrder).optional(),
});
export type AgentOrderHistoryResult = z.infer<typeof agentOrderHistoryResult>;

// ---------- /fills ----------

export const agentFillsQuery = activityFillsQuery.extend(agentExchangeFilter);
export type AgentFillsQuery = z.infer<typeof agentFillsQuery>;

export const agentFill = activityFill.extend(agentRecordContext);
export type AgentFill = z.infer<typeof agentFill>;

export const agentFillsResult = activityFillsResult.extend({
  fills: z.array(agentFill),
});
export type AgentFillsResult = z.infer<typeof agentFillsResult>;

// ---------- /option-settlements ----------

/**
 * One option expiry delivery / exercise record (`GET /options/settlements`,
 * the panel's "已交割" tab). Lives here rather than in the route file since
 * the agent API extends it
 */
export const optionSettlementRow = z.object({
  exchange: exchangeId,
  symbol: z.string(),
  side: z.enum(['long', 'short']).optional(),
  /**
   * Quantity in base; omitted when the exchange record gave no
   * multiplier/quantity
   */
  quantity: z.string().optional(),
  /**
   * Delivery settlement price (exchange's basis); omitted when the record
   * didn't give one
   */
  settlementPrice: z.string().optional(),
  /** Settlement PnL (signed; the raw value booked by the exchange) */
  pnl: z.string(),
  pnlCurrency: z.string(),
  /** Demo trading, frozen on the row (per row, not per table) */
  simulated: z.boolean(),
  settledTs: z.number(),
});
export type OptionSettlementRow = z.infer<typeof optionSettlementRow>;

export const optionSettlementsResult = z.object({
  settlements: z.array(optionSettlementRow),
  /** Next-page cursor; omitted = last page reached (not "an error") */
  nextCursor: z.string().optional(),
});

export const agentOptionSettlementsQuery = z.object({
  ...agentPage,
  ...agentExchangeFilter,
  /** By settlement time (see historyRangeQuery) */
  ...historyRangeQuery,
});
export type AgentOptionSettlementsQuery = z.infer<
  typeof agentOptionSettlementsQuery
>;

export const agentOptionSettlement =
  optionSettlementRow.extend(agentRecordContext);
export type AgentOptionSettlement = z.infer<typeof agentOptionSettlement>;

export const agentOptionSettlementsResult = optionSettlementsResult.extend({
  settlements: z.array(agentOptionSettlement),
});
export type AgentOptionSettlementsResult = z.infer<
  typeof agentOptionSettlementsResult
>;

// ---------- /funding-payments ----------

export const agentFundingPaymentsQuery = z.object({
  ...agentPage,
  ...agentExchangeFilter,
  /** Only one contract (unified symbol) */
  symbol: z.string().max(64).optional(),
  /** By settlement time (see historyRangeQuery) */
  ...historyRangeQuery,
});
export type AgentFundingPaymentsQuery = z.infer<
  typeof agentFundingPaymentsQuery
>;

/** One perp funding settlement, as the exchange booked it */
export const agentFundingPayment = z.object({
  id: z.uuid(),
  ...agentRecordContext,
  /**
   * Signed, exactly as booked: negative = paid, positive = received. Not
   * attributed to a position side (bills carry none)
   */
  amount: z.string(),
  /**
   * Currency of `amount`; **empty string when the exchange didn't say** —
   * the amount is real, only its unit is unknown; don't drop the row
   */
  currency: z.string(),
  simulated: z.boolean(),
  settledTs: z.number(),
});
export type AgentFundingPayment = z.infer<typeof agentFundingPayment>;

export const agentFundingPaymentsResult = z.object({
  payments: z.array(agentFundingPayment),
  /** Next-page cursor; omitted = last page */
  nextCursor: z.string().optional(),
});
export type AgentFundingPaymentsResult = z.infer<
  typeof agentFundingPaymentsResult
>;

// ---------- /trade-notes ----------

export const agentTradeNotesQuery = z.object({
  ...agentPage,
  ...agentExchangeFilter,
  marketType: marketType.optional(),
  symbol: z.string().max(64).optional(),
  /** By the note's creation time (see historyRangeQuery) */
  ...historyRangeQuery,
});
export type AgentTradeNotesQuery = z.infer<typeof agentTradeNotesQuery>;

/** One trade-reason note with the order / plan / position it's written on */
export const agentTradeNote = z.object({
  id: z.uuid(),
  ...agentRecordContext,
  /**
   * What it's written on: `order` = an order (`orderId` = hoko order id,
   * `localOrderId` on order / fill rows); `plan` = a perp plan order
   * (`planRequestId`); `position` = a position (`anchorLotId` = the
   * position's first lot = the `id` of its `/positions/history` row)
   */
  anchor: z.enum(['order', 'plan', 'position']),
  orderId: z.uuid().optional(),
  planRequestId: z.uuid().optional(),
  anchorLotId: z.uuid().optional(),
  /** Side of the position anchor; omitted for orders and plans */
  side: z.enum(['long', 'short']).optional(),
  /** Side of the order anchor; omitted for plans and positions */
  orderSide: z.enum(['buy', 'sell']).optional(),
  /** Plain text (list items prefixed `• ` / `1. `) */
  text: z.string(),
  /** The note as written (Tiptap JSON: paragraphs, lists, bold / italic) */
  doc: tradeNoteView.shape.doc,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type AgentTradeNote = z.infer<typeof agentTradeNote>;

export const agentTradeNotesResult = z.object({
  notes: z.array(agentTradeNote),
  /** Next-page cursor; omitted = last page */
  nextCursor: z.string().optional(),
});
export type AgentTradeNotesResult = z.infer<typeof agentTradeNotesResult>;

// ---------- /trade-playbooks ----------

/**
 * One trade playbook in full, plus its plain text (headings, list and task
 * items one per line; tasks prefixed `☑ ` / `☐ `, `tradePlaybookPlainText`)
 */
export const agentTradePlaybook = tradePlaybookView.extend({
  text: z.string(),
});
export type AgentTradePlaybook = z.infer<typeof agentTradePlaybook>;
