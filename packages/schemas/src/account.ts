import { z } from 'zod';
import { decimal, timestampMs } from './common';
import { type ExchangeId, exchangeId, instrumentRef } from './exchange';

export const balance = z.object({
  currency: z.string(),
  total: decimal,
  available: decimal,
  frozen: decimal,
  /**
   * USD value (converted by the exchange, e.g. OKX eqUsd); omitted when no
   * conversion data
   */
  usdValue: decimal.optional(),
  /**
   * This currency's own wallet balance, separate from available: on some
   * exchanges available is account-level available margin (e.g. Bitget UTA's
   * effEquity-imr), which can deviate markedly from how much of this coin the
   * user actually holds due to position/order usage or multi-currency
   * conversion. Omitted = the exchange can't tell the two apart, and callers
   * fall back to available.
   */
  walletBalance: decimal.optional(),
});
export type Balance = z.infer<typeof balance>;

/**
 * Why fetching private account data (equity, positions) failed (omitted on
 * success). The UI uses it to decide the message and whether the user must
 * act: the first three need user action (won't heal themselves), while
 * unavailable is mostly transient (the next poll may recover on its own).
 */
export const equityErrorCode = z.enum([
  /**
   * Request egress IP is not on this key's whitelist (criterion in
   * isIpRejection)
   */
  'ip_rejected',
  /**
   * Credentials rejected by the exchange (key deleted/expired/wrong
   * environment), or the local ciphertext can no longer be decrypted → rebind
   * needed
   */
  'invalid_key',
  /** This exchange's private API isn't integrated yet */
  'unsupported',
  /** Exchange unreachable, rate-limited or timed out */
  'unavailable',
]);
export type EquityErrorCode = z.infer<typeof equityErrorCode>;

/**
 * Is this exchange rejection "egress IP not on this key's whitelist".
 *
 * Must be kept separate from "key invalid": the user's next step differs
 * completely — with an IP rejection the key itself is fine, and what's needed
 * is adding our egress IP to the whitelist; guiding them to rebind as for an
 * invalid key, the new key isn't whitelisted either, and the user goes in
 * circles (Issue #407: a production Deribit account was reported every sync
 * round as "API Key 已失效，请重新绑定" (API key invalid, please rebind)).
 *
 * Why `detail` is needed: Deribit's 13009 `unauthorized` is a **shared
 * code** — token expiry, insufficient scope and IP not whitelisted all return
 * it, with the real cause only in `error.data.reason` (`bad_ip` is a value
 * measured in production; the official error code table doesn't list it).
 * Looking up by code alone can't recognize it, and treating all 13009 as IP
 * rejection would wrongly hit the token-expiry case.
 *
 * api's sync / equity / binding validation and web's binding page all use
 * this one; don't write code tables elsewhere.
 */
export function isIpRejection(
  exchange: ExchangeId,
  code: string | undefined,
  detail?: string,
): boolean {
  switch (exchange) {
    case 'okx':
      return code === '50110';
    case 'bitget':
      return code === '40018';
    case 'deribit':
      return code === '13009' && detail === 'bad_ip';
    default:
      return false;
  }
}

/**
 * Upstream structured rejection reasons allowed into acks: short
 * machine-readable codes. Upstream free text may echo account details, so it
 * isn't let through
 */
const REASON_DETAIL_RE = /^[a-z0-9_]{1,48}$/i;

export function reasonDetail(raw: string | undefined): string | undefined {
  return raw && REASON_DETAIL_RE.test(raw) ? raw : undefined;
}

/** Workbench total-assets card: equity snapshot of one bound account */
export const accountEquity = z.object({
  /** exchange_accounts.id (not the exchange-side uid) */
  accountId: z.string(),
  exchange: exchangeId,
  simulated: z.boolean(),
  /**
   * Masked key for display (taken at binding: first 5 chars + asterisks)
   */
  apiKeyMasked: z.string().optional(),
  /**
   * Key has no trade permission (read-only); omitted when no detection data
   * from binding
   */
  readOnly: z.boolean().optional(),
  /**
   * Total equity in USD; omitted when fetching failed (exchange unreachable /
   * not integrated)
   */
  equityUsd: decimal.optional(),
  /**
   * Available balance per currency (currencies > 0; for coin-margined budget
   * checks on the order page); omitted when fetching failed
   */
  coinBalances: z
    .array(z.object({ currency: z.string(), available: decimal }))
    .optional(),
  /**
   * Per-currency balance details (the asset page's "资产" (Assets) tab): only
   * currencies with total > 0.
   *
   * Separate from `coinBalances` rather than adding fields to it: that one
   * only takes currencies with available > 0 and is the order page's budget
   * basis — a coin fully tied up by resting orders has available 0 but must
   * still be listed on the asset page; with two filters in one array, one
   * side always gets hit. Omitted when fetching failed.
   */
  balances: z.array(balance).optional(),
  /**
   * Why equityUsd is omitted; omitted on success. Excludes the exchange's raw
   * message (may echo the key)
   */
  equityError: equityErrorCode.optional(),
});
export type AccountEquity = z.infer<typeof accountEquity>;

