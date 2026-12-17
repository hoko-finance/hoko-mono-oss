import type { Messages } from './types';

/**
 * The position management page (positions / review) and the close dialog.
 * Keys are flat slugs prefixed `positions-`; reasoning in i18n/index.ts.
 */
export const positions = {
  // —— In-place placeholders on load failure (see lib/load-errors.tsx);
  // section names reuse the two summary card entries ——
  'positions-positions-unavailable-right-now': {
    zh: '持仓暂时取不到',
    en: 'Positions are unavailable right now',
  },
  'positions-closed-trades-unavailable-right-now': {
    zh: '复盘暂时取不到',
    en: 'Closed trades are unavailable right now',
  },

  'positions-failed-load-closed-trades': {
    zh: '加载复盘失败',
    en: 'Failed to load closed trades',
  },

  // —— Close dialog ——
  'positions-close': { zh: '平仓', en: 'Close' },
  'positions-long': { zh: '多', en: 'Long' },
  'positions-short': { zh: '空', en: 'Short' },
  'positions-cross': { zh: '全仓', en: 'Cross' },
  'positions-isolated': { zh: '逐仓', en: 'Isolated' },
  'positions-mark-price': { zh: '标记价格', en: 'Mark price' },
  'positions-no-opposing-quote-book': {
    zh: '盘口暂无对手价',
    en: 'No opposing quote in the book',
  },
  'positions-share-close': { zh: '平仓比例', en: 'Share to close' },
  'positions-position-size': { zh: '持仓量', en: 'Position size' },
  'positions-close-orders-resting': {
    zh: '平仓挂单中',
    en: 'Close orders resting',
  },
  'positions-closable-now': { zh: '本次可平', en: 'Closable now' },
  'positions-estimated-pnl': { zh: '预计收益', en: 'Estimated P&L' },
  'positions-estimated-pnl-usd': {
    zh: '预计收益（USD）',
    en: 'Estimated P&L (USD)',
  },
  'positions-unrealized-pnl-whole-position': {
    zh: '浮动收益（整仓）',
    en: 'Unrealized P&L (whole position)',
  },
  'positions-estimated-mark-price-fill-price-depends': {
    zh: '按标记价估算，实际成交价取决于盘口；不含手续费与资金费',
    en: 'Estimated at the mark price; the fill price depends on the book. Fees and funding not included.',
  },
  'positions-estimated-order-price-only-realized-once': {
    zh: '按委托价估算，成交前不作数；不含手续费与资金费',
    en: 'Estimated at your order price and only realized once it fills. Fees and funding not included.',
  },
  'positions-closing': { zh: '平仓中…', en: 'Closing…' },
  'positions-close-orders-already-out-whole-position': {
    zh: '平仓委托已全量挂出，成交前没有可再平的数量。可在下方把原委托改到上面的价格，或撤单后重新平仓。',
    en: 'Close orders are already out for the whole position, so there is nothing left to close until they fill. Move the order below to the price above, or cancel it and close again.',
  },
  'positions-move-to-this-price': { zh: '改为此价', en: 'Move here' },
  'positions-order-already-at-price': {
    zh: '委托已在这个价格',
    en: 'The order is already at this price',
  },
  'positions-size-exceeds-what-can-closed-right': {
    zh: '平仓数量超过本次可平量（部分持仓已有平仓单挂出），请调低数量',
    en: 'The size exceeds what can be closed right now (part of the position already has close orders resting) — lower it',
  },
  'positions-size-exceeds-position-excess-would-open': {
    zh: '平仓数量超过持仓量，超出部分会开出反向仓位，请调低数量',
    en: 'The size exceeds the position, and the excess would open an opposite position — lower it',
  },
  'positions-note-reduce-only-not-available-when': {
    zh: '注：期权平仓时不支持只减仓功能，平仓前请先确认平仓数量。限价平仓单挂出后 可在「当前委托」查看或撤销，行情波动时可能挂着不成交。',
    en: 'Note: reduce-only is not available when closing options, so double-check the size first. A resting limit close order can be viewed or canceled under Open orders, and may sit unfilled when the market moves.',
  },
  // —— Assets page (#781, formerly the position management page) ——
  'positions-assets': { zh: '资产管理', en: 'Assets' },
  // Date range of the history / review tabs
  'positions-all-time': { zh: '全部时间', en: 'All time' },
  'positions-today': { zh: '今天', en: 'Today' },
  'positions-last-7-days': { zh: '近 7 天', en: 'Last 7 days' },
  'positions-last-30-days': { zh: '近 30 天', en: 'Last 30 days' },
  'positions-last-90-days': { zh: '近 90 天', en: 'Last 90 days' },
  'positions-date-range': { zh: '日期范围', en: 'Date range' },
  'positions-nothing-in-this-date-range': {
    zh: '所选日期范围内没有记录',
    en: 'Nothing in this date range',
  },
  'positions-date-range-basis-tz': {
    zh: '按显示时区（{tz}）的自然日。成交按成交时间、委托按下单时间、复盘按最后平仓时间；复盘的统计也只算这段时间。',
    en: 'Calendar days in your display time zone ({tz}). Trades by fill time, orders by order time, review by last close time; review stats cover this range only.',
  },
  'positions-all-time-incl-fees-funding': {
    zh: '累计 · 含手续费与资金费',
    en: 'All-time · incl. fees & funding',
  },
  'positions-todays-pnl': { zh: '今日盈亏', en: "Today's P&L" },
  'positions-since-time-todays-deposits-withdrawals-not': {
    zh: '自 {time} 起 · 未扣除当日充提',
    en: "Since {time} · today's deposits/withdrawals not deducted",
  },
  // Subtitle for today's PnL net of transfers (#230)
  'positions-since-time': { zh: '自 {time} 起', en: 'Since {time}' },
  'positions-since-time-adjusted-amount-net-transfers': {
    zh: '自 {time} 起 · 已扣除净划入 {amount}',
    en: 'Since {time} · adjusted for {amount} net transfers',
  },
  'positions-added-account-linked-today-not-included': {
    zh: '今天新绑的 {added} 个账户未计入',
    en: '{added} account(s) linked today not included',
  },
  'positions-removed-account-unlinked-today-not-included': {
    zh: '今天解绑的 {removed} 个账户未计入',
    en: '{removed} account(s) unlinked today not included',
  },
  'positions-todays-baseline-not-captured-yet': {
    zh: '今日基准尚未生成',
    en: "Today's baseline not captured yet",
  },
  'positions-live-account-unavailable-not-calculated': {
    zh: '有实盘账户未取到，暂不计算',
    en: 'A live account is unavailable; not calculated',
  },
  'positions-missing-account-unavailable-not-included': {
    zh: '{missing} 个账户未取到，未计入',
    en: '{missing} account(s) unavailable, not included',
  },
  'positions-includes-demo-demo-account': {
    zh: '含 {demo} 个模拟盘账户',
    en: 'Includes {demo} demo account(s)',
  },
  'positions-bitget-balances-shown-one-usdt-valued': {
    zh: 'Bitget 账户按 USDT 折算汇总为一行，暂不分币种列出；可用为账户可用保证金，占用为总权益减可用',
    en: 'Bitget balances are shown as one USDT-valued total, not broken down by coin yet; Available is the account-level available margin and In use is total equity minus it',
  },
  'positions-valued': { zh: '折算', en: 'Valued' },
  'positions-loading-assets': { zh: '资产加载中…', en: 'Loading assets…' },
  'positions-assets-unavailable-right-now': {
    zh: '资产暂时取不到',
    en: 'Assets are unavailable right now',
  },
  'positions-accounts-coins': {
    zh: '{accounts} 个账户 · {coins} 个币种',
    en: '{accounts} account(s) · {coins} coin(s)',
  },
  'positions-avail-in-use': {
    zh: '可用 {available} · 占用 {frozen}',
    en: 'Avail. {available} · In use {frozen}',
  },
  'positions-share-of-total': { zh: '占 {pct}', en: '{pct} of total' },
  'positions-unvalued-coins-not-included': {
    zh: '{unvalued} 个币种无美元折算，未计入',
    en: '{unvalued} coin(s) have no USD value and are not included',
  },
  'positions-balances-unavailable-reason': {
    zh: '余额暂时取不到（{reason}）',
    en: 'Balances unavailable ({reason})',
  },
  'positions-usd-converted-at-each-coin-value': {
    zh: '交易所与账户行是美元合计：可用、占用按各币种自己的估值折算；币种行是币本位数量',
    en: 'Exchange and account rows are USD totals: Available and In use are converted at each coin’s own value; coin rows are in coin units',
  },
  'positions-expand': { zh: '展开', en: 'Expand' },
  'positions-collapse': { zh: '收起', en: 'Collapse' },
  'positions-no-assets': { zh: '暂无资产', en: 'No assets' },
  'positions-name-col': {
    zh: '交易所 / 账户 / 币种',
    en: 'Exchange / Account / Coin',
  },
  'positions-total': { zh: '总额', en: 'Total' },
  'positions-held-open-orders-position-margin-etc': {
    zh: '挂单、持仓保证金等占用的部分',
    en: 'Held by open orders, position margin, etc.',
  },
  'positions-use': { zh: '占用', en: 'In use' },
  'positions-value-usd': { zh: '估值（USD）', en: 'Value (USD)' },
  'positions-total-total-avail-available': {
    zh: '总额 {total} · 可用 {available}',
    en: 'Total {total} · Avail. {available}',
  },
  'positions-close-combines-parts-fill-lot-entries': {
    zh: '这次平仓由 {parts} 条成交 × 批次合成；开仓价、平仓价为按量加权均价',
    en: 'This close combines {parts} fill × lot entries; entry and close prices are size-weighted averages',
  },
  'positions-parts-merged': { zh: '合并 {parts} 笔', en: '{parts} merged' },
  'positions-positions': { zh: '持仓', en: 'Positions' },
  'positions-orders': { zh: '委托', en: 'Orders' },
  'positions-history': { zh: '历史', en: 'History' },
  'positions-review': { zh: '复盘', en: 'Review' },
  'positions-min-min': { zh: '{min} 分钟', en: '{min} min' },
  'positions-hr-h': { zh: '{hr} 小时', en: '{hr} h' },
  'positions-v0': { zh: '{v0} 天', en: '{v0} d' },
  'positions-uncountedpositions-not-converted-usd': {
    zh: '{uncountedPositions} 笔未折算美元',
    en: '{uncountedPositions} not converted to USD',
  },
  'positions-simulatedpositions-demo': {
    zh: '{simulatedPositions} 笔模拟盘',
    en: '{simulatedPositions} on demo',
  },
  'positions-v0-not-included': {
    zh: '另有 {v0}未计入',
    en: '{v0} not included',
  },
  'positions-unrealized-pnl': { zh: '未实现盈亏', en: 'Unrealized P&L' },

  // —— Positions tab ——
  'positions-entry-price-short': { zh: '开仓价', en: 'Entry price' },
  'positions-unknown-origin': { zh: '来源不明', en: 'Unknown origin' },
  // Margin buffer consumption ratio: the risk column's primary metric, and
  // the sort key for "按风险" (By risk) (see riskMetric). The definition is
  // deliberately not spelled out: the sort key changed once (distance to
  // liquidation → buffer consumption ratio), and the old copy hard-coding
  // the definition, "按爆仓距离" (By distance to liquidation), wasn't updated
  // that time and was wrong in the UI for a whole release
  'positions-leverage': { zh: '杠杆', en: 'Leverage' },

  // —— Review tab ——
  'positions-cumulative-realized-pnl': {
    zh: '累计已实现盈亏',
    en: 'Cumulative realized P&L',
  },
  'positions-net-fees': { zh: '已扣手续费', en: 'net of fees' },
  'positions-win-rate': { zh: '胜率', en: 'Win rate' },
  // Review by position (#1286): the cumulative card's subtitle and its ⓘ
  'positions-incl-fees-funding': {
    zh: '含手续费与资金费',
    en: 'incl. fees & funding',
  },
  'positions-realized-pnl-closed-pnl-fees-funding-p': {
    zh: '已实现盈亏 = 平仓收益 + 手续费 + 资金费。永续的资金费取自交易所的历史仓位记录；取不到时按持仓时段对本地资金费流水求和，但同一合约同期还有别的仓位、或流水没有完整覆盖那段时间时，就标「资金费未知」，该仓位的盈亏不含资金费。只计入实盘、已平完的仓位：胜率、均盈 / 均亏只用能完整归因的仓位；累计已实现盈亏另含无法完整归因的仓位里已归因的平仓与已知的资金费。',
    en: 'Realized P&L = closed P&L + fees + funding. Perp funding comes from the exchange’s position history; failing that, local funding records over the holding period are summed — unless another position on the same contract overlapped it or the records don’t fully cover that period. Then funding is marked unknown and that position’s P&L excludes it. Only live, fully closed positions count: win rate and averages use positions that can be attributed in full; the cumulative total also includes the attributed closes and known funding of positions that can’t.',
  },
  'positions-attributed-positions': {
    zh: '已归因仓位',
    en: 'Attributed positions',
  },
  'positions-unattributed-more-positions-not-in-win-rate': {
    zh: '另有 {unattributed} 个仓位无法完整归因（不计入胜率与均盈 / 均亏）',
    en: '{unattributed} more positions can’t be attributed in full and are left out of win rate and averages',
  },
  'positions-funding-unknown-perp-positions-pnl-excludes': {
    zh: '{n} 个永续仓位资金费未知，其盈亏不含资金费',
    en: '{n} perp positions have unknown funding; their P&L excludes it',
  },
  'positions-no-closed-positions-yet': {
    zh: '还没有已平完的仓位',
    en: 'No closed positions yet',
  },
  'positions-some-positions-funding-unknown': {
    zh: '部分仓位资金费未知，未计入',
    en: 'Funding unknown for some positions, not included',
  },
  'positions-show': { zh: '展开', en: 'Show' },
  'positions-hide': { zh: '收起', en: 'Hide' },
  // Coin-margined option position closed in several steps: one rate for the
  // whole position is an average, not "the" index price at close
  'positions-converted-weighted-index-price-v0-original': {
    zh: '按各笔平仓 / 交割时指数价的加权平均 {v0} 折算，原值 {v1}',
    en: 'Converted at a weighted average of the index prices at each close/settlement ({v0}); original {v1}',
  },
  'positions-funding-not-included': { zh: '未计入', en: 'Not included' },
  // The per-close breakdown (#1340) has no funding row: funding exists only
  // per position, never per close
  'positions-funding-counted-on-position': {
    zh: '资金费按整个仓位计入，见仓位行',
    en: 'Funding is counted on the whole position; see the position row',
  },
  'positions-realized-pnl-closed-pnl-fees-excludes-funding': {
    zh: '已实现盈亏 = 平仓收益 + 手续费（取不到这个仓位的资金费，未计入）',
    en: 'Realized P&L = closed P&L + fees (funding for this position is unavailable and not included)',
  },
  'positions-closes-n': { zh: '{n} 笔平仓', en: '{n} closes' },
  'positions-wins-w-losses-l': {
    zh: '{wins} 胜 / {losses} 负',
    en: '{wins}W / {losses}L',
  },
  'positions-avg-win-loss-ratio': {
    zh: '平均盈亏比',
    en: 'Avg win/loss ratio',
  },
  'positions-avg-win-v0-avg-loss-v1': {
    zh: '均盈 {v0} / 均亏 {v1}',
    en: 'Avg win {v0} / avg loss {v1}',
  },
  'positions-loading-review': { zh: '复盘加载中…', en: 'Loading review…' },
  'positions-exit-price': { zh: '平仓价', en: 'Exit price' },
  'positions-holding-time': { zh: '持仓时长', en: 'Holding time' },
  'positions-realized-pnl': { zh: '已实现盈亏', en: 'Realized P&L' },
  // Definition hint for that column of the positions table (on the column
  // name on desktop, on the value on mobile; same sentence)
  // Mobile cards have no column names, so the value carries these words
  // itself
  'positions-unattributed': { zh: '无法归因', en: 'Unattributed' },
  // The exit price on review settlement rows is the settlement index, not a
  // premium (#778)
  'positions-underlying-index-price-settlement-usd': {
    zh: '交割时的标的指数价（USD）',
    en: 'Underlying index price at settlement (USD)',
  },
  // USD conversion basis for coin-margined option PnL (#774): the note on
  // the ≈$ number
  'positions-converted-index-price-close-v0-original': {
    zh: '按平仓时指数价 {v0} 折算，原值 {v1}',
    en: 'Converted at the index price at close ({v0}); original {v1}',
  },
  'positions-converted-index-price-settlement-v0-original': {
    zh: '按交割时指数价 {v0} 折算，原值 {v1}',
    en: 'Converted at the index price at settlement ({v0}); original {v1}',
  },

  // —— Orders / conditional orders tab ——
  'positions-cancel': { zh: '撤销', en: 'Cancel' },
  'positions-trigger-price': { zh: '触发价', en: 'Trigger price' },
  'positions-too-many-conditional-orders-list-showing': {
    zh: '条件单过多，仅显示前 200 条——撤单请到对应交易页操作',
    en: 'Too many conditional orders to list — showing the first 200. Cancel from the matching trading page.',
  },
  'positions-no-orders-flight': {
    zh: '当前没有在途委托',
    en: 'No orders in flight',
  },
  'positions-type': { zh: '类型', en: 'Type' },
  'positions-trailing': { zh: ' · 移动', en: ' · trailing' },
  'positions-keep': { zh: '保留', en: 'Keep' },
  'positions-canceling': { zh: '撤销中…', en: 'Canceling…' },
  'positions-trade-history': { zh: '历史成交', en: 'Trade history' },
  'positions-order-history': { zh: '历史委托', en: 'Order history' },
  'positions-origin': { zh: '归属', en: 'Origin' },
  'positions-hoko-only': { zh: '仅本平台', en: 'Hoko only' },
  'positions-include-exchange-side': {
    zh: '含交易所侧',
    en: 'Include exchange side',
  },
  'positions-only-fills-from-orders-placed-through': {
    zh: '只看经 Hoko 下出去的单的成交',
    en: 'Only fills from orders placed through Hoko',
  },
  'positions-plus-fills-made-directly-exchange-app': {
    zh: '并上你直接在交易所 App 里成交的那些（本平台没有对应的委托行）',
    en: 'Plus fills you made directly in the exchange app (which have no matching order row here)',
  },
  'positions-no-order-history': { zh: '暂无历史委托', en: 'No order history' },
  'positions-no-trade-history': { zh: '暂无历史成交', en: 'No trade history' },
  'positions-entry-trigger': { zh: '入场触发', en: 'Entry trigger' },
  'positions-scheduled-close': { zh: '定时平仓', en: 'Scheduled close' },
  // —— Whole sentences with embedded links / values ——
  'positions-close-price-v0': {
    zh: '平仓价格（{v0}）',
    en: 'Close price ({v0})',
  },
  'positions-close-size-qtyunit': {
    zh: '平仓数量（{qtyUnit}）',
    en: 'Close size ({qtyUnit})',
  },
  'positions-price-step-tickstr': {
    zh: '价格步进 {tickStr}',
    en: 'Price step {tickStr}',
  },
  'positions-v0-v1-held-v2-v3': {
    zh: '{v0} · {v1} · 持仓 {v2} · {v3}',
    en: '{v0} · {v1} · held {v2} · {v3}',
  },
  // In-place close on position rows (position-row-actions.tsx)
  'positions-close-reduce': { zh: '平仓 / 减仓', en: 'Close / reduce' },
  'positions-v0-positions-view-only-here-manage': {
    zh: '{v0} 的仓位暂只支持查看，请到交易所操作',
    en: '{v0} positions are view-only here — manage them on the exchange',
  },
  // Same meaning as the options panel entry, differing only in the tab it
  // points to (called "当前委托" (Open orders) in the panel)
  'positions-full-size-already-working-close-orders': {
    zh: '平仓委托已全量挂出，如需市价平仓请先到「委托」页签撤销原委托',
    en: 'The full size is already working as close orders — cancel them on the Orders tab first to close at market',
  },

  // —— Review: how this write-off happened ——
  'positions-reconciled-out': { zh: '对账冲平', en: 'Reconciled out' },
  'positions-contract-expired-settled-settlement-price-p': {
    zh: '合约到期按结算价交割，盈亏取交易所的入账原值',
    en: 'The contract expired and settled at the settlement price; the P&L is the exchange\u2019s own booked figure.',
  },
  'positions-part-position-gone-exchange-but-matching': {
    zh: '这部分仓位在交易所侧已经不在了，但对应的成交超出了回捞窗（或该交易所不提供成交查询），平仓价与盈亏无从得知',
    en: 'This part of the position is gone on the exchange, but the matching fill fell outside the lookback window (or the exchange offers no trade query), so the close price and P&L cannot be known.',
  },

  // —— Position ↔ order ——
  'positions-order-has-not-paged-yet-historyid': {
    zh: '这张委托还没翻到（historyId={id}），点「加载更多」继续找',
    en: 'This order has not been paged in yet (historyId={id}) — keep loading more to find it',
  },
} as const satisfies Messages;
