import type { Messages } from './types';

/**
 * The order / fill layer shared by the three trading pages: orders table,
 * fills table, conditional orders table, amend dialog, and the pro order
 * panel's fields (order type / price mode / time in force / plan trigger).
 * Keys are flat slugs prefixed `order-`; reasoning in i18n/index.ts.
 */
export const order = {
  // —— Common words ——
  'order-contract': { zh: '合约', en: 'Contract' },
  'order-side': { zh: '方向', en: 'Side' },
  'order-quantity': { zh: '数量', en: 'Quantity' },
  'order-status': { zh: '状态', en: 'Status' },
  'order-actions': { zh: '操作', en: 'Actions' },
  'order-order-price': { zh: '委托价', en: 'Order price' },
  'order-market': { zh: '市价', en: 'Market' },
  // The second-line average fill price under "市价" (Market) in the orders
  // table (with unit)
  'order-filled-price': { zh: '成交 {price}', en: 'Filled at {price}' },
  'order-limit': { zh: '限价', en: 'Limit' },
  'order-buy': { zh: '买入', en: 'Buy' },
  'order-sell': { zh: '卖出', en: 'Sell' },
  'order-buy-short': { zh: '买', en: 'Buy' },
  'order-sell-short': { zh: '卖', en: 'Sell' },
  'order-cancel': { zh: '取消', en: 'Cancel' },
  'order-confirm': { zh: '确认', en: 'Confirm' },
  'order-close': { zh: '关闭', en: 'Close' },
  'order-retrying': { zh: '重试中…', en: 'Retrying…' },
  'order-contracts-unit': { zh: '张', en: 'contract(s)' },
  'order-lot': { zh: '手', en: 'lot(s)' },
  'order-perp': { zh: '永续', en: 'Perp' },
  'order-spot': { zh: '现货', en: 'Spot' },
  // Clickable contract names in lists (open orders / positions): clicking
  // switches the top half of the page to that contract
  'order-show-contract-switch-order-form': {
    zh: '查看该合约行情并切换下单标的',
    en: 'Show this contract and switch the order form to it',
  },
  'order-load-more': { zh: '加载更多', en: 'Load more' },
  'order-show': { zh: '每页', en: 'Show' },
  'order-rows-per-page': { zh: '每页条数', en: 'Rows per page' },
  'order-per-page': { zh: '条', en: 'per page' },

  // —— Orders table ——
  'order-open': { zh: '未成交', en: 'Open' },
  'order-partially-filled': { zh: '部分成交', en: 'Partially filled' },
  'order-filled': { zh: '完全成交', en: 'Filled' },
  'order-canceled': { zh: '已撤销', en: 'Canceled' },
  'order-rejected': { zh: '已拒绝', en: 'Rejected' },
  'order-expired': { zh: '已过期', en: 'Expired' },
  'order-filled-total': { zh: '成交 / 委托', en: 'Filled / Total' },
  'order-side-price': { zh: '方向 · 委托价', en: 'Side · price' },
  'order-filled-total-done': { zh: '已成交 / 委托', en: 'Filled / Total' },
  'order-submitted': { zh: '提交时间', en: 'Submitted' },
  'order-amend-trading-page': {
    zh: '去交易页改单',
    en: 'Amend on the trading page',
  },
  'order-reduce-only': { zh: '只减仓', en: 'Reduce-only' },
  // The two values of the "只减仓" (Reduce-only) column in the open orders
  // table. Split out as two generic entries: the column prints a boolean,
  // not a phrase with a subject like "只减仓 / 非只减仓" (reduce-only / not
  // reduce-only)
  'order-yes': { zh: '是', en: 'Yes' },
  'order-no': { zh: '否', en: 'No' },
  'order-flight': { zh: '在途', en: 'In flight' },
  'order-cancel-order-action': { zh: '撤单', en: 'Cancel' },
  'order-canceling': { zh: '撤单中…', en: 'Canceling…' },
  'order-cancel-order': { zh: '确定撤单', en: 'Cancel order' },
  'order-keep-order': { zh: '保留委托', en: 'Keep order' },
  'order-cancel-order-confirm': {
    zh: '确认撤销这笔委托？',
    en: 'Cancel this order?',
  },
  'order-order-stop-waiting-fill-anything-already': {
    zh: '撤单后该委托不再等待成交，已成交部分不受影响。',
    en: 'The order will stop waiting to fill. Anything already filled is unaffected.',
  },
  'order-exchange-has-not-acknowledged-order-yet': {
    zh: '尚未收到交易所回执，暂时无法撤改；同步收口后自动恢复',
    en: 'The exchange has not acknowledged this order yet, so it cannot be amended or canceled. This clears itself once the order syncs.',
  },
  'order-exchange-has-not-acknowledged-order-yet-so': {
    zh: '尚未收到交易所回执，暂时无法撤单',
    en: 'The exchange has not acknowledged this order yet, so it cannot be canceled.',
  },

  // —— Fills table ——
  'order-fill-price': { zh: '成交价', en: 'Fill price' },
  'order-fee': { zh: '手续费', en: 'Fee' },
  'order-filled-at': { zh: '成交时间', en: 'Filled at' },
  'order-exchange-side': { zh: '交易所侧', en: 'Exchange side' },
  'order-fill-came-from-exchange-side-placed': {
    zh: '这笔成交来自交易所侧（App/网页直接下的单），本平台没有对应的委托行',
    en: 'This fill came from the exchange side (placed in its own app or website), so there is no matching order here.',
  },

  // —— Fill / order nature (the exchange's label for "how this happened") ——
  'order-trigger-fired': { zh: '条件单触发', en: 'Trigger fired' },
  'order-liquidated': { zh: '强制平仓', en: 'Liquidated' },
  'order-auto-deleveraged': { zh: '自动减仓', en: 'Auto-deleveraged' },
  'order-settled-expiry': { zh: '到期交割', en: 'Settled at expiry' },
  'order-fired-conditional-order-held-exchange-trigger': {
    zh: '由挂在交易所侧的条件单（计划委托 / 止盈止损）触发，执行单是交易所代发的',
    en: 'Fired by a conditional order held at the exchange (trigger order or TP/SL). The exchange placed the resulting order itself.',
  },
  'order-margin-ran-out-exchange-force-closed': {
    zh: '保证金不足，交易所强制平掉了这部分仓位',
    en: 'Margin ran out and the exchange force-closed this part of the position.',
  },
  'order-counterparty-went-bankrupt-so-exchange-auto': {
    zh: '对手方穿仓，交易所按自动减仓机制减掉了你这部分仓位',
    en: 'A counterparty went bankrupt, so the exchange auto-deleveraged this part of your position.',
  },
  'order-contract-expired-settled-settlement-price': {
    zh: '合约到期，按结算价交割',
    en: 'The contract expired and settled at the settlement price.',
  },

  // —— Who placed the order ——
  'order-placed-exchange': { zh: '交易所代发', en: 'Placed by exchange' },
  'order-placed-strategy': { zh: '策略代发', en: 'Placed by strategy' },
  'order-conditional-order-set-here-held-exchange': {
    zh: '你在本平台挂的交易所侧条件单被触发，这张执行单由交易所代发——它已经是终态，没有撤改入口',
    en: 'A conditional order you set here, held at the exchange, fired. The exchange placed this order itself — it is already final, so there is nothing to amend or cancel.',
  },
  'order-placed-hoko-when-one-strategy-legs': {
    zh: '本平台策略触发后代发的委托',
    en: 'Placed by Hoko when one of your strategy legs fired.',
  },
  'order-placed-hoko-when-stop-loss-fired': {
    zh: '你在本平台设的止损触发后，由平台代发的平仓单。限价执行时，价格越过委托价它就会挂着等成交——这时仓位上已经没有这条止损了',
    en: 'Placed by Hoko when your stop-loss fired. With limit execution it can rest unfilled if the price ran past the limit — and the position no longer has that stop-loss.',
  },
  'order-placed-hoko-when-take-profit-fired': {
    zh: '你在本平台设的止盈触发后，由平台代发的平仓单。限价执行时，价格回头越过委托价它就会挂着等成交',
    en: 'Placed by Hoko when your take-profit fired. With limit execution it can rest unfilled if the price turned back past the limit.',
  },

  // —— History attribution ——
  'order-hoko-orders-only': { zh: '只含本平台委托', en: 'Hoko orders only' },
  'order-lists-orders-placed-through-hoko-including': {
    zh: '这里列的是经 Hoko 下出去的委托，含你在本平台挂的条件单被触发后由交易所代发的执行单。你直接在交易所 App 里下的单不在此列——它们的成交可以在「历史成交」里把归属切到「含交易所侧」查看。',
    en: 'This lists orders placed through Hoko, including the orders the exchange placed itself when a conditional order you set here fired. Orders you placed directly in the exchange app are not listed — their fills are visible under Trade history by switching attribution to "Include exchange side".',
  },

  // —— Fetch failures ——
  'order-failed-load-orders': {
    zh: '加载委托失败',
    en: 'Failed to load orders',
  },
  'order-failed-load-order-history': {
    zh: '加载历史委托失败',
    en: 'Failed to load order history',
  },
  'order-failed-load-trade-history': {
    zh: '加载历史成交失败',
    en: 'Failed to load trade history',
  },
  'order-failed-load-conditional-orders': {
    zh: '加载条件单失败',
    en: 'Failed to load conditional orders',
  },
  'order-conditional-order-has-already-triggered-has': {
    zh: '该条件单已触发或已结束，无法撤销',
    en: 'This conditional order has already been triggered or has ended and can no longer be canceled',
  },
  'order-cancel-failed-please-try-again-shortly': {
    zh: '撤销失败，请稍后再试',
    en: 'Cancel failed, please try again shortly',
  },
  'order-conditional-order-canceled': {
    zh: '条件单已撤销',
    en: 'Conditional order canceled',
  },
  'order-conditional-order-canceled-siblings-scheduled-close': {
    zh: '条件单已撤销（同组定时平仓 {siblings} 条一并撤销）',
    en: 'Conditional order canceled ({siblings} scheduled close order(s) in the same group were canceled with it)',
  },

  // —— Order type tabs ——
  'order-order-type': { zh: '委托类型', en: 'Order type' },
  'order-market-limit': { zh: '市价限单', en: 'Market-to-limit' },
  'order-advanced-limit': { zh: '高级限价', en: 'Advanced limit' },
  'order-trigger-order': { zh: '计划委托', en: 'Trigger order' },
  'order-about-field': { zh: '字段说明', en: 'About this field' },
  'order-caveat': { zh: '注意事项', en: 'Caveat' },

  // —— Price mode ——
  'order-best-ask': { zh: '卖一', en: 'Best ask' },
  'order-best-bid': { zh: '买一', en: 'Best bid' },
  'order-mark-price': { zh: '标记价', en: 'Mark price' },
  'order-custom': { zh: '自定义', en: 'Custom' },
  'order-best-ask-price': { zh: '卖一价', en: 'Best ask' },
  'order-best-bid-price': { zh: '买一价', en: 'Best bid' },
  'order-no-opposing-quote': { zh: '暂无对手价', en: 'No opposing quote' },
  'order-size-best-ask': { zh: '卖一档可用量', en: 'Size at best ask' },
  'order-partially-fill-remainder-rests': {
    zh: '将部分成交，余量驻留',
    en: 'Will partially fill; the remainder rests',
  },
  'order-order-price-settleccy': {
    zh: '委托价（{settleCcy}）',
    en: 'Order price ({settleCcy})',
  },
  'order-placed-best-market-price-available-ask': {
    zh: '按当前最佳市场价格下单；实际以提交瞬间的卖一价为准，部分成交后余量将以该价格转为限价委托{v0}',
    en: 'Placed at the best market price available; the ask at the moment of submission is what counts. After a partial fill the remainder becomes a limit order at that price{v0}',
  },
  'order-canceled-automatically-if-has-not-filled': {
    zh: '，{marketTtlMinutes} 分钟未成交自动撤单',
    en: ', canceled automatically if it has not filled within {marketTtlMinutes} minutes',
  },
  'order-best-ask-best-bid-mark-price': {
    zh: '卖一/买一/标记价跟随行情自动更新；自定义为限价。点上方盘口任一档或标记价可直接取价：买一/卖一/标记价切到对应模式，其余档位落成自定义。',
    en: 'Best ask / best bid / mark price track the market automatically; Custom is a plain limit price. Click any level in the order book above, or the mark price, to take that price: best bid, best ask and mark price switch to the matching mode, every other level lands as Custom.',
  },
  'order-trigger-orders-limit-price-taken-from': {
    zh: '计划委托的委托价在触发那一刻才按当时行情取，框里这个数只是此刻的参照，可能与届时相差很远。',
    en: "A trigger order's limit price is taken from the market at the moment it fires. The number in this box is only what the market looks like now, and may end up far from it.",
  },
  'order-repriced-from-market-when-fires': {
    zh: '触发时按当时行情重新取价',
    en: 'Repriced from the market when it fires',
  },

  // —— Time in force ——
  'order-post-only': { zh: '只做 Maker', en: 'Post-only' },
  'order-adds-liquidity-only-if-would-fill': {
    zh: '只挂单不吃单：会立即成交时交易所直接拒单或撤单（可改用限价重下）',
    en: 'Adds liquidity only: if it would fill immediately, the exchange rejects or cancels it (place it as a plain limit order instead).',
  },
  'order-ioc-immediate-cancel': {
    zh: 'IOC 立即成交并取消',
    en: 'IOC — immediate or cancel',
  },
  'order-fills-whatever-can-right-away-rest': {
    zh: '能立刻成交多少算多少，剩余部分即刻作废（不会留在盘口）',
    en: 'Fills whatever it can right away; the rest is voided immediately and never rests in the book.',
  },
  'order-fok-fill-kill': { zh: 'FOK 全部成交或取消', en: 'FOK — fill or kill' },
  'order-voided-full-unless-whole-order-fills': {
    zh: '不能按委托价全部成交就整单作废（不会部分成交）',
    en: 'Voided in full unless the whole order fills at the order price — it never partially fills.',
  },

  // —— Plan order trigger settings ——
  // Trigger source names and descriptions are in the "期权触发价格源"
  // (Option trigger price sources) section of tpsl.ts
  // (lib/trigger-source-labels is the only place, shared by both entry points)
  // The three "执行价格" (Execution price) tiers (#793, merged from the two
  // former dropdowns "执行方式 × 价格模式" (Execution mode × price mode))
  'order-execution': { zh: '执行方式', en: 'Execution' },
  'order-execution-price': { zh: '执行价格', en: 'Execution price' },
  'order-places-limit-order-best-ask-when': {
    zh: '触发时按当时的卖一价挂限价单，通常能即时成交；卖一档深度不足时，余量按该价挂单',
    en: 'Places a limit order at the best ask when it fires — usually fills at once; if the ask is too thin, the remainder rests at that price.',
  },
  'order-places-limit-order-best-bid-when': {
    zh: '触发时按当时的买一价挂限价单排队，可能不成交',
    en: 'Places a limit order at the best bid when it fires and waits in the queue — it may not fill.',
  },
  'order-places-limit-order-options-mark-price': {
    zh: '触发时按当时的期权标记价挂限价单，可能不成交',
    en: "Places a limit order at the option's mark price when it fires — it may not fill.",
  },

  // —— Amend dialog ——
  'order-amend-order': { zh: '修改委托参数', en: 'Amend order' },
  'order-loading-contract-rules': {
    zh: '加载合约规则…',
    en: 'Loading contract rules…',
  },
  'order-mark-price-usd': { zh: '标记价（USD）', en: 'Mark price (USD)' },
  'order-index-price-usd': { zh: '指数价（USD）', en: 'Index price (USD)' },
  'order-mark-iv': { zh: '标记波动率', en: 'Mark IV' },
  'order-order-price-usd': { zh: '委托价格（USD）', en: 'Order price (USD)' },
  'order-order-iv': { zh: '委托价 IV', en: 'Order IV' },
  'order-enter-order-price': { zh: '输入委托价', en: 'Enter an order price' },
  'order-one-tick-up': { zh: '加一档', en: 'One tick up' },
  'order-one-tick-down': { zh: '减一档', en: 'One tick down' },
  'order-share-maximum-order-size': {
    zh: '数量占最大可委托量比例',
    en: 'Share of the maximum order size',
  },
  'order-includes-order-estimated-from-order-price': {
    zh: '含本单，按委托价与可用余额估算',
    en: 'Includes this order; estimated from the order price and available balance',
  },
  'order-based-closable-position-size-less-other': {
    zh: '按持仓可平量，扣除其他在途卖单',
    en: 'Based on closable position size, less other sell orders in flight',
  },
  'order-slider-share-current-order-size-increasing': {
    zh: '，滑块按当前委托量取比例；调大数量以交易所可用保证金为限',
    en: '; the slider is a share of the current order size, and increasing it is capped by the margin available on the exchange',
  },
  'order-note-if-order-fills-completely-gets': {
    zh: '注：修改期间若委托全部成交或被撤销，修改会失败并提示。',
    en: 'Note: if the order fills completely or gets canceled while you are editing, the amendment fails and you will be told.',
  },
  'order-amending': { zh: '修改中…', en: 'Amending…' },
  'order-amend-order-confirm': { zh: '确认修改', en: 'Amend order' },
  'order-nothing-changed': { zh: '未做修改', en: 'Nothing changed' },

  // —— Quantity units ——
  'order-coins': { zh: '按币数量', en: 'In coins' },
  'order-notional-size-price-not-cost': {
    zh: '名义价值（数量 × 价格），非成本',
    en: 'Notional (size × price), not cost',
  },
  'order-1-contract-contractmultiplier-base': {
    zh: '1 张 = {contractMultiplier} {base}',
    en: '1 contract = {contractMultiplier} {base}',
  },
  'order-1-lot-1-base': { zh: '1 手 = 1 {base}', en: '1 lot = 1 {base}' },
  'order-margin-fees-changing-leverage-does-not': {
    zh: '保证金 + 手续费，改杠杆不改成本',
    en: 'Margin + fees. Changing leverage does not change this cost.',
  },

  // —— Basic option words ——
  'order-call': { zh: '看涨', en: 'Call' },
  'order-put': { zh: '看跌', en: 'Put' },
  // —— Whole sentences with embedded links / values (see tNodes in
  // i18n/trans.tsx) ——
  'order-mark-price-v0': { zh: '标记价（{v0}）', en: 'Mark price ({v0})' },
  'order-order-price-v0': { zh: '委托价格（{v0}）', en: 'Order price ({v0})' },
  'order-order-size-qtyunit': {
    zh: '委托数量（{qtyUnit}）',
    en: 'Order size ({qtyUnit})',
  },
  'order-must-multiple-v0-adjusted-v1': {
    zh: '需为 {v0} 的整数倍，此数值将自动调整为 {v1}',
    en: 'Must be a multiple of {v0}; this will be adjusted to {v1}',
  },
  'order-must-multiple-v0-qtyunit-adjusted-v2': {
    zh: '需为 {v0} {qtyUnit}的整数倍，此数值将自动调整为 {v2}',
    en: 'Must be a multiple of {v0} {qtyUnit}; this will be adjusted to {v2}',
  },
  'order-converted-index-price-v0': {
    zh: '按指数价 {v0} 折算',
    en: 'Converted at an index price of {v0}',
  },
  'order-current-order-v0-qtyunit-v2-v3': {
    zh: '当前委托 {v0} {qtyUnit}{v2}{v3}',
    en: 'Current order {v0} {qtyUnit}{v2}{v3}',
  },
  'order-v0-qtyunit-filled': {
    zh: '· 已成交{v0}{qtyUnit}',
    en: '· {v0} {qtyUnit} filled',
  },
  'order-up-v0-qtyunit-v2-slider-share': {
    zh: '· 最多可委托{v0}{qtyUnit}（{v2}），滑块按此上限取比例',
    en: '· up to {v0} {qtyUnit} ({v2}); the slider is a share of that cap',
  },
  'order-order-partly-filled-amended-size-total': {
    zh: '该委托已部分成交，修改后的数量为委托总量，需大于已成交的 {v0} {qtyUnit}',
    en: 'This order is partly filled. The amended size is the total order size, so it must exceed the {v0} {qtyUnit} already filled.',
  },
  'order-trigger-condition-priceunitlabel': {
    zh: '触发条件（{priceUnitLabel}）',
    en: 'Trigger condition ({priceUnitLabel})',
  },
  'order-perlotusdtext-contract': {
    zh: '≈ {perLotUsdText}/张',
    en: '≈ {perLotUsdText}/contract',
  },
  'order-v0-contract-v1-ordered': {
    zh: '{v0} 张 / 委托 {v1} 张',
    en: '{v0} contract(s) / {v1} ordered',
  },
} as const satisfies Messages;