/**
 * Today's PnL (#230): Σ over each live account (current equity − day-cut
 * equity − net transfers in since the snapshot). Rules and the reasons for
 * the three exclusions are in apps/api's lib/today-pnl.ts.
 */
export const todayPnlView = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    /** Signed, USD with two decimals */
    pnlUsd: decimal,
    /**
     * Start time = when the day-cut snapshot was taken (the day's first full
     * success, not necessarily midnight)
     */
    sinceTs: z.number(),
    /**
     * Net transfers in (positive = in). `known: false` = some counted account
     * couldn't provide transfer records (exchange not integrated or this
     * round's query failed); pnlUsd then has **no** transfers deducted, and the
     * page must say so truthfully
     */
    transfers: z.discriminatedUnion('known', [
      z.object({ known: z.literal(true), netUsd: decimal }),
      z.object({ known: z.literal(false) }),
    ]),
    /**
     * Number of live accounts not counted: added = bound after the snapshot,
     * removed = unbound after the snapshot, failed = equity unavailable this
     * round
     */
    excluded: z.object({
      added: z.number().int(),
      removed: z.number().int(),
      failed: z.number().int(),
    }),
  }),
  /** No successful day cut yet today (or today's row is incomplete) */
  z.object({ status: z.literal('no_baseline') }),
  /** Not a single live account that can be subtracted */
  z.object({ status: z.literal('no_live') }),
]);
export type TodayPnlView = z.infer<typeof todayPnlView>;

/** GET /exchange-accounts/portfolio: asset summary of bound accounts */
export const portfolioSummary = z.object({
  /**
   * Sum of equityUsd of successfully fetched accounts; failed accounts aren't
   * counted (the UI must flag the incomplete basis by equityError)
   */
  totalUsd: decimal,
  accounts: z.array(accountEquity),
  /**
   * Today's PnL. Unlike totalUsd, **live only** (demo trading writes no
   * day-cut baseline). Fetched in the same request as equity; reason in the
   * file header of lib/today-pnl.ts
   */
  todayPnl: todayPnlView,
  /**
   * Egress IPs measured by the server when some account was rejected by an
   * IP whitelist, for the user to whitelist directly
   */
  egressIps: z.array(z.string()).optional(),
});
export type PortfolioSummary = z.infer<typeof portfolioSummary>;

