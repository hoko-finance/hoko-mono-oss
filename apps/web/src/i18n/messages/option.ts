import type { Messages } from './types';

/**
 * Options: the simple and pro order pages, the orders / positions /
 * settlement panels, option order validation and result copy.
 * Keys are flat slugs prefixed `option-`; reasoning in i18n/index.ts.
 */
export const option = {
  // —— Notes on two field labels in "当前仓位" (Positions) (dotted
  // underline, see LabelHint). The copy uses the option definitions: prices
  // here are premiums, and options have no margin / liquidation price
  // columns ——
  'option-entry-price-average-premium-position-which': {
    zh: '持仓均价：这笔持仓的平均权利金价格，可能由多次交易产生。开仓权利金 = 持仓均价 × 持仓量。',
    en: 'Entry price: the average premium of this position, which can come from several trades. Entry premium = entry price × position size.',
  },
  'option-mark-price-theoretical-premium-exchange-derives': {
    zh: '标记价格是交易所按标记隐含波动率算出的权利金理论价，不是最新成交价——期权盘口薄，最近一笔成交可能是很久以前的、也可能离理论价很远。这一行的浮动盈亏与回报率都按标记价格计算。',
    en: 'The mark price is the theoretical premium the exchange derives from its mark implied volatility, not the last traded price — option books are thin, so the last trade may be old or far from fair value. Unrealized P&L and ROE on this row are both computed from the mark price.',
  },
  'option-roe-unrealized-pnl-entry-premium': {
    zh: '回报率 = 未实现盈亏 ÷ 开仓权利金，开仓权利金 = 持仓均价 × 持仓量（买入开仓付出的那笔钱）。',
    en: 'ROE = unrealized P&L ÷ entry premium, where entry premium = entry price × position size (what you paid to open a long).',
  },
  // The short side: the denominator hasn't been verified (our demo trading
  // accounts can't open option shorts), so only say where the number comes
  // from
  'option-roe-comes-from-exchange-matches-figure': {
    zh: '回报率是交易所给出的数，与交易所 App 持仓页一致。卖出开仓的仓位占用的是保证金，分母以交易所口径为准。',
    en: "This ROE comes from the exchange and matches the figure on its own position page. A short position locks margin rather than paying a premium, so the exchange's own definition of the denominator applies.",
  },
  // —— Section names for load failures and in-place placeholders (see
  // lib/load-errors.tsx) ——
  'option-account-info': { zh: '账户信息', en: 'Account info' },
  'option-option-chain': { zh: '期权链', en: 'Option chain' },
  'option-order-book': { zh: '盘口', en: 'Order book' },
  'option-option-chain-unavailable-right-now': {
    zh: '期权链暂时取不到',
    en: 'The option chain is unavailable right now',
  },
  'option-no-match-available-right-now': {
    zh: '匹配结果暂时取不到',
    en: 'No match available right now',
  },
  'option-strategies-unavailable-right-now-so-order': {
    zh: '策略暂时取不到，本单只能不设止盈止损',
    en: 'Strategies are unavailable right now, so this order can only go out without TP/SL',
  },

  // —— Orders / positions / settlement panels ——
  'option-failed-load-positions': {
    zh: '加载当前仓位失败',
    en: 'Failed to load positions',
  },
  'option-failed-load-settled-records': {
    zh: '加载已交割记录失败',
    en: 'Failed to load settled records',
  },
  'option-syncing-too-often-please-try-again': {
    zh: '同步太频繁，请稍后再试',
    en: 'Syncing too often, please try again shortly',
  },
  'option-sync-failed-please-try-again-shortly': {
    zh: '同步失败，请稍后再试',
    en: 'Sync failed, please try again shortly',
  },
  'option-exchange-cannot-sync-hoko-yet-okx': {
    zh: '该交易所暂未支持与 Hoko 同步（当前仅 OKX / Deribit）',
    en: 'This exchange cannot sync with Hoko yet (OKX and Deribit can)',
  },
  'option-no-tradable-account-connected-orders-positions': {
    zh: '未绑定可交易账户，绑定后这里会显示你的委托和仓位',
    en: 'No tradable account connected — your orders and positions appear here once you connect one',
  },
  'option-exchange-rejected-hokos-server-ip-add': {
    zh: '交易所拒绝了 Hoko 服务器的 IP：请把出口 IP 加入该 API Key 的白名单（无需重新绑定），出口 IP 见工作台顶部提示',
    en: "The exchange rejected Hoko's server IP — add the egress IP to this API key's allowlist (no need to reconnect the key); the IP is shown in the notice at the top of the Dashboard",
  },
  'option-exchange-temporarily-unavailable-retry-automatically': {
    zh: '交易所暂时不可用，稍后自动重试',
    en: 'The exchange is temporarily unavailable; this will retry automatically',
  },
  'option-orders-positions-exchange-view-only-now': {
    zh: '{exchange} 的委托与仓位暂只支持查看，请到交易所操作',
    en: 'Orders and positions on {exchange} are view-only for now — act on them at the exchange',
  },
  'option-actions-not-supported-yet': {
    zh: '暂不支持操作',
    en: 'Actions not supported yet',
  },
  'option-connect': { zh: '绑定', en: 'Connect' },
  'option-connect-exchange': { zh: '去绑定 →', en: 'Connect an exchange →' },
  'option-copy-order-id': { zh: '复制订单编号', en: 'Copy order id' },
  'option-placed': { zh: '委托时间', en: 'Placed at' },
  'option-side': { zh: '交易方向', en: 'Side' },
  // Compound column headers: left and right of the pipe map to the cell's
  // top and bottom lines, built the same way as the perp panel (which is
  // authoritative)
  'option-avg-fill-order-price': {
    zh: '成交均价 | 委托价',
    en: 'Avg fill | order price',
  },
  'option-status-id': { zh: '订单状态 | 编号', en: 'Status | id' },
  // Field labels on small-screen cards (see OrderCard): options are measured
  // in contracts, so labels carry no base suffix
  'option-filled-size': { zh: '成交数量', en: 'Filled size' },
  // The three-definition popover opened from the position size cell (see
  // PositionSizeCell)
  'option-contracts-held': { zh: '持仓张数', en: 'Contracts held' },
  'option-just-placed': { zh: '刚下的单', en: 'just placed' },
  'option-tp-sl-exchange': { zh: '止盈止损·交易所', en: 'TP/SL · exchange' },
  'option-tp-sl-exchange-hint': {
    zh: '下单时交易所已受理，由交易所执行；之后是否已触发或被撤销，本平台看不到，也无法修改或撤销它。实际状态以交易所为准。',
    en: "Accepted by the exchange when the order was placed and executed there. Hoko can't see whether it has since fired or been canceled, and can't amend or cancel it — the exchange is authoritative.",
  },
  'option-tp-sl-near-expiry': {
    zh: '止盈止损·临期',
    en: 'TP/SL · near expiry',
  },
  'option-tp-sl-set': { zh: '止盈止损·已设置', en: 'TP/SL · set' },
  'option-amend': { zh: '修改', en: 'Amend' },
  'option-amend-plan-order': { zh: '修改计划委托', en: 'Amend plan order' },
  'option-amend-scheduled-close': {
    zh: '修改定时平仓',
    en: 'Amend scheduled close',
  },
  'option-plan-amend-enter-trigger-price': {
    zh: '请输入触发价',
    en: 'Enter a trigger price',
  },
  'option-plan-amend-direction-note': {
    zh: '提交时按触发源现价重新判断方向：高于现价为突破买入，低于现价为回调买入。触发源不能改，要换请撤单重下',
    en: 'The direction is re-derived from the trigger source’s current price when you submit: above it buys on a breakout, below it buys on a pullback. The trigger source can’t be changed; cancel and place a new order for that.',
  },
  'option-plan-amend-fires-rising': {
    zh: '现价 {ref}，涨到 {price} 时触发（突破买入）',
    en: 'Now {ref}; fires when it rises to {price} (breakout buy).',
  },
  'option-plan-amend-fires-falling': {
    zh: '现价 {ref}，跌到 {price} 时触发（回调买入）',
    en: 'Now {ref}; fires when it falls to {price} (pullback buy).',
  },
  'option-plan-amend-market-price-fixed': {
    zh: '市价执行的计划委托不能改执行价格',
    en: 'Plan orders that execute at market can’t change the execution price.',
  },
  'option-plan-amend-quantity-contracts': {
    zh: '数量（张）',
    en: 'Quantity (contracts)',
  },
  'option-plan-amend-close-time-note': {
    zh: '到点自动平仓；时间按显示时区 {v0}，最晚可选到到期时刻',
    en: 'Closes automatically at that time, in your display time zone {v0}, up to the contract expiry at the latest.',
  },
  'option-v0-contract': { zh: '{v0} 张', en: '{v0} contract(s)' },
  'option-quantity-contract': {
    zh: '{quantity} 张',
    en: '{quantity} contract(s)',
  },
  'option-v0-v1-contract': { zh: '{v0}/{v1} 张', en: '{v0}/{v1} contract(s)' },
  'option-contract': { zh: ' 张', en: ' contract(s)' },
  'option-close-size': { zh: '平仓数量', en: 'Close size' },
  'option-close-qty-capped': {
    zh: '超出可平数量，已改为最大 {max}',
    en: 'More than can be closed; set to the maximum, {max}',
  },
  'option-close-qty-rounded': {
    zh: '平仓数量最小单位为 {step}，已调整为 {v}',
    en: 'Close size moves in steps of {step}; adjusted to {v}',
  },
  'option-close-qty-raised': {
    zh: '低于最小下单量 {min}，已调整为 {v}',
    en: 'Below the minimum order size of {min}; adjusted to {v}',
  },
  'option-close-qty-per-order': {
    zh: '按每笔开仓委托分别取整，实际共平 {v}',
    en: 'Rounded per entry order: {v} closes in total',
  },
  'option-close-orders-already-placed-see-open': {
    zh: '已挂出的平仓委托（见「当前委托」），成交前占用可平量',
    en: 'Close orders already placed (see Open orders) reserve closable size until they fill',
  },
  'option-close-orders-already-out-whole-position': {
    zh: '平仓委托已全量挂出，如需市价平仓请先到「当前委托」撤销原委托',
    en: 'Close orders are already out for the whole position — to close at market, cancel the original order under Open orders first',
  },
  'option-still-closable': { zh: '剩余可平', en: 'Still closable' },
  'option-closes-closable-size-against-book-right': {
    zh: '按盘口即时平掉可平持仓，成交价随盘口滑动，未成交部分自动撤销。',
    en: 'Closes the closable size against the book right away. Prices slip with the book, and anything unfilled is canceled.',
  },
  'option-protected': { zh: '已保护', en: 'Protected' },
  'option-partly-protected': { zh: '部分保护', en: 'Partly protected' },
  'option-unprotected': { zh: '未保护', en: 'Unprotected' },
  'option-includes-exchange-side-protection-exchange-authoritative': {
    zh: '含交易所侧保护 · 状态以交易所为准',
    en: 'Includes exchange-side protection · the exchange is authoritative',
  },
  // Each is limited to one short line with no explanatory paragraph: why it
  // can't be attached belongs in product docs, not crammed into a table
  // cell's tooltip (see notes in PositionProtectionCell)
  'option-includes-position-not-opened-through-hoko': {
    zh: '含非本平台建立的仓位，暂无法设置',
    en: 'Includes a position not opened through Hoko — cannot be set here',
  },
  'option-executed': { zh: '已执行', en: 'Executed' },
  'option-execution-failed': { zh: '执行失败', en: 'Execution failed' },
  'option-premium': { zh: '权利金', en: 'Premium' },
  'option-close-v0': { zh: '{v0} 平仓', en: 'Close {v0}' },
  'option-fires-v0-retracement': {
    zh: '回撤 {v0}% 触发',
    en: 'fires on a {v0}% retracement',
  },
  'option-fires-v0-retracement-abs': {
    zh: '回撤 {v0} 触发',
    en: 'fires on a {v0} retracement',
  },
  'option-cb-not-active-src-activation-v2': {
    zh: '{cb}（未激活 · {src}激活价 {v2}）',
    en: '{cb} (not active · {src} activation {v2})',
  },
  'option-cb-src-stop-line-v2-trails': {
    zh: '{cb}（{src}止损线 {v2} · 越过 {v3} 后按极值跟踪）',
    en: '{cb} ({src} stop line {v2} · trails the extreme once past {v3})',
  },
  'option-cb-active-src-extreme-v2-v3': {
    zh: '{cb}（已激活 · {src}极值 {v2} → {v3}）',
    en: '{cb} (active · {src} extreme {v2} → {v3})',
  },
  'option-trigger': { zh: '触发条件', en: 'Trigger' },
  // The cell next to "未实现盈亏" (Unrealized PnL) on position cards (merged
  // into one column on wide screens, see "未实现盈亏 (回报率)" (Unrealized
  // PnL (ROE)))
  'option-roe': { zh: '回报率', en: 'ROE' },
  /*
   * Two of the three PnL figures in the first row of small-screen cards.
   * **The settlement currency goes into the column name, the value is just
   * the number**: that row has three columns, 109px each at 375px, and
   * "-0.00171072 BTC" in a 12px monospace font overflows exactly — and it
   * can't wrap (wrapping drops the unit after ≈$, reading "≈ -$137.68 BTC"),
   * so it runs right into the neighboring ROE. The unit is the same on every
   * row of a card; moved into the column name, the value is only 11
   * characters and the collision's cause is gone (same as the perp card's
   * "保证金 (USDT)" (Margin (USDT))). The two wide-screen columns still put
   * the unit on the value: one line fits there, and the column name must
   * make room for "(回报率)" ((ROE)).
   */
  'option-unrealized-pnl-unit': {
    zh: '未实现盈亏 ({unit})',
    en: 'Unrealized P&L ({unit})',
  },
  'option-realized-pnl-unit': {
    zh: '已实现盈亏 ({unit})',
    en: 'Realized P&L ({unit})',
  },
  // The column right after "开仓均价" (Entry price) in the positions table:
  // entry price × position size. Buyers pay it and sellers receive it, so
  // both Chinese and English just say "开仓" (entry), not "花费/paid"
  'option-entry-premium': { zh: '开仓权利金', en: 'Entry premium' },
  // First badge in the TP/SL card's label row: whether this protection set
  // covers all or part of the opening order (the base is **that order's
  // filled size**, not the whole position, hence not "全仓/部分仓位" (whole
  // / partial position))
  'option-whole-order': { zh: '全部委托', en: 'Whole order' },
  'option-part-order': { zh: '部分委托', en: 'Part of order' },
  'option-percentage-measured-against-entry-orders-filled': {
    zh: '比例的基数是这笔开仓委托的成交量，不是整个仓位——同一个仓位可能由多笔委托堆出来，每笔各带一套保护。',
    en: 'The percentage is measured against this entry order\u2019s filled size, not the whole position — one position can be built from several orders, each carrying its own protection.',
  },
  // One row in the "止盈止损" (TP/SL) tab = all legs of one order (see
  // grouped in ConditionalsTable): the confirm dialog for cancelling multiple
  // legs together
  'option-these-legs-all-sit-one-order': {
    zh: '这是同一笔委托上的多条腿，撤销会把它们一起撤掉，之后该笔委托不再有任何止盈止损保护。',
    en: 'These legs all sit on one order — canceling takes them down together, leaving that order with no take-profit or stop-loss protection at all.',
  },
  'option-takes-effect-once-entry-fills': {
    zh: '开仓成交后生效',
    en: 'Takes effect once the entry fills',
  },
  'option-amended': { zh: '已改', en: 'amended' },
  'option-cancel-conditional-order': {
    zh: '撤销该条件单？',
    en: 'Cancel this conditional order?',
  },
  'option-legs-tp-sl-protection-goes': {
    zh: '，该腿的止盈止损保护随之失效',
    en: ", and that leg's TP/SL protection goes with it",
  },
  'option-settlement-price': { zh: '结算价', en: 'Settlement price' },
  'option-settlement-pnl': { zh: '结算盈亏', en: 'Settlement P&L' },
  'option-settled': { zh: '结算时间', en: 'Settled at' },
  'option-entries-such-worthless-expiry-do-not': {
    zh: '到期作废等流水判不出持仓方向',
    en: 'Entries such as worthless expiry do not reveal the position side',
  },
  'option-open-orders-unavailable-right-now': {
    zh: '当前委托暂时取不到',
    en: 'Open orders are unavailable right now',
  },
  'option-positions-unavailable-right-now': {
    zh: '当前仓位暂时取不到',
    en: 'Positions are unavailable right now',
  },
  'option-orders-length': { zh: '委托 {length}', en: 'Orders {length}' },
  'option-positions-length': { zh: '仓位 {length}', en: 'Positions {length}' },
  'option-open-orders': { zh: '当前委托', en: 'Open orders' },
  'option-positions': { zh: '当前仓位', en: 'Positions' },
  'option-settled-status': { zh: '已交割', en: 'Settled' },
  'option-sync-latest-orders-positions-from-exchange': {
    zh: '与交易所同步最新委托与仓位',
    en: 'Sync the latest orders and positions from the exchange',
  },
  'option-no-orders': { zh: '暂无委托', en: 'No orders' },
  'option-no-positions-they-appear-here-once': {
    zh: '暂无仓位，委托成交后显示在这里',
    en: 'No positions — they appear here once an order fills',
  },
  'option-no-order-history-filled-canceled-expired': {
    zh: '暂无历史委托：已成交/已撤销/已过期的委托会显示在这里',
    en: 'No order history — filled, canceled and expired orders appear here',
  },
  'option-no-settled-records-settlement-entries-from': {
    zh: '暂无已交割记录：期权到期交割/行权的结算入账会显示在这里',
    en: 'No settled records — settlement entries from expiry and exercise appear here',
  },

  // —— Order validation / rejection ——
  'option-match-has-expired-run-again-before': {
    zh: '匹配结果已失效，请重新匹配后再下单',
    en: 'The match has expired — run it again before ordering',
  },
  'option-order-parameters-do-not-match-matched': {
    zh: '下单参数与匹配结果不一致，请重新匹配后再下单',
    en: 'The order parameters do not match the matched result — run the match again before ordering',
  },
  'option-candidates-have-changed-pick-again-before': {
    zh: '候选卡片已更新，请重新选择后再下单',
    en: 'The candidates have changed — pick again before ordering',
  },
  'option-quote-over-15-minutes-old-run': {
    zh: '报价已超过 15 分钟，请重新匹配后再下单',
    en: 'The quote is over 15 minutes old — run the match again before ordering',
  },
  'option-contract-has-expired-pick-another-expiry': {
    zh: '该合约已到期，请换一个到期日',
    en: 'This contract has expired — pick another expiry',
  },
  'option-enter-valid-custom-order-price': {
    zh: '请填写有效的自定义委托价',
    en: 'Enter a valid custom order price',
  },
  'option-orders-not-supported-exchange-yet-okx': {
    zh: '该交易所暂未支持下单（当前仅 OKX / Deribit）',
    en: 'Orders are not supported on this exchange yet (OKX and Deribit are)',
  },
  'option-no-tradable-account-connected-connect-exchange': {
    zh: '未绑定可交易账户，请先绑定交易所 API',
    en: 'No tradable account connected — connect an exchange API key first',
  },
  'option-no-tradable-quote-book-please-try': {
    zh: '盘口暂无可成交报价，请稍后再试',
    en: 'No tradable quote in the book, please try again shortly',
  },
  'option-exchanges-price-band-opposing-quote-do': {
    zh: '交易所当前限价范围与盘口对手价没有交集，此刻无法成交，请稍后再试',
    en: "The exchange's price band and the opposing quote do not overlap right now, so nothing can fill — please try again shortly",
  },
  'option-have-sell-order-contract-priced-fill': {
    zh: '你在该合约上有价格会与本单成交的卖出委托（可能是止盈单）。为避免触发交易所自成交保护把两边一起撤销，本次未下单：请先撤销该卖出委托，或改用专业版的「先撤再下」下单',
    en: "You have a sell order on this contract priced to fill against this one (perhaps a take-profit). To avoid the exchange's self-trade prevention pulling both, nothing was placed: cancel that sell order, or use “cancel first, then place” in the pro view.",
  },
  'option-no-matching-position-found-may-closed': {
    zh: '未找到对应持仓（可能已平掉或方向不符），请同步后重试',
    en: 'No matching position found (it may be closed, or on the other side) — sync and try again',
  },
  'option-not-enough-closable-size-close-orders': {
    zh: '可平数量不足：持仓已被在途平仓委托占用，请先撤销原委托或等待成交',
    en: 'Not enough closable size: close orders in flight already reserve the position — cancel them or wait for them to fill',
  },
  'option-previous-close-contract-still-processing-wait': {
    zh: '该合约上一笔平仓仍在处理中，请等待结果后再操作（避免重复平仓）',
    en: 'The previous close on this contract is still processing — wait for the result so you do not close twice',
  },
  'option-selected-strategy-does-not-apply-view': {
    zh: '所选策略不适用于当前版本，请重新选择',
    en: 'The selected strategy does not apply to this view — pick another',
  },
  'option-insufficient-balance-exchange-account': {
    zh: '交易所账户余额不足',
    en: 'Insufficient balance on the exchange account',
  },
  'option-option-contract-halted': {
    zh: '该期权合约暂停交易中',
    en: 'This option contract is halted',
  },
  'option-option-contract-doesnt-exist-current-trading': {
    zh: '当前交易环境没有这个期权合约（可能已到期下架，模拟盘的合约也比实盘少），请换一个合约',
    en: "This option contract doesn't exist in the current trading environment (it may have expired, and demo trading lists fewer contracts than live). Pick another contract",
  },
  'option-failed-load-options-trading-eligibility': {
    zh: '加载期权交易资格失败',
    en: 'Failed to load options trading eligibility',
  },
  'option-options-trading-not-activated-exchange-account': {
    zh: '该交易所账户尚未开通期权交易：请在交易所 App / 网页打开期权页，点击期权链上任意合约完成激活，回到这里即可下单（重新绑定 API Key 无法解决）',
    en: 'Options trading is not activated on this exchange account yet: open the options page in the exchange app or website and click any contract on the option chain to activate it, then come back here to place the order (reconnecting the API key will not help)',
  },
  'option-options-trading-not-activated-exchange-account-yet': {
    zh: '该交易所账户尚未开通期权交易：请在交易所 App / 网页打开期权页，点击期权链上任意合约完成激活后再下单（重新绑定 API Key 无法解决）',
    en: 'Options trading is not activated on this exchange account yet: open the options page in the exchange app or website and click any contract on the option chain to activate it, then place the order again (reconnecting the API key will not help)',
  },
  'option-neither-price-nor-size-changed-adjust': {
    zh: '委托价与数量都没有变化，请先调整后再提交',
    en: 'Neither price nor size changed — adjust something before submitting',
  },
  'option-close-size-exceeds-what-closable-close': {
    zh: '平仓数量超过可平量：已挂出的平仓委托占用了持仓，请先撤销原委托或减少数量',
    en: 'The close size exceeds what is closable: close orders already placed reserve the position — cancel them or reduce the size',
  },
  'option-scheduled-close-time-has-passed-pick': {
    zh: '定时平仓时间已过，请重新选择',
    en: 'The scheduled close time has passed — pick another',
  },
  'option-scheduled-close-cannot-later-than-contracts': {
    zh: '定时平仓时间不能晚于合约到期时刻',
    en: "The scheduled close cannot be later than the contract's expiry",
  },
  'option-exchange-market-data-connection-unhealthy-so': {
    zh: '交易所行情连接异常，已临时暂停下单，请稍后再试',
    en: 'The exchange market-data connection is unhealthy, so ordering is paused for now — please try again shortly',
  },
  'option-submission-reuses-earlier-order-token-different': {
    zh: '这次提交与之前那笔单用了同一个提交凭据但内容不同，请关闭弹窗后重新下单',
    en: 'This submission reuses an earlier order token with different contents — close the dialog and place the order again',
  },
  'option-tp-sl-order-hoko-just-placed': {
    zh: '本平台刚挂出的止盈/止损委托还在确认中，为避免误撤保护，请稍后重试',
    en: 'A TP/SL order Hoko just placed is still being confirmed. To avoid pulling protection by mistake, please try again shortly.',
  },
  'option-sell-orders-would-fill-against-one': {
    zh: '未能清干净会与本单成交的卖出委托，本单未下单——请稍后重试，或先自行处理这些挂单',
    en: 'The sell orders that would fill against this one could not all be cleared, so nothing was placed — try again shortly, or deal with those orders yourself',
  },
  'option-no-usable-mark-price-reference-contract': {
    zh: '该合约暂无可用的标记价参照，请稍后再试或换一个触发源',
    en: 'No usable mark-price reference for this contract — try again shortly, or pick another trigger source',
  },
  'option-contract-has-never-traded-so-cannot': {
    zh: '该合约还没有成交记录，无法按期权最新价触发，请改用期权标记价',
    en: 'This contract has never traded, so it cannot trigger on the option last price — use the option mark price instead',
  },
  'option-pick-order-price-mode': {
    zh: '请选择委托价格模式',
    en: 'Pick an order price mode',
  },
  'option-post-only-failed-order-would-have': {
    zh: '未能只做 Maker（订单会立即成交，已被交易所拒绝/撤销），可改用限价重下',
    en: 'Post-only failed (the order would have filled immediately, so the exchange rejected or pulled it) — place it as a plain limit order instead',
  },
  'option-order-rejected-v0': {
    zh: '下单被拒绝（{v0}）',
    en: 'Order rejected ({v0})',
  },
  'option-invalid-request-v0': {
    zh: '请求参数有误：{v0}',
    en: 'Invalid request: {v0}',
  },
  'option-invalid-request-check-form-try-again': {
    zh: '请求参数有误，请检查后重试',
    en: 'Invalid request — check the form and try again',
  },
  'option-code': { zh: '（{code}）', en: ' ({code})' },
  'option-reason': { zh: '（{reason}）', en: ' ({reason})' },
  'option-canceled-length-sell-order-crossed-one': {
    zh: '已撤销 {length} 笔与本单交叉的卖出委托',
    en: 'Canceled {length} sell order(s) that crossed with this one',
  },
  'option-but-order-still-not-placed-best': {
    zh: '，本单仍未下单（盘口最优卖价仍是自家挂单）。这些委托已经不在了，请确认是否需要重新挂出。',
    en: ', but this order was still not placed (the best ask is still your own order). Those orders are gone now — check whether you need to re-place them.',
  },
  'option-nothing-canceled': { zh: '一单未撤', en: 'nothing canceled' },
  'option-nothing-placed-clearing-pass-did-not': {
    zh: '：本单未下单。清障判定不收敛（或有本平台代发的止盈/止损委托挡在价位上、撤不得），服务端就一笔都没动。请先自行处理这些挂单，或换个价位下单。',
    en: ': nothing was placed. The clearing pass did not converge (or a Hoko-placed TP/SL order sits at that price and must not be pulled), so the server touched nothing. Deal with those orders yourself, or order at a different price.',
  },
  'option-remnant-left': { zh: ' · 残量 {remnant}', en: ' · {remnant} left' },
  'option-cancel-failed-v0-please-try-again': {
    zh: '撤单失败{v0}，请稍后重试',
    en: 'Cancel failed{v0}, please try again shortly',
  },
  'option-amend-failed-v0-please-try-again': {
    zh: '修改失败{v0}，请稍后重试',
    en: 'Amend failed{v0}, please try again shortly',
  },
  'option-order-amended': { zh: '委托已修改', en: 'Order amended' },
  'option-close-failed-v0-please-try-again': {
    zh: '平仓失败{v0}，请稍后重试',
    en: 'Close failed{v0}, please try again shortly',
  },
  'option-canceledconflicts-opposing-order-contract-canceled-automatically': {
    zh: '；已自动撤销 {canceledConflicts} 笔该合约的反向挂单（避免自成交）',
    en: '; {canceledConflicts} opposing order(s) on this contract were canceled automatically to avoid self-trading',
  },
  'option-close-order-placed-view-cancel-under': {
    zh: '平仓单已挂出，可在「当前委托」查看或撤销{conflictNote}',
    en: 'Close order placed — view or cancel it under Open orders{conflictNote}',
  },
  'option-market-close-submitted-anything-unfilled-canceled': {
    zh: '市价平仓单已提交，未成交部分自动撤销，请以「当前仓位」为准{conflictNote}',
    en: 'Market close submitted; anything unfilled is canceled automatically — check Positions for the outcome{conflictNote}',
  },
  'option-market-close-filled-completely-filledquantity-unit': {
    zh: '市价平仓已全部成交（{filledQuantity}{unit}{v2}）{conflictNote}',
    en: 'Market close filled completely ({filledQuantity}{unit}{v2}){conflictNote}',
  },
  'option-avg-avgfillprice': {
    zh: '，均价 {avgFillPrice}',
    en: ', avg {avgFillPrice}',
  },
  'option-market-close-partially-filled-filledquantity-quantity': {
    zh: '市价平仓部分成交 {filledQuantity}/{quantity}{unit}，其余因盘口深度不足未成交、已自动撤销，可稍后再试或改用限价平仓{conflictNote}',
    en: 'Market close partially filled: {filledQuantity}/{quantity}{unit}. The rest went unfilled for lack of depth and was canceled — try again shortly, or use a limit close{conflictNote}',
  },
  'option-market-close-did-not-fill-lack': {
    zh: '市价平仓未能成交（盘口深度不足），持仓未变化；可稍后再试或改用限价平仓{conflictNote}',
    en: 'The market close did not fill for lack of depth and the position is unchanged — try again shortly, or use a limit close{conflictNote}',
  },

  // —— Order status ——
  'option-submitted-waiting-exchange': {
    zh: '已提交，等待交易所受理',
    en: 'Submitted, waiting for the exchange',
  },
  'option-resting-waiting-fill': {
    zh: '已挂单，等待成交',
    en: 'Resting, waiting to fill',
  },
  'option-partially-filled': { zh: '已部分成交', en: 'Partially filled' },
  'option-filled': { zh: '已全部成交', en: 'Filled' },
  'option-canceled': { zh: '已撤单', en: 'Canceled' },
  'option-rejected-exchange': {
    zh: '被交易所拒绝',
    en: 'Rejected by the exchange',
  },
  'option-status-canceled-automatically-if-not-filled': {
    zh: '{status} · {ttl} 分钟内未成交将自动撤单',
    en: '{status} · canceled automatically if not filled within {ttl} minutes',
  },
  'option-status-unfilled-remainder-canceled-after-ttl': {
    zh: '{status} · 剩余未成交部分 {ttl} 分钟后自动撤单',
    en: '{status} · the unfilled remainder is canceled after {ttl} minutes',
  },

  // —— Feasibility of attached TP/SL ——
  'option-spot-perp-underlying-trigger-source-cannot': {
    zh: '触发源为现货/永续/标的价，无法随单挂到交易所',
    en: 'A spot, perp or underlying trigger source cannot be attached to the exchange order',
  },
  'option-option-last-price-trigger-source-runs': {
    zh: '触发源为期权最新价，由平台侧监控执行',
    en: 'An option last price trigger source runs on Hoko-side monitoring',
  },
  'option-staged-execution-cannot-attached-exchange-order': {
    zh: '分批执行无法随单挂到交易所',
    en: 'Staged execution cannot be attached to the exchange order',
  },
  'option-trailing-execution-cannot-attached-exchange-order': {
    zh: '跟踪执行无法随单挂到交易所',
    en: 'Trailing execution cannot be attached to the exchange order',
  },
  'option-stop-distance-beyond-premium-cap-maximum': {
    zh: '止损幅度不低于权利金上限（最大亏损），无需挂单',
    en: 'The stop distance is at or beyond the premium cap (the maximum loss), so no order is needed',
  },
  'option-exchange-did-not-accept-attached-tp': {
    zh: '交易所未受理随单止盈止损',
    en: 'The exchange did not accept the attached TP/SL',
  },
  'option-market-execution-monitored-hoko-which-crosses': {
    zh: '市价执行由平台侧监控吃穿盘口，不随单挂到交易所',
    en: 'Market execution is monitored by Hoko, which crosses the book itself rather than attaching to the exchange order',
  },
  'option-attached-after-order-placed-executed-under': {
    zh: '下单后补挂，由平台侧监控执行',
    en: 'Attached after the order is placed, executed under Hoko monitoring',
  },
  'option-break-even-stop-enabled-so-all': {
    zh: '已启用保本止损，止盈止损统一由平台侧监控执行',
    en: 'A break-even stop is enabled, so all TP/SL is executed under Hoko monitoring',
  },
  'option-both-legs-one-strategy-must-executed': {
    zh: '同一策略的止盈止损须由同一方执行，已统一交给平台侧监控（其中一条无法挂到交易所）',
    en: 'Both legs of one strategy must be executed by the same side, so all of it went to Hoko monitoring (one leg could not be attached to the exchange)',
  },
  'option-tp-sl-created-under-hoko-monitoring': {
    zh: '入场触发成交后，由平台侧监控创建止盈止损',
    en: 'TP/SL is created under Hoko monitoring once the entry trigger fills',
  },
  'option-strategy-rules-could-not-turned-into': {
    zh: '策略规则无法换算成可执行的条件单，该腿未生效',
    en: 'The strategy rules could not be turned into an executable conditional order, so this leg is inactive',
  },
  'option-hoko-side-conditional-order-could-not': {
    zh: '平台侧条件单创建失败，该腿未生效',
    en: 'The Hoko-side conditional order could not be created, so this leg is inactive',
  },
  'option-inactive': { zh: '未生效', en: 'Inactive' },
  'option-could-not-attached': {
    zh: '未能随单挂出',
    en: 'Could not be attached',
  },
  'option-attached-order': { zh: '已随单挂出', en: 'Attached to the order' },
  'option-active-exchange-plus-hoko-monitoring': {
    zh: '已生效（交易所 + 平台侧监控）',
    en: 'Active (exchange plus Hoko monitoring)',
  },
  'option-executed-under-hoko-monitoring': {
    zh: '由平台侧监控执行',
    en: 'Executed under Hoko monitoring',
  },
  'option-above-executed-under-hoko-monitoring-view': {
    zh: '以上由平台侧监控执行，可在下方「当前委托」的「止盈止损」或「移动/追踪委托」栏查看或撤销',
    en: 'The above is executed under Hoko monitoring — view or cancel it under Open orders below, in TP/SL or Trailing orders',
  },
  'option-done': { zh: '完成', en: 'Done' },
  'option-see-open-orders-below': {
    zh: '在下方查看当前委托 ↓',
    en: 'See your open orders below ↓',
  },
  'option-view-cancel-under-open-orders-below': {
    zh: '在下方「当前委托」的「计划委托」栏查看或撤销 ↓',
    en: 'View or cancel it under Open orders below, in Trigger orders ↓',
  },
  'option-rises': { zh: '涨到', en: 'rises to' },
  'option-falls': { zh: '跌到', en: 'falls to' },
  'option-buy-size': { zh: '买入数量', en: 'Buy size' },
  'option-strategy-takes-effect-once-trigger-fills': {
    zh: '触发成交后按策略生效',
    en: 'The strategy takes effect once the trigger fills',
  },

  // —— Simple order page ——
  'option-steady': { zh: '稳健', en: 'Steady' },
  'option-higher-win-rate': { zh: '更高胜率', en: 'higher win rate' },
  'option-balanced': { zh: '平衡', en: 'Balanced' },
  'option-even-trade-off': { zh: '均衡', en: 'even trade-off' },
  'option-aggressive': { zh: '激进', en: 'Aggressive' },
  'option-high-leverage-high-risk': {
    zh: '高杠杆高风险',
    en: 'high leverage, high risk',
  },
  'option-steadier': { zh: '更稳', en: 'steadier' },
  'option-more-aggressive': { zh: '偏进取', en: 'more aggressive' },
  'option-today': { zh: '今天', en: 'Today' },
  'option-days': { zh: '{days}天', en: '{days}d' },
  'option-d-d': { zh: '{d}天', en: '{d}d' },
  'option-in-d-d': { zh: '{d}天后', en: 'in {d}d' },
  'option-usd-v0-per-contract': { zh: '${v0}/张', en: '${v0}/contract' },
  'option-switch-steady-tier-money-spreads-tighter': {
    zh: '切换「稳健档」（平值合约点差更低）→',
    en: 'Switch to the Steady tier (at-the-money spreads are tighter) →',
  },
  'option-try-label-expiry-instead-better-liquidity': {
    zh: '换成 {label} 到期再试（流动性更好）→',
    en: 'Try the {label} expiry instead (better liquidity) →',
  },
  'option-v0-v1-every-spread-expiry-over': {
    zh: '当前「{v0} · {v1}档」下，该到期日的盘口点差都超过 10%（或缺少双边报价），成交成本过高，我们不建议下单。',
    en: 'At {v0} · {v1}, every spread on this expiry is over 10% wide (or missing a two-sided quote). The cost of trading is too high, so we do not recommend ordering.',
  },
  'option-no-contract-near-delta-range-v0': {
    zh: '当前「{v0} · {v1}档」的 delta 区间（{min}–{max}）附近没有通过流动性过滤的合约。',
    en: 'No contract near the delta range for {v0} · {v1} ({min}–{max}) passes the liquidity filter.',
  },
  'option-budget-unitlabel-not-enough-buy-smallest': {
    zh: '当前金额 {budget} {unitLabel} 不足以买入最小一手{v2}。',
    en: '{budget} {unitLabel} is not enough to buy the smallest lot{v2}.',
  },
  'option-about-v0-needed': { zh: '（约需 {v0}）', en: ' (about {v0} needed)' },
  'option-v1-expiry-name-has-no-tradable': {
    zh: '{name} 的「{v1}」到期日已无可交易合约，换一个到期日试试。',
    en: 'The {v1} expiry on {name} has no tradable contracts left — try another expiry.',
  },
  'option-underlying': { zh: '标的', en: 'Underlying' },
  'option-buy-call': { zh: '买 Call', en: 'Buy call' },
  'option-buy-put': { zh: '买 Put', en: 'Buy put' },
  'option-amount': { zh: '投入金额', en: 'Amount' },
  'option-usd-margined-settled-usdccy': {
    zh: 'U 本位 · {usdCcy} 结算',
    en: 'USD-margined · settled in {usdCcy}',
  },
  'option-coin-margined-settled-asset': {
    zh: '币本位 · {asset} 结算',
    en: 'Coin-margined · settled in {asset}',
  },
  'option-about-v0-asset-needed': {
    zh: ' · 本单约需 {v0} {asset}',
    en: ' · about {v0} {asset} needed',
  },
  'option-amount-exceeds-balance': {
    zh: ' · 投入金额超出余额',
    en: ' · the amount exceeds your balance',
  },
  'option-about-expiries': { zh: '到期日说明', en: 'About expiries' },
  'option-today-hidden-when-expiry-less-than': {
    zh: '“今天”距到期不足 4 小时时隐藏',
    en: '“Today” is hidden when expiry is less than 4 hours away',
  },
  'option-loading-expiries': { zh: '到期日加载中…', en: 'Loading expiries…' },
  'option-style': { zh: '风格档位', en: 'Style' },
  'option-loading-strategies': { zh: '策略加载中…', en: 'Loading strategies…' },
  'option-name-default': { zh: '{name}（默认）', en: '{name} (default)' },
  'option-no-applicable-strategy-yet-create-one': {
    zh: '还没有适用的策略，可在「止盈止损策略管理」里新建',
    en: 'No applicable strategy yet — create one under Manage TP/SL strategies',
  },
  'option-fetching-name-expiries': {
    zh: '正在获取 {name} 到期日…',
    en: 'Fetching {name} expiries…',
  },
  'option-fetching-live-name-quotes': {
    zh: '正在获取 {name} 实时报价…',
    en: 'Fetching live {name} quotes…',
  },
  'option-best-match': { zh: '最优推荐', en: 'Best match' },
  'option-candidates-scroll-left': {
    zh: '上一个候选',
    en: 'Previous candidate',
  },
  'option-candidates-scroll-right': {
    zh: '下一个候选',
    en: 'Next candidate',
  },
  'option-can-buy': { zh: '可买', en: 'Can buy' },
  'option-max-loss': { zh: '最大亏损', en: 'Max loss' },
  'option-within-reasonable-range': {
    zh: '在合理范围内 ✓',
    en: 'within a reasonable range ✓',
  },
  'option-move-needed-over-1-5-expected': {
    zh: '所需涨跌幅超出预期波动 1.5 倍，谨慎 ⚠',
    en: 'the move needed is over 1.5× the expected move — be careful ⚠',
  },
  'option-implied-move-v0-v1': {
    zh: ' · 隐含预期波动 ±{v0}%{v1}',
    en: ' · implied move ±{v0}%{v1}',
  },
  'option-strategy-name-enabled': {
    zh: ' · 策略「{name}」已启用',
    en: ' · strategy “{name}” enabled',
  },
  'option-insufficient-balance': { zh: '余额不足', en: 'Insufficient balance' },
  'option-buy-dirword': { zh: '确认买入 {dirWord}', en: 'Buy {dirWord}' },
  'option-open-pro-view': {
    zh: '在专业版中查看 →',
    en: 'Open in the pro view →',
  },
  'option-no-suitable-option-found': {
    zh: '未匹配到合适的期权',
    en: 'No suitable option found',
  },
  'option-no-tradable-contract-under-these-settings': {
    zh: '当前条件下没有可交易的合约。',
    en: 'No tradable contract under these settings.',
  },
  'option-option-can-expire-worthless-maximum-loss': {
    zh: '⚠ 期权可能到期归零，最大亏损为全部权利金。',
    en: '⚠ An option can expire worthless — your maximum loss is the entire premium.',
  },
  'option-order-type': { zh: '订单类型', en: 'Order type' },
  'option-size-premium': { zh: '数量 / 权利金', en: 'Size / premium' },
  'option-leverage-notional-premium': {
    zh: '杠杆（名义 ÷ 权利金）',
    en: 'Leverage (notional ÷ premium)',
  },
  'option-fee-est': { zh: '手续费（est.）', en: 'Fee (est.)' },
  'option-strategy-name-applied': {
    zh: '策略「{name}」已应用',
    en: 'Strategy “{name}” applied',
  },
  'option-slide-confirm': { zh: '滑动确认下单 →', en: 'Slide to confirm →' },
  'option-place-order': { zh: '确认下单 →', en: 'Place order →' },

  // —— Pro order page ——
  'option-options-pro': { zh: '专业版期权', en: 'Options (pro)' },
  // Short form, next to bare coin names (USD / USDC) on the settlement
  // toggle; explanatory copy still uses the full wording
  'option-settle-toggle-coin': { zh: '币本位', en: 'Coin' },
  'option-expired': { zh: '已到期', en: 'Expired' },
  'option-v0-v1-h-v2-m': { zh: '{v0}{v1}小时 {v2}分', en: '{v0}{v1}h {v2}m' },
  'option-days-short': { zh: '{days}日 ', en: '{days}d ' },
  'option-used-order-price-v0': {
    zh: '用作委托价（{v0}）',
    en: 'used as the order price ({v0})',
  },
  'option-used-order-price-custom': {
    zh: '用作委托价（自定义）',
    en: 'used as the order price (custom)',
  },
  'option-used-order-price-mark': {
    zh: '用作委托价（标记价）',
    en: 'used as the order price (mark)',
  },
  'option-maxlots-contract': {
    zh: '{maxLots} 张',
    en: '{maxLots} contract(s)',
  },
  'option-canceled-automatically-if-unfilled-after-ttlnum': {
    zh: '委托 {ttlNum} {v1}未成交自动撤单',
    en: 'Canceled automatically if unfilled after {ttlNum} {v1}',
  },
  'option-canceled-automatically-if-unfilled-after-ttlnum-v1': {
    zh: '{ttlNum} {v1}未成交自动撤单',
    en: 'canceled automatically if unfilled after {ttlNum} {v1}',
  },
  'option-hours': { zh: '小时', en: 'hours' },
  'option-minutes': { zh: '分钟', en: 'minutes' },
  'option-no-expiry-selected-remainder-rests-until': {
    zh: '已选择不设有效期，余量挂到成交或手动撤单为止',
    en: 'No expiry selected — the remainder rests until it fills or you cancel it',
  },
  'option-leave-blank-default-effectivettlfordisplay-minutes-after': {
    zh: '不填则默认 {effectiveTtlForDisplay} 分钟，到期自动撤单',
    en: 'Leave it blank for the default of {effectiveTtlForDisplay} minutes, after which it is canceled',
  },
  'option-search-underlyings': { zh: '搜索标的…', en: 'Search underlyings…' },
  'option-no-matching-underlying': {
    zh: '没有匹配的标的',
    en: 'No matching underlying',
  },
  'option-same-underlying-expiry-two-separate-contract': {
    zh: '同标的同到期日在两个本位下是两条独立的合约族：币本位的权利金与结算以标的币计，U 本位以 {v0} 计，报价与到期日各自独立。',
    en: 'The same underlying and expiry are two separate contract families across the two margin bases: coin-margined premium and settlement are in the underlying coin, USD-margined in {v0}, and their quotes and expiries are independent.',
  },
  'option-margin-basis': { zh: '结算本位', en: 'Margin basis' },
  'option-options-expire-08-00-utc': {
    zh: '期权在 UTC+0 时间 8:00 到期行权',
    en: 'Options expire at 08:00 UTC',
  },
  'option-expiry': { zh: '到期日', en: 'Expiry' },
  'option-pick-expiry': { zh: '选择到期日', en: 'Pick an expiry' },
  'option-search-expiries': { zh: '搜索到期日…', en: 'Search expiries…' },
  'option-no-matching-expiry': {
    zh: '没有匹配的到期日',
    en: 'No matching expiry',
  },
  'option-v0-v1-sweet-spot-highlighted-premium': {
    zh: 'Δ{v0}~{v1} 为甜点区（黄色标注）：权利金与胜率相对均衡，买方性价比最高的一段。',
    en: 'Δ{v0}–{v1} is the sweet spot (highlighted): premium and win rate are reasonably balanced, the best value for a buyer.',
  },
  'option-strike-side': { zh: '行权价 · 方向', en: 'Strike · side' },
  'option-pick-strike-side': {
    zh: '选择行权价 · 方向',
    en: 'Pick a strike and side',
  },
  'option-buy-call-arrow': { zh: '▲ 买 Call', en: '▲ Buy call' },
  'option-strike': { zh: '行权价', en: 'Strike' },
  'option-buy-put-arrow': { zh: '▼ 买 Put', en: '▼ Buy put' },
  'option-no-tradable-strike-expiry': {
    zh: '该到期日没有可交易的行权价',
    en: 'No tradable strike on this expiry',
  },
  'option-price-size-contracts': {
    zh: '（价/量·张）',
    en: ' (price/size · contracts)',
  },
  'option-buy-when-premium-reaches-price': {
    zh: '权利金到此价买入',
    en: 'buy when the premium reaches this price',
  },
  'option-buy-when-asset-reaches-price': {
    zh: '{asset} 到此价买入',
    en: 'buy when {asset} reaches this price',
  },
  'option-pick-strike-first': { zh: '先选择行权价', en: 'Pick a strike first' },
  'option-1-contract-multiplier-asset-name': {
    zh: '1 张 = {multiplier} {asset}（{name}）',
    en: '1 contract = {multiplier} {asset} ({name})',
  },
  'option-above-maximum-can-buy': {
    zh: '超出可买上限',
    en: 'Above the maximum you can buy',
  },
  'option-below-minimum-order-size-min-asset': {
    zh: '低于最小下单量 {min} {asset}',
    en: 'Below the minimum order size of {min} {asset}',
  },
  'option-asset-options-exchange-usd-margined-usdccy': {
    zh: '{asset} 期权在 {exchange} 只有 U 本位（{usdCcy}）合约，没有币本位可选。',
    en: '{asset} options on {exchange} are USD-margined ({usdCcy}) only; there is no coin-margined contract to choose.',
  },
  'option-asset-options-exchange-usd-margined-only': {
    zh: '{asset} 期权在 {exchange} 只有 U 本位合约。',
    en: '{asset} options on {exchange} are USD-margined only.',
  },
  'option-estimated-from-current-market': {
    zh: '按当前行情估算',
    en: 'estimated from the current market',
  },
  'option-estimated-from-current-market-paren': {
    zh: '（按当前行情估算）',
    en: ' (estimated from the current market)',
  },
  'option-three-behave-very-differently-failure-post': {
    zh: '三种机制的失败形态完全不同：只做 Maker 会被拒/被撤，IOC 剩余作废，FOK 不能全成就整单作废',
    en: 'The three behave very differently on failure: post-only gets rejected or pulled, IOC voids the remainder, and FOK voids the whole order unless it fills completely.',
  },
  'option-time-force': { zh: '有效机制', en: 'Time in force' },
  'option-how-long-order-may-rest-book': {
    zh: '委托挂在盘口的最长时间，到点仍未成交的部分自动撤单{v0}',
    en: 'How long the order may rest in the book; anything still unfilled at that point is canceled{v0}',
  },
  'option-leave-blank-no-expiry-rests-until': {
    zh: '。不填则不设有效期，挂到成交或手动撤单为止',
    en: '. Leave it blank for no expiry — it rests until it fills or you cancel it.',
  },
  // The options panel calls it "委托订单有效期" (Order lifetime) (#792; for
  // plan orders it governs the order placed after triggering); "订单有效期"
  // (Order lifetime) is reserved for the perp panel and notification settings
  'option-order-lifetime': { zh: '订单有效期', en: 'Order lifetime' },
  'option-order-lifetime-label': { zh: '委托订单有效期', en: 'Order lifetime' },
  'option-how-long-buy-order-placed-trigger': {
    zh: '触发后挂出的买单在盘口的最长时间，从挂单时起算，到点仍未成交的部分自动撤单。计划委托本身不受它限制，未触发前一直有效到合约到期',
    en: 'How long the buy order placed on trigger may rest in the book, counted from when it is placed; anything still unfilled is then canceled. The trigger order itself is not affected — until it triggers, it stays live until the contract expires.',
  },
  'option-no-expiry-rests-until-fills-cancel': {
    zh: '不设有效期（挂到成交、撤单或合约到期）',
    en: 'No expiry (rests until it fills, you cancel it, or the contract expires)',
  },
  'option-default-defaultttlminutes': {
    zh: '默认 {defaultTtlMinutes}',
    en: 'default {defaultTtlMinutes}',
  },
  // Placeholder of the order-TTL input (empty = never expires). The perps
  // panel's input is only ~33px wide on a 375px phone once "Expiry ⓘ" and
  // the "Minutes" unit take their share: "Unlimited" got clipped to "Unlim"
  // (#1931). "None" fits, and reads as "Expiry: None"
  'option-unlimited': { zh: '不限', en: 'None' },
  'option-default-effectivettlfordisplay-minutes-then-canceled-automatically': {
    zh: '默认 {effectiveTtlForDisplay} 分钟，到期自动撤单',
    en: 'default {effectiveTtlForDisplay} minutes, then canceled automatically',
  },
  'option-no-expiry-remainder-rests-indefinitely': {
    zh: '不设有效期（余量长期驻留）',
    en: 'No expiry (the remainder rests indefinitely)',
  },
  'option-no-expiry-remainder-rests-indefinitely-cancel': {
    zh: '不设有效期（余量长期驻留，需自行撤单）',
    en: 'No expiry (the remainder rests indefinitely — cancel it yourself)',
  },
  'option-no-expiry-until-fill-or-cancel': {
    zh: '不设有效期（挂到成交或手动撤单）',
    en: 'No expiry (rests until it fills or you cancel it)',
  },
  'option-closes-automatically-time-local-time-zone': {
    zh: '到点自动平仓；时间按显示时区 {v0}，最晚可选到到期时刻。不填则仅按止盈止损或到期处理',
    en: 'Closes automatically at that time, in your display time zone {v0}, up to the contract expiry at the latest. Leave it blank to rely on TP/SL and expiry alone.',
  },
  'option-scheduled-close-optional': {
    zh: '定时平仓时间（可选）',
    en: 'Scheduled close (optional)',
  },
  'option-clear': { zh: '清除', en: 'Clear' },
  'option-pick-close-time': { zh: '选择平仓时间', en: 'Pick a close time' },
  'option-tp-sl-placed-automatically-under-selected': {
    zh: '成交后按所选策略自动挂出止盈/止损；参数在「止盈止损策略管理」里维护，本单不单独改',
    en: 'TP/SL is placed automatically under the selected strategy once it fills. The parameters live under Manage TP/SL strategies and are not edited per order.',
  },
  'option-near-expiry-stop-may-fire-early': {
    zh: '临近到期：止损可能被时间价值提前触发',
    en: 'Near expiry: the stop may fire early on time decay',
  },
  'option-pick-strike-side-prompt': {
    zh: '请选择行权价 · 方向',
    en: 'Pick a strike and side',
  },
  'option-enter-trigger-price-first-what-tells': {
    zh: '请先填写触发价——计划委托靠它决定何时买入',
    en: 'Enter a trigger price first — it is what tells the trigger order when to buy',
  },
  'option-when-source-reaches-v1-triggerprice-buy': {
    zh: '当 {source} 触及 {v1}{triggerPrice} 时，以{execPrice}买入 · 委托订单有效期 {ttl}',
    en: 'When {source} reaches {v1}{triggerPrice}, buy at the {execPrice} · order lifetime {ttl}',
  },
  'option-limit-pricemode-pricestr-settleccy': {
    zh: '限价 · {priceMode} {priceStr} {settleCcy}',
    en: 'Limit · {priceMode} {priceStr} {settleCcy}',
  },
  'option-limit-pricemode-now-pricestr-settleccy': {
    zh: '限价 · {priceMode}（当前 {priceStr} {settleCcy}）',
    en: 'Limit · {priceMode} (now {priceStr} {settleCcy})',
  },
  'option-market-limit-ask-pricestr-settleccy': {
    zh: '市价限单 · 卖一 {priceStr} {settleCcy}',
    en: 'Market-to-limit · ask {priceStr} {settleCcy}',
  },
  'option-v0-contract-v1': {
    zh: ' ≈ ${v0}/张{v1}',
    en: ' ≈ ${v0}/contract{v1}',
  },
  'option-placed-best-market-price-available-ask': {
    zh: '按当前最佳市场价格（卖一 {priceStr} {settleCcy}）下单：能即时成交的部分成交，余量将以该价格转为限价委托{v2}。',
    en: 'Placed at the best market price available (ask {priceStr} {settleCcy}): what can fill immediately does, and the remainder becomes a limit order at that price{v2}.',
  },
  'option-canceled-automatically-if-unfilled-after-effectivettlfordisplay': {
    zh: '，{effectiveTtlForDisplay} 分钟未成交自动撤单',
    en: ', canceled automatically if unfilled after {effectiveTtlForDisplay} minutes',
  },
  'option-fills-whatever-can-right-away-rest': {
    zh: '能立刻成交多少算多少，剩余部分即刻作废（不会留在盘口）。',
    en: 'Fills whatever it can right away; the rest is voided immediately and never rests in the book.',
  },
  'option-voided-full-unless-whole-order-fills': {
    zh: '不能按委托价全部成交就整单作废（不会部分成交）。',
    en: 'Voided in full unless the whole order fills at the order price — it never partially fills.',
  },
  'option-adds-liquidity-only-if-would-fill': {
    zh: '只挂单不吃单：会立即成交时交易所直接拒单或撤单，可改用限价重下。',
    en: 'Adds liquidity only: if it would fill immediately the exchange rejects or pulls it — place it as a plain limit order instead.',
  },
  'option-when-fires-limit-price-taken-from': {
    zh: '触发时按当时行情重新取价挂限价委托，可能与这里显示的价相差很远。',
    en: 'When it fires, the limit price is taken from the market at that moment and may be far from the price shown here.',
  },
  'option-premium-needed-max-loss': {
    zh: '所需权利金 / 最大亏损',
    en: 'Premium needed / max loss',
  },
  'option-settled-ask-when-fires': {
    zh: '触发时按当时的卖一价结算',
    en: 'settled at the ask when it fires',
  },
  'option-whatever-does-not-fill-immediately-rests': {
    zh: '未即时成交的余量将以卖一价挂 {effectiveTtlForDisplay} 分钟，到期自动撤单。',
    en: 'Whatever does not fill immediately rests at the ask for {effectiveTtlForDisplay} minutes, then is canceled.',
  },
  'option-whatever-does-not-fill-immediately-rests-ask': {
    zh: '未即时成交的余量将以卖一价长期驻留订单簿，不会自动撤单。',
    en: 'Whatever does not fill immediately rests at the ask indefinitely and is never canceled automatically.',
  },
  'option-check-uses-orders-hoko-knows-about': {
    zh: '检测基于本平台已知挂单；实际以交易所在途委托为准。',
    en: "This check uses the orders Hoko knows about; the exchange's own in-flight orders are authoritative.",
  },
  'option-keep-those-orders-one-may-fill': {
    zh: '保留这些委托（本单可能 0 成交或被交易所撤销）',
    en: 'Keep those orders (this one may fill nothing, or be pulled by the exchange)',
  },
  'option-cancel-sell-orders-would-fill-against': {
    zh: '先撤销会与本单成交的卖出委托再下单（含非本平台下的；本平台已触发的止盈委托会保留）',
    en: 'Cancel the sell orders that would fill against this one first, then place it (including orders not placed through Hoko; take-profit orders Hoko has already fired are kept)',
  },
  'option-price-read-after-canceling-final-order': {
    zh: '撤单后重新取价，最终委托价以撤单后的最优卖价为准。',
    en: 'The price is re-read after canceling, and the final order price follows the best ask at that point.',
  },
  // —— Whole sentences with embedded links / values ——
  'option-close-orders-resting-pendingqtytext': {
    zh: '平仓挂单中 {pendingQtyText}',
    en: 'Close orders resting {pendingQtyText}',
  },
  'option-amend-v0': { zh: '修改{v0}', en: 'Amend {v0}' },
  'option-v0-v1-v2-once-canceled-no': {
    zh: '{v0} · {v1}（{v2}） 撤销后将不再自动执行{v3}。',
    en: '{v0} · {v1} ({v2}). Once canceled it no longer runs automatically{v3}.',
  },
  'option-sync-failed-so-list-may-stale': {
    zh: '数据同步失败，列表可能不新：{v0}{v1}',
    en: 'Sync failed, so this list may be stale: {v0}{v1}',
  },
  'option-syncerrordetail': {
    zh: '（{syncErrorDetail}）',
    en: ' ({syncErrorDetail})',
  },
  'option-canceled-orders-v0': {
    zh: '已撤销的委托（{v0} 笔）：',
    en: 'Canceled orders ({v0}):',
  },
  'option-tp-sl-orders-left-place-v0': {
    zh: '未撤销的止盈/止损委托（{v0} 笔，撤掉它等于铲掉生效中的保护）：',
    en: 'TP/SL orders left in place ({v0} — canceling one removes protection that is live):',
  },
  'option-order-submitted-v0': {
    zh: '订单已提交 ✓{v0}',
    en: 'Order submitted ✓{v0}',
  },
  'option-limit-v0-contract-v1-contract-v2': {
    zh: '限价 {v0}/张 × {v1} 张({v2} {asset})',
    en: 'Limit {v0}/contract × {v1} contract(s) ({v2} {asset})',
  },
  'option-v0-v1': { zh: '{v0}：{v1}', en: '{v0}: {v1}' },
  'option-v0-not-active-need-watch-leg': {
    zh: '⚠ {v0}未生效，该腿需自行盯仓',
    en: '⚠ {v0} is not active — you will need to watch that leg yourself',
  },
  'option-buy-trigger-set-v0': {
    zh: '已设置到价买入 ✓{v0}',
    en: 'Buy-on-trigger set ✓{v0}',
  },
  'option-nothing-has-submitted-exchange-yet-once': {
    zh: '当前尚未向交易所提交委托；{basis}{v1}触发价后自动按所选方式买入',
    en: 'Nothing has been submitted to the exchange yet; once {basis} {v1} the trigger price, it buys automatically in the way you chose',
  },
  'option-quick': { zh: '简版', en: 'Quick' },
  'option-pro': { zh: '专业版', en: 'Pro' },
  'option-call': { zh: '看涨 ↑{v0}', en: 'Call ↑' },
  'option-put': { zh: '看跌 ↓{v0}', en: 'Put ↓' },
  'option-v0-coin-margined-both-pricing-settlement': {
    zh: '{v0} —— 币本位合约：计价与结算都是 {asset}。 选 USDT 只是按现价把美元金额折成所需 {v2}，实际扣的仍是 {v3} 余额。',
    en: '{v0} — coin-margined: both pricing and settlement are in {asset}. Choosing USDT only converts a dollar amount into the {v2} needed at the current price; what is actually debited is still your {v3} balance.',
  },
  'option-v0-usd-margined-both-pricing-settlement': {
    zh: '{v0} —— U 本位合约：计价与结算都是 {usdCcy}。',
    en: '{v0} — USD-margined: both pricing and settlement are in {usdCcy}.',
  },
  'option-expiry-v0': { zh: '到期日{v0}', en: 'Expiry{v0}' },
  'option-v0-has-no-tradable-expiry-right': {
    zh: '{v0} 当前没有可交易的到期日',
    en: '{v0} has no tradable expiry right now',
  },
  'option-auto-match-v0-candidate': {
    zh: '自动匹配结果 · {v0} 个候选',
    en: 'Auto-match · {v0} candidate(s)',
  },
  'option-quotes-refresh-within-5s-v0': {
    zh: '报价 5s 内更新 · {v0}',
    en: 'Quotes refresh within 5s · {v0}',
  },
  'option-v0-v1-spread-v2-oi-v3': {
    zh: '{v0} · Δ{v1} · 点差 {v2}% · OI {v3}',
    en: '{v0} · Δ{v1} · spread {v2}% · OI {v3}',
  },
  'option-v0-contract-v1-asset': {
    zh: '{v0} 张({v1} {asset})',
    en: '{v0} contract(s) ({v1} {asset})',
  },
  'option-v0-contract-v1-asset-v3': {
    zh: '{v0} 张({v1} {asset}) / ${v3}',
    en: '{v0} contract(s) ({v1} {asset}) / ${v3}',
  },
  'option-needs-moveword-break-even': {
    zh: '回本需{moveWord}',
    en: 'needs {moveWord} to break even',
  },
  'option-selected-v0-expiry-asset-must-v2': {
    zh: '已选「{v0}」：到期时 {asset} 需{v2} {v3} 才能回本（盈亏平衡价 ${v4}）； 此刻 {v5} 每{moveWord} 1%，此单市值约 {v7}（Lambda，随行情实时变化）{v8}',
    en: 'Selected “{v0}”: at expiry {asset} must {v2} {v3} to break even (break-even price ${v4}). Right now, for every 1% {v5} {moveWord}, this position is worth about {v7} (lambda, which moves with the market){v8}',
  },
  'option-implied-move-expiry-v0-estimated-from': {
    zh: '—— 到期隐含预期波动 ±{v0}（平值跨式估算），{v1}',
    en: '— the implied move by expiry is ±{v0} (estimated from an at-the-money straddle), {v1}',
  },
  'option-needs-v1-move-break-even-v3': {
    zh: '回本需{moveWord} {v1} · 每{v2}1% ≈ +{v3}{v4}{v5}',
    en: 'needs a {v1} move to break even · ≈ +{v3} per 1% move{v4}{v5}',
  },
  'option-connect-v0-api-key-order': {
    zh: '绑定 {v0} API 后下单 →',
    en: 'Connect a {v0} API key to order →',
  },
  // The sentence without an offer: used when the exchange is configured with
  // a plain signup link without an offer (lib/exchange-signup.ts)
  'option-no-v0-account-sign-up': {
    zh: '没有 {v0} 账户？去注册 →',
    en: 'No {v0} account? Sign up →',
  },
  'option-confirm-buy-dirword': {
    zh: '确认订单 · 买入 {dirWord}',
    en: 'Confirm · buy {dirWord}',
  },
  'option-limit-ask-v0-contract-valid-30': {
    zh: '限价 · 卖一价 ${v0}/张 · 有效 30min',
    en: 'Limit · ask ${v0}/contract · valid 30 min',
  },
  'option-v0-until-exercise': {
    zh: '距离行权还有 {v0}',
    en: '{v0} until exercise',
  },
  'option-forward-v0': { zh: '远期价 {v0}', en: 'Forward {v0}' },
  'option-v0-forward-v1-v2': {
    zh: '{v0}远期价 {v1}{v2}',
    en: '{v0}forward {v1}{v2}',
  },
  'option-buy-v0': { zh: '买 {v0}', en: 'Buy {v0}' },
  'option-leverage-v0-v1-selected-v2': {
    zh: '杠杆 {v0}{v1}已选 {v2}',
    en: 'Leverage {v0}{v1}selected {v2}',
  },
  'option-bids-v0': { zh: '买盘{v0}', en: 'Bids{v0}' },
  'option-mark-price-settleccy': {
    zh: '标记价（{settleCcy}）',
    en: 'Mark price ({settleCcy})',
  },
  'option-asks-v0': { zh: '卖盘{v0}', en: 'Asks{v0}' },
  'option-available-v0-settleccy': {
    zh: '可用 {v0} {settleCcy}',
    en: 'Available {v0} {settleCcy}',
  },
  'option-can-buy-maxbuytext': {
    zh: '可买 {maxBuyText}',
    en: 'Can buy {maxBuyText}',
  },
  'option-failed-load-buying-limit': {
    zh: '加载可买上限失败',
    en: 'Failed to load your buying limit',
  },
  'option-v0-buy-v2-asset-dirword-option': {
    zh: '{v0}在{v1} 买入{v2}张 {asset}{dirWord}期权',
    en: '{v0} Buy {v2} {asset} {dirWord} option contract(s) on {v1}',
  },
  'option-confirm-buy-v0': {
    zh: '确认订单 · 买入 {v0}（{dirWord}）',
    en: 'Confirm · buy {v0}',
  },
  'option-v0-place-trigger-order-buy-v2': {
    zh: '{v0} 下计划委托 · 到价买入 {v2} 张 {asset} {dirWord}',
    en: '{v0} Place trigger order · buy {v2} {asset} {dirWord} when triggered',
  },
  'option-confirm-trigger-order-buy-v0': {
    zh: '确认计划委托 · 到价买入 {v0}（{dirWord}）',
    en: 'Confirm trigger order · buy {v0}',
  },
  'option-v0-lotsstr-contract-ordered-v2': {
    zh: '{v0} 张 / 委托 {lotsStr} 张{v2}',
    en: '{v0} / {lotsStr} contract(s) ordered{v2}',
  },
  'option-lotsstr-contract-v1-asset': {
    zh: '{lotsStr} 张（{v1} {asset}）',
    en: '{lotsStr} contract(s) ({v1} {asset})',
  },
  'option-buys-only-once-v0-v1-triggerprice': {
    zh: '{v0}到 {v1}{triggerPrice} 才买入（{v3}执行）',
    en: 'Buys only once {v0} {v1} {triggerPrice} ({v3} execution)',
  },
  'option-closes-automatically-v0': {
    zh: '{v0} 自动平仓',
    en: 'closes automatically at {v0}',
  },
  'option-v0-sell-order-same-contract-may': {
    zh: '检测到 {v0} 笔同合约卖出委托可能与本单成交（自成交保护会把两边一起撤）',
    en: '{v0} sell order(s) on the same contract may fill against this one (self-trade prevention would pull both)',
  },
  'option-closes-scope-position-against-book-qty': {
    zh: '按盘口即时平掉{scope}持仓（{qty}），未成交部分自动撤销',
    en: 'Closes {scope} of the position against the book ({qty}); anything unfilled is canceled.',
  },
  // Collides with "全部" (All) in the notification center filter; a msgctxt
  // tells them apart
  'option-close-scope-all': { zh: '全部', en: 'all' },
  'option-raise-amount-amount-smallest-lot': {
    zh: '把投入金额提高到 {amount}（最小一手）→',
    en: 'Raise the amount to {amount} (the smallest lot) →',
  },
  'option-exchange-available-balance-about-amount': {
    zh: '{exchange} 可用余额约 {amount}',
    en: '{exchange} available balance is about {amount}',
  },
  'option-premium-needed-amount-settleccy': {
    zh: '所需权利金 ≈ {amount} {settleCcy}',
    en: 'Premium needed ≈ {amount} {settleCcy}',
  },
  // Pro options "盘口 / K 线" tabs (#1369)
  'option-book-chart-tabs': { zh: '盘口与 K 线', en: 'Order book and chart' },
  'option-chart': { zh: 'K 线', en: 'Chart' },
  'option-basic-chart': { zh: '基础图表', en: 'Basic chart' },
  'option-stat-scroll-left': { zh: '向左滚动', en: 'Scroll left' },
  'option-stat-scroll-right': { zh: '向右滚动', en: 'Scroll right' },
  'option-chart-sheet-back': { zh: '返回', en: 'Back' },
  'option-chart-sheet-trade': { zh: '交易', en: 'Trade' },
  'option-tf-more': { zh: '更多', en: 'More' },
  'option-tf-pinned': { zh: '周期偏好', en: 'Pinned intervals' },
  'option-tf-all': { zh: '全部周期', en: 'All intervals' },
  'option-tf-edit': { zh: '编辑偏好', en: 'Edit' },
  'option-tf-done': { zh: '完成', en: 'Done' },
  'option-tf-edit-hint': {
    zh: '点选要放在图表上方的周期，至少保留一个',
    en: 'Tap the intervals to show above the chart; keep at least one',
  },
  'option-moneyness-itm-tip': {
    zh: 'ITM · 实值（In the Money）：现在行权就有收益。看涨的行权价低于远期价，看跌的高于远期价。',
    en: 'ITM · In the money: exercising now would pay. A call strikes below the forward price, a put above it.',
  },
  'option-moneyness-atm-tip': {
    zh: 'ATM · 平值（At the Money）：行权价离远期价最近（上下各一档），时间价值最高。',
    en: 'ATM · At the money: the strikes closest to the forward price (one either side), with the most time value.',
  },
  'option-moneyness-otm-tip': {
    zh: 'OTM · 虚值（Out of the Money）：现在行权没有收益，权利金全是时间价值。看涨的行权价高于远期价，看跌的低于远期价。',
    en: 'OTM · Out of the money: exercising now pays nothing; the premium is all time value. A call strikes above the forward price, a put below it.',
  },
  'option-stat-change-24h': { zh: '24h 涨跌', en: '24h change' },
  'option-stat-iv': { zh: '隐含波动率', en: 'Implied vol' },
  'option-stat-expiry': { zh: '距离到期', en: 'Expires in' },
  'option-stat-forward': { zh: '远期价格', en: 'Forward' },
  'option-stat-oi': {
    zh: '市场持仓量（{ccy}）',
    en: 'Open interest ({ccy})',
  },
  'option-indicators': { zh: '指标', en: 'Indicators' },
  'option-indicators-main': { zh: '主图指标', en: 'On the price chart' },
  'option-indicators-sub': { zh: '副图指标', en: 'In a separate pane' },
  'option-indicators-hint': {
    zh: '点一下加到图上，再点一下移除',
    en: 'Tap to add to the chart, tap again to remove',
  },
  'option-summary-mark-price': { zh: '标记价格', en: 'Mark price' },
  'option-summary-mark-price-v': {
    zh: '标记价格 {price}',
    en: 'Mark price {price}',
  },
  'option-summary-last-price-label': { zh: '最新价格', en: 'Last price' },
  'option-summary-last-price': {
    zh: '最新价格 {price}',
    en: 'Last price {price}',
  },
  'option-summary-high-24h': { zh: '24 小时最高', en: '24h high' },
  'option-summary-low-24h': { zh: '24 小时最低', en: '24h low' },
  'option-summary-volume-24h': {
    zh: '24 小时量（{ccy}）',
    en: '24h volume ({ccy})',
  },
  'option-summary-turnover-24h-usd': {
    zh: '24 小时额（USD）',
    en: '24h notional (USD)',
  },
  'option-summary-open-interest': {
    zh: '持仓量（{ccy}）',
    en: 'Open interest ({ccy})',
  },
  'option-summary-index': { zh: '现货指数', en: 'Index price' },
  'option-summary-mark-iv': { zh: '标记波动率', en: 'Mark IV' },
  'option-summary-leverage': { zh: '杠杆倍数', en: 'Leverage' },
  'option-summary-more': {
    zh: '展开更多行情数据',
    en: 'Show more market data',
  },
  'option-summary-less': { zh: '收起', en: 'Show less' },
  'option-chart-pick-contract': {
    zh: '在上方选择行权价与方向（Call / Put）后，这里显示该合约的 K 线',
    en: "Pick a strike and Call / Put above to see this contract's chart",
  },
  'option-chart-loading': { zh: 'K 线加载中…', en: 'Loading chart…' },
  'option-chart-no-trades': {
    zh: '这个合约还没有成交，暂无最新价格 K 线',
    en: 'This contract has no trades yet, so there are no last-price candles',
  },
  'option-chart-no-candles': {
    zh: '这个合约暂无 K 线',
    en: 'No candles for this contract yet',
  },
  'option-chart-mark-price-tip': {
    zh: '期权成交稀疏，最新价格 K 线多为一字线；标记价格连续，但没有成交量',
    en: 'Options trade rarely, so last-price candles are mostly flat. Mark price is continuous but has no volume',
  },
  'option-chart-last-only-exchange': {
    zh: '{exchange} 不提供期权标记价格历史，这里是成交价格 K 线（成交稀疏时多为一字线）',
    en: '{exchange} keeps no option mark-price history, so this shows last-price candles (mostly flat when trading is thin)',
  },
} as const satisfies Messages;