export const position = z.object({
  ref: instrumentRef,
  side: z.enum(['long', 'short']),
  quantity: decimal, // in base
  /**
   * Position size in contracts (exchanges' contract count, always positive);
   * omitted for markets without contracts
   */
  contracts: decimal.optional(),
  /**
   * Position notional (USD, the exchange's conversion basis, e.g. OKX
   * notionalUsd)
   */
  notionalUsd: decimal.optional(),
  entryPrice: decimal,
  markPrice: decimal,
  unrealizedPnl: decimal,
  /**
   * Unrealized PnL ratio (0.12 = +12%). **Only the number the exchange itself
   * gives** — OKX `uplRatio`, Bitget `profitRate`, both on the same basis:
   * PnL ÷ margin used, i.e. the "收益率" (ROE) users see on the app's
   * positions page.
   *
   * The platform must not fill this with "PnL ÷ notional": that's an
   * **unleveraged** return, a tenth of the app's number on a 10x position,
   * and the mismatch becomes "the platform miscalculated". If the exchange
   * doesn't give it, leave it empty; the UI handles omission everywhere (the
   * workbench falls back to showing only the amount).
   */
  unrealizedPnlRatio: decimal.optional(),
  /**
   * Unrealized PnL in USD (coin-margined converted at the underlying index
   * price; USD-margined is the raw value)
   */
  unrealizedPnlUsd: decimal.optional(),
  /**
   * **Realized PnL** over this position's life (in the margin currency).
   * Likewise **only the number the exchange itself gives** (OKX
   * `realizedPnl`, Bitget `curRealisedPnl`); the platform doesn't compute
   * another from the fill ledger — once the two disagree, users always trust
   * the one in the exchange app.
   *
   * The two bases aren't identical: OKX's includes fees/funding/liquidation
   * penalty
   * (`realizedPnl` = `pnl`+`fee`+`fundingFee`+`liqPenalty`+`settledPnl`),
   * Bitget's excludes fees and funding. The difference is passed through
   * truthfully without any leveling — leveling would need the platform to
   * compute fees itself, which brings back "computing a number of our own
   * that doesn't match".
   *
   * **After a position is fully closed the exchange resets it to zero** (this
   * column follows the position's lifecycle, not the account's cumulative
   * history). So it's only meaningful on the position panel and can't be used
   * as a settlement basis.
   */
  realizedPnl: decimal.optional(),
  /**
   * Realized PnL in USD (same basis as unrealizedPnlUsd: coin-margined
   * converted at the underlying index price)
   */
  realizedPnlUsd: decimal.optional(),
  /**
   * Breakdown of `realizedPnl`, for expanding "where this realized PnL came
   * from" on the panel. Both exchanges' position endpoints give the same three
   * parts, so a cross-exchange breakdown of the same shape can be assembled:
   * - `closingPnl` **close PnL** (fees excluded): OKX `pnl` / Bitget
   *   `curRealisedPnl`;
   * - `funding` **funding fees**: OKX `fundingFee` / Bitget `totalFunding`;
   * - `fee` **fees**: OKX `fee` / Bitget `openFeeTotal + closeFeeTotal`.
   * All three are in the margin currency; negative means a deduction.
   *
   * **The three don't necessarily sum to `realizedPnl`**: OKX also includes
   * liquidation penalty and settled PnL in the total (see realizedPnl's
   * formula). The total is always `realizedPnl`; the UI shows the difference
   * as "其他" (Other), and must never conversely substitute the sum of the
   * three for the total — that would undercount penalties on positions that
   * were liquidated.
   */
  realizedPnlParts: z
    .object({ closingPnl: decimal, funding: decimal, fee: decimal })
    .optional(),
  leverage: z.number().optional(),
  marginMode: z.enum(['cross', 'isolated']).optional(),
  liquidationPrice: decimal.optional(), // PRD: liquidation price display
  /**
   * **Breakeven price**: closing here neither gains nor loses. **Only the
   * number the exchange itself gives** — OKX `bePx`, Bitget `breakEvenPrice`;
   * both already include open/close fees (and funding), so it differs from
   * the average entry price. The platform doesn't compute it from fee rates:
   * fee tiers, fee kickbacks and funding all live on the exchange side, and a
   * computed one wouldn't match the app. When the exchange doesn't give it
   * (empty string / 0, Deribit) it's left empty, and the chart doesn't draw
   * this line.
   */
  breakEvenPrice: decimal.optional(),
  marginUsed: decimal.optional(),
  /**
   * **Position creation time** (exchange basis): OKX `cTime`, Bitget
   * `createdTime`; both docs call it "持仓创建时间" (position creation time).
   *
   * Different from `ts` (this row's snapshot update time, OKX `uTime` /
   * Bitget `updatedTime`): adding, partial closes and a funding settlement
   * all push `ts`, while this column stays put from open — "how long has this
   * position been held" on the panel asks exactly this. Substituting `ts`
   * would show a position held for three days as "just opened" after every
   * add.
   *
   * **Omitted = upstream didn't give it** (Deribit's positions response has
   * no time at all, nor do snapshots from before this column), not "just
   * opened"; the UI needs its own branch for omission.
   */
  openedTs: timestampMs.optional(),
  ts: timestampMs,
});
export type Position = z.infer<typeof position>;

/** Workbench current positions: position fetch result of one bound account */
export const accountPositions = z.object({
  /** exchange_accounts.id (not the exchange-side uid) */
  accountId: z.string(),
  exchange: exchangeId,
  simulated: z.boolean(),
  /**
   * The account's open contracts; empty array when fetching failed, reason in
   * error
   */
  positions: z.array(position),
  /**
   * When this account's position snapshot last synced successfully (ms);
   * omitted if never synced. Once snapshotted, a key that later becomes
   * invalid just keeps serving stale data instead of erroring naturally — the
   * frontend can only judge "how old this data is" by this.
   */
  syncedAt: timestampMs.optional(),
  /**
   * Why fetching failed; omitted on success. Excludes the exchange's raw
   * message (may echo the key)
   */
  error: equityErrorCode.optional(),
});
export type AccountPositions = z.infer<typeof accountPositions>;

/**
 * GET /exchange-accounts/positions: position summary of bound accounts.
 * Grouped by account rather than flattened so the UI can tell "really no
 * positions" from "some account couldn't be fetched" — both are an empty
 * list once flattened, but the former should show the empty state while the
 * latter must flag the incomplete basis.
 */
export const positionsSummary = z.object({
  accounts: z.array(accountPositions),
});
export type PositionsSummary = z.infer<typeof positionsSummary>;

/** Credential check result (binding flow P0) */
export const apiKeyCheckResult = z.object({
  valid: z.boolean(),
  // The exchange's raw error when invalid (the UI uses it to tell "key wrong"
  // from "IP not whitelisted", etc.)
  reason: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      /**
       * Upstream structured rejection reason (short machine-readable code,
       * passed through the reasonDetail whitelist). Distinguishes real causes
       * when one code maps to several — Deribit 13009's `bad_ip` only shows up
       * here (see isIpRejection)
       */
      detail: z.string().optional(),
      /**
       * "IP not whitelisted" as judged by the server via isIpRejection; the
       * frontend branches on it rather than looking up code tables itself
       */
      ipRejected: z.boolean().optional(),
      // Egress IPs measured by the server when rejected by the IP whitelist,
      // for the user to add to the whitelist
      egressIps: z.array(z.string()).optional(),
    })
    .optional(),
  permissions: z.object({
    read: z.boolean(),
    trade: z.boolean(),
    withdraw: z.boolean(), // true → the upper layer must block binding (PRD P0)
    transfer: z.boolean().optional(),
    /**
     * **Account settings** write permission (contract-level settings such as
     * leverage / margin mode).
     *
     * Not the same as `trade`, and exchanges really do grant them separately:
     * Bitget UTA's `POST /api/v3/account/set-leverage` requires "UTA
     * mgt.(read & write)" (`uta_mgt`), and a key with only "统一账户交易"
     * (Unified account trading) (`uta_trade`) always fails calling it. Our
     * order chain sets leverage **before** placing and rejects on failure
     * (placing first and setting leverage after would fill at the previous
     * multiple), so a "trade only" key binds successfully and every order with
     * leverage gets rejected. The binding page warns about it upfront, so
     * users don't hit it only at the moment of placing.
     *
     * Omitted = the exchange can't tell (OKX/Deribit don't list this
     * permission separately), and the UI doesn't render the row.
     */
    manageAccount: z.boolean().optional(),
  }),
  ipWhitelisted: z.union([z.boolean(), z.literal('unknown')]),
  // Whitelist entries verbatim (only when upstream provides them), used to
  // check whether all our egress IPs are in it; see missingEgressIps.
  // complete=false: upstream can only confirm "some IPs matched" without
  // guaranteeing the full list (Deribit's scope ip: token); missing-IP
  // judgment is then untrustworthy — inferring missing ones from an
  // incomplete list would permanently lock out correctly configured users
  ipWhitelist: z
    .object({ entries: z.array(z.string()), complete: z.boolean() })
    .optional(),
  // Exchange-side account id (prevents duplicate binding; attribution)
  accountId: z.string().optional(),
  // Master / sub-account (OKX: uid === mainUid means master); binding with a
  // sub-account is recommended, isolating it from master account assets
  accountKind: z.enum(['master', 'sub']).optional(),
  /**
   * Exchange-side uid of the parent master account (OKX `mainUid`, Bitget
   * `parentId`). **The master account fills it too** (equal to accountId):
   * grouping by it gives "all bindings under the same master", without
   * stitching two cases. Only obtainable while holding the user's key; if not
   * stored at binding, it has to wait for the user to rebind (#820).
   * Omitted = the exchange can't provide it (Deribit not integrated, field
   * missing in the response); no conclusion drawn.
   */
  masterAccountId: z.string().optional(),
  // Whether already bound to another partner/node → directly determines the
  // fee-share tier (the hosted edition's tier table is in @hoko/schemas/cloud).
  // Bitget reads channelCode from /api/v*/account/info; OKX needs a
  // partner-side endpoint, unknown for now
  brokerAffiliation: z.enum(['self', 'other', 'none', 'unknown']).optional(),
  // The channel code the exchange reports the account as registered under
  // (Bitget `channelCode`), verbatim, only when non-empty. The adapter can't
  // tell whose channel it is (it maps any channel to 'other'); carried out so
  // a deployment that runs its own channel can recognize it (#1373)
  channelCode: z.string().optional(),
  // Bitget: the APIs of the unified account (UTA, /api/v3) and the classic
  // account (/api/v2) aren't interchangeable, and one key can only call one
  // of them, so it's probed and recorded at binding, and later account
  // reads/orders are routed by it
  accountMode: z.enum(['classic', 'uta']).optional(),
  // The exchange returned permission codes we don't recognize: capability
  // bounds unknown, treated as high-risk and passed to the user as is, so
  // they know which one to turn off. Empty/omitted = all permission codes
  // recognized
  unknownScopes: z.array(z.string()).optional(),
});
export type ApiKeyCheckResult = z.infer<typeof apiKeyCheckResult>;

/**
 * High-risk permissions that block binding (PRD P0):
 *  - Withdraw: can move assets out of the exchange, always rejected;
 *  - Unknown permission codes: capability bounds unclear, treated as
 *    high-risk (fail-closed) — a security gate may only fail toward blocking
 *    wrongly.
 * Transfer is **not** blocked: it can only move funds among the user's own
 * master/sub/sibling accounts, assets can't leave the account tree, and
 * Bitget's unified account files "查询账户资产" (Query account assets) under
 * the "管理" (Management) business type that includes transfer, so rejecting
 * it would mean balances can't be read. Transfer capability is still recorded
 * truthfully in permissions.transfer for UI hints.
 * The decision lives here so the API's binding gate and the frontend's
 * detection card share one policy.
 */
export function hasBlockedPermissions(check: ApiKeyCheckResult): boolean {
  return check.permissions.withdraw || (check.unknownScopes?.length ?? 0) > 0;
}

/**
 * A single IP literal (IPv4 dotted / IPv6 hex-colon); ranges, CIDR and
 * domains don't count
 */
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6_LITERAL = /^[0-9a-fA-F:]+$/;
function isPlainIp(v: string): boolean {
  return IPV4_LITERAL.test(v) || (v.includes(':') && IPV6_LITERAL.test(v));
}

/**
 * Our egress IPs missing from the exchange whitelist — non-empty blocks
 * binding.
 *
 * Why block: when a whitelist is configured but misses one of our IPs,
 * binding checks and manual orders (through the api host) may all work, but
 * trigger-order execution and chase amends sent from the engine host get
 * rejected by the exchange outright — and it only blows up the moment TP/SL
 * actually triggers, with the user unaware. This is the only failure mode
 * that must be caught early by list comparison: if api's own IP weren't
 * whitelisted, the check request would fail with 50110 on the spot.
 *
 * Returns empty in all the following cases (better to miss than to wrongly
 * block — a wrong block would make an already correctly configured user
 * completely unable to bind):
 * - Our IPs aren't configured (EGRESS_IP empty): nothing to compare
 * - The user didn't configure a whitelist at all (ipWhitelisted !== true):
 *   product decision is to warn only and still allow binding
 * - Upstream gave no entries, or the list isn't guaranteed complete
 *   (complete=false, e.g. Deribit)
 * - The whitelist contains non-single-IP entries like ranges/CIDR: our IP may
 *   be covered by some range; if undeterminable, no conclusion
 */
export function missingEgressIps(
  check: ApiKeyCheckResult,
  egressIps: string[],
): string[] {
  if (egressIps.length === 0) return [];
  if (check.ipWhitelisted !== true) return [];
  const wl = check.ipWhitelist;
  if (!wl?.complete) return [];
  const entries = wl.entries.map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) return [];
  const listed = new Set(entries);
  const missing = egressIps.filter((ip) => !listed.has(ip.trim()));
  if (missing.length === 0) return [];
  return entries.every(isPlainIp) ? missing : [];
}
