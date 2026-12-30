import type { Messages } from './types';

/**
 * Perpetuals: market page, candle chart panel, order panel, positions panel,
 * order validation and error copy.
 * Keys are flat slugs prefixed `perp-`; reasoning in i18n/index.ts.
 */
export const perp = {
  // —— Section names for load failures and in-place placeholders (see
  // lib/load-errors.tsx) ——
  'perp-contracts': { zh: '合约清单', en: 'Contracts' },
  'perp-market-data': { zh: '行情', en: 'Market data' },
  'perp-chart': { zh: 'K 线', en: 'Chart' },
  'perp-market-data-unavailable-right-now': {
    zh: '行情暂时取不到',
    en: 'Market data is unavailable right now',
  },
  'perp-chart-unavailable-right-now': {
    zh: 'K 线暂时取不到',
    en: 'The chart is unavailable right now',
  },

  // —— Market page / order book ——
  'perp-funding-countdown': {
    zh: '资金费率 / 倒计时',
    en: 'Funding / countdown',
  },
  'perp-funding-countdown-v0-h': {
    zh: '资金费率 / 倒计时（{v0}小时）',
    en: 'Funding / countdown ({v0}h)',
  },
  'perp-scroll-stats-left': { zh: '向左滑动指标', en: 'Scroll stats left' },
  'perp-scroll-stats-right': { zh: '向右滑动指标', en: 'Scroll stats right' },
  'perp-24h-high': { zh: '24h 最高', en: '24h high' },
  'perp-24h-low': { zh: '24h 最低', en: '24h low' },
  'perp-24h-volume-v0': { zh: '24h 成交量 ({v0})', en: '24h volume ({v0})' },
  'perp-24h-turnover-v0': {
    zh: '24h 成交额 ({v0})',
    en: '24h turnover ({v0})',
  },
  'perp-open-interest-v0': {
    zh: '合约持仓量 ({v0})',
    en: 'Open interest ({v0})',
  },
  'perp-price': { zh: '价格', en: 'Price' },
  'perp-price-v0': { zh: '价格 ({v0})', en: 'Price ({v0})' },
  'perp-total-v0': { zh: '总量 ({v0})', en: 'Total ({v0})' },
  'perp-order-book-size-unit': {
    zh: '盘口数量单位',
    en: 'Order book size unit',
  },
  'perp-loading-order-book': { zh: '盘口加载中…', en: 'Loading order book…' },
  // The two prices on the center axis: clickable to fill the order price,
  // plus the notice when they stop updating
  'perp-set-order-price-last-price-keep': {
    zh: '委托价回到最新价并跟随行情',
    en: 'Set the order price to the last price and keep following the market',
  },
  'perp-use-mark-price-order-price': {
    zh: '用标记价填入委托价',
    en: 'Use the mark price as the order price',
  },
  'perp-these-two-prices-not-updating-right': {
    zh: '这两个价暂时没有更新',
    en: 'These two prices are not updating right now',
  },
  'perp-pick-contract': { zh: '选择合约', en: 'Pick a contract' },
  'perp-search-coin-e-g-btc-nvda': {
    zh: '搜索币种，如 BTC / NVDA',
    en: 'Search a coin, e.g. BTC / NVDA',
  },
  // —— Watchlist tab in the contract picker dropdown ——
  'perp-watchlist': { zh: '自选', en: 'Watchlist' },
  // "合约" is already taken as a field name (Contract, see order.ts); the tab
  // here wants the plural "all"
  'perp-all-contracts': { zh: '全部合约', en: 'All contracts' },
  'perp-add-v0-watchlist': { zh: '收藏 {v0}', en: 'Add {v0} to watchlist' },
  'perp-remove-v0-from-watchlist': {
    zh: '取消收藏 {v0}',
    en: 'Remove {v0} from watchlist',
  },
  // —— Watchlist groups (#2276, components/watchlist-groups.tsx) ——
  'perp-new-group': { zh: '新建分组', en: 'New group' },
  'perp-new-group-ellipsis': { zh: '新建分组…', en: 'New group…' },
  'perp-group-name': { zh: '分组名称', en: 'Group name' },
  'perp-enter-save-esc-cancel': {
    zh: '回车保存 · Esc 取消',
    en: 'Enter to save · Esc to cancel',
  },
  // Shown for the items with no group; a reserved group name in both
  // languages (schemas' WATCHLIST_GROUP_RESERVED_KEYS)
  'perp-ungrouped': { zh: '未分组', en: 'Ungrouped' },
  'perp-group-v0-actions': {
    zh: '分组「{v0}」操作',
    en: 'Group "{v0}" actions',
  },
  'perp-rename': { zh: '重命名', en: 'Rename' },
  'perp-move-up': { zh: '上移', en: 'Move up' },
  'perp-move-down': { zh: '下移', en: 'Move down' },
  'perp-delete-group': { zh: '删除分组', en: 'Delete group' },
  'perp-move-to-group': { zh: '移到分组', en: 'Move to group' },
  'perp-add-to-watchlist-group': {
    zh: '加入自选到…',
    en: 'Add to watchlist group…',
  },
  'perp-last-used': { zh: '上次', en: 'Last' },
  'perp-no-data': { zh: '暂无数据', en: 'No data' },
  'perp-delete-group-v0': {
    zh: '删除分组「{v0}」？',
    en: 'Delete group "{v0}"?',
  },
  'perp-group-v0-symbols-go-back-ungrouped': {
    zh: '组里 {v0} 个标的会回到「未分组」，自选不会被取消。',
    en: 'Its {v0} symbols go back to Ungrouped; they stay in your watchlist.',
  },
  'perp-cancel-delete-group': { zh: '取消', en: 'Cancel' },
  'perp-group-name-reserved': {
    zh: '「未分组」是系统保留名称，请换一个',
    en: '"Ungrouped" is reserved — pick another name',
  },
  'perp-group-named-v0-exists': {
    zh: '已有名为「{v0}」的分组',
    en: 'A group named "{v0}" already exists',
  },
  'perp-group-name-up-v0-characters': {
    zh: '名称最多 {v0} 个字',
    en: 'Up to {v0} characters',
  },
  'perp-drag-reorder': { zh: '拖动排序', en: 'Drag to reorder' },
  'perp-star-contract-keep-here': {
    zh: '点条目右侧的星，把常看的合约收进这里',
    en: 'Star a contract to keep it here',
  },
  'perp-none-watchlist-contracts-listed-exchange': {
    zh: '自选里的合约在当前交易所都没有上架',
    en: 'None of your watchlist contracts are listed on this exchange',
  },
  'perp-no-match-watchlist': {
    zh: '自选里没有匹配的合约',
    en: 'No match in your watchlist.',
  },
  'perp-search-all-contracts': {
    zh: '去「全部合约」页签搜',
    en: 'Search all contracts',
  },
  'perp-loading-contracts': { zh: '加载合约清单…', en: 'Loading contracts…' },
  'perp-no-matching-contract': {
    zh: '没有匹配的合约',
    en: 'No matching contract',
  },
  'perp-trading-venue': { zh: '下单交易所', en: 'Trading venue' },
  'perp-pick-trading-venue': {
    zh: '选择下单交易所',
    en: 'Pick a trading venue',
  },

  // —— Candle chart panel ——
  // Short forms of intervals (#964): count + unit, the same set for native
  // and derived intervals
  'perp-chart-tf-v0m': { zh: '{v0}分', en: '{v0}m' },
  'perp-chart-tf-v0h': { zh: '{v0}时', en: '{v0}h' },
  'perp-chart-tf-v0d': { zh: '{v0}日', en: '{v0}D' },
  'perp-chart-tf-v0w': { zh: '{v0}周', en: '{v0}W' },
  'perp-chart-tf-v0mo': { zh: '{v0}月', en: '{v0}M' },
  // Candle price basis (#1054)
  'perp-chart-price-type': { zh: 'K 线价格', en: 'Candle price' },
  'perp-chart-price-type-hint': {
    zh: 'K 线按最新成交价、标记价或指数价画。止盈止损可按标记价 / 指数价触发，看触发位置时切过去',
    en: 'Draw candles from the last traded price, the mark price or the index price. TP/SL can trigger on mark or index price — switch to see where they fire',
  },
  'perp-chart-price-last': { zh: '最新价格', en: 'Last price' },
  'perp-chart-price-mark': { zh: '标记价格', en: 'Mark price' },
  'perp-chart-price-index': { zh: '指数价格', en: 'Index price' },
  'perp-entry': { zh: '开仓', en: 'Entry' },
  'perp-chart-break-even': { zh: '保本', en: 'Break-even' },
  // Tooltip / tap sheet on the chart's amber break-even line (#1536): it is
  // the exchange's number, not Hoko's floor under a stop
  'perp-chart-break-even-exchange-tip': {
    zh: '交易所保本价：由交易所按开仓均价、开平手续费与资金费算出，在这个价平仓约不赚不亏。它不是止损的「保本线」（止盈成交后 Hoko 把止损抬到的价位），两个数会略有差别。',
    en: 'Exchange break-even price: computed by the exchange from your average entry, opening and closing fees and funding — closing here roughly breaks even. It isn’t the stop’s “break-even floor” (where Hoko raises the stop after a take-profit fills), so the two differ slightly.',
  },
  'perp-chart-settings': { zh: '图表设置', en: 'Chart settings' },
  'perp-trade-settings': { zh: '交易设置', en: 'Trade settings' },
  // The unified dialog (#1817): what follows the account and what doesn't
  'perp-trade-settings-desc': {
    zh: '设置跟账号走，换设备也一样；注明「只在本设备生效」的除外',
    en: 'Saved to your account on every device, except those marked “this device only”',
  },
  'perp-trade-settings-tab-chart': { zh: '图表', en: 'Chart' },
  'perp-trade-settings-tab-orders': { zh: '订单', en: 'Orders' },
  'perp-trade-settings-tab-shortcuts': { zh: '快捷键', en: 'Shortcuts' },
  'perp-trade-settings-tab-presets': { zh: '预设', en: 'Presets' },
  'perp-trade-settings-chart-trading': {
    zh: '从图表交易',
    en: 'Trading from the chart',
  },
  'perp-trade-settings-chart-display': {
    zh: '图表显示内容',
    en: 'Shown on the chart',
  },
  'perp-trade-settings-drag-tp': { zh: '拖出止盈', en: 'Dragging out a TP' },
  'perp-trade-settings-execution': { zh: '执行', en: 'Execution' },
  'perp-trade-settings-feedback': { zh: '反馈', en: 'Feedback' },
  'perp-trade-settings-shortcuts-desc': {
    zh: '点按键位修改，按下新的组合键即可；改动跟账号走。在图表上按 ? 也会打开这里。',
    en: 'Click a shortcut, then press the new keys; changes follow your account. Press ? on the chart to open this tab too.',
  },
  'perp-trade-settings-shortcuts-no-chart': {
    zh: '快捷键作用在基础图表上，打开基础图表后才能设置',
    en: 'Shortcuts act on the basic chart; open it to edit them',
  },
  // Chart draft order stop-loss & sizing preset (#1818; behavior in #1819)
  'perp-trade-settings-draft-risk': {
    zh: '图表挂单的止损与仓位',
    en: 'Stop loss & size for chart orders',
  },
  'perp-trade-settings-draft-risk-desc': {
    zh: '开关只管图上还没确认的挂单线；已提交的订单与已有持仓不受影响。市价下单浮窗处于「亏损额」单位时由它接管：图上挂单按浮窗的亏损额定数量，并按止损距离与盈亏比带止损、止盈。止损金额、止损距离与盈亏比另被下单表单与市价下单浮窗的「亏损额」数量单位使用。按设定估算，不含滑点；手续费是否计入看下面的「止损亏损额含手续费」。',
    en: 'The switch only affects draft order lines on the chart before you confirm them — not submitted orders or open positions. When the market order bar is on the Loss unit, it takes over: chart orders are sized from its loss and carry a stop at the stop distance and a take profit at the reward:risk. Loss amount, stop distance and reward:risk are also what the order form and the market order bar use for the Loss size unit. Estimates exclude slippage; whether fees count is the “Loss includes fees” switch below.',
  },
  'perp-trade-settings-draft-risk-enabled': {
    zh: '自动带出止损与仓位',
    en: 'Auto stop loss & size',
  },
  'perp-trade-settings-draft-risk-enabled-hint': {
    zh: '开启后，从待确认的挂单线拖出止盈时，按下面的设置带出止损；按止损金额时还会算出仓位大小',
    en: 'When on, dragging a take profit out of a draft order line places the stop loss from the settings below; with Loss amount it also sizes the order',
  },
  'perp-trade-settings-draft-risk-include-fees': {
    zh: '止损亏损额含手续费',
    en: 'Loss includes fees',
  },
  'perp-trade-settings-draft-risk-include-fees-hint': {
    zh: '开启后，按亏损额算仓位时把开仓、平仓两笔手续费（都按你账户在该合约上的吃单费率）一并算进亏损额：打到止损时总亏损约等于设定值，仓位相应小一点。作用于图上挂单线的止损金额、图上挂单与下单表单 / 市价下单浮窗的「亏损额」单位。读不到账户费率时按交易所默认档估。滑点不计。',
    en: 'When on, sizing from a loss amount also pays the opening and closing fees (both at your account’s taker rate on that contract) out of the amount, so a filled stop loses about what you set and the size comes out a little smaller. Applies to the draft line’s Loss amount, chart orders and the Loss size unit of the order form and market order bar. If your rate can’t be read, the exchange’s default tier is used. Slippage isn’t counted.',
  },
  'perp-trade-settings-draft-risk-mode': {
    zh: '止损方式',
    en: 'Stop loss by',
  },
  'perp-trade-settings-draft-risk-mode-hint': {
    zh: '止损金额：固定亏损额，决定仓位大小。止损距离：止损落在下面设置的距离（保证金百分比或 ATR）处，仓位沿用市价下单浮窗里的数量',
    en: 'Loss amount: a fixed loss that decides the order size. Stop distance: the stop sits at the distance set below (a share of the margin, or ATR); the size stays the market order bar’s quantity',
  },
  'perp-trade-settings-draft-risk-mode-amount': {
    zh: '止损金额',
    en: 'Loss amount',
  },
  // The second mode since #2514: the distance is the stop percent or ATR
  'perp-trade-settings-draft-risk-mode-stop-distance': {
    zh: '止损距离',
    en: 'Stop distance',
  },
  'perp-trade-settings-draft-risk-stop-basis-hint': {
    zh: '止损离开仓价多远。保证金百分比：亏掉保证金的这一比例处，杠杆越高离得越近。ATR：倍数 × ATR，按这个合约近期的波动幅度定，与杠杆无关；按亏损额定仓位时，波动越大仓位越小。图上挂单线按「止损距离」方式、下单表单与市价下单浮窗按「亏损额」下单、仓位工具一键放置时都用它',
    en: 'How far the stop sits from the entry. Margin %: where that share of the margin is lost, so higher leverage puts it closer. ATR: multiple × ATR, set by how much this contract has been moving and unaffected by leverage; sizing by loss then gives a smaller size when it moves more. Used by chart draft lines in Stop distance mode, by the order form and market order bar when sizing by Loss, and by the position tool’s one-click placement',
  },
  'perp-trade-settings-draft-risk-stop-basis-margin': {
    zh: '保证金百分比',
    en: 'Margin %',
  },
  'perp-trade-settings-draft-risk-stop-basis-atr': { zh: 'ATR', en: 'ATR' },
  'perp-trade-settings-draft-risk-atr-mult': {
    zh: 'ATR 倍数',
    en: 'ATR multiple',
  },
  'perp-trade-settings-draft-risk-atr-mult-hint-v0': {
    zh: '止损距离 = 倍数 × ATR。默认 {v0}',
    en: 'Stop distance = multiple × ATR. Default {v0}',
  },
  'perp-trade-settings-draft-risk-atr-mult-invalid-v0-v1-v2': {
    zh: '请填 {v0}–{v1} 之间、最多 {v2} 位小数的数',
    en: 'Enter {v0}–{v1}, up to {v2} decimal',
  },
  'perp-trade-settings-draft-risk-atr-length': {
    zh: 'ATR 长度',
    en: 'ATR length',
  },
  'perp-trade-settings-draft-risk-atr-length-hint-v0': {
    zh: '用最近多少根 K 线平均波动幅度（RMA，与图表 ATR 指标同一算法），只算已收盘的。默认 {v0}',
    en: 'How many candles the range is averaged over (RMA, the same math as the chart’s ATR), closed candles only. Default {v0}',
  },
  'perp-trade-settings-draft-risk-atr-length-invalid-v0-v1': {
    zh: '请填 {v0}–{v1} 之间的整数',
    en: 'Enter a whole number from {v0} to {v1}',
  },
  'perp-trade-settings-draft-risk-atr-length-unit': { zh: '根', en: 'bars' },
  'perp-trade-settings-draft-risk-atr-interval': {
    zh: 'ATR 周期',
    en: 'ATR interval',
  },
  'perp-trade-settings-draft-risk-atr-interval-hint-v0': {
    zh: '按哪个周期的 K 线算 ATR。固定用这里选的，不跟图表周期走：切换图表周期不会改变下一单的止损与仓位。默认 {v0}',
    en: 'Which candles the ATR is taken on. Fixed here, not the chart’s interval: switching the chart never changes the next order’s stop or size. Default {v0}',
  },
  // {v0} the contract, {v1} the price move, {v2} the share of the margin at
  // {v3} leverage
  'perp-trade-settings-draft-risk-atr-now-v0-v1-v2-v3': {
    zh: '{v0} 现在 ≈ 价格反向 {v1}，{v3} 下约亏掉保证金的 {v2}',
    en: '{v0} now ≈ a {v1} price move against you, about {v2} of the margin at {v3}',
  },
  // Was 成本百分比 / Cost % (#1972): it collided with the 成本 (Cost) size unit
  'perp-trade-settings-draft-risk-mode-stop-pct': {
    zh: '止损百分比',
    en: 'Stop %',
  },
  'perp-trade-settings-draft-risk-stop-pct-note': {
    zh: '亏损占保证金的比例，例如 20x 时 50% ≈ 价格反向 2.5%',
    en: 'The share of the margin lost at the stop — at 20x, 50% ≈ a 2.5% price move against you',
  },
  'perp-trade-settings-draft-risk-amount-hint-v0': {
    zh: '默认愿意亏多少（合约计价币，USDT / USDC）：既是「亏损额」数量单位的默认值，也是图上挂单线按止损金额算仓位时用的金额。默认 {v0}',
    en: 'How much you’re willing to lose by default (in the contract’s quote currency, USDT / USDC): both the default for the Loss size unit and the amount chart draft lines size from in Loss amount mode. Default {v0}',
  },
  'perp-trade-settings-draft-risk-amount-invalid-v0': {
    zh: '请填大于 0、最多 {v0} 位小数的数',
    en: 'Enter a number above 0, up to {v0} decimals',
  },
  // How the loss amount is filled (#2075): balance × risk %, or typed with
  // the risk % read out against live equity
  'perp-trade-settings-draft-risk-loss-fill': {
    zh: '止损金额填法',
    en: 'Loss amount from',
  },
  'perp-trade-settings-draft-risk-loss-fill-hint': {
    zh: '按实际余额：直接填止损金额，下面按当前下单账户的实际权益显示约占多少风险%（只显示、不保存）。手动：填账户余额与风险%，止损金额 = 余额 × 风险% 自动算出（与图表多头 / 空头仓位工具同一算法）。两种填法最终都只保存止损金额；余额与风险% 互切时保留，切到手动时止损金额按它们重新算出',
    en: 'Actual balance: type the loss amount; the risk % it is of the current order account’s live equity is shown below (display only, not saved). Manual: type an account balance and a risk %, and the loss amount = balance × risk % (the same math as the chart’s long / short position tool). Either way only the loss amount is what orders use; balance and risk % are kept across switches, and switching to Manual recomputes the loss amount from them',
  },
  'perp-trade-settings-draft-risk-loss-fill-actual': {
    zh: '按实际余额',
    en: 'Actual balance',
  },
  'perp-trade-settings-draft-risk-loss-fill-manual': {
    zh: '手动',
    en: 'Manual',
  },
  'perp-trade-settings-draft-risk-account-balance': {
    zh: '账户余额',
    en: 'Account balance',
  },
  'perp-trade-settings-draft-risk-account-balance-hint-v0': {
    zh: '手动填的账户余额（合约计价币，整数），乘以风险% 得出止损金额。默认 {v0}',
    en: 'The account balance you size on (contract quote currency, whole units); times the risk % it gives the loss amount. Default {v0}',
  },
  'perp-trade-settings-draft-risk-account-balance-invalid-v0': {
    zh: '请填 1–{v0} 之间的整数',
    en: 'Enter a whole number from 1 to {v0}',
  },
  'perp-trade-settings-draft-risk-risk-pct': {
    zh: '风险 %',
    en: 'Risk %',
  },
  'perp-trade-settings-draft-risk-risk-pct-hint-v0': {
    zh: '每笔愿意亏掉账户余额的比例；止损金额 = 余额 × 风险%，不足一分的部分舍去。默认 {v0}',
    en: 'The share of the account balance you’re willing to lose per trade; loss amount = balance × risk %, cut down to the cent. Default {v0}',
  },
  'perp-trade-settings-draft-risk-risk-pct-invalid-v0-v1': {
    zh: '请填大于 0、不超过 {v0}、最多 {v1} 位小数的数',
    en: 'Enter a number above 0, at most {v0}, up to {v1} decimal',
  },
  'perp-trade-settings-draft-risk-loss-too-small': {
    zh: '余额 × 风险% 不足 0.01，请调大其中一个',
    en: 'Balance × risk % is under 0.01; raise one of them',
  },
  'perp-trade-settings-draft-risk-amount-computed-note': {
    zh: '由账户余额 × 风险% 算出；要直接填请切到「按实际余额」',
    en: 'Computed from account balance × risk %; switch to Actual balance to type it directly',
  },
  'perp-trade-settings-draft-risk-actual-risk': {
    zh: '约占实际权益',
    en: 'Of actual equity',
  },
  'perp-trade-settings-draft-risk-actual-risk-hint': {
    zh: '止损金额 ÷ 当前下单账户的实际权益，随权益变动；只显示、不保存。未绑定账户、加载中或读取失败时显示 —',
    en: 'Loss amount ÷ the current order account’s live equity; moves with equity, display only, not saved. Shows — when no account is bound, while loading, or if it can’t be read',
  },
  'perp-trade-settings-draft-risk-actual-equity-v0': {
    zh: '实际权益 {v0}',
    en: 'Equity {v0}',
  },
  'perp-trade-settings-draft-risk-stop-pct-hint-v0-v1': {
    zh: '止损落在亏掉保证金这一比例处（收益率 −X%），即价格反向移动「比例 ÷ 杠杆」；最高 {v1}，不越过逐仓强平价。默认 {v0}',
    en: 'The stop sits where this share of the margin is lost (ROE −X%) — a price move of percent ÷ leverage. At most {v1}, so it stays inside the isolated liquidation price. Default {v0}',
  },
  'perp-trade-settings-draft-risk-stop-pct-invalid-v0-v1': {
    zh: '请填 {v0}–{v1} 之间的整数',
    en: 'Enter a whole number from {v0} to {v1}',
  },
  'perp-trade-settings-draft-risk-reward-risk': {
    zh: '盈亏比',
    en: 'Reward:risk',
  },
  'perp-trade-settings-draft-risk-reward-risk-hint-v0': {
    zh: '图上挂单带出止盈时用：止盈距离 = 止损距离 × 盈亏比；「亏损额」数量单位的单也按它带止盈。默认 {v0}',
    en: 'Used when a chart order brings a take profit along: take-profit distance = stop distance × this ratio; orders in the Loss size unit carry their take profit at it too. Default {v0}',
  },
  'perp-trade-settings-draft-risk-reward-risk-invalid-v0-v1-v2': {
    zh: '请填 {v0}–{v1} 之间、最多 {v2} 位小数的数',
    en: 'Enter {v0}–{v1}, up to {v2} decimal',
  },
  // Slippage (#1166): what a stop limit concedes past its trigger
  'perp-trade-settings-slippage': { zh: '滑点', en: 'Slippage' },
  'perp-trade-settings-slippage-hint-v0': {
    zh: '图上「突破开多 / 跌破开空（限价）」触发后，限价比触发价多让多少；按最小价格变动取整，至少让 1 跳。默认 {v0}',
    en: 'How far past the trigger the chart’s Buy / Sell Stop Limit sets its limit; rounded to the tick, at least one tick. Default {v0}',
  },
  'perp-trade-settings-slippage-invalid': {
    zh: '请填 0.01–5 之间、最多两位小数的数',
    en: 'Enter 0.01–5, up to two decimals',
  },
  // Fill sound (lib/fill-sound.ts): rings on a confirmed fill, not on accept
  'perp-trade-settings-fill-sound': { zh: '成交提示音', en: 'Fill sound' },
  'perp-trade-settings-fill-sound-hint': {
    zh: '下单、平仓、反手确认已成交时响一声；挂单只是受理，不响',
    en: 'Chimes when an order, close or reverse comes back filled. A resting order that was only accepted stays silent',
  },
  // Price alert sound (lib/sounds.ts, #2021): a different chime from fills
  'perp-trade-settings-alert-sound': { zh: '价格提醒音', en: 'Alert sound' },
  'perp-trade-settings-alert-sound-hint': {
    zh: '图表上的价格提醒触发时响一声，和成交音不同；切到别的标签页也会响',
    en: 'Plays when a chart price alert triggers, distinct from the fill sound. Also plays when this tab is in the background',
  },
  // Take-profit / stop-loss sound (lib/tpsl-sound.ts, #2061)
  'perp-trade-settings-tpsl-sound': {
    zh: '止盈止损提示音',
    en: 'TP / SL sound',
  },
  'perp-trade-settings-tpsl-sound-hint': {
    zh: '止盈、止损触发时各响一种声音；止损在保本或盈利时平仓（止损上移过），换成另一种声音。页面开着时才响，后台标签页超过 5 分钟后不响',
    en: 'A take profit and a stop loss each have their own sound; a stop that closed at break-even or better (moved up) plays a third. Only while a page is open; a tab in the background for over 5 minutes stays silent',
  },
  // Play in silent mode (lib/sounds.ts): iPhone / iPad only, off by default
  'perp-trade-settings-silent-mode-sound': {
    zh: '静音模式下也响',
    en: 'Play in silent mode',
  },
  'perp-trade-settings-silent-mode-sound-hint': {
    zh: '默认跟随设备：iPhone / iPad 开着静音时，成交、价格提醒、止盈止损提示音都不响。打开后静音时照样响，但会像播放视频一样打断其他 App 正在放的音乐',
    en: 'Off: follows the device, so an iPhone / iPad in silent mode plays none of the fill, alert or TP / SL sounds. On: they play anyway, and like a video they interrupt music playing in other apps',
  },
  'perp-chart-open-orders': { zh: '委托订单', en: 'Open orders' },
  'perp-chart-open-orders-hint': {
    zh: '挂单价位线；关掉后图上不能拖线改价',
    en: 'Resting order lines. Turning this off also disables drag-to-amend',
  },
  'perp-chart-positions': { zh: '持仓', en: 'Positions' },
  'perp-chart-positions-hint': {
    zh: '开仓均价与强平价',
    en: 'Entry price and liquidation price',
  },
  'perp-chart-break-even-price': { zh: '盈亏平衡价', en: 'Break-even price' },
  'perp-chart-break-even-price-hint': {
    zh: '交易所给出的保本价（已含手续费），价格回到这里平仓不赚不亏',
    en: 'From the exchange, fees included: closing here nets zero',
  },
  'perp-chart-fills': { zh: '成交点', en: 'Fills' },
  'perp-chart-fills-hint': {
    zh: '你的买卖成交，标在成交那根 K 线上',
    en: 'Your buys and sells, marked on the candle they filled in',
  },
  'perp-chart-tpsl': { zh: '止盈止损', en: 'TP/SL' },
  'perp-chart-tpsl-hint': {
    zh: '仓位上挂着的止盈止损：交易所挂单与平台监控的分批、移动止损，多档的按触发先后标第几档',
    en: 'TP/SL protecting your positions, on the exchange or monitored by Hoko; staged legs are numbered in trigger order',
  },
  // Line labels on the chart must be short: English uses TP / SL (the drawer
  // notes spell them out)
  // Estimated PnL on TP/SL lines (#1044): computed at the trigger price,
  // fees not deducted
  'perp-chart-est': { zh: '预估', en: 'Est.' },
  'perp-chart-tpsl-pnl-title': {
    zh: '触发价 {price} 的预估盈亏',
    en: 'Est. P&L if triggered at {price}',
  },
  'perp-chart-tpsl-pnl-gross': { zh: '不含手续费', en: 'Before fees' },
  'perp-chart-tpsl-pnl-fee': {
    zh: '预估平仓手续费（{rate}）',
    en: 'Est. closing fee ({rate})',
  },
  'perp-chart-tpsl-pnl-net': { zh: '扣除手续费后', en: 'After fees' },
  'perp-chart-tpsl-pnl-default-fee': {
    zh: '按默认费率估，你的实际费率可能更低。',
    en: 'Estimated at the default fee rate; yours may be lower.',
  },
  'perp-chart-tpsl-pnl-slippage': {
    zh: '按触发价计算，实际成交价可能有滑点。',
    en: 'Calculated at the trigger price; the actual fill may slip.',
  },
  // A draft line's SL, all in (#1826): hovering its price tag. The closing
  // fee and the default-rate note reuse #1044's entries above
  'perp-chart-draft-sl-cost-title': {
    zh: '止损 {price} 的预估亏损',
    en: 'Est. loss if stopped at {price}',
  },
  'perp-chart-draft-sl-cost-loss': {
    zh: '止损亏损（不含手续费）',
    en: 'Stop loss (before fees)',
  },
  'perp-chart-draft-sl-cost-open-fee': {
    zh: '预估开仓手续费（{rate}）',
    en: 'Est. opening fee ({rate})',
  },
  'perp-chart-draft-sl-cost-slippage': {
    zh: '滑点最多',
    en: 'Slippage, at most',
  },
  'perp-chart-draft-sl-cost-total': { zh: '合计约', en: 'Total, approx.' },
  // The mirror on a draft TP tier's price tag (2026-12-07); the fee,
  // slippage and total rows reuse the SL's entries above
  'perp-chart-draft-tp-profit-title': {
    zh: '止盈 {price} 的预估盈利',
    en: 'Est. profit if taken at {price}',
  },
  'perp-chart-draft-tp-profit-title-share': {
    zh: '止盈 {price}（平 {share}%）的预估盈利',
    en: 'Est. profit if taken at {price} (closes {share}%)',
  },
  'perp-chart-draft-tp-profit-gain': {
    zh: '止盈盈利（不含手续费）',
    en: 'Take profit (before fees)',
  },
  // The × on TP/SL lines (#1045)
  'perp-chart-tpsl-cancel-tp': {
    zh: '撤销这条止盈？',
    en: 'Cancel this take-profit?',
  },
  'perp-chart-tpsl-cancel-sl': {
    zh: '撤销这条止损？',
    en: 'Cancel this stop-loss?',
  },
  'perp-chart-tpsl-cancel': { zh: '撤销', en: 'Cancel it' },
  'perp-chart-tpsl-loading': {
    zh: '正在读取这个仓位的保护明细…',
    en: 'Loading this position’s protection…',
  },
  'perp-chart-tpsl-no-stop-loss': {
    zh: '撤销后此仓位无止损。',
    en: 'This position will have no stop-loss after this.',
  },
  'perp-chart-tpsl-left-unprotected-tp': {
    zh: '现有 {pct} 未设止盈',
    en: '{pct} of the position has no take-profit',
  },
  'perp-chart-tpsl-left-unprotected-sl': {
    zh: '现有 {pct} 未设止损',
    en: '{pct} of the position has no stop-loss',
  },
  'perp-chart-tpsl-left-no-tp': {
    zh: '此仓位已无止盈',
    en: 'this position now has no take-profit',
  },
  'perp-chart-tpsl-left-no-sl': {
    zh: '此仓位已无止损',
    en: 'this position now has no stop-loss',
  },
  'perp-chart-tpsl-note-sep': { zh: '，', en: '; ' },
  'perp-chart-tpsl-breakeven-off': {
    zh: '「保本」需要首档止盈后还有剩余仓位，会一并关闭。',
    en: 'Break-even needs part of the position left after the first take-profit, so it will be turned off too.',
  },
  'perp-chart-tpsl-gone': {
    zh: '这条止盈止损已经不在了',
    en: 'This TP/SL is no longer there',
  },
  'perp-chart-tpsl-stale': {
    zh: '这个仓位的保护刚在别处改过，已刷新，请再点一次',
    en: 'This position’s protection just changed elsewhere. Refreshed, please try again',
  },
  // Dragging TP/SL out of the entry line (#1046): direction judged against
  // the current price (the new leg's trigger source, mark price)
  'perp-chart-drag-long-tp-above': {
    zh: '做多的止盈需高于当前价',
    en: 'A long TP must be above the current price',
  },
  'perp-chart-drag-long-sl-below': {
    zh: '做多的止损需低于当前价',
    en: 'A long SL must be below the current price',
  },
  'perp-chart-drag-short-tp-below': {
    zh: '做空的止盈需低于当前价',
    en: 'A short TP must be below the current price',
  },
  'perp-chart-drag-short-sl-above': {
    zh: '做空的止损需高于当前价',
    en: 'A short SL must be above the current price',
  },
  'perp-chart-drag-tp-title': {
    zh: '拖动以添加止盈',
    en: 'Drag to add a take-profit',
  },
  'perp-chart-drag-tp-title-loss': {
    zh: '拖动以添加止盈；浅色那段在开仓价的亏损一侧，触发后按亏损平仓',
    en: 'Drag to add a take-profit; the lighter band is on the losing side of the entry and closes at a loss',
  },
  'perp-chart-tp-closes-at-loss': {
    zh: '触发后按亏损平仓',
    en: 'closes at a loss',
  },
  'perp-chart-drag-sl-title': {
    zh: '拖动以添加止损',
    en: 'Drag to add a stop-loss',
  },
  // `+TP` on a TP line: drag out to split the tier (#1431)
  'perp-chart-split-title': {
    zh: '拖出以拆分出一档止盈（{v0}）',
    en: 'Drag out to split off a take-profit tier ({v0})',
  },
  // Chart settings: share the `+TP` drag forks off (#1432)
  'perp-chart-split-ratio': {
    zh: '拆分止盈比例',
    en: 'TP split share',
  },
  'perp-chart-split-ratio-hint': {
    zh: '从止盈线上拖出 +TP 时，新的一档分走原档多少数量；余下的留在原档。按最小下单单位向下取整',
    en: 'How much of a take-profit tier the +TP drag moves into the new tier; the rest stays. Rounded down to the lot size',
  },
  // A TP line released on another tier: always asked (PR #1444 review)
  'perp-chart-merge-ask-title': {
    zh: '合并这两档止盈？',
    en: 'Merge these take-profit tiers?',
  },
  'perp-chart-merge-ask-hint': {
    zh: '合并会撤掉拖动的这一档，把它的数量并入目标档（价格取目标档）。',
    en: 'Merging cancels the tier you dragged and adds its size to the target (at the target’s price).',
  },
  'perp-chart-merge-ask-merge': { zh: '合并', en: 'Merge' },
  'perp-chart-merge-ask-reprice': {
    zh: '只改价到 {v0}',
    en: 'Only re-price to {v0}',
  },
  'perp-chart-merge-ask-discard': { zh: '取消', en: 'Discard' },
  'perp-chart-split-merge-into': {
    zh: '并入 {v0}',
    en: 'Merge into {v0}',
  },
  'perp-chart-split-below-min': {
    zh: '拆分后有一档低于最小下单量',
    en: 'A tier would fall below the minimum order size',
  },
  'perp-chart-split-unavailable': {
    zh: '这一档不能在图上拆分，请在止盈止损编辑器里改',
    en: "This tier can't be split on the chart; use the TP/SL editor",
  },
  'perp-chart-placing': { zh: '挂单中…', en: 'Placing…' },
  'perp-chart-entry-buttons': {
    zh: '线旁按钮常显',
    en: 'Always show line buttons',
  },
  'perp-chart-entry-buttons-hint': {
    zh: '开仓线的 TP / SL / ⇅、委托线的 TP / SL、止盈线的 +TP 不用悬停也显示；平板上打开后，手指也能按住拖出',
    en: 'Show TP / SL / ⇅ on the entry line, TP / SL on order lines and +TP on take-profit lines without hovering. On a tablet, turn this on to drag them out with a finger',
  },
  // Plan order lines on the chart (#1048): drawn at the trigger price
  'perp-chart-plan': { zh: '计划', en: 'Plan' },
  'perp-chart-plan-cancel-title': {
    zh: '撤销这张计划委托？',
    en: 'Cancel this trigger order?',
  },
  // Small-screen full-page chart (#1050): position line visibility toggle
  // and the price label tap menu
  'perp-chart-sheet-lines': {
    zh: '小屏显示仓位线与保护线',
    en: 'Position and protection lines on mobile',
  },
  'perp-chart-sheet-lines-hint': {
    zh: '关掉后手机上只留挂单线：开仓、强平、保本、止盈止损都不画',
    en: 'Off: only order lines on mobile, no entry, liquidation, break-even or TP / SL lines',
  },
  'perp-chart-menu-close-all': { zh: '市价全平', en: 'Market close all' },
  'perp-chart-menu-reverse': { zh: '反手', en: 'Reverse' },
  'perp-chart-menu-add-tp': { zh: '设止盈', en: 'Add TP' },
  'perp-chart-menu-add-sl': { zh: '设止损', en: 'Add SL' },
  // "保本止损" (Break-even stop, #2527): the menu item, why it's greyed, and
  // its confirm dialog
  'perp-chart-menu-stop-break-even': { zh: '保本止损', en: 'Break-even stop' },
  'perp-chart-menu-blocked': { zh: '{v0}：{v1}', en: '{v0}: {v1}' },
  'perp-chart-break-even-stop-button': { zh: '保本止损', en: 'BE stop' },
  'perp-chart-break-even-stop-button-title': {
    zh: '保本止损：把止损设到 {v0}，仓位保留',
    en: 'Break-even stop: set the stop to {v0}, keep the position',
  },
  'perp-chart-break-even-stop-not-past': {
    zh: '现价还没越过保本价，设了会立即触发',
    en: 'Price hasn’t passed break-even yet, so the stop would fire at once',
  },
  'perp-chart-break-even-stop-no-price': {
    zh: '暂时读不到最新的仓位或价格',
    en: 'The latest position or price can’t be read right now',
  },
  'perp-chart-break-even-stop-already': {
    zh: '止损已在保本价或更有利',
    en: 'The stop is already at break-even or better',
  },
  'perp-chart-break-even-stop-unread': {
    zh: '暂时读不到这条止损的明细，请稍后再试',
    en: 'This stop’s details can’t be read right now. Try again shortly',
  },
  'perp-chart-break-even-stop-liquidation': {
    zh: '价格会先到强平价，止损来不及触发',
    en: 'Price would reach liquidation first, so the stop would never fire',
  },
  'perp-chart-break-even-stop-staged': {
    zh: '已有分批止损，请从止损线逐条修改',
    en: 'This position has staged stops; edit them from their lines',
  },
  'perp-chart-break-even-stop-trailing': {
    zh: '已有移动止损，请从止损线修改',
    en: 'This position has a trailing stop; edit it from its line',
  },
  'perp-chart-break-even-stop-paused': {
    zh: '已有的止损已暂停，请先处理那一条',
    en: 'The existing stop is paused; deal with that one first',
  },
  'perp-chart-break-even-stop-backstop': {
    zh: '保本兜底已启动，剩余仓位已有保本保护',
    en: 'The breakeven backstop is active and already protects the rest of the position',
  },
  'perp-chart-break-even-stop-busy': {
    zh: '这个仓位的止盈止损正在处理中',
    en: 'A TP / SL change on this position is still in progress',
  },
  'perp-chart-break-even-stop-not-taken': {
    zh: '没有提交：另一处止盈止损修改还在处理中，请稍后再试',
    en: 'Nothing was sent: another TP / SL change is still in progress. Try again shortly',
  },
  'perp-chart-break-even-stop-partial': {
    zh: '这条止损没盖满仓位：已填好保本价，请确认数量',
    en: 'This stop doesn’t cover the whole position: the break-even price is filled in, check the size',
  },
  'perp-chart-break-even-stop-title': {
    zh: '把止损设到保本价？',
    en: 'Set the stop to break-even?',
  },
  'perp-chart-break-even-stop-intro': {
    zh: '按交易所给的保本价（含开平手续费）设止损，现在不平仓。',
    en: 'Sets the stop at the exchange’s break-even price, opening and closing fees included. Nothing is closed now.',
  },
  'perp-chart-break-even-stop-new': { zh: '新增 {v0}', en: 'New at {v0}' },
  'perp-chart-break-even-stop-distance': {
    zh: '{v0}（距止损 {v1}%）',
    en: '{v0} ({v1}% from stop)',
  },
  'perp-chart-break-even-stop-fill': { zh: '触发后', en: 'On trigger' },
  'perp-chart-break-even-stop-fill-market': {
    zh: '市价平仓',
    en: 'Market close',
  },
  'perp-chart-break-even-stop-fill-limit': {
    zh: '限价 {v0} 平仓',
    en: 'Limit close at {v0}',
  },
  'perp-chart-break-even-stop-hint-market': {
    zh: '{v0}到 {v1} 时按市价平仓，成交价可能差于保本价，不保证完全不亏。',
    en: 'Closes at market once price reaches {v1} ({v0}). The fill can be worse than break-even, so a small loss is still possible.',
  },
  'perp-chart-break-even-stop-hint-limit': {
    zh: '{v0}到 {v1} 时挂限价 {v2} 平仓，行情走得快时可能不成交。',
    en: 'Places a limit close at {v2} once price reaches {v1} ({v0}). It may not fill in a fast market.',
  },
  'perp-chart-break-even-stop-once': {
    zh: '只设这一次：之后加仓或收付资金费会改变保本价，止损不会跟着动。',
    en: 'Set once: adding to the position or funding changes the break-even price later, and the stop doesn’t follow.',
  },
  'perp-chart-break-even-stop-confirm': { zh: '确认设置', en: 'Set stop' },
  'perp-chart-menu-split-tp': { zh: '拆分止盈', en: 'Split TP' },
  'perp-chart-menu-edit-tpsl': { zh: '修改', en: 'Edit' },
  'perp-chart-menu-cancel-tpsl': { zh: '撤销', en: 'Cancel' },
  'perp-chart-menu-amend-plan': { zh: '修改', en: 'Amend' },
  'perp-chart-menu-cancel-plan': { zh: '撤单', en: 'Cancel order' },
  // Dragging existing TP/SL lines (#1049): lines that can't be dragged
  // explain why on hover
  'perp-chart-tpsl-drag-locked-trailing': {
    zh: '移动止盈止损的触发线随行情走，不能拖；在止盈止损弹窗里改回调',
    en: 'A trailing line follows the market and can’t be dragged; edit the callback in the TP / SL dialog',
  },
  'perp-chart-tpsl-drag-locked-paused': {
    zh: '这条腿已暂停，不能拖',
    en: 'This leg is paused and can’t be dragged',
  },
  'perp-chart-axis-plus': {
    zh: '在此价快捷挂单',
    en: 'Quick order at this price',
  },
  'perp-chart-more': { zh: '更多', en: 'More' },
  // —— Indicators dialog (lib/vela/indicator-dialog.tsx) ——
  'perp-ind-search': { zh: '搜索', en: 'Search' },
  'perp-ind-personal': { zh: '个人', en: 'Personal' },
  'perp-ind-added': { zh: '已添加', en: 'Added' },
  'perp-ind-favorites': { zh: '收藏', en: 'Favorites' },
  'perp-ind-on-chart': { zh: '主图', en: 'On chart' },
  'perp-ind-pane': { zh: '副图', en: 'Pane' },
  'perp-ind-fav-add': { zh: '收藏', en: 'Add to favorites' },
  'perp-ind-fav-remove': { zh: '取消收藏', en: 'Remove from favorites' },
  'perp-ind-none-favorites': {
    zh: '还没有收藏的指标，点指标名后的 ☆ 收藏',
    en: 'No favorites yet. Tap the ☆ after an indicator’s name',
  },
  'perp-ind-builtin': { zh: '内置', en: 'Built-in' },
  'perp-ind-all': { zh: '全部', en: 'All' },
  'perp-ind-cat-moving-averages': { zh: '均线', en: 'Moving averages' },
  'perp-ind-cat-trend': { zh: '趋势', en: 'Trend' },
  'perp-ind-cat-oscillators': {
    zh: '震荡与动量',
    en: 'Oscillators & momentum',
  },
  'perp-ind-cat-volatility': { zh: '波动率', en: 'Volatility' },
  'perp-ind-cat-volume': { zh: '成交量', en: 'Volume' },
  'perp-ind-cat-other': { zh: '其他', en: 'Other' },
  'perp-ind-hoko-heading': { zh: 'Hoko', en: 'Hoko' },
  'perp-ind-hoko': { zh: 'Hoko 指标', en: 'Hoko indicators' },
  'perp-ind-by-hoko': { zh: 'by Hoko', en: 'by Hoko' },
  'perp-ind-name-col': { zh: '指标名称', en: 'Indicator name' },
  'perp-ind-remove': { zh: '从图表移除', en: 'Remove from chart' },
  'perp-ind-none-added': {
    zh: '图上还没有指标',
    en: 'No indicators on the chart yet',
  },
  'perp-ind-no-match': { zh: '没有匹配的指标', en: 'No indicators match' },
  'perp-chart-actions': { zh: '图表操作', en: 'Chart actions' },
  'perp-chart-expand-vertical': {
    zh: '竖屏放大图表',
    en: 'Make chart taller',
  },
  'perp-chart-collapse-vertical': {
    zh: '竖屏还原图表',
    en: 'Restore chart height',
  },
  'perp-chart-tp': { zh: '止盈', en: 'TP' },
  'perp-chart-sl': { zh: '止损', en: 'SL' },
  'perp-chart-risk-reward': { zh: '盈亏比 {v}', en: 'R:R {v}' },
  // Hover cards on the entry line / resting-order lines and the same rows in
  // the touch tap menus (components/perp-chart-line-info.tsx)
  'perp-chart-info-held-lt-1m': { zh: '不到 1 分钟', en: '<1m' },
  'perp-chart-info-held-dh': { zh: '{d} 天 {h} 小时', en: '{d}d {h}h' },
  'perp-chart-info-held-hm': { zh: '{h} 小时 {m} 分', en: '{h}h {m}m' },
  'perp-chart-info-held-m': { zh: '{m} 分钟', en: '{m}m' },
  'perp-chart-info-liq-distance': {
    zh: '距标记价 {v}',
    en: '{v} from mark',
  },
  'perp-chart-info-liq-cross': {
    zh: '全仓·随账户权益变动',
    en: 'Cross · moves with account equity',
  },
  'perp-chart-info-mode': { zh: '保证金模式', en: 'Margin mode' },
  'perp-chart-info-margin': { zh: '保证金占用', en: 'Margin used' },
  'perp-chart-info-size': { zh: '数量', en: 'Size' },
  'perp-chart-info-contracts': { zh: '{v} 张', en: '{v} contracts' },
  'perp-chart-info-notional': { zh: '名义价值', en: 'Notional' },
  'perp-chart-info-entry-mark': {
    zh: '开仓均价 / 标记价',
    en: 'Entry / mark',
  },
  'perp-chart-info-break-even': {
    zh: '交易所保本价',
    en: 'Exchange break-even',
  },
  'perp-chart-info-protection': { zh: '保护', en: 'Protection' },
  'perp-chart-info-protection-v': {
    zh: '止盈 {tp} 档 · 止损 {sl} 档',
    en: 'TP ×{tp} · SL ×{sl}',
  },
  'perp-chart-info-breakeven-on': { zh: '保本已开', en: 'Breakeven on' },
  // #2232: the breakeven ladder on the position card
  'perp-chart-info-breakeven-ladder': {
    zh: '保本·按档位移动',
    en: 'Breakeven, stepping up per take-profit',
  },
  'perp-chart-info-breakeven-ladder-rung': {
    zh: '保本·按档位移动（已到第 {rung} 档）',
    en: 'Breakeven, stepping up per take-profit (at TP {rung})',
  },
  // #2244: the ladder's next move, on the entry card and the stop's hover
  'perp-chart-info-ladder-next': { zh: '下一档', en: 'Next step' },
  'perp-chart-info-ladder-next-v': {
    zh: '第 {rung} 档止盈 {tp} 成交后，止损移到 {line}',
    en: 'After TP {rung} at {tp} fills, the stop moves to {line}',
  },
  'perp-chart-info-ladder-next-est-v': {
    zh: '第 {rung} 档止盈 {tp} 成交后，止损移到保本价约 {line}',
    en: 'After TP {rung} at {tp} fills, the stop moves to breakeven, about {line}',
  },
  'perp-chart-ladder-next-est-hint': {
    zh: '保本价按账户吃单费率估算开平两边的手续费，实际以开仓成交的费率为准',
    en: 'breakeven estimated at the account taker rate on both sides; the actual opening fee decides',
  },
  'perp-chart-ladder-next-line': {
    zh: '第 {rung} 档后止损',
    en: 'SL after TP {rung}',
  },
  'perp-chart-ladder-next-line-est': {
    zh: '第 {rung} 档后止损约',
    en: 'SL after TP {rung} ≈',
  },
  'perp-chart-ladder-next-compact': { zh: '预告', en: 'Next' },
  'perp-chart-info-no-sl': {
    zh: '未设止损：价格不利时只有强平兜底',
    en: 'No stop loss: only liquidation stops a loss',
  },
  // Same row once the breakeven backstop is armed (#1488): there's no stop
  // of the user's, but not "only liquidation" either
  'perp-chart-info-no-sl-backstop': {
    zh: '未设止损：保本兜底已启动，剩余仓位由它保护',
    en: 'No stop loss of your own: the breakeven backstop is active and protects the rest of the position',
  },
  'perp-chart-info-held': { zh: '持仓时长', en: 'Held for' },
  'perp-chart-info-open-long': { zh: '限价开多', en: 'Limit · open long' },
  'perp-chart-info-open-short': { zh: '限价开空', en: 'Limit · open short' },
  'perp-chart-info-close-long': { zh: '限价平多', en: 'Limit · close long' },
  'perp-chart-info-close-short': { zh: '限价平空', en: 'Limit · close short' },
  'perp-chart-info-reduce-only': { zh: '只减仓', en: 'Reduce-only' },
  'perp-chart-info-gtc': { zh: '一直有效（GTC）', en: 'GTC' },
  'perp-chart-info-auto-cancel': { zh: '自动撤单', en: 'Auto-cancel' },
  'perp-chart-info-filled': { zh: '已成交', en: 'Filled' },
  'perp-chart-info-distance': { zh: '离现价', en: 'From price' },
  'perp-chart-info-frozen': { zh: '冻结保证金', en: 'Margin held' },
  'perp-chart-info-approx': { zh: '约 {v}', en: '≈ {v}' },
  'perp-chart-info-leverage': { zh: '杠杆', en: 'Leverage' },
  'perp-chart-info-tpsl': { zh: '附带止盈止损', en: 'Attached TP/SL' },
  'perp-chart-info-tpsl-none': { zh: '未设', en: 'None' },
  'perp-chart-info-after-fill': { zh: '成交后', en: 'After fill' },
  'perp-chart-info-close-est': {
    zh: '预估盈亏 {v}（按开仓均价，不含手续费）',
    en: 'Est. PnL {v} (vs entry, before fees)',
  },
  'perp-chart-info-open-after': {
    zh: '均价 {avg} · 持仓 {qty}',
    en: 'Avg {avg} · size {qty}',
  },
  'perp-chart-info-plan': { zh: '计划委托', en: 'Plan order' },
  'perp-chart-info-plan-open-long': { zh: '计划开多', en: 'Plan · open long' },
  'perp-chart-info-plan-open-short': {
    zh: '计划开空',
    en: 'Plan · open short',
  },
  'perp-chart-info-plan-close-long': {
    zh: '计划平多',
    en: 'Plan · close long',
  },
  'perp-chart-info-plan-close-short': {
    zh: '计划平空',
    en: 'Plan · close short',
  },
  'perp-chart-info-trigger': { zh: '触发价', en: 'Trigger' },
  'perp-chart-info-on-trigger': { zh: '触发后', en: 'On trigger' },
  'perp-chart-info-margin-once-filled': {
    zh: '成交后占用保证金',
    en: 'Margin once filled',
  },
  'perp-chart-info-tpsl-missing': {
    zh: '{v} 没挂上',
    en: '{v} not placed',
  },
  'perp-chart-info-tpsl-unreadable': {
    zh: '读不到（以交易所 App 为准）',
    en: "Can't read (see the exchange app)",
  },
  'perp-chart-info-orders-n': {
    zh: '同价 {n} 张，合计如下',
    en: '{n} orders at this price, totals below',
  },
  'perp-chart-trailing-tp': { zh: '移动止盈', en: 'Trailing TP' },
  'perp-chart-trailing-sl': { zh: '移动止损', en: 'Trailing SL' },
  'perp-chart-step-v0': { zh: '第{v0}档', en: 'step {v0}' },
  'perp-chart-trailing-activation': { zh: '激活价', en: 'activation' },
  // Compact price tags on the small-screen full-page chart (#1661): a phone
  // width can't fit the desktop wording, so names shrink to what tells the
  // lines apart; the full wording stays in the tap menu. TP / SL stay Latin
  // in zh too — the chart's own TP / SL buttons already read that way
  'perp-chart-tp-compact': { zh: 'TP', en: 'TP' },
  'perp-chart-sl-compact': { zh: 'SL', en: 'SL' },
  'perp-chart-trailing-tp-compact': { zh: '移动TP', en: 'Trail TP' },
  'perp-chart-trailing-sl-compact': { zh: '移动SL', en: 'Trail SL' },
  'perp-chart-activation-compact': { zh: '激活', en: 'act.' },
  'perp-chart-liq-compact': { zh: '强平', en: 'Liq.' },
  'perp-chart-break-even-compact': { zh: '保本', en: 'BE' },
  'perp-chart-backstop-compact': { zh: '兜底', en: 'Backstop' },
  'perp-chart-paused-compact': { zh: '暂停', en: 'Paused' },
  'perp-chart-plan-side-compact': { zh: '计划{v0}', en: 'Plan {v0}' },
  'perp-chart-high-low': { zh: '最高 / 最低价', en: 'High / low' },
  'perp-chart-high-low-hint': {
    zh: '当前可视区间里的最高价与最低价',
    en: 'Highest and lowest price in the visible range',
  },
  'perp-chart-bid-ask-labels': { zh: '买卖价价签', en: 'Bid and ask labels' },
  'perp-chart-bid-ask-labels-hint': {
    zh: '在价格轴上标出盘口的买一价（蓝）与卖一价（红），与右侧盘口同一份数据（仅基础图表）',
    en: 'Best bid (blue) and best ask (red) on the price scale, from the same order book as the panel beside it (basic chart only)',
  },
  'perp-chart-bid-ask-lines': { zh: '买卖价线', en: 'Bid and ask lines' },
  'perp-chart-bid-ask-lines-hint': {
    zh: '在买一价与卖一价各画一条横跨图表的点线（仅基础图表）',
    en: 'A dotted line across the chart at the best bid and at the best ask (basic chart only)',
  },
  'perp-chart-indicators': { zh: '指标', en: 'Indicators' },
  'perp-chart-indicators-hint': {
    zh: '你添加的全部指标，一键显示或隐藏（拆分布局时每一格都算）',
    en: 'Show or hide every indicator you added, on every chart of a split layout',
  },
  'perp-chart-drawings': { zh: '画线', en: 'Drawings' },
  'perp-chart-drawings-hint': {
    zh: '你画的全部线与标注，一键显示或隐藏（拆分布局时每一格都算）',
    en: 'Show or hide every drawing you made, on every chart of a split layout',
  },
  'perp-chart-symbol-watermark': {
    zh: '合约 · 周期水印',
    en: 'Symbol watermark',
  },
  // Line width / style rows in Vela's moving-average settings dialog
  // (lib/vela/ma-line-style.ts). Title case like the dialog's own rows ("MA 1
  // Length", "Line Width"); Vela's only "line style" message is the drawing
  // dialog's sentence-case one
  'perp-chart-line-style': { zh: '线条样式', en: 'Line Style' },
  'perp-chart-ma-line-width': { zh: '{line} 线宽', en: '{line} Line Width' },
  'perp-chart-ma-line-style': { zh: '{line} 线型', en: '{line} Line Style' },
  // Tooltip of Vela's `%` price-scale button (locale.ts velaMessages); the
  // zh-Hans pack calls its neighbour 对数坐标
  'perp-chart-percent-scale': { zh: '百分比坐标', en: 'Percentage scale' },
  'perp-chart-symbol-watermark-hint': {
    zh: '图表正中淡淡显示当前合约与周期',
    en: 'Faint symbol and timeframe in the middle of the chart',
  },
  // Liquidation line on the chart (#1042): labeled "预估" (Est.) — the
  // exchange computes it in real time from the mark price and maintenance
  // margin rate; not a promise
  'perp-chart-est-liq': { zh: '预估强平价', en: 'Est. liq. price' },
  'perp-v0-v1': { zh: '{v0}单 {v1}', en: '{v0} {v1}' },
  'perp-keyboard-shortcuts': { zh: '键盘快捷键', en: 'Keyboard shortcuts' },
  // Chart shortcuts dialog (#1809, lib/vela/shortcuts-dialog.tsx)
  'perp-keys-intro': {
    zh: '点按键位修改，按下新的组合键即可；改动跟随账户，换设备登录同样生效。',
    en: 'Click a shortcut, then press the new keys. Changes follow your account to other devices.',
  },
  'perp-keys-sync': {
    zh: '只保存你改过的键，其余跟随缺省',
    en: 'Only the keys you change are saved; the rest follow the defaults',
  },
  'perp-keys-reset-all': { zh: '全部恢复缺省', en: 'Reset all' },
  'perp-keys-reset': {
    zh: '恢复缺省（{keys}）',
    en: 'Reset to default ({keys})',
  },
  'perp-keys-edit': {
    zh: '修改「{name}」的快捷键',
    en: 'Change the shortcut for “{name}”',
  },
  'perp-keys-press': { zh: '按下新的组合键…', en: 'Press the new keys…' },
  // The card over the key box while it records (Raycast-style): "Press ⌫ to
  // delete" is split around the keycap
  'perp-keys-card-press': { zh: '按', en: 'Press' },
  'perp-keys-card-to-delete': { zh: '删除快捷键', en: 'to delete' },
  'perp-keys-card-hint': {
    zh: '或直接按下新的组合键替换',
    en: 'or press new keys to replace it',
  },
  'perp-keys-card-close': { zh: '关闭', en: 'Close' },
  'perp-keys-card-eg': { zh: '例如', en: 'e.g.' },
  'perp-keys-card-eg-hint': {
    zh: '按下组合键即可设置',
    en: 'Press keys to set it',
  },
  'perp-keys-add': { zh: '添加快捷键', en: 'Add shortcut' },
  'perp-keys-card-or': { zh: '或', en: 'or' },
  'perp-keys-set-tip': { zh: '点击设置快捷键', en: 'Click to set a shortcut' },
  'perp-keys-edit-tip': {
    zh: '点击修改快捷键',
    en: 'Click to change the shortcut',
  },
  'perp-keys-changed': { zh: '已修改', en: 'Changed' },
  'perp-keys-unset': { zh: '未设置', en: 'None' },
  'perp-keys-locked': { zh: '不可修改', en: 'Fixed' },
  'perp-keys-clear': { zh: '清除快捷键', en: 'Remove shortcut' },
  'perp-keys-cancel': { zh: '取消', en: 'Cancel' },
  'perp-keys-replace': { zh: '替换', en: 'Replace' },
  'perp-keys-taken': {
    zh: '{keys} 已被「{name}」使用，替换后那项不再有这个键',
    en: '{keys} is used by “{name}”. Replacing removes it from there',
  },
  'perp-keys-taken-locked': {
    zh: '{keys} 是「{name}」的键，不可替换，换一个',
    en: '{keys} belongs to “{name}”, which can’t change. Try another',
  },
  'perp-keys-reserved-chart': {
    zh: '{keys} 由图表自己使用（周期输入、光标、缩放或画线编辑），加上 ⌘ / ⌥ 等修饰键试试',
    en: '{keys} is used by the chart itself (timeframe, crosshair, zoom or drawing edits). Try adding a modifier',
  },
  'perp-keys-reserved-system': {
    zh: '{keys} 是 macOS 的系统快捷键，按下时由系统处理，换一个',
    en: '{keys} is a macOS shortcut; the system acts on it first. Try another',
  },
  'perp-keys-swallowed': {
    zh: '只收到了 {keys}，组合键没有传到网页，可能被系统或输入法占用了，换一个',
    en: 'Only {keys} came through; the system or an input method may have taken the rest. Try another',
  },
  'perp-keys-reserved-browser': {
    zh: '{keys} 由浏览器使用，网页拿不到，换一个',
    en: '{keys} belongs to the browser and can’t be used. Try another',
  },
  'perp-keys-fixed': {
    zh: '图表内置（不可修改）',
    en: 'Built into the chart (fixed)',
  },
  'perp-keys-fixed-step': {
    zh: '十字线逐根移动',
    en: 'Move the crosshair one bar',
  },
  'perp-keys-fixed-pan10': { zh: '左右平移 10 根 K 线', en: 'Pan 10 bars' },
  'perp-keys-fixed-latest': {
    zh: '回到最新 K 线',
    en: 'Jump to the latest bar',
  },
  'perp-keys-fixed-zoom': { zh: '放大 / 缩小', en: 'Zoom in / out' },
  'perp-keys-fixed-timeframe': {
    zh: '输入周期（如 15、4H、D）',
    en: 'Type a timeframe (15, 4H, D…)',
  },
  'perp-keys-fixed-copy': {
    zh: '复制 / 粘贴 / 复制一份选中的画线',
    en: 'Copy / paste / duplicate the selected drawing',
  },
  'perp-keys-fixed-delete': {
    zh: '删除选中或悬停的画线',
    en: 'Delete the selected or hovered drawing',
  },
  'perp-keys-fixed-nudge': {
    zh: '微调选中的画线',
    en: 'Nudge the selected drawing',
  },
  'perp-keys-fixed-escape': {
    zh: '取消画线 / 测量，取消选中',
    en: 'Cancel a drawing or measure, clear the selection',
  },
  'perp-keys-fixed-measure': { zh: '测量', en: 'Measure' },
  'perp-keys-fixed-scroll': {
    zh: '左右平移（而不是缩放）',
    en: 'Pan instead of zoom',
  },
  'perp-keys-fixed-middle': {
    zh: '删除鼠标下的画线',
    en: 'Delete the drawing under the pointer',
  },
  'perp-keys-with-click': { zh: '{key} + 点击', en: '{key} + click' },
  'perp-keys-with-wheel': { zh: '{key} + 滚轮', en: '{key} + wheel' },
  'perp-keys-middle-click': { zh: '鼠标中键', en: 'Middle-click' },
  // TradingView's chords Vela doesn't bind (lib/vela/chart-keys.ts)
  'perp-key-invert-scale': { zh: '反转价格坐标', en: 'Invert the price scale' },
  'perp-key-symbol-search': {
    zh: '搜索 / 切换合约',
    en: 'Search / switch contract',
  },
  'perp-key-timeframe': { zh: '切换到 {tf}', en: 'Switch to {tf}' },
  'perp-keys-cat-timeframe': { zh: '周期', en: 'Timeframe' },
  'perp-keys-cat-style': { zh: '图表类型', en: 'Chart type' },
  'perp-keys-cat-templates': { zh: '画线模板', en: 'Drawing templates' },
  'perp-key-template': { zh: '{tool}：{name}', en: '{tool}: {name}' },
  'perp-chart-drawing-template-key-set': {
    zh: '设置快捷键（可选）',
    en: 'Set a shortcut (optional)',
  },
  'perp-chart-drawing-template-key-edit': {
    zh: '设置「{name}」的快捷键',
    en: 'Set the shortcut for “{name}”',
  },
  'perp-chart-drawing-template-key-change': {
    zh: '修改「{name}」的快捷键',
    en: 'Change the shortcut for “{name}”',
  },
  'perp-chart-drawing-template-key-hint': {
    zh: '选中这类画线时按下即套用；否则用此模板开始画',
    en: 'With such a drawing selected it applies; otherwise you draw with it',
  },
  'perp-keys-search': {
    zh: '搜索功能，如 斐波那契、缩小',
    en: 'Search actions, e.g. Fib, zoom',
  },
  'perp-keys-search-key': {
    zh: '按下组合键，查看哪个功能在用',
    en: 'Press keys to see what uses them',
  },
  'perp-keys-by-key': { zh: '按键搜索', en: 'Search by key' },
  'perp-keys-no-key-match': {
    zh: '没有功能使用 {keys}',
    en: 'Nothing uses {keys}',
  },
  'perp-keys-no-match': { zh: '没有匹配的功能', en: 'No matching actions' },
  // Floating favorite drawing tools bar (stars in the drawing toolbar)
  'perp-chart-drawing-favorites': {
    zh: '收藏的画线工具',
    en: 'Favorite drawing tools',
  },
  // The bar's grip also folds it (#2215): a tap collapses it to the grip and
  // one expand button
  'perp-chart-favorites-grip': {
    zh: '拖动以移动，点击收起',
    en: 'Drag to move, click to collapse',
  },
  'perp-chart-favorites-collapse': {
    zh: '收起收藏工具栏',
    en: 'Collapse favorite tools',
  },
  'perp-chart-favorites-expand': {
    zh: '展开收藏工具栏',
    en: 'Expand favorite tools',
  },
  // Showing / hiding that bar (#1765): the ☆ in the drawing toolbar and the
  // switch in the chart settings drawer
  'perp-chart-show-favorites-bar': {
    zh: '显示收藏工具栏',
    en: 'Show favorites toolbar',
  },
  'perp-chart-hide-favorites-bar': {
    zh: '隐藏收藏工具栏',
    en: 'Hide favorites toolbar',
  },
  // The list button at the bottom of the drawing toolbar (expanded chart):
  // floats the page's orders / positions list over the chart
  'perp-chart-open-activity': {
    zh: '显示委托与仓位',
    en: 'Show orders and positions',
  },
  'perp-chart-close-activity': {
    zh: '收起委托与仓位',
    en: 'Close orders and positions',
  },
  'perp-chart-resize-activity': {
    zh: '拖动调整高度',
    en: 'Drag to resize',
  },
  'perp-chart-favorites-bar-empty': {
    zh: '还没有收藏的画线工具：在左侧画线工具的菜单里点 ☆ 收藏',
    en: 'No favorite drawing tools yet: star one in a drawing tool menu on the left',
  },
  'perp-chart-favorites-bar': { zh: '收藏工具栏', en: 'Favorites toolbar' },
  'perp-chart-favorites-bar-hint': {
    zh: '图上浮动显示收藏的画线工具，可拖动；只在本设备生效',
    en: 'Floating bar of your favorite drawing tools, draggable; this device only',
  },
  'perp-chart-indicators-above': {
    zh: '指标显示在 K 线上层',
    en: 'Indicators above candles',
  },
  'perp-chart-indicators-above-hint': {
    zh: '打开后指标的线、标签（如形态名称）盖在 K 线上面，不再被 K 线挡住；关着时画在 K 线下面。只在本设备生效',
    en: 'Indicator lines and labels (pattern names, say) paint over the candles instead of under them. This device only',
  },
  'perp-chart-drawing-template': { zh: '模板', en: 'Template' },
  'perp-chart-drawing-level-color': {
    zh: '统一线条颜色',
    en: 'Uniform line color',
  },
  // —— The drawing's right-click menu (#1965, after TradingView's) ——
  'perp-chart-drawing-menu-order': { zh: '视觉顺序', en: 'Visual order' },
  'perp-chart-drawing-menu-front': {
    zh: '置于顶层',
    en: 'Bring to front',
  },
  'perp-chart-drawing-menu-back': { zh: '置于底层', en: 'Send to back' },
  'perp-chart-drawing-menu-visibility': {
    zh: '时间周期可见性',
    en: 'Visibility on intervals',
  },
  'perp-chart-drawing-menu-all-intervals': {
    zh: '所有周期',
    en: 'All intervals',
  },
  'perp-chart-drawing-menu-band-s': { zh: '秒级', en: 'Seconds' },
  'perp-chart-drawing-menu-band-1': { zh: '1 分钟起', en: '1m and up' },
  'perp-chart-drawing-menu-band-5': { zh: '5 分钟起', en: '5m and up' },
  'perp-chart-drawing-menu-band-15': { zh: '15 分钟起', en: '15m and up' },
  'perp-chart-drawing-menu-band-60': { zh: '1 小时起', en: '1H and up' },
  'perp-chart-drawing-menu-band-240': { zh: '4 小时起', en: '4H and up' },
  'perp-chart-drawing-menu-band-day': { zh: '日线', en: 'Daily' },
  'perp-chart-drawing-menu-band-week': { zh: '周线', en: 'Weekly' },
  'perp-chart-drawing-menu-band-month': { zh: '月线', en: 'Monthly' },
  // The intervals each band really covers (#2260), behind its ⓘ
  'perp-chart-drawing-menu-band-s-range': {
    zh: '秒级周期（1–59 秒）',
    en: 'Second charts (1–59s)',
  },
  'perp-chart-drawing-menu-band-1-range': {
    zh: '1–4 分钟（如 1m、3m）',
    en: '1–4 minutes (e.g. 1m, 3m)',
  },
  'perp-chart-drawing-menu-band-5-range': {
    zh: '5–14 分钟（如 5m、10m）',
    en: '5–14 minutes (e.g. 5m, 10m)',
  },
  'perp-chart-drawing-menu-band-15-range': {
    zh: '15–59 分钟（如 15m、30m、45m）',
    en: '15–59 minutes (e.g. 15m, 30m, 45m)',
  },
  'perp-chart-drawing-menu-band-60-range': {
    zh: '1–3 小时（如 1H、2H、3H）',
    en: '1–3 hours (e.g. 1H, 2H, 3H)',
  },
  'perp-chart-drawing-menu-band-240-range': {
    zh: '4 小时到不满 1 天（如 4H、6H、12H）',
    en: '4 hours to under a day (e.g. 4H, 6H, 12H)',
  },
  'perp-chart-drawing-menu-band-day-range': {
    zh: '1–6 天（如 1D、2D、3D）',
    en: '1–6 days (e.g. 1D, 2D, 3D)',
  },
  'perp-chart-drawing-menu-band-week-range': {
    zh: '1–3 周（如 1W、2W）',
    en: '1–3 weeks (e.g. 1W, 2W)',
  },
  'perp-chart-drawing-menu-band-month-range': {
    zh: '4 周及以上（如 1M）',
    en: '4 weeks and up (e.g. 1M)',
  },
  'perp-chart-drawing-menu-own-and-below': {
    zh: '当前周期及以下',
    en: 'This interval and below',
  },
  'perp-chart-drawing-menu-clone': { zh: '克隆', en: 'Clone' },
  'perp-chart-drawing-menu-copy': { zh: '复制', en: 'Copy' },
  'perp-chart-drawing-menu-lock': { zh: '锁定', en: 'Lock' },
  'perp-chart-drawing-menu-unlock': { zh: '解锁', en: 'Unlock' },
  'perp-chart-drawing-menu-hide': { zh: '隐藏', en: 'Hide' },
  'perp-chart-drawing-menu-remove': { zh: '移除', en: 'Remove' },
  'perp-chart-drawing-menu-settings': { zh: '设置…', en: 'Settings…' },
  'perp-chart-drawing-menu-reset': { zh: '重置设置', en: 'Reset settings' },
  'perp-chart-drawing-template-none': {
    zh: '还没有保存的模板',
    en: 'No saved templates',
  },
  'perp-chart-drawing-template-apply-default': {
    zh: '应用默认模板',
    en: 'Apply default',
  },
  'perp-chart-drawing-template-save-as': {
    zh: '保存为模板…',
    en: 'Save drawing template as…',
  },
  'perp-chart-drawing-template-name': { zh: '模板名称', en: 'Template name' },
  'perp-chart-drawing-template-save': { zh: '保存', en: 'Save' },
  'perp-chart-drawing-template-delete': {
    zh: '删除模板「{name}」',
    en: 'Delete template “{name}”',
  },
  'perp-loading-chart': { zh: 'K 线加载中…', en: 'Loading chart…' },
  // —— Candles: TradingView mode (#599) ——
  'perp-basic-chart': { zh: '基础图表', en: 'Basic chart' },
  'perp-chart-style': { zh: '图表样式', en: 'Chart style' },
  'perp-expand-chart': { zh: '放大图表', en: 'Expand chart' },
  'perp-chart-layout': { zh: '图表布局', en: 'Chart layout' },
  // The split layouts (#1698): tooltip / aria-label of each menu icon
  'perp-chart-layout-single': { zh: '单图', en: 'Single chart' },
  'perp-chart-layout-two-columns': { zh: '左右 2 图', en: '2 side by side' },
  'perp-chart-layout-two-rows': { zh: '上下 2 图', en: '2 stacked' },
  'perp-chart-layout-three-columns': { zh: '三列 3 图', en: '3 columns' },
  'perp-chart-layout-three-rows': { zh: '三行 3 图', en: '3 rows' },
  'perp-chart-layout-large-left-two-right': {
    zh: '左 1 大、右 2（3 图）',
    en: '1 large left, 2 stacked right',
  },
  'perp-chart-layout-two-left-large-right': {
    zh: '左 2、右 1 大（3 图）',
    en: '2 stacked left, 1 large right',
  },
  'perp-chart-layout-two-top-one-bottom': {
    zh: '上 2、下 1（3 图）',
    en: '2 on top, 1 below',
  },
  'perp-chart-layout-one-top-two-bottom': {
    zh: '上 1、下 2（3 图）',
    en: '1 on top, 2 below',
  },
  'perp-chart-layout-grid-2x2': {
    zh: '上下各 2（4 图）',
    en: '2 × 2 (4 charts)',
  },
  'perp-chart-layout-four-rows': { zh: '四行 4 图', en: '4 rows' },
  'perp-chart-layout-four-columns': { zh: '四列 4 图', en: '4 columns' },
  'perp-chart-layout-large-left-three-right': {
    zh: '左 1 大、右 3（4 图）',
    en: '1 large left, 3 stacked right',
  },
  'perp-chart-layout-three-left-large-right': {
    zh: '左 3、右 1 大（4 图）',
    en: '3 stacked left, 1 large right',
  },
  'perp-chart-layout-one-top-three-bottom': {
    zh: '上 1、下 3（4 图）',
    en: '1 on top, 3 below',
  },
  'perp-chart-layout-three-top-one-bottom': {
    zh: '上 3、下 1（4 图）',
    en: '3 on top, 1 below',
  },
  'perp-chart-layout-two-columns-two-right': {
    zh: '左 2 列、右 2 行（4 图）',
    en: '2 columns, 2 stacked right',
  },
  'perp-chart-layout-two-left-two-columns': {
    zh: '左 2 行、右 2 列（4 图）',
    en: '2 stacked left, 2 columns',
  },
  'perp-chart-layout-two-top-two-rows': {
    zh: '上 2、下 2 整行（4 图）',
    en: '2 on top, 2 full rows below',
  },
  'perp-chart-layout-one-top-four-bottom': {
    zh: '上 1、下 4（5 图）',
    en: '1 on top, 4 below',
  },
  'perp-chart-layout-five-columns': { zh: '五列 5 图', en: '5 columns' },
  'perp-chart-layout-five-rows': { zh: '五行 5 图', en: '5 rows' },
  'perp-chart-layout-large-left-four-right': {
    zh: '左 1 大、右 4（5 图）',
    en: '1 large left, 4 stacked right',
  },
  'perp-chart-layout-four-left-large-right': {
    zh: '左 4、右 1 大（5 图）',
    en: '4 stacked left, 1 large right',
  },
  'perp-chart-layout-two-top-three-bottom': {
    zh: '上 2、下 3（5 图）',
    en: '2 on top, 3 below',
  },
  'perp-chart-layout-three-top-two-bottom': {
    zh: '上 3、下 2（5 图）',
    en: '3 on top, 2 below',
  },
  'perp-chart-layout-four-top-one-bottom': {
    zh: '上 4、下 1（5 图）',
    en: '4 on top, 1 below',
  },
  'perp-chart-layout-two-columns-three-right': {
    zh: '左 2 列、右 3 行（5 图）',
    en: '2 columns, 3 stacked right',
  },
  'perp-chart-layout-three-left-two-columns': {
    zh: '左 3 行、右 2 列（5 图）',
    en: '3 stacked left, 2 columns',
  },
  'perp-chart-layout-grid-2x3': {
    zh: '上下各 3（6 图）',
    en: '2 × 3 (6 charts)',
  },
  'perp-chart-layout-six-columns': { zh: '六列 6 图', en: '6 columns' },
  'perp-chart-layout-six-rows': { zh: '六行 6 图', en: '6 rows' },
  'perp-chart-layout-grid-3x2': {
    zh: '左右各 3（6 图）',
    en: '3 × 2 (6 charts)',
  },
  'perp-chart-layout-two-top-four-bottom': {
    zh: '上 2、下 4（6 图）',
    en: '2 on top, 4 below',
  },
  'perp-chart-layout-four-top-two-bottom': {
    zh: '上 4、下 2（6 图）',
    en: '4 on top, 2 below',
  },
  // The trading cell opens in the layout's largest slot (chart-grids.ts
  // slotAreas), so "chart 1" told users to look top-left where it isn't
  // (#1702); a grip drag can move it, hence "by default"
  // "Sync in layout" in the layout popover (#1717), TradingView's wording
  'perp-chart-layout-sync': { zh: '布局内同步', en: 'Sync in layout' },
  'perp-chart-layout-sync-crosshair': { zh: '十字线', en: 'Crosshair' },
  'perp-chart-layout-sync-crosshair-hint': {
    zh: '十字线在布局内所有图表同步显示',
    en: 'Crosshair is synced across all charts within the layout',
  },
  'perp-chart-layout-sync-date-range': { zh: '日期范围', en: 'Date range' },
  'perp-chart-layout-sync-date-range-hint': {
    zh: '拖动或缩放时，布局内所有图表显示同一段时间',
    en: 'Date range changes on all charts within the layout',
  },
  'perp-chart-layout-hint': {
    zh: '拆分图表：同一合约多周期同屏，默认在最大的格子里交易',
    en: 'Split the chart: one contract, several intervals; trading is on the largest chart by default',
  },
  'perp-chart-maximize-cell-key': {
    zh: '最大化 / 还原当前图表',
    en: 'Maximize / restore the current chart',
  },
  'perp-restore-layout-esc': {
    zh: '还原布局（Esc）',
    en: 'Restore layout (Esc)',
  },
  // —— Basic chart: drawing / indicator sync failures (#1022) ——
  'perp-chart-sync-failed': { zh: '同步失败', en: 'Sync failed' },
  'perp-chart-sync-retry': {
    zh: '画线 / 指标还没同步到账户，点击重试',
    en: "Drawings / indicators haven't synced to your account yet. Click to retry.",
  },
  'perp-chart-sync-limit-v0': {
    zh: '账户已存满 {v0} 张图表的画线 / 指标：这张图的改动只存在本机，其他设备看不到',
    en: "Your account has reached the {v0}-chart limit for saved drawings / indicators. Changes to this chart are kept on this device only and won't show on your other devices.",
  },
  'perp-chart-sync-rejected': {
    zh: '服务器没有收下这张图的画线 / 指标：改动只存在本机，其他设备看不到',
    en: "The server didn't accept these drawings / indicators. Changes are kept on this device only and won't show on your other devices.",
  },
  // —— Small-screen perp chart page (#609) ——
  'perp-view-chart': { zh: '查看 K 线', en: 'View chart' },
  'perp-back': { zh: '返回', en: 'Back' },
  'perp-today': { zh: '今日', en: 'Today' },
  'perp-add-watchlist': { zh: '加入自选', en: 'Add to watchlist' },
  'perp-remove-from-watchlist': { zh: '取消自选', en: 'Remove from watchlist' },
  'perp-exit-landscape': { zh: '退出横屏', en: 'Exit landscape' },
  // —— Order panel: account and permissions ——
  'perp-connected-api-key-has-no-trade': {
    zh: '绑定的 API Key 没有交易权限，无法下单或平仓',
    en: 'The connected API key has no trade permission, so orders and closes are unavailable',
  },
  'perp-api-key-has-no-trade-permission': {
    zh: 'API Key 没有交易权限',
    en: 'API key has no trade permission',
  },
  'perp-no-tradable-account-connected': {
    zh: '未绑定可交易账户',
    en: 'No tradable account connected',
  },
  'perp-current-account-mode-v0-does-not': {
    zh: '当前账户模式{v0}不支持永续合约，请先在交易所切换账户模式',
    en: 'The current account mode{v0} does not support perpetuals — switch account mode on the exchange first',
  },
  'perp-mode': { zh: '（{mode}）', en: ' ({mode})' },
  'perp-current-exchange-account-mode-does-not': {
    zh: '当前交易所账户模式不支持永续合约',
    en: 'The current exchange account mode does not support perpetuals',
  },
  'perp-switch-account-futures-mode': {
    zh: '切换账户到合约模式',
    en: 'Switch the account to futures mode',
  },
  'perp-switching-puts-whole-exchange-account-futures': {
    zh: '切换后整个交易所账户改用合约模式的保证金规则（现货余额可作保证金）， 交易所要求账户无持仓、无挂单方可切换。确定切换吗？',
    en: 'Switching puts the whole exchange account on futures margin rules (spot balances can serve as margin). The exchange requires no open positions and no resting orders to switch. Go ahead?',
  },
  'perp-switching': { zh: '切换中…', en: 'Switching…' },
  'perp-switch': { zh: '确认切换', en: 'Switch' },
  // Reason categories when the account mode can't be switched for the user
  // (#218)
  'perp-cancel-all-open-orders-account-including': {
    zh: '撤掉该账户的全部挂单（含计划委托、止盈止损）',
    en: 'Cancel all open orders on this account (including trigger and TP/SL orders)',
  },
  'perp-close-option-positions': {
    zh: '平掉期权持仓',
    en: 'Close your option positions',
  },
  'perp-close-all-positions-account': {
    zh: '平掉该账户的全部持仓',
    en: 'Close all positions on this account',
  },
  'perp-repay-all-borrowings': { zh: '还清借币', en: 'Repay all borrowings' },
  'perp-stop-lead-trading-copy-trading': {
    zh: '停止带单 / 跟单',
    en: 'Stop lead trading / copy trading',
  },
  'perp-complete-exchanges-requirements-futures-mode-app': {
    zh: '在交易所 App / 网页版完成合约模式的开通要求（如风险测评）',
    en: "Complete the exchange's requirements for futures mode in its app or website (e.g. the risk assessment)",
  },
  'perp-before-switching-exchange-requires': {
    zh: '交易所要求切换前先：',
    en: 'Before switching, the exchange requires you to:',
  },
  'perp-exchange-reports-regional-compliance-restriction-futures': {
    zh: '交易所提示所在地区受合规限制，可能无法开通合约交易',
    en: 'The exchange reports a regional compliance restriction; futures trading may not be available',
  },
  'perp-okx-app-website-account-settings-account': {
    zh: 'OKX App / 网页版 → 账户设置 → 账户模式 → 选择「合约模式」或更高',
    en: 'OKX app or website → Account settings → Account mode → choose Futures mode or higher',
  },
  'perp-switch-account-mode-exchange-apps-account': {
    zh: '请在交易所 App 的账户设置里切换账户模式',
    en: "Switch account mode in the exchange app's account settings",
  },
  'perp-account-mode-switched-can-trade-now': {
    zh: '账户模式已切换，可以下单了',
    en: 'Account mode switched — you can trade now',
  },
  'perp-failed-load-leverage-settings': {
    zh: '加载杠杆设置失败',
    en: 'Failed to load leverage settings',
  },
  'perp-failed-load-account-info': {
    zh: '加载账户信息失败',
    en: 'Failed to load account info',
  },
  'perp-failed-load-fills': { zh: '加载成交失败', en: 'Failed to load fills' },
  'perp-loading-positions': { zh: '加载持仓中…', en: 'Loading positions…' },
  'perp-sync-failed': { zh: '同步失败', en: 'Sync failed' },

  // —— Order types and time in force (the long sentences are the ⓘ notes on
  // the dropdown trigger, see TriggerInfo) ——
  'perp-read-more': { zh: '了解更多', en: 'Read more' },
  'perp-limit-order': { zh: '限价委托', en: 'Limit order' },
  'perp-order-which-executed-when-price-reaches': {
    zh: '限价单（Limit Order）按特定限价在订单簿中下达订单。限定价格将由您决定，交易仅在市场达到限价（或更好的价格）时达成。因此，通过限价单能够以较低的价格买入，或以高于当前市场价的价格卖出。与以当前市场价格立即执行的市价单不同，限价单挂在订单簿上，不会立刻成交。',
    en: 'An order which is executed when the price reaches the limit you have set (or higher). This allows you to make profitable trades by buying low and selling high. Unlike market orders (which are settled immediately at the market price), limit orders are entered into the order book, and will not be settled immediately.',
  },
  'perp-market-order': { zh: '市价委托', en: 'Market order' },
  'perp-after-placing-order-through-flash-open': {
    zh: '系统选择最容易成交的价格进行挂单；若该委托没有成交或没有完全成交，会以最新的容易成交的价格继续挂单。',
    en: 'After placing an order through flash open, instantly execute the order at the best available market price. If the system determines that the order was not executed or only partially executed, the order is auto-triggered to execute at the closing market price.',
  },
  'perp-set-rules-limit-orders-three-advanced': {
    zh: '高级限价委托相对于普通限价委托可选择三种生效机制：只做 Maker（Post Only）、全部成交或撤销（FOK）、立即成交并撤销（IOC）；而普通限价委托的生效机制默认是「一直有效」。',
    en: 'Set rules for your limit orders with three advanced limit order types: post only, fill or kill (FOK), and immediate or cancel (IOC). Whereas a plain limit order is always good-til-canceled.',
  },
  'perp-trigger-orders-activated-when-market-price': {
    zh: '计划委托是价格达到触发价时，按照设置的数量与价格自动帮您挂单，不保证一定成交。委托在触发前不冻结保证金。',
    en: 'Trigger orders are activated when the market price reaches the trigger price. Once triggered, they execute based on the preset quantity and price. However, execution is not guaranteed and may fail. Note that the margin is not reserved until the order is triggered.',
  },
  'perp-notice': { zh: '温馨提示', en: 'Notice' },
  'perp-trigger-order-may-not-triggered-due': {
    zh: '您设置的计划委托不一定能成功触发，可能会因为行情波动剧烈、价格限制、仓位限制、资产不足、系统问题，或合约处在非交易状态等原因而下单失败。触发成功后的计划委托即变为普通的限价/市价委托，不一定能够成交，未成交的限价/市价委托会展示在当前委托的限价/市价类记录里。',
    en: 'Your trigger order may not be triggered due to sharp market fluctuations, price or position limits, insufficient margin, non-tradable contracts, or system errors. Trigger orders become limit or market orders when they hit the trigger price. While pending execution, unfilled limit/market orders will be shown in the list of open orders.',
  },
  'perp-ok': { zh: '我知道了', en: 'OK' },
  'perp-post-only': { zh: '只做 Maker（Post Only）', en: 'Post-only' },
  'perp-ensures-limit-order-not-match-pre': {
    zh: '订单不会立刻在市场成交，保证您始终是 Maker。如果该委托会立即与已有委托成交，那么它会被撤销。',
    en: 'Ensures the limit order will not match with a pre-existing order. If the order is immediately executed with an existing order, the order will be canceled to ensure that the user is always the Maker.',
  },
  'perp-immediate-cancel-ioc': {
    zh: '立即成交并撤销（IOC）',
    en: 'Immediate or cancel (IOC)',
  },
  'perp-ioc-immediate-cancel-orders-which-all': {
    zh: 'IOC（Immediate or Cancel）：订单若不能立即成交，未成交的部分立即撤销。',
    en: 'IOC (Immediate or Cancel) are orders in which all or part of an order must be executed immediately. Any unfilled parts of the order are canceled.',
  },
  'perp-fill-kill-fok': {
    zh: '全部成交或撤销（FOK）',
    en: 'Fill or kill (FOK)',
  },
  'perp-fok-fill-kill-orders-must-executed': {
    zh: 'FOK（Fill or Kill）：订单若不能全部成交，则立即全部撤销。',
    en: 'FOK (Fill or Kill) orders must be executed immediately in their entirety, else they will be canceled.',
  },

  // —— Side and size ——
  'perp-long': { zh: '多头', en: 'Long' },
  'perp-short': { zh: '空头', en: 'Short' },
  'perp-open-long': { zh: '开多', en: 'Long' },
  'perp-open-short': { zh: '开空', en: 'Short' },
  'perp-close-long': { zh: '平多', en: 'Close long' },
  'perp-close-short': { zh: '平空', en: 'Close short' },
  'perp-order-estimate': { zh: '开仓预估', en: 'Order estimate' },
  'perp-max-size': { zh: '可开', en: 'Max size' },
  'perp-max-size-v0': { zh: '可开 ({v0})', en: 'Max size ({v0})' },
  'perp-long-short-use-different-leverage-so': {
    zh: '多空倍数不同，可开量因而不同。上面的百分比按钮按较小的倍数算（填到 100% 两边都开得出），高倍数那一侧还能再开一些。',
    en: 'Long and short use different leverage, so the max size differs. The percentage buttons above use the lower of the two, so 100% is placeable on either side — the higher-leverage side still has room left.',
  },
  'perp-based-size-after-aligned-contract-step': {
    zh: '这里按对齐数量步进后的实际下单量算，故可能略低于你填的成本。',
    en: ' Based on the size after it is aligned to the contract step, so it can be slightly below the cost you entered.',
  },
  'perp-margin-locked-order-notional-leverage-shown': {
    zh: '这一单冻结的保证金：名义价值 ÷ 杠杆倍数（多空倍数不同，故分列）。',
    en: 'Margin locked by this order: notional ÷ leverage (shown per side because long and short use different leverage).',
  },
  'perp-margin-plus-about-0-05-taker': {
    zh: '保证金 + 约 0.05% 吃单手续费（估算，实际随账户费率档位而不同）。',
    en: 'Margin plus about 0.05% taker fee (an estimate; your actual fee tier may differ).',
  },
  'perp-trigger-long': { zh: '计划开多', en: 'Trigger long' },
  'perp-trigger-short': { zh: '计划开空', en: 'Trigger short' },
  'perp-trigger-close-long': { zh: '计划平多', en: 'Trigger close long' },
  'perp-trigger-close-short': { zh: '计划平空', en: 'Trigger close short' },
  'perp-reduce-only-order-can-only-decrease': {
    zh: '只减仓委托订单只会减少您的仓位，不会增加您的持仓。',
    en: 'A reduce-only order can only decrease your position — it will never add to it.',
  },
  'perp-no-short-position-reduce': {
    zh: '当前没有空仓可减',
    en: 'No short position to reduce',
  },
  'perp-no-long-position-reduce': {
    zh: '当前没有多仓可减',
    en: 'No long position to reduce',
  },
  'perp-more-than-position-can-reduce-short': {
    zh: '超出可减数量（当前空仓 {v0} {base}）',
    en: 'More than the position can reduce (short {v0} {base})',
  },
  'perp-more-than-position-can-reduce-long': {
    zh: '超出可减数量（当前多仓 {v0} {base}）',
    en: 'More than the position can reduce (long {v0} {base})',
  },
  'perp-reduce-only-orders-carry-no-take': {
    zh: '只减仓委托不挂止盈止损：它减的是已有仓位，保护应挂在仓位上。',
    en: 'Reduce-only orders carry no take-profit or stop-loss: they close an existing position, and protection belongs on the position itself.',
  },
  'perp-last-price': { zh: '最新价', en: 'Last price' },
  'perp-bbo': { zh: '最优价', en: 'BBO' },
  'perp-price-source': { zh: '取价方式', en: 'Price source' },
  'perp-bbo-level': { zh: '最优价档位', en: 'BBO level' },
  'perp-counterparty-1': { zh: '对手价 1', en: 'Counterparty 1' },
  'perp-counterparty-5': { zh: '对手价 5', en: 'Counterparty 5' },
  'perp-queue-1': { zh: '同向价 1', en: 'Queue 1' },
  'perp-queue-5': { zh: '同向价 5', en: 'Queue 5' },
  'perp-box-prefilled-last-traded-price-keeps': {
    zh: '框里默认填当前最新价、并随行情跳动；你手动改过之后它就不再跟随——想恢复跟随，点盘口中间的最新价即可。',
    en: 'The box is prefilled with the last traded price and keeps following the market; once you edit it, it stops following — tap the last price in the middle of the order book to resume.',
  },
  'perp-bbo-best-bid-offer-fills-limit': {
    zh: '最优价 (BBO) 可为限价单快速设置订单簿上的最佳买入价或最佳卖出价。同向价指当前交易方向的最佳价格，对手价指相反交易方向的最佳价格。1 指订单表最佳价格，5 指订单表排序第 5 的最佳价格。',
    en: 'BBO (best bid/offer) fills a limit order with the best buy or sell price on the order book. Queue price is the best price on the side you are trading; counterparty price is the best price on the opposite side. 1 means the best price on the book, 5 means the 5th price in the book.',
  },
  'perp-place-long-v0-short-v1-quote': {
    zh: '将挂出：开多 {v0} · 开空 {v1} {quote}',
    en: 'Will place: long at {v0} · short at {v1} {quote}',
  },
  'perp-order-basis': { zh: '下单口径', en: 'Order basis' },
  'perp-order-size': { zh: '按数量下单', en: 'Order by size' },
  'perp-available': { zh: '可用', en: 'Available' },
  'perp-wallet-balance-max-size-margin-below': {
    zh: '这里印的是钱包余额。下方「可开 / 保证金」按交易所口径的可用保证金 {v0} 算——它把跨币种权益与未实现盈亏也计入，故可高于钱包余额；两个数口径不同，别直接相减。',
    en: "This is your wallet balance. Max size and margin below are gated by the exchange's own available margin ({v0}), which also counts cross-currency equity and unrealized P&L and so can exceed the balance. They are different measures — don't subtract one from the other.",
  },
  'perp-filled': { zh: '成交', en: 'filled' },
  'perp-submitted': { zh: '提交', en: 'submitted' },
  'perp-part': { zh: '部分', en: 'part' },

  // —— Form validation ——
  'perp-enter-size': { zh: '请输入数量', en: 'Enter a size' },
  'perp-enter-order-price': { zh: '请输入委托价', en: 'Enter an order price' },
  'perp-enter-trigger-price': {
    zh: '请输入触发价',
    en: 'Enter a trigger price',
  },
  'perp-enter-order-price-used-after-trigger': {
    zh: '请输入触发后的委托价',
    en: 'Enter the order price used after the trigger',
  },
  'perp-reading-order-book': {
    zh: '正在读取盘口…',
    en: 'Loading the order book…',
  },
  'perp-order-book-has-no-v0-level': {
    zh: '盘口暂无「{v0}」，请改用最新价或稍后再试',
    en: 'The order book has no {v0} level right now — switch to last price or try again shortly',
  },
  'perp-enter-order-price-limit-close': {
    zh: '限价平仓请填写委托价',
    en: 'Enter an order price for a limit close',
  },
  'perp-invalid-close-size': { zh: '平仓数量无效', en: 'Invalid close size' },
  'perp-invalid-close-size-leave-empty-close': {
    zh: '平仓数量无效：留空表示全平，否则请填大于 0 的数量',
    en: 'Invalid close size: leave it empty to close everything, or enter a number greater than 0',
  },
  'perp-no-reference-price-available-so-order': {
    zh: '暂时读不到参考价，无法换算下单数量',
    en: 'No reference price available, so the order size cannot be converted',
  },
  'perp-long-v0-short-v1-base': {
    zh: '开多 {v0} / 开空 {v1} {base}',
    en: 'Long {v0} / Short {v1} {base}',
  },
  'perp-places-v0-step-v1-base': {
    zh: '实际下单 {v0}（步进 {v1} {base}）',
    en: 'Places {v0} (step {v1} {base})',
  },
  'perp-below-minimum-order-size-v0-base': {
    zh: '低于最小下单量 {v0} {base}（步进 {v2} {base_}）',
    en: 'Below the minimum order size of {v0} {base} (step {v2} {base_})',
  },
  'perp-below-min-order-size': {
    zh: '低于最小下单量 {v0} {base}',
    en: 'Below the minimum order size of {v0} {base}',
  },
  'perp-size-must-multiple-v0-base': {
    zh: '数量需为 {v0} {base} 的整数倍',
    en: 'The size must be a multiple of {v0} {base}',
  },
  'perp-exceeds-available-margin-most-v0-base': {
    zh: '超出可用保证金（最多 {v0} {base}）',
    en: 'Exceeds available margin (at most {v0} {base})',
  },
  'perp-exceeds-available-margin-most-v0': {
    zh: '超出可用保证金（最多 {v0}）',
    en: 'Exceeds available margin (at most {v0})',
  },
  'perp-failed-read-tp-sl-strategy-refresh': {
    zh: '止盈止损策略读取失败，请刷新后再下单',
    en: 'Failed to read the TP/SL strategy — refresh before placing the order',
  },
  'perp-reading-tp-sl-strategy': {
    zh: '正在读取止盈止损策略…',
    en: 'Reading the TP/SL strategy…',
  },
  'perp-trigger-order-placed-when-v0-reaches': {
    zh: '计划委托已挂出：{v0}到 {v1} 时{v2} {v3} {base}{v5}',
    en: 'Trigger order placed: when {v0} reaches {v1}, {v2} {v3} {base}{v5}',
  },
  'perp-tp-sl-attached-once-fills': {
    zh: '，触发成交后将附带止盈止损',
    en: ', with TP/SL attached once it fills',
  },
  'perp-v0-v1-base-v3': {
    zh: '{v0} {v1} {base} 已{v3}',
    en: '{v0} {v1} {base} {v3}',
  },
  'perp-head-but-hoko-side-protection-v1': {
    zh: '{head}，但{v1}的平台侧保护未能创建——该方向目前没有保护，请到仓位上补挂',
    en: '{head}, but the Hoko-side protection for {v1} could not be created — that side is currently unprotected, so add it from the position',
  },
  'perp-head-but-exchange-did-not-register': {
    zh: '{head}，但交易所没有登记{v1}——该方向目前没有保护，请撤单重下或到交易所侧补挂',
    en: '{head}, but the exchange did not register {v1} — that side is currently unprotected, so cancel and re-place, or add it on the exchange',
  },
  'perp-tp-sl-monitored-fired-hoko-once': {
    zh: '，止盈止损将在成交后由本平台监控触发（分批/移动形态，交易所侧无挂单）',
    en: '; TP/SL will be monitored and fired by Hoko once it fills (staged/trailing shapes rest nothing on the exchange)',
  },
  'perp-tp-sl-placed-together-order': {
    zh: '，止盈止损已随单挂出',
    en: '; TP/SL was placed together with the order',
  },
  'perp-take-profit': { zh: '止盈', en: 'Take-profit' },
  'perp-stop-loss': { zh: '止损', en: 'Stop-loss' },

  // —— The "保证金" (Margin) cell on small-screen open order cards (see
  // MarginField) ——
  'perp-estimated-order-value-leverage-fees-not': {
    zh: '按「委托价值 ÷ 杠杆」估算，不含手续费',
    en: 'Estimated as order value ÷ leverage; fees not included',
  },
  'perp-reduce-only-closing-order-does-not': {
    zh: '只减仓的平仓单不占用新的保证金',
    en: 'A reduce-only closing order does not lock any new margin',
  },
  'perp-orders-leverage-price-unavailable-so-margin': {
    zh: '这张单的杠杆或委托价没读到，保证金算不出来',
    en: "This order's leverage or price is unavailable, so margin cannot be worked out",
  },

  // —— Cost and risk card ——
  'perp-margin': { zh: '保证金', en: 'Margin' },
  'perp-margin-locked-order-notional-v0-leverage': {
    zh: '这一单冻结的保证金：名义价值 {v0} ÷ {leverage}x。',
    en: 'Margin locked by this order: notional {v0} ÷ {leverage}x.',
  },
  'perp-cost': { zh: '成本', en: 'Cost' },
  // Ordering by loss amount (#1972)
  'perp-loss-amount': { zh: '亏损额', en: 'Loss' },
  'perp-order-loss-quote': {
    zh: '按亏损额下单（{quote}）',
    en: 'Order by loss ({quote})',
  },
  'perp-loss-unit-hint': {
    zh: '填止损触发时亏多少（不含滑点，手续费按交易设置）；止损按交易设置的止损距离、止盈按盈亏比随单挂上',
    en: 'Enter how much the stop may lose (excluding slippage; fees per Trade settings); a stop at the Trade settings’ distance and a take profit at the reward:risk are attached',
  },
  'perp-loss-reduce-only': {
    zh: '按亏损额下单只用于开仓；只减仓请换成数量单位',
    en: 'Ordering by loss only opens positions; switch to a size unit for reduce-only',
  },
  'perp-loss-no-leverage': {
    zh: '读不到杠杆，算不出止损价与数量',
    en: 'Leverage unavailable, so the stop and size can’t be worked out',
  },
  'perp-loss-no-price': {
    zh: '读不到参考价，算不出止损价与数量',
    en: 'No reference price, so the stop and size can’t be worked out',
  },
  // A short whose TP would sit at or below zero (#1976). {v0} the TP's
  // price fall in %, {v1} the stop percent, {v2} the leverage, {v3} the R:R
  'perp-loss-short-tp-beyond-zero-v0-v1-v2-v3': {
    zh: '空单的止盈要价格下跌 {v0}%（止损百分比 {v1} ÷ 杠杆 {v2} × 盈亏比 {v3}），价格到不了；调低止损百分比或盈亏比，或调高杠杆后再开空',
    en: 'A short’s take profit would need the price to fall {v0}% (Stop % {v1} ÷ {v2} leverage × reward:risk {v3}), which it can’t; lower Stop % or the reward:risk, or raise the leverage, to open short',
  },
  // The stop setting as the loss unit's notes name it (`stopPctText`)
  'perp-loss-stop-margin-v0': { zh: '止损百分比 {v0}', en: 'Stop % {v0}' },
  'perp-loss-stop-atr-v0': { zh: '止损 {v0}', en: 'Stop {v0}' },
  // The ATR stop (#2514)
  'perp-loss-atr-loading': {
    zh: '正在读取 K 线计算 ATR，止损距离还没算出来',
    en: 'Reading candles for the ATR; the stop distance isn’t ready yet',
  },
  'perp-loss-atr-failed': {
    zh: '读不到 K 线，算不出 ATR 止损；稍后会自动重试，也可在交易设置里改用保证金百分比',
    en: 'Couldn’t read candles, so the ATR stop can’t be worked out; it retries on its own, or switch to Margin % in Trade settings',
  },
  'perp-loss-atr-short-v0': {
    zh: '这个合约的 K 线不够算 {v0}；请在交易设置里换更短的长度或周期，或改用保证金百分比',
    en: 'This contract doesn’t have enough candles for {v0}; pick a shorter length or interval in Trade settings, or switch to Margin %',
  },
  'perp-loss-atr-beyond-liq-v0-v1-v2': {
    zh: '{v0} 距离 {v1}，在 {v2} 逐仓下越过预估强平价，止损前就会被强平；请降低杠杆，或调小 ATR 倍数 / 周期',
    en: '{v0} is {v1} away, past the est. liquidation price at {v2} isolated, so the position would be liquidated first; lower the leverage, or use a smaller ATR multiple / interval',
  },
  'perp-loss-atr-long-sl-beyond-zero-v0': {
    zh: '{v0} 的距离超过价格的 100%，多单挂不上止损；请调小 ATR 倍数或周期',
    en: '{v0} is more than 100% of the price away, so a long can’t carry it; use a smaller ATR multiple or interval',
  },
  'perp-loss-atr-short-tp-beyond-zero-v0-v1-v2': {
    zh: '空单的止盈要价格下跌 {v0}%（{v1} × 盈亏比 {v2}），价格到不了；调小 ATR 倍数 / 周期或盈亏比后再开空',
    en: 'A short’s take profit would need the price to fall {v0}% ({v1} × reward:risk {v2}), which it can’t; use a smaller ATR multiple / interval or reward:risk to open short',
  },
  'perp-loss-row-note': { zh: '注意', en: 'Note' },
  // #1974: every loss-unit order also carries a TP at the reward:risk
  'perp-loss-head-v0-v1-v2': {
    zh: '按亏损 {v0}、{v1}、盈亏比 {v2}：',
    en: 'Loss {v0}, {v1}, reward:risk {v2}:',
  },
  'perp-loss-head-pct-v0-v1': {
    zh: '{v0}、盈亏比 {v1}：',
    en: '{v0}, reward:risk {v1}:',
  },
  'perp-loss-long-v0-v1-v2-v3': {
    zh: '开多：止损价 ≈ {v0}（价格 {v1}），止盈价 ≈ {v2}（价格 {v3}）',
    en: 'Long: stop ≈ {v0} (price {v1}), take profit ≈ {v2} (price {v3})',
  },
  'perp-loss-short-v0-v1-v2-v3': {
    zh: '开空：止损价 ≈ {v0}（价格 {v1}），止盈价 ≈ {v2}（价格 {v3}）',
    en: 'Short: stop ≈ {v0} (price {v1}), take profit ≈ {v2} (price {v3})',
  },
  'perp-loss-size-v0': { zh: '，数量 {v0}', en: ', size {v0}' },
  // The short link on the Loss unit's summary row; the long one below is
  // its accessible name
  'perp-loss-edit': { zh: '修改', en: 'Edit' },
  'perp-loss-edit-stop-pct-reward-risk': {
    zh: '修改止损距离与盈亏比',
    en: 'Change stop distance and reward:risk',
  },
  'perp-loss-tpsl-failed': {
    zh: '止盈止损没建成，未下单：{v0}',
    en: 'Couldn’t set up the stop and take profit, so nothing was ordered: {v0}',
  },
  // Hovering the size box under the Loss unit (#1974). {v0} the default
  // loss amount with its currency, {v1} the stop (`stopPctText`)
  'perp-loss-qty-tip-v0-v1-v2': {
    zh: '止损触发时亏多少，不含滑点，手续费按交易设置「止损亏损额含手续费」。默认取交易设置的止损金额 {v0}；止损（{v1}）与止盈（盈亏比 {v2}）随单挂上，都可在交易设置里修改',
    en: 'How much you lose when the stop triggers, excluding slippage; fees count if Trade settings’ “Loss includes fees” is on. Defaults to the trade settings’ Loss amount, {v0}; a stop ({v1}) and a take profit (reward:risk {v2}) are attached. Change them in Trade settings',
  },
  'perp-quick-loss-amount-v0': {
    zh: '亏损 {v0}（止损触发时）',
    en: 'Lose {v0} at the stop',
  },
  'perp-quick-loss-sl-v0': { zh: '止损 ≈ {v0}', en: 'SL ≈ {v0}' },
  'perp-quick-loss-tp-v0': { zh: '止盈 ≈ {v0}', en: 'TP ≈ {v0}' },
  'perp-quick-loss-note-v0-v1': {
    zh: '{v0} · 盈亏比 {v1}',
    en: '{v0} · R:R {v1}',
  },
  // The confirm dialogs' SL / TP rows under the Loss unit (popover, order
  // form, chart orders; lossTpslRows): price and move, the TP with the R:R
  'perp-loss-sl-row-v0-v1': {
    zh: '≈ {v0}（价格 {v1}）',
    en: '≈ {v0} (price {v1})',
  },
  'perp-loss-tp-row-v0-v1-v2': {
    zh: '≈ {v0}（价格 {v1}，盈亏比 {v2}）',
    en: '≈ {v0} (price {v1}, R:R {v2})',
  },
  'perp-margin-v0-plus-roughly-v1-taker': {
    zh: '保证金 {v0} + 约 {v1} 吃单手续费（按 0.05% 估算，实际随账户费率档位而不同）。',
    en: 'Margin {v0} plus roughly {v1} in taker fees (estimated at 0.05%; your actual tier may differ).',
  },
  'perp-estimated-liquidation-price': {
    zh: '预估强平价',
    en: 'Estimated liquidation price',
  },
  'perp-opened': { zh: '开仓时间', en: 'Opened at' },
  'perp-margin-ccy': { zh: '保证金 ({ccy})', en: 'Margin ({ccy})' },
  'perp-rough-estimate-0-5-maintenance-margin': {
    zh: '粗略估计：按 0.5% 维持保证金率折算、忽略手续费与资金费。实际维持保证金率随仓位大小分档，以交易所持仓页的强平价为准。',
    en: "A rough estimate at a 0.5% maintenance margin rate, ignoring fees and funding. Real maintenance rates are tiered by position size — the exchange's own position page is authoritative.",
  },

  // —— Plan orders ——
  'perp-market-after-trigger': { zh: '触发后市价', en: 'Market after trigger' },
  'perp-limit-after-trigger': { zh: '触发后限价', en: 'Limit after trigger' },
  'perp-order-price-after-trigger': {
    zh: '触发后委托价',
    en: 'Order price after trigger',
  },
  'perp-once-price-reaches-trigger-order-fills': {
    zh: '价格触及触发价后，按对手价立即成交：保证成交，但成交价随当时的盘口深度而定，可能有滑点。触发方向由交易所按下单时触发价与现价的相对位置判定：高于现价 = 向上触发，低于现价 = 向下触发。',
    en: 'Once the price reaches the trigger, the order fills immediately at the opposing best price: the fill is guaranteed, but the price depends on the book at that moment and may slip. The exchange decides the trigger direction from where the trigger price sits relative to the current price when you place the order: above = trigger on the way up, below = on the way down.',
  },
  'perp-once-price-reaches-trigger-limit-order': {
    zh: '价格触及触发价后，按你填的「触发后委托价」挂一张限价单：价格由你定，但可能一直挂着不成交。触发方向由交易所按下单时触发价与现价的相对位置判定：高于现价 = 向上触发，低于现价 = 向下触发。',
    en: 'Once the price reaches the trigger, a limit order is placed at the "order price after trigger" you entered: you set the price, but it may rest unfilled. The exchange decides the trigger direction from where the trigger price sits relative to the current price when you place the order: above = trigger on the way up, below = on the way down.',
  },
  'perp-tp-sl': { zh: '止盈/止损', en: 'TP/SL' },
  'perp-no-tp-sl': { zh: '不挂止盈止损', en: 'No TP/SL' },
  'perp-orders-tp-sl-preview': {
    zh: '本单挂出的止盈止损（预览）',
    en: "This order's TP/SL (preview)",
  },

  // —— Order rejections / server-side reasons ——
  'perp-okx-account-spot-mode-which-does': {
    zh: '当前 OKX 账户为现货模式，不支持永续合约。请在 OKX 账户设置中切换到 合约模式 或 跨币种保证金模式',
    en: 'This OKX account is in spot mode, which does not support perpetuals. Switch to Futures mode or Multi-currency margin mode in the OKX account settings.',
  },
  'perp-connect-exchange-api-key-continue': {
    zh: '请先绑定交易所 API 继续',
    en: 'Connect an exchange API key to continue',
  },
  'perp-connected-api-key-lacks-trade-permission': {
    zh: '绑定的 API Key 缺少交易权限，请重新绑定',
    en: 'The connected API key lacks trade permission — connect it again',
  },
  'perp-api-key-no-longer-valid-connect': {
    zh: 'API Key 已失效，请重新绑定',
    en: 'The API key is no longer valid — connect it again',
  },
  'perp-perp-orders-not-supported-exchange-yet': {
    zh: '该交易所暂未支持永续下单（当前支持 OKX / Bitget）',
    en: 'Perp orders are not supported on this exchange yet (OKX and Bitget are)',
  },
  'perp-current-exchange-account-mode-does-not-support': {
    zh: '当前交易所账户模式不支持永续合约，请先在交易所切换账户模式',
    en: 'The current exchange account mode does not support perpetuals — switch account mode on the exchange first',
  },
  'perp-exchange-does-not-allow-switching-account': {
    zh: '交易所不允许由 API 切换账户模式，请在 OKX App/网页版账户设置里自行切换',
    en: 'The exchange does not allow switching account mode over the API — do it in the OKX app or website account settings',
  },
  'perp-exchange-requires-clear-positions-new-mode': {
    zh: '交易所要求先处理掉新模式不支持的持仓（如逐仓期权仓位）再切换账户模式，请在交易所 App 里平掉后重试',
    en: 'The exchange requires you to clear positions the new mode does not support (isolated option positions, for example) before switching. Close them in the exchange app and try again.',
  },
  'perp-account-does-not-meet-switch-requirements': {
    zh: '账户不满足切换条件（如未完成合约风险测评、子账户受主账户管辖），请在 OKX App/网页版按提示自行切换',
    en: 'The account does not meet the switch requirements (an unfinished derivatives risk assessment, or a sub-account governed by its parent). Follow the prompts in the OKX app or website.',
  },
  'perp-exchange-does-not-support-switching-account': {
    zh: '该交易所不支持由 API 切换账户模式，请在交易所 App 里自行切换',
    en: 'This exchange does not support switching account mode over the API — do it in the exchange app',
  },
  'perp-trigger-order-needs-trigger-price': {
    zh: '计划委托需要填写触发价',
    en: 'A trigger order needs a trigger price',
  },
  'perp-trigger-price-equals-current-price-so': {
    zh: '触发价与当前价格相同，无法判断触发方向，请上调或下调后重试',
    en: 'The trigger price equals the current price, so the trigger direction is undecidable — move it up or down and try again',
  },
  'perp-contracts-current-price-unavailable-so-trigger': {
    zh: '暂时取不到该合约现价，无法校验触发方向，请稍后再试',
    en: "The contract's current price is unavailable, so the trigger direction cannot be checked — try again shortly",
  },
  'perp-exchange-does-not-support-selected-trigger': {
    zh: '该交易所不支持所选触发价格类型',
    en: 'This exchange does not support the selected trigger price type',
  },
  'perp-tp-sl-carried-hoko-placed-once': {
    zh: '该止盈止损由 Hoko 承接：计划委托触发并成交后挂出，生效有约 1 分钟延迟；Hoko 服务不可用期间不会触发。',
    en: 'This TP/SL is carried by Hoko: it is placed once the trigger order fires and fills, takes about a minute to take effect, and will not fire while Hoko is unavailable.',
  },
  'perp-n-steps': { zh: '等{n}档', en: 'and {n} steps' },
  'perp-tp-sl-carried-hoko-placed-only': {
    zh: '这份止盈止损由 Hoko 承接：计划委托触发并成交后才挂出，生效有约 1 分钟延迟；Hoko 服务不可用期间不会触发。逐档明细与改价在「止盈止损」栏。',
    en: 'This TP/SL is carried by Hoko: it is placed only after the trigger order fires and fills, takes about a minute to take effect, and will not fire while Hoko is unavailable. Per-step detail and editing live in the TP/SL tab.',
  },
  'perp-hoko': { zh: '平台', en: 'Hoko' },
  'perp-tp-sl-carried-hoko-edited-tp': {
    zh: '平台承接的止盈止损在「止盈止损」栏里改',
    en: 'TP/SL carried by Hoko is edited in the TP/SL tab',
  },
  'perp-edit': { zh: '改', en: 'Edit' },
  'perp-waiting-trigger': { zh: '等待触发', en: 'Waiting to trigger' },
  'perp-trigger-order': { zh: '随计划委托', en: 'With trigger order' },
  'perp-attached-tp-sl-not-yet-effect': {
    zh: '随单的止盈止损（未生效）一并取消',
    en: 'The attached TP/SL (not yet in effect) is cancelled with it',
  },
  'perp-orders-hoko-side-tp-sl-cannot': {
    zh: '带本平台承接的止盈止损时暂不支持改单，请撤销后按新价格重新挂出',
    en: 'Orders with Hoko-side TP/SL cannot be edited yet — cancel and place again at the new price',
  },
  'perp-trigger-orders-exchange-cannot-carry-tp': {
    zh: '该交易所的计划委托暂不支持附带止盈止损，请去掉策略后重试',
    en: 'Trigger orders on this exchange cannot carry TP/SL yet — remove the strategy and try again',
  },
  'perp-exchange-temporarily-unreachable-please-try-again': {
    zh: '交易所暂时不可达，请稍后再试',
    en: 'The exchange is temporarily unreachable, please try again shortly',
  },
  'perp-exchange-market-data-connection-unhealthy-so': {
    zh: '交易所行情连接异常，已临时暂停开仓，请稍后再试（平仓不受影响）',
    en: 'The exchange market-data connection is unhealthy, so opening positions is paused for now. Closing is unaffected.',
  },
  'perp-contract-has-delisted-not-tradable-pick': {
    zh: '该合约已下架或不可交易，请重新选择',
    en: 'This contract has been delisted or is not tradable — pick another',
  },
  'perp-coin-margined-inverse-contracts-not-supported': {
    zh: '暂不支持币本位（反向）合约，请选择 USDT/USDC 本位的永续合约',
    en: 'Coin-margined (inverse) contracts are not supported yet — pick a USDT/USDC-margined perpetual',
  },
  'perp-invalid-order-size-please-enter': {
    zh: '委托数量无效，请重新输入',
    en: 'Invalid order size, please re-enter it',
  },
  'perp-limit-order-needs-price': {
    zh: '限价委托需要填写价格',
    en: 'A limit order needs a price',
  },
  'perp-data-unavailable-so-state-cannot-confirmed': {
    zh: '暂时取不到数据，状态无法确认，请稍后重试',
    en: 'Data is unavailable, so the state cannot be confirmed — please try again shortly',
  },
  'perp-no-matching-position-found-may-already': {
    zh: '未找到对应持仓（可能已平掉或已被强平），已为你刷新',
    en: 'No matching position found (it may already be closed or liquidated) — refreshed for you',
  },
  'perp-contract-holds-both-long-short-say': {
    zh: '该合约同时持有多头与空头仓位，请指明要平哪一边后重试',
    en: 'This contract holds both a long and a short — say which side to close and try again',
  },
  'perp-contract-holds-both-cross-isolated-position': {
    zh: '该合约同方向同时持有全仓与逐仓两条仓位，请在对应持仓行上操作后重试',
    en: 'This contract holds both a cross and an isolated position on the same side — act on the specific position row instead',
  },
  'perp-previous-close-contract-still-processing-wait': {
    zh: '该合约上一笔平仓仍在处理中，请等待结果后再操作',
    en: 'The previous close on this contract is still processing — wait for the result',
  },
  'perp-order-already-filled-canceled-list-has': {
    zh: '该委托已成交或已撤销，已为你刷新列表',
    en: 'This order already filled or was canceled — the list has been refreshed',
  },
  'perp-exchange-does-not-support-amending-cancel': {
    zh: '该交易所不支持改单，请撤单后重新挂出',
    en: 'This exchange does not support amending — cancel and place it again',
  },
  'perp-orders-tp-sl-being-amended-right': {
    zh: '这张委托的止盈止损正在修改中，请等结果出来再改',
    en: "This order's TP/SL is being amended right now — wait for that to finish before changing it again",
  },
  'perp-new-values-match-current-order-prices': {
    zh: '新值与当前委托相同（价格会按合约最小变动价位对齐），请至少调整一档',
    en: "The new values match the current order (prices snap to the contract's tick size) — change it by at least one tick",
  },
  'perp-market-executed-trigger-order-has-no': {
    zh: '市价执行的计划委托没有委托价；要填委托价请先把执行方式改成限价',
    en: 'A market-executed trigger order has no order price. Switch the execution to limit first if you want to set one.',
  },
  'perp-switching-limit-execution-needs-order-price': {
    zh: '改成限价执行需要填一个委托价',
    en: 'Switching to limit execution needs an order price',
  },
  'perp-switching-take-profit-limit-execution-needs': {
    zh: '止盈改成限价执行需要填一个委托价',
    en: 'Switching the take-profit to limit execution needs an order price',
  },
  'perp-switching-stop-loss-limit-execution-needs': {
    zh: '止损改成限价执行需要填一个委托价',
    en: 'Switching the stop-loss to limit execution needs an order price',
  },
  'perp-market-executed-take-profit-has-no': {
    zh: '市价执行的止盈没有委托价；要填委托价请先把执行方式改成限价',
    en: 'A market-executed take-profit has no order price. Switch the execution to limit first if you want to set one.',
  },
  'perp-market-executed-stop-loss-has-no': {
    zh: '市价执行的止损没有委托价；要填委托价请先把执行方式改成限价',
    en: 'A market-executed stop-loss has no order price. Switch the execution to limit first if you want to set one.',
  },
  'perp-there-no-protective-leg-side-right': {
    zh: '该方向此刻没有挂着保护腿，改不了。要新增请用「设置止盈止损」',
    en: 'There is no protective leg on that side right now, so nothing to amend. Use “Set TP/SL” to add one.',
  },
  'perp-take-profit-trigger-sits-side-would': {
    zh: '止盈触发价落在会立刻触发的一侧（多头须高于现价、空头须低于现价），请重新填写',
    en: 'The take-profit trigger sits on the side that would fire immediately (it must be above the current price for a long, below for a short) — re-enter it',
  },
  'perp-stop-loss-trigger-sits-side-would': {
    zh: '止损触发价落在会立刻触发的一侧（多头须低于现价、空头须高于现价），请重新填写',
    en: 'The stop-loss trigger sits on the side that would fire immediately (it must be below the current price for a long, above for a short) — re-enter it',
  },
  // Plan order amend rejected by the direction gate (#404): the sentence
  // above is for attaching to a position, which doesn't answer the question
  // in the amend dialog
  'perp-new-trigger-price-other-side-market': {
    zh: '新触发价落在了现价的另一侧：交易所会把触发方向反过来（涨破↔跌破），已拒绝。请把触发价改回现价原来那一侧',
    en: 'The new trigger price is on the other side of the market price, so the exchange would reverse the trigger direction (rises to ↔ falls to). Rejected. Move the trigger back to its original side of the market price.',
  },
  // The protection set's own copy for the same code: the user gave the
  // trigger price, no template or lot cost involved
  'perp-protection-trigger-crossed': {
    zh: '没有设置成功：现价已越过触发价，挂上去会立刻成交。请调整触发价，或手动平仓',
    en: 'Not set: price has already crossed the trigger, so it would fill immediately. Adjust the trigger price, or close manually.',
  },
  'perp-tp-sl-levels-derived-from-lots': {
    zh: '按该批次成本价算出的止盈/止损线已被现价越过，挂上去会立刻成交。请改用其他策略，或手动平仓',
    en: "The TP/SL levels derived from this lot's cost price have already been crossed, so they would fill immediately. Use a different strategy, or close manually.",
  },
  'perp-stop-sits-beyond-liquidation-price-so': {
    zh: '止损线在强平价之外，价格走到那里之前仓位已被强平。请收紧止损幅度或降低杠杆',
    en: 'The stop sits beyond the liquidation price, so the position would be liquidated before price ever got there. Tighten the stop or lower the leverage.',
  },
  'perp-trailing-offset-cannot-greater-than-equal': {
    zh: '回调幅度不能大于等于激活价（回撤线会变成负数）',
    en: 'The trailing offset cannot be greater than or equal to the activation price (the retracement level would go negative)',
  },
  'perp-position-already-has-tp-sl-so': {
    zh: '该仓位已挂着止盈止损，未再叠加。要换一套请先撤掉现有保护，确需叠加请用只减仓的计划委托手动挂',
    en: 'This position already has TP/SL, so nothing was added. To replace it, cancel the existing protection first; if you really want both, place a reduce-only trigger order by hand.',
  },
  'perp-limit-offset-cannot-greater-than-equal': {
    zh: '最大滑点不能大于等于激活价（委托价会变成负数）',
    en: 'Max slippage cannot be greater than or equal to the activation price (the order price would go negative)',
  },
  'perp-trigger-price-sits-side-would-fire': {
    zh: '触发价落在会立刻触发的一侧，交易所已拒绝，请调到另一侧后重试',
    en: 'The trigger price sits on the side that would fire immediately and the exchange refused it — move it to the other side and try again',
  },
  'perp-leverage-unavailable-roi-tpsl': {
    zh: '读不到这个合约的杠杆，无法按收益率换算止盈止损，已中止下单；请先在面板上设置一次杠杆再试',
    en: 'Leverage for this contract is unavailable, so return-based TP/SL cannot be converted and the order was aborted; set the leverage in the panel once and try again',
  },
  'perp-leverage-change-did-not-take-effect': {
    zh: '杠杆设置未生效，已中止下单（避免按旧倍数成交）',
    en: 'The leverage change did not take effect, so the order was aborted rather than filling at the old multiple',
  },
  'perp-mark-price-unavailable-so-tp-sl': {
    zh: '暂时取不到标记价，无法换算止盈止损，请稍后再试',
    en: 'The mark price is unavailable, so TP/SL cannot be derived — please try again shortly',
  },
  'perp-contracts-tick-size-unavailable-so-tp': {
    zh: '暂时取不到该合约的最小变动价位，无法对齐止盈止损触发价，请稍后再试',
    en: "The contract's tick size is unavailable, so TP/SL triggers cannot be snapped — please try again shortly",
  },
  'perp-reduce-only-order-cannot-carry-tp': {
    zh: '只减仓委托不能附带止盈止损策略，请去掉策略后重试',
    en: 'A reduce-only order cannot carry a TP/SL strategy — remove it and try again',
  },
  'perp-order-could-not-persisted-please-try': {
    zh: '订单落库失败，请稍后重试',
    en: 'The order could not be persisted, please try again shortly',
  },
  'perp-service-error-please-try-again-shortly': {
    zh: '服务异常，请稍后再试',
    en: 'Service error, please try again shortly',
  },
  'perp-contract-already-has-exchange-side-protection': {
    zh: '该合约该方向已有交易所侧的保护单（仓位止盈止损、下单时附带的止盈止损或计划委托）。分批/移动/保本策略由 Hoko 监控执行，两套并存可能重复平仓——请先在「修改止盈止损」里把它迁移成 Hoko 监控，或去掉策略后再下单。直接撤掉的话，它原本保护的那部分仓位就没有保护了',
    en: 'This contract already has exchange-side protection on this side (position TP/SL, a TP/SL attached to an order, or a trigger order). Staged, trailing and breakeven strategies are executed by Hoko, and running both may close the position twice — move it to Hoko monitoring under Edit TP/SL first, or place the order without a strategy. Canceling it outright leaves the part of the position it covered unprotected.',
  },
  'perp-contract-already-has-hoko-monitored-protection': {
    zh: '该合约该方向已有本平台监控的保护（分批/移动/跟踪委托，含尚未触发的计划委托随单保护、挂在未成交委托上「等上岗」的止盈止损）。两套并存会重复平仓——请先撤掉平台侧保护，或去掉策略后再下单',
    en: 'This contract already has Hoko-monitored protection on this side (staged, trailing or a trailing order, including TP/SL attached to a trigger order that has not fired yet, and TP/SL "awaiting entry fill" on unfilled orders). Running both would close the position twice — cancel the Hoko-side protection first, or place the order without a strategy.',
  },
  'perp-exchange-side-protection-flight-cannot-read': {
    zh: '暂时读不到交易所侧的在途保护单，无法确认不会重复挂出，请稍后重试',
    en: 'Exchange-side protection in flight cannot be read right now, so a duplicate cannot be ruled out — please try again shortly',
  },
  'perp-conflicting-tp-sl-carriers-so-order': {
    zh: '止盈止损载体冲突，已中止下单（请刷新后重试）',
    en: 'Conflicting TP/SL carriers, so the order was aborted — refresh and try again',
  },
  'perp-trigger-orders-tp-sl-carried-hoko': {
    zh: '这张计划委托的止盈止损由本平台承接，请在「止盈止损」栏里改那条保护腿',
    en: "This trigger order's TP/SL is carried by Hoko — edit that protective leg under the TP/SL tab",
  },
  'perp-trigger-order-carries-hoko-side-tp': {
    zh: '这张计划委托带着由本平台承接的止盈止损，暂不支持改单——请撤销后按新价格重新挂出（尚未触发，撤销不会留下没有保护的仓位）',
    en: 'This trigger order carries Hoko-side TP/SL and cannot be edited yet — cancel it and place it again at the new price (it has not triggered, so cancelling leaves no unprotected position)',
  },
  'perp-hoko-side-protective-leg-could-not': {
    zh: '平台侧保护腿创建失败，该批次未挂上保护，请稍后重试',
    en: 'The Hoko-side protective leg could not be created, so this lot is unprotected — please try again shortly',
  },
  'perp-trailing-offset-must-greater-than-0': {
    zh: '回调幅度需大于 0 且小于 100%，请重新输入',
    en: 'The trailing offset must be greater than 0 and less than 100% — re-enter it',
  },
  'perp-invalid-request-identifier-refresh-page-try': {
    zh: '请求标识不合法，请刷新页面后重试',
    en: 'Invalid request identifier — refresh the page and try again',
  },
  'perp-order-contents-changed-within-same-submission': {
    zh: '同一次提交换了委托内容，本次未下单。请刷新后重新填写并提交',
    en: 'The order contents changed within the same submission, so nothing was placed. Refresh, re-enter and submit again.',
  },
  'perp-previous-submission-had-unknown-outcome-trigger': {
    zh: '上一次提交结果未知，计划委托可能已挂出。请到当前委托的「计划委托」栏核实后再操作',
    en: 'The previous submission had an unknown outcome and the trigger order may already exist. Check Open orders › Trigger orders before acting again.',
  },
  'perp-exchange-rejected-order-adjust-parameters-try': {
    zh: '该委托已被交易所拒绝，请调整参数后重试',
    en: 'The exchange rejected this order — adjust the parameters and try again',
  },
  'perp-exchange-rejected-order-unknown-reason-adjust': {
    zh: '该委托被交易所拒绝（未知原因），请调整参数后重试',
    en: 'The exchange rejected this order for an unknown reason — adjust the parameters and try again',
  },
  'perp-tp-sl-strategy-no-longer-exists': {
    zh: '止盈止损策略不存在或已删除，请重新选择',
    en: 'That TP/SL strategy no longer exists — pick another',
  },
  'perp-selected-strategy-does-not-apply-perpetuals': {
    zh: '所选策略不适用于永续合约，请选择「永续」品类的策略',
    en: 'The selected strategy does not apply to perpetuals — pick one scoped to perps',
  },
  'perp-selected-strategys-rules-unavailable-pick-another': {
    zh: '所选策略规则暂不可用，请换一个策略',
    en: "The selected strategy's rules are unavailable — pick another",
  },
  'perp-selected-strategy-does-not-apply-pro': {
    zh: '所选策略不适用于专业版，请重新选择',
    en: 'The selected strategy does not apply to the pro view — pick another',
  },
  'perp-accounts-entry-lot-ledger-still-being': {
    zh: '该账户的建仓批次台账还在建立中（首次同步后约一分钟），请稍后重试',
    en: "This account's entry-lot ledger is still being built (about a minute after the first sync) — please try again shortly",
  },
  'perp-entry-lots-hoko-recorded-do-not': {
    zh: '本平台记录的建仓批次与交易所仓位对不上（可能有非本平台的建仓或平仓尚未入账），无法按成本换算，请稍后重试或到交易所侧设置',
    en: 'The entry lots Hoko recorded do not match the exchange position (an open or close outside Hoko may not be booked yet), so cost-based conversion is impossible — try again later or set it up on the exchange instead',
  },
  'perp-just-filled-entry-lot-still-being': {
    zh: '刚成交的建仓批次还在入账，请稍后几秒再试',
    en: 'A just-filled entry lot is still being booked — try again in a few seconds',
  },
  'perp-part-position-not-opened-through-hoko': {
    zh: '该仓位有一部分不是经本平台建立的（成本价未知），无法按成本换算止盈止损。可到「仓位」页展开该行看是哪些批次，或先平掉这部分、到交易所侧设置',
    en: 'Part of this position was not opened through Hoko, so its cost price is unknown and TP/SL cannot be derived from cost. Expand the row on the Positions page to see which lots, or close that part and set it up on the exchange.',
  },
  'perp-staged-tp-sl-cannot-placed-exchange': {
    zh: '分批止盈止损挂不到交易所侧，请换一个策略',
    en: 'Staged TP/SL cannot be placed on the exchange side — pick another strategy',
  },
  'perp-trailing-tp-sl-cannot-placed-exchange': {
    zh: '移动止盈止损挂不到交易所侧，请换一个策略',
    en: 'Trailing TP/SL cannot be placed on the exchange side — pick another strategy',
  },
  'perp-break-even-stops-cannot-placed-exchange': {
    zh: '保本止损挂不到交易所侧，请换一个策略',
    en: 'Break-even stops cannot be placed on the exchange side — pick another strategy',
  },
  'perp-stop-distance-must-under-100-adjust': {
    zh: '止损幅度需小于 100%，请修改策略',
    en: 'The stop distance must be under 100% — adjust the strategy',
  },
  'perp-insufficient-available-margin': {
    zh: '账户可用保证金不足',
    en: 'Insufficient available margin',
  },
  'perp-size-below-contracts-minimum-order-size': {
    zh: '数量不足该合约最小下单量',
    en: "The size is below this contract's minimum order size",
  },
  // Minimum order size (base) and minimum order value (quote) are two
  // independent gates; on the perp side one sentence covers both
  'perp-size-below-contracts-minimum-order-size-minimum': {
    zh: '数量不足该合约最小下单量或最小下单额',
    en: "The size is below this contract's minimum order size or minimum order value",
  },
  'perp-size-exceeds-contracts-per-order-cap': {
    zh: '数量超过该合约单笔上限，请拆成多笔',
    en: "The size exceeds this contract's per-order cap — split it into several orders",
  },
  'perp-size-does-not-match-contracts-step': {
    zh: '数量不符合该合约的数量步进',
    en: "The size does not match this contract's step",
  },
  'perp-order-price-outside-exchanges-price-band': {
    zh: '委托价超出交易所限价范围',
    en: "The order price is outside the exchange's price band",
  },
  'perp-leverage-exceeds-contracts-cap': {
    zh: '杠杆超出该合约上限',
    en: "Leverage exceeds this contract's cap",
  },
  'perp-close-size-exceeds-what-closable-cancel': {
    zh: '平仓数量超过可平量，请先撤销在途平仓委托或减少数量',
    en: 'The close size exceeds what is closable — cancel close orders in flight, or reduce the size',
  },
  'perp-contract-halted': {
    zh: '该合约暂停交易中',
    en: 'This contract is halted',
  },
  'perp-contract-doesnt-exist-current-trading-environment': {
    zh: '当前交易环境没有这个合约（可能已下架，模拟盘的合约也比实盘少），请换一个合约',
    en: "This contract doesn't exist in the current trading environment (it may be delisted, and demo trading lists fewer contracts than live). Pick another contract",
  },
  'perp-new-price-size-matches-current-order': {
    zh: '新的委托价/数量与当前委托相同（价格会按该合约最小变动价位对齐），请至少调整一档后重试',
    en: "The new price or size matches the current order (prices snap to the contract's tick size) — change it by at least one tick",
  },
  'perp-order-may-already-have-submitted-do': {
    zh: '订单可能已提交，请勿重复下单',
    en: 'The order may already have been submitted — do not place it again',
  },
  'perp-bitget-classic-accounts-not-supported-yet': {
    zh: 'Bitget 经典账户暂不支持：请在 Bitget 升级统一账户(UTA) 后重试',
    en: 'Bitget classic accounts are not supported yet — upgrade to a Unified Trading Account on Bitget and try again',
  },
  'perp-failed-fetch-data-code': {
    zh: '数据获取失败（{code}）',
    en: 'Failed to fetch data ({code})',
  },
  'perp-too-many-requests-please-try-again': {
    zh: '操作太频繁，请稍后再试',
    en: 'Too many requests, please try again shortly',
  },
  'perp-rejected-v0': { zh: '操作被拒绝（{v0}）', en: 'Rejected ({v0})' },
  'perp-exchange-temporarily-unavailable-v0-please-try': {
    zh: '交易所暂时不可用{v0}，请稍后重试',
    en: 'The exchange is temporarily unavailable{v0}, please try again shortly',
  },
  'perp-submitted-unknown-outcome-network-exchange-timeout': {
    zh: '已提交但结果未知（网络或交易所超时），请到持仓/委托里确认后再操作，切勿直接重下',
    en: 'Submitted with an unknown outcome (network or exchange timeout). Check your positions and orders before acting again — do not simply re-place it.',
  },
  'perp-message-about-foreign-unknown-origin': {
    zh: '{message}（来源不明约 {foreign}）',
    en: '{message} (about {foreign} of unknown origin)',
  },

  // —— Action result toasts ——
  'perp-order-canceled': { zh: '委托已撤销', en: 'Order canceled' },
  'perp-amendment-submitted': { zh: '改单已提交', en: 'Amendment submitted' },
  'perp-amend-outcome-unknown-refreshed': {
    zh: '改单结果未知（网络或交易所超时），交易所可能已经改上。已刷新列表，请核对后再操作，别直接重试',
    en: 'Amend outcome unknown (network or exchange timeout) — the exchange may already have applied it. The list has been refreshed; check it before acting again rather than simply retrying.',
  },
  'perp-limit-close-order-placed': {
    zh: '平仓限价单已挂出',
    en: 'Limit close order placed',
  },
  'perp-close-submitted-confirm-fill-positions-list': {
    zh: '平仓已提交，成交结果请在持仓列表确认',
    en: 'Close submitted — confirm the fill in your positions list',
  },
  'perp-partially-filled-closed-filled-quantity-rest': {
    zh: '部分成交：已平 {filled} / {quantity}，剩余仓位仍在',
    en: 'Partially filled: closed {filled} of {quantity}; the rest of the position remains',
  },
  'perp-position-closed': { zh: '已平仓', en: 'Position closed' },
  'perp-reversed': { zh: '已反手', en: 'Reversed' },
  'perp-close-order-did-not-fill-all': {
    zh: '平仓单一张未成交（常见于撞上自己的反向挂单被交易所自成交保护撤销），仓位未变动，可撤掉该合约的反向挂单后重试',
    en: "The close order did not fill at all (commonly because it met your own opposing order and the exchange's self-trade prevention pulled it). The position is unchanged — cancel your opposing orders on this contract and try again.",
  },
  'perp-reverse-not-executed-close-not-filled': {
    zh: '反手未执行：{CLOSE_NOT_FILLED_TEXT}',
    en: 'Reverse not executed: {CLOSE_NOT_FILLED_TEXT}',
  },
  'perp-reverse-incomplete-only-v0-quantity-closed': {
    zh: '反手未完成：只平掉了 {v0} / {quantity}，剩余仓位仍在且未反向开仓，请确认后再操作',
    en: 'Reverse incomplete: only {v0} of {quantity} was closed. The rest of the position remains and no opposite position was opened — check before acting again.',
  },
  'perp-close-submitted-unknown-outcome-no-opposite': {
    zh: '平仓已提交但成交结果未知，未反向开仓；请到持仓列表确认后再操作，切勿直接重下',
    en: 'The close was submitted with an unknown outcome and no opposite position was opened. Check your positions before acting again — do not simply re-place it.',
  },
  'perp-position-closed-opposite-entry-submitted-unknown': {
    zh: '已平仓；反向开仓已提交但结果未知，请到持仓/委托里确认后再操作，切勿直接重下',
    en: 'Position closed; the opposite entry was submitted with an unknown outcome. Check your positions and orders before acting again — do not simply re-place it.',
  },
  'perp-position-closed-currently-flat-opposite-entry': {
    zh: '已平仓，当前为空仓；反向开仓失败：{v0}',
    en: 'Position closed and currently flat; the opposite entry failed: {v0}',
  },
  'perp-unknown-reason': { zh: '未知原因', en: 'unknown reason' },
  'perp-reverse-incomplete-check-current-position-positions': {
    zh: '反手未完成，请到持仓列表确认当前仓位',
    en: 'Reverse incomplete — check your current position in the positions list',
  },
  'perp-trigger-order-canceled-ocosiblingskept-other-protective': {
    zh: '计划委托已撤销，同组另 {ocoSiblingsKept} 条保护单仍挂着',
    en: 'Trigger order canceled; {ocoSiblingsKept} other protective order(s) in the same group are still resting',
  },
  'perp-trigger-order-canceled': {
    zh: '计划委托已撤销',
    en: 'Trigger order canceled',
  },
  // —— Cancel all (all protection on one side of a position) ——
  'perp-exchange-cannot-cancel-protective-order-own': {
    zh: '该交易所不支持单独撤销这张保护单，可改价或平仓时自动消失',
    en: 'This exchange cannot cancel that protective order on its own — edit its price, or let it disappear when you close the position',
  },
  'perp-trigger-order-amended': {
    zh: '计划委托已改',
    en: 'Trigger order amended',
  },
  'perp-tp-sl-amended': { zh: '止盈止损已改', en: 'TP/SL amended' },
  // —— Positions panel ——
  'perp-open-positions': { zh: '当前持仓', en: 'Open positions' },
  'perp-no-open-perp-positions': {
    zh: '当前没有永续持仓',
    en: 'No open perp positions',
  },
  'perp-open-orders-length': {
    zh: '当前委托 ({length})',
    en: 'Open orders ({length})',
  },
  'perp-positions-length': {
    zh: '当前仓位 ({length})',
    en: 'Positions ({length})',
  },
  'perp-limit-market-length': {
    zh: '限价 | 市价 ({length})',
    en: 'Limit | Market ({length})',
  },
  'perp-trigger-orders-length': {
    zh: '计划委托 ({length})',
    en: 'Trigger orders ({length})',
  },
  'perp-tp-sl-length': { zh: '止盈止损 ({length})', en: 'TP/SL ({length})' },
  'perp-trailing-orders-length': {
    zh: '移动/追踪委托 ({length})',
    en: 'Trailing orders ({length})',
  },
  'perp-no-trigger-orders': { zh: '当前没有计划委托', en: 'No trigger orders' },
  'perp-no-tp-sl-orders': { zh: '当前没有止盈止损单', en: 'No TP/SL orders' },
  // —— The nine columns of the "止盈止损" (TP/SL) subtab (headers and
  // cells) ——
  'perp-order-side': { zh: '委托方向', en: 'Order side' },
  // —— "止盈止损" (TP/SL) tab: a platform-side leg group merged into one
  // row ——
  'perp-max-slippage-v0': { zh: '最大滑点 {v0}%', en: 'max slippage {v0}%' },
  // Absolute-offset tracks show the quote unit: in this column "最大滑点 3%"
  // and "最大滑点 9.5" sit side by side, and without a unit the latter reads
  // as 9.5% (three orders of magnitude off on BTC)
  'perp-max-slippage-v0-v1': {
    zh: '最大滑点 {v0} {v1}',
    en: 'max slippage {v0} {v1}',
  },
  'perp-cb-peak-v1': { zh: '{cb} · 极值 {v1}', en: '{cb} · peak {v1}' },
  'perp-cancel-these-n-protective-legs': {
    zh: '确认撤销这 {n} 条保护腿？',
    en: 'Cancel these {n} protective legs?',
  },
  'perp-they-placed-together-one-order-canceling': {
    zh: '它们是同一笔单挂出的一组，撤销后这个仓位在这些方向上都不再有平台侧保护。',
    en: 'They were placed together by one order — canceling them leaves this position without Hoko-monitored protection on those sides.',
  },
  // No separate "触发条件" (Trigger condition) entry here: the options
  // panel's column header of the same name is already translated as
  // 'Trigger' in option.ts, and both mean the same thing, so they share it.
  'perp-whole-position': { zh: '全部仓位', en: 'Whole position' },
  'perp-partial-position': { zh: '部分仓位', en: 'Partial position' },
  // Those two cells in the table are only a ninth of the width, and full
  // English words would crowd out the price (see the comments on legShort /
  // TpslScopeCell); the Chinese side is two characters anyway, so these
  // dedicated entries exist only to change the English
  'perp-leg-tp': { zh: '止盈', en: 'TP' },
  'perp-leg-sl': { zh: '止损', en: 'SL' },
  'perp-coverage-whole': { zh: '全部仓位', en: 'Whole' },
  'perp-coverage-partial': { zh: '部分仓位', en: 'Partial' },
  'perp-exchange-has-paused-protective-order-not': {
    zh: '交易所已把这张保护单置为暂停状态，当前不会触发',
    en: 'The exchange has paused this protective order — it will not trigger right now',
  },
  'perp-cancel-v0-order': {
    zh: '确认撤销这张{v0}单？',
    en: 'Cancel this {v0} order?',
  },
  'perp-both-legs-sit-one-exchange-order': {
    zh: '这是一张单上的两条腿，撤销会把它们一起撤掉，之后这个仓位在两个方向上都没有保护。',
    en: 'Both legs sit on one exchange order — canceling removes them together, leaving this position unprotected in both directions.',
  },
  'perp-v0-trigger-price': { zh: '{v0}触发价', en: '{v0} trigger price' },
  'perp-protective-order-just-changed-elsewhere-close': {
    zh: '这张保护单刚刚在别处被改过，请关掉重开以免覆盖新值。',
    en: 'This protective order was just changed elsewhere — close and reopen so you do not overwrite the new values.',
  },
  'perp-no-trailing-orders': {
    zh: '当前没有移动/追踪委托',
    en: 'No trailing orders',
  },
  'perp-state-cannot-confirmed-no-data-please': {
    zh: '状态无法确认：数据未取到，请稍后重试',
    en: 'State cannot be confirmed: no data — please try again shortly',
  },
  'perp-no-data-from-exchange-so-actions': {
    zh: '该交易所数据未取到，状态确认前暂不可操作',
    en: 'No data from this exchange, so actions are unavailable until the state is confirmed',
  },
  'perp-last-reconciled-v0': {
    zh: ' · 上次对账 {v0}',
    en: ' · last reconciled {v0}',
  },
  'perp-syncing': { zh: '同步中…', en: 'Syncing…' },
  'perp-sync': { zh: '同步', en: 'Sync' },
  // Accessible names for the two scroll arrows (ScrollXHints) on the
  // horizontally scrolling position / order tables; not shown in the UI
  'perp-scroll-left': { zh: '向左滚动', en: 'Scroll left' },
  'perp-scroll-right': { zh: '向右滚动', en: 'Scroll right' },
  // The group below (not synced yet / updated at / countdown / x seconds
  // ago) is shared by components/sync-countdown, and the options panel
  // header uses the same copy too — different wording on the two panels
  // would suggest two different things
  'perp-not-synced-yet': { zh: '尚未同步', en: 'Not synced yet' },
  'perp-updated-v0': { zh: '更新于 {v0}', en: 'Updated {v0}' },
  'perp-updates-sec': { zh: '{sec}s 后更新', en: 'Updates in {sec}s' },
  'perp-updating': { zh: '更新中…', en: 'Updating…' },
  'perp-sec-ago': { zh: '{sec} 秒前', en: '{sec}s ago' },
  'perp-min-min-ago': { zh: '{min} 分钟前', en: '{min} min ago' },
  'perp-exchange': { zh: '交易所', en: 'Exchange' },

  'perp-demo': { zh: '（模拟盘）', en: ' (demo)' },
  'perp-index-price': { zh: '指数价', en: 'Index price' },
  'perp-not-supported-exchange': {
    zh: '该交易所不支持',
    en: 'not supported on this exchange',
  },
  'perp-size-base': { zh: '数量 ({base})', en: 'Size ({base})' },
  'perp-position-size-base': {
    zh: '持仓量 ({base})',
    en: 'Position size ({base})',
  },
  // "未实现盈亏 (回报率)" (Unrealized PnL (ROE)) is the positions table's
  // merged column header, built like "成交数量 | 委托数量" (Filled size |
  // order size) below: left and right of the pipe map to the cell's top and
  // bottom lines
  'perp-unrealized-pnl-roe': {
    zh: '未实现盈亏 (回报率)',
    en: 'Unrealized P&L (ROE)',
  },
  // This number is an average over multiple fills, not the price of any
  // single opening, hence "持仓均价" (average position price) rather than
  // "开仓均价" (average entry price). The perp and option position tables,
  // both close dialogs and the position management page share this entry —
  // the same number named two ways on adjacent screens is worse than not
  // changing it.
  'perp-avg-entry-price': { zh: '持仓均价', en: 'Entry price' },
  // The right half of the merged header "持仓均价 | 标记价格" (Entry price |
  // mark price): both places are "标记价格" in Chinese, but in English it's
  // lowercase after the pipe (built like "Filled size | order size"),
  // colliding with the sentence-initial 'Mark price' elsewhere, hence a
  // context key
  'perp-mark-price-merged-header': { zh: '标记价格', en: 'mark price' },
  // —— Notes on four field labels in "当前仓位" (Positions) (dotted
  // underline, see LabelHint). On card labels on small screens and on column
  // headers on wide screens; the same copy at both breakpoints ——
  'perp-entry-price-average-price-position-which': {
    zh: '持仓均价：持仓的平均价格，可能由多次交易产生',
    en: 'Entry price: the average price of the position, which can come from several trades.',
  },
  'perp-mark-price-derived-from-live-index': {
    zh: '标记价格由实时指数价格和即将到来的资金费率决定，反映该合约当前的合理价格。标记价格用于计算仓位浮动盈亏和强平触发。',
    en: 'The mark price is derived from the live index price and the upcoming funding rate, and represents the fair price of the contract. It is what unrealized P&L and liquidation are calculated from.',
  },
  'perp-estimated-price-which-maintenance-margin-ratio': {
    zh: '基于当前资金，当 MMR 达到 100% 时的估算强平价格。预估强平价可能会发生变化，实际强平/减仓触发以 MMR 大于 100% 为准。',
    en: 'The estimated price at which the maintenance margin ratio (MMR) reaches 100%, based on your current funds. It moves as your funds and the position change; actual liquidation or auto-deleveraging is triggered once MMR goes above 100%.',
  },
  'perp-margin-entry-price-position-size-leverage': {
    zh: '保证金 = 持仓均价 × 持仓数量 ÷ 杠杆倍数 + 预留手续费 + 手动增减保证金',
    en: 'Margin = entry price × position size ÷ leverage + reserved fees + margin you have added or removed by hand',
  },
  'perp-roe-unrealized-pnl-initial-margin': {
    zh: '回报率 = 未实现盈亏 ÷ 初始保证金，初始保证金 = 持仓均价 × 持仓数量 ÷ 杠杆 ÷ 保证金币指数价格',
    en: 'ROE = unrealized P&L ÷ initial margin, where initial margin = entry price × position size ÷ leverage ÷ the index price of the margin coin.',
  },
  // The extra tier in the ROE popover: the exchange's ROE is gross — fees
  // have already been deducted from the account but aren't in that
  // percentage
  'perp-after-fees': { zh: '扣手续费后', en: 'After fees' },

  'perp-these-fees-actually-charged-opening-any': {
    zh: '手续费是开仓与已平部分实付的那笔；剩余仓位平仓时还要再付一笔，尚未发生，不计入。',
    en: 'These are the fees actually charged on the opening and on any part already closed. Closing the rest will cost another fee, which has not happened yet and is not included.',
  },
  'perp-coins-held': { zh: '持仓币数', en: 'Coins held' },
  'perp-position-value': { zh: '持仓价值', en: 'Position value' },
  // Realized PnL breakdown (same basis as the popover of the same name on
  // both exchanges' app position pages)
  'perp-closed-pnl': { zh: '平仓收益', en: 'Closed P&L' },
  'perp-funding': { zh: '资金费用', en: 'Funding' },
  'perp-other': { zh: '其他', en: 'Other' },
  'perp-realized-pnl-closed-pnl': {
    zh: '已实现盈亏 = 平仓收益 + 资金费用 + 手续费',
    en: 'Realized P&L = closed P&L + funding + fees',
  },
  // The two-item version for the options table (same breakdown component,
  // see realizedPnlBreakdown): options have no funding fee, so that row is
  // always 0, and listing it would only suggest options charge funding too
  'perp-realized-pnl-closed-pnl-fees': {
    zh: '已实现盈亏 = 平仓收益 + 手续费',
    en: 'Realized P&L = closed P&L + fees',
  },
  'perp-order-size-col': { zh: '委托数量', en: 'Order size' },
  'perp-filled-size-order-size': {
    zh: '成交数量 | 委托数量',
    en: 'Filled size | order size',
  },
  // Tooltips for the pencil icons next to values (see AmendIconButton): one
  // sentence per column, saying which value clicking edits
  'perp-edit-order-price': { zh: '修改委托价', en: 'Edit order price' },
  'perp-edit-order-size': { zh: '修改委托数量', en: 'Edit order size' },
  'perp-add-tp-sl': { zh: '添加止盈止损', en: 'Add TP/SL' },
  'perp-bitget-does-not-yet-support-managing': {
    zh: 'Bitget 暂不支持通过 API 管理该类型委托的止盈止损，所以这里既读不到、也改不了。你在 Bitget App 里设过的止盈止损仍然有效，请以 App 显示为准。',
    en: 'Bitget does not yet support managing TP/SL on this order type through the API, so it can be neither read nor changed here. Any TP/SL you set in the Bitget app is still in force — go by what the app shows.',
  },
  'perp-filled-value-order-value': {
    zh: '成交价值 | 委托价值',
    en: 'Filled value | order value',
  },
  'perp-tp-sl-trigger-price': {
    zh: '止盈/止损触发价',
    en: 'TP/SL trigger price',
  },
  'perp-tp-sl-order-price': { zh: '止盈/止损委托价', en: 'TP/SL order price' },
  // —— "当前委托" (Open orders) small-screen cards (see OrderCard): per-leg
  // field labels and the "⋯" menu ——
  'perp-tp-order-price': { zh: '止盈委托价', en: 'TP order price' },
  'perp-sl-order-price': { zh: '止损委托价', en: 'SL order price' },
  'perp-filled-size-base': {
    zh: '成交数量 ({base})',
    en: 'Filled size ({base})',
  },
  'perp-more-actions': { zh: '更多操作', en: 'More actions' },
  'perp-ratio-size': { zh: '比例/数量', en: 'Ratio / size' },
  // —— Columns unique to the "计划委托" (Plan orders) subtab (see
  // PLAN_ORDER_COLS) ——
  'perp-trigger-price': { zh: '触发价格', en: 'Trigger price' },
  'perp-order-value': { zh: '委托价值', en: 'Order value' },
  'perp-order-size-base': {
    zh: '委托数量 ({base})',
    en: 'Order size ({base})',
  },
  // The three short names in parentheses after the trigger price: "722 USDT
  // (指数)" (Index). Not "指数价" (index price), because it directly follows
  // a price, and another "价" (price) would read as two prices
  'perp-last': { zh: '最新', en: 'Last' },
  'perp-mark': { zh: '标记', en: 'Mark' },
  'perp-index': { zh: '指数', en: 'Index' },
  // Plan orders have only two statuses (the list shows only working orders
  // anyway): paused is set by the exchange
  'perp-waiting': { zh: '待触发', en: 'Waiting' },
  'perp-status': { zh: '订单状态', en: 'Status' },
  'perp-time': { zh: '时间', en: 'Time' },
  'perp-filled-done': { zh: '已成交', en: 'Filled' },
  'perp-resting': { zh: '挂单中', en: 'Resting' },
  'perp-unconfirmed': { zh: '待确认', en: 'Unconfirmed' },
  'perp-isolated': { zh: ' 逐仓', en: ' isolated' },
  'perp-cross': { zh: ' 全仓', en: ' cross' },
  'perp-reduce-only': { zh: ' · 只减仓', en: ' · reduce-only' },

  // —— Close / reverse ——
  'perp-close-reduce': { zh: '平仓/减仓', en: 'Close / reduce' },
  'perp-market-close': { zh: '市价平仓', en: 'Market close' },
  'perp-limit-close': { zh: '限价平仓', en: 'Limit close' },
  'perp-close-fill-break-even': { zh: '保本价', en: 'Break-even' },
  'perp-close-break-even-hint': {
    zh: '交易所给的（含手续费），按最小价格单位取到不亏的一侧',
    en: "Exchange's price incl. fees, rounded to the tick on the no-loss side",
  },
  'perp-close-break-even-unavailable': {
    zh: '交易所没有返回这个仓位的保本价',
    en: 'The exchange gave no break-even price for this position',
  },
  // A limit close already on the far side of the book (#1994 follow-up). Said
  // by side — "past the fill price" read as "above it" for a long's sell
  'perp-close-limit-crosses-long-book': {
    zh: '低于当前买一价（约 {v0}）：会立即按盘口价卖出平仓，不挂单等待；成交价不低于你填的价',
    en: 'Below the current bid (about {v0}): sells now against the book instead of resting; fills no lower than your price',
  },
  'perp-close-limit-crosses-long-mark': {
    zh: '低于当前标记价（约 {v0}）：会立即按盘口价卖出平仓，不挂单等待；成交价不低于你填的价',
    en: 'Below the current mark price (about {v0}): sells now against the book instead of resting; fills no lower than your price',
  },
  'perp-close-limit-crosses-short-book': {
    zh: '高于当前卖一价（约 {v0}）：会立即按盘口价买入平仓，不挂单等待；成交价不高于你填的价',
    en: 'Above the current ask (about {v0}): buys back now against the book instead of resting; fills no higher than your price',
  },
  'perp-close-limit-crosses-short-mark': {
    zh: '高于当前标记价（约 {v0}）：会立即按盘口价买入平仓，不挂单等待；成交价不高于你填的价',
    en: 'Above the current mark price (about {v0}): buys back now against the book instead of resting; fills no higher than your price',
  },
  'perp-close-break-even-now-long': {
    zh: '当前价（约 {v0}）高于保本价：会立即按盘口价卖出平仓，成交价不低于保本价。想等价格回落到保本价再平仓，请设保本止损',
    en: 'The price (about {v0}) is above break-even: sells now against the book, no lower than break-even. To close only when price falls back to break-even, set a break-even stop',
  },
  'perp-close-break-even-now-short': {
    zh: '当前价（约 {v0}）低于保本价：会立即按盘口价买入平仓，成交价不高于保本价。想等价格反弹到保本价再平仓，请设保本止损',
    en: 'The price (about {v0}) is below break-even: buys back now against the book, no higher than break-even. To close only when price rises back to break-even, set a break-even stop',
  },
  'perp-close-all-break-even-now-long': {
    zh: '保本全平：当前价高于保本价 {v0}，会立即按盘口价卖出平仓，成交价不低于保本价',
    en: 'Break-even close: the price is above break-even {v0}, so it sells now against the book, no lower than break-even',
  },
  'perp-close-all-break-even-now-short': {
    zh: '保本全平：当前价低于保本价 {v0}，会立即按盘口价买入平仓，成交价不高于保本价',
    en: 'Break-even close: the price is below break-even {v0}, so it buys back now against the book, no higher than break-even',
  },
  'perp-close-price-source': { zh: '委托价来源', en: 'Price source' },
  'perp-close-price-custom': { zh: '自定义', en: 'Custom' },
  'perp-close-est-book-price': {
    zh: '盘口价（约）',
    en: 'Book price (approx.)',
  },
  'perp-close-est-book-note': {
    zh: '限价已越过当前可成交价，会立即成交：按当前盘口价估算；不含手续费与资金费',
    en: 'The limit is past the current fill price and fills now: estimated at the current book price. Fees and funding not included.',
  },
  'perp-close-all-market': { zh: '市价全平', en: 'Close all at market' },
  'perp-close-all-break-even': {
    zh: '保本全平',
    en: 'Close all at break-even',
  },
  'perp-close-all-break-even-rest': {
    zh: '保本全平：按保本价 {v0} 挂只减仓限价单，价格回到保本价时成交',
    en: 'Break-even close: rests a reduce-only limit at break-even {v0}, filling when price comes back to it',
  },
  'perp-close-position': { zh: '确认平仓', en: 'Close position' },
  'perp-takes-opposing-quote-ioc-fills-what': {
    zh: '以对手价吃单（IOC）：成交多少算多少，剩余立即撤销，不会在盘口留残单。',
    en: 'Takes the opposing quote (IOC): it fills what it can and cancels the rest immediately, leaving nothing resting in the book.',
  },
  'perp-reverse': { zh: '反手', en: 'Reverse' },
  'perp-reversing': { zh: '反手中…', en: 'Reversing…' },
  'perp-after-reversing': { zh: '反手后', en: 'After reversing' },
  'perp-current-side': { zh: '当前方向', en: 'Current side' },
  'perp-position-size': { zh: '持仓数量', en: 'Position size' },
  'perp-reverse-position': {
    zh: '确认反手该仓位？',
    en: 'Reverse this position?',
  },
  'perp-close-whole-position-market': {
    zh: '确认市价全平该仓位？',
    en: 'Close this whole position at market?',
  },
  'perp-close-whole-position-break-even': {
    zh: '确认保本全平该仓位？',
    en: 'Close this whole position at break-even?',
  },
  'perp-closes-current-position-against-book-then': {
    zh: '先按盘口平掉当前仓位，再以同等数量开出反方向仓位。两笔都是市价成交，成交价随盘口滑动，敞口方向会就此翻转。',
    en: 'Closes the current position against the book, then opens the same size in the opposite direction. Both legs fill at market, prices slip with the book, and your exposure flips direction.',
  },
  'perp-closes-whole-position-against-book-right': {
    zh: '按盘口即时平掉全部持仓，成交价随盘口滑动，未成交部分自动撤销。',
    en: 'Closes the whole position against the book right away. Prices slip with the book, and anything unfilled is canceled.',
  },
  'perp-not-now': { zh: '再想想', en: 'Not now' },
  'perp-reverse-confirm': { zh: '确定反手', en: 'Reverse' },
  'perp-close-all': { zh: '确定全平', en: 'Close it all' },

  // —— Amend ——
  'perp-amending-alternative-cancel-replace-once-exchange': {
    zh: '改单是撤旧发新之外的另一条路：交易所受理后原委托号不变，排队优先级按 新价重排。已成交部分不受影响。',
    en: 'Amending is the alternative to cancel-and-replace: once the exchange accepts it the order id stays the same, and queue priority is re-established at the new price. Anything already filled is unaffected.',
  },
  'perp-size-step-lotsize-base': {
    zh: ' · 数量步进 {lotSize} {base}',
    en: ' · size step {lotSize} {base}',
  },
  'perp-price-ticksize': {
    zh: '（价格 {tickSize}）',
    en: ' (price {tickSize})',
  },
  'perp-same-current-order': {
    zh: '与原委托相同',
    en: 'Same as the current order',
  },
  'perp-nothing-changed': { zh: '未修改任何参数', en: 'Nothing was changed' },
  'perp-fill-in-order-price': {
    zh: '请填写委托价',
    en: 'Enter an order price',
  },
  'perp-new-trigger-price-relative-current-price': {
    zh: '新触发价与现价的 相对位置',
    en: 'the new trigger price relative to the current price',
  },
  'perp-reduce-only-protective-order-keeps-resting': {
    zh: '这是一张只减仓的保护单：改单期间它一直挂着，改失败也不会撤掉。',
    en: 'This is a reduce-only protective order: it keeps resting while you amend, and a failed amendment does not pull it.',
  },
  'perp-executes-market-after-trigger-so-there': {
    zh: '触发后市价执行，没有委托价可改。',
    en: 'It executes at market after the trigger, so there is no order price to amend.',
  },
  'perp-once-snapped-contracts-steps-everything-matches': {
    zh: '按该合约的步进对齐之后，各项都与原委托相同，交易所不接受无变化的 改单。请至少调整一档。',
    en: "Once snapped to this contract's steps everything matches the current order, and the exchange refuses a no-op amendment. Change it by at least one step.",
  },
  'perp-orders-state-exchange-unconfirmed-please-try': {
    zh: '该委托的交易所状态未确认，请稍后重试',
    en: "This order's state on the exchange is unconfirmed — please try again shortly",
  },

  // —— Protection status ——
  'perp-staged-trailing-tp-sl-monitored-fired': {
    zh: '分批/移动止盈止损由本平台监控触发（条件单），交易所侧看不到这些挂单；状态以本平台为准。',
    en: 'Staged and trailing TP/SL are monitored and fired by Hoko as conditional orders. None of it is visible on the exchange, and Hoko is authoritative for their state.',
  },
  'perp-monitored-fired-hoko-engine-conditional-order': {
    zh: '由本平台监控触发（engine 条件单），交易所侧看不到这张挂单；状态以本平台为准。',
    en: 'Monitored and fired by Hoko (an engine conditional order). It is not visible on the exchange, and Hoko is authoritative for its state.',
  },
  'perp-hoko-monitored': { zh: '平台监控', en: 'Hoko-monitored' },
  'perp-protection-not-placed': {
    zh: '保护未挂出',
    en: 'Protection not placed',
  },
  'perp-some-protection-not-placed': {
    zh: '部分保护未挂出',
    en: 'Some protection not placed',
  },
  'perp-v0-requested-when-order-placed-but': {
    zh: '下单时申报了{v0}，但平台侧条件单未能创建——此刻这张单没有该方向的保护。请到仓位上补挂。',
    en: '{v0} was requested when the order was placed, but the Hoko-side conditional order could not be created — this order currently has no protection on that side. Add it from the position.',
  },
  'perp-v0-requested-when-order-placed-but-reading': {
    zh: '下单时申报了{v0}，但回读交易所时没有查到这些保护腿——此刻这张单没有该方向的保护。可撤单重下，或到交易所侧补挂。',
    en: '{v0} was requested when the order was placed, but reading back from the exchange found no such legs — this order currently has no protection on that side. Cancel and re-place, or add it on the exchange.',
  },
  'perp-v0-requested-when-order-placed-but-does': {
    zh: '下单时申报了{v0}，但交易所的在途计划委托里读不到——触发后不会有该方向的保护。建议撤单重挂。',
    en: "{v0} was requested when the order was placed, but it does not appear among the exchange's trigger orders in flight — there will be no protection on that side once it fires. Cancel and place it again.",
  },
  'perp-exchange-has-paused-trigger-order-so': {
    zh: '交易所已将该计划委托置为暂停状态，当前不会触发',
    en: 'The exchange has paused this trigger order, so it will not fire',
  },
  'perp-break-even-level': { zh: '（保本线）', en: ' (break-even level)' },
  'perp-pct-retracement': { zh: '回撤 {pct}%', en: '{pct}% retracement' },
  'perp-v0-retracement': { zh: '回撤 {v0}', en: '{v0} retracement' },
  'perp-break-even-floor-v0': {
    zh: ' · 保本线 {v0}',
    en: ' · break-even floor {v0}',
  },
  'perp-cb-activates-v1-floornote': {
    zh: '{cb} · 激活价 {v1}{floorNote}',
    en: '{cb} · activates at {v1}{floorNote}',
  },
  'perp-cb-extreme-v1-v2-v3': {
    zh: '{cb} · 极值 {v1} → {v2}{v3}',
    en: '{cb} · extreme {v1} → {v2}{v3}',
  },
  // Cells in the "移动/追踪委托" (Trailing orders) tab: trail offset = the
  // pullback the user set; peak = the price tracked after activation;
  // breakeven line = the one raised by the breakeven ratchet that's
  // currently more protective than the pullback line
  'perp-trail-offset': { zh: '追踪幅度', en: 'Trail offset' },
  'perp-peak': { zh: '极值', en: 'Peak' },
  'perp-break-even': { zh: '保本线', en: 'break-even' },
  // The trailing leg's hard stop line (#225): alongside the breakeven line,
  // whichever exits earlier is labeled
  'perp-hard-stop': { zh: '硬止损', en: 'hard stop' },
  'perp-hard-stop-paren': { zh: '（硬止损）', en: ' (hard stop)' },
  'perp-hard-stop-v0': { zh: ' · 硬止损 {v0}', en: ' · hard stop {v0}' },
  'perp-pending-activation': { zh: '待激活', en: 'Pending activation' },
  'perp-executing': { zh: '执行中', en: 'Executing' },
  'perp-waiting-activate': { zh: '等待激活', en: 'Waiting to activate' },
  // —— Whole sentences with embedded links / values ——
  'perp-entry-v0': { zh: '开仓 {v0}', en: 'Entry {v0}' },
  'perp-liquidation-v0': { zh: '强平 {v0}', en: 'Liquidation {v0}' },
  // —— Trading on the chart (#942) ——
  // Right-click / ⊕ items, split by the clicked price (#1154, after MT5):
  // below the current price limit-long + stop-short, above limit-short +
  // stop-long
  // Buttons on the draft line of a chart-picked order (#1039 chart-pick-line)
  'perp-chart-draft-confirm': { zh: '确认', en: 'Confirm' },
  'perp-chart-draft-discard': { zh: '放弃', en: 'Discard' },
  // Dragging a draft line to where its order type can't go: it snaps back
  // Dragging a plan line across the current price (planDragAmend): refused,
  // the exchange would re-infer the opposite trigger direction
  'perp-chart-plan-drag-crossed': {
    zh: '触发价不能拖到当前价另一侧（会把触发方向反过来），已退回',
    en: "The trigger can't cross the current price (that reverses its direction) — moved back",
  },
  'perp-chart-plan-drag-no-ref': {
    zh: '取不到当前价，无法确认触发方向，已退回',
    en: "Current price unavailable, can't check the trigger direction — moved back",
  },
  'perp-chart-draft-must-be-above-v0': {
    zh: '{v0}只能挂在当前价上方，已退回原价',
    en: '{v0} must sit above the current price — moved back',
  },
  'perp-chart-draft-must-be-below-v0': {
    zh: '{v0}只能挂在当前价下方，已退回原价',
    en: '{v0} must sit below the current price — moved back',
  },
  'perp-chart-draft-too-close-v0': {
    zh: '{v0}离当前价不到一档，已退回原价',
    en: '{v0} is within one tick of the current price — moved back',
  },
  // TP / SL dragged out of a draft line: judged against the draft's anchor —
  // a stop's trigger price, a limit's limit price (the legs exist only once
  // the order fills). {v0} is one of the two anchor names below
  'perp-chart-draft-anchor-trigger': { zh: '触发价', en: 'the trigger price' },
  'perp-chart-draft-anchor-limit': { zh: '限价', en: 'the limit price' },
  'perp-chart-draft-long-tp-above-v0': {
    zh: '开多的止盈需高于{v0}',
    en: 'A long TP must be above {v0}',
  },
  'perp-chart-draft-long-sl-below-v0': {
    zh: '开多的止损需低于{v0}',
    en: 'A long SL must be below {v0}',
  },
  'perp-chart-draft-short-tp-below-v0': {
    zh: '开空的止盈需低于{v0}',
    en: 'A short TP must be below {v0}',
  },
  'perp-chart-draft-short-sl-above-v0': {
    zh: '开空的止损需高于{v0}',
    en: 'A short SL must be above {v0}',
  },
  'perp-chart-draft-leg-dropped-v0-v1': {
    zh: '{v0}已在新{v1}的另一侧，已移除',
    en: '{v0} is now on the wrong side of {v1} — removed',
  },
  'perp-chart-draft-tp-title': {
    zh: '拖动以设置止盈，确认时随单带上',
    en: 'Drag to set a take-profit, placed with the order on Confirm',
  },
  'perp-chart-draft-sl-title': {
    zh: '拖动以设置止损，确认时随单带上',
    en: 'Drag to set a stop-loss, placed with the order on Confirm',
  },
  // Draft line under the risk preset (#1819, 交易设置 › 预设): size from the
  // loss amount, and the guards. {v0} / {v1} carry their unit
  'perp-chart-draft-risk-size-v0-v1': {
    zh: '{v0}（按止损金额 {v1} 计算）',
    en: '{v0} (sized from the {v1} loss amount)',
  },
  // Margin a draft / picked order ties up once filled: notional ÷ leverage,
  // fees not included. {v0} carries its unit
  'perp-chart-margin-approx-v0': {
    zh: '保证金 ≈ {v0}',
    en: 'Margin ≈ {v0}',
  },
  // A draft's size past max-open (2026-12-04): shown on the dragged SL and
  // the draft line in place of the plain margin
  'perp-chart-draft-margin-short-v0-v1-v2': {
    zh: '保证金不足：需 ≈ {v0}，可用 {v1}（最多可开 {v2}）',
    en: 'Not enough margin: needs ≈ {v0}, {v1} available (max {v2})',
  },
  // An SL released in the over-margin band snaps back (2026-12-04) — moved,
  // dragged out, or brought by a first TP, hence "this drag"; {v0} is the
  // shortfall line above
  'perp-chart-draft-margin-short-drop-v0': {
    zh: '{v0}，已撤回这次拖动。请把止损放远一些',
    en: '{v0}. This drag was undone — place the stop farther',
  },
  'perp-chart-draft-margin-short-max-v0': {
    zh: '保证金不足：最多可开 {v0}',
    en: 'Not enough margin: max {v0}',
  },
  'perp-chart-draft-risk-size-label-v0': {
    zh: '数量 {v0}',
    en: 'Size {v0}',
  },
  'perp-chart-draft-risk-sized-v0-v1': {
    zh: '数量 {v0} 按止损金额 {v1} 计算（不含滑点，手续费按交易设置）',
    en: 'Size {v0} sized from the {v1} loss amount (slippage not included; fees per Trade settings)',
  },
  'perp-chart-draft-risk-below-min-v0-v1': {
    zh: '按止损金额算出的数量 {v0} 低于最小下单量 {v1}，不能确认。请把止损放近，或调大止损金额',
    en: 'The size from the loss amount, {v0}, is below the minimum order size of {v1} — can’t confirm. Move the stop closer, or raise the loss amount',
  },
  'perp-chart-draft-risk-above-max-v0-v1': {
    zh: '按止损金额算出的数量 {v0} 超过最多可开 {v1}，不能确认。请把止损放远，或调小止损金额',
    en: 'The size from the loss amount, {v0}, exceeds the most you can open, {v1} — can’t confirm. Move the stop farther, or lower the loss amount',
  },
  'perp-chart-draft-risk-beyond-liq-v0': {
    zh: '越过预估强平价 {v0}，不能确认',
    en: 'Beyond the est. liquidation price {v0} — can’t confirm',
  },
  'perp-chart-draft-risk-beyond-liq-cross-v0': {
    zh: '越过预估强平价 {v0}（全仓随权益变动，仅提示）',
    en: 'Beyond the est. liquidation price {v0} (cross: moves with equity, warning only)',
  },
  'perp-chart-draft-no-ref': {
    zh: '取不到当前价，无法判断能否挂在这里，已退回原价',
    en: 'Current price unavailable, so this price can’t be checked — moved back',
  },
  'perp-chart-draft-not-ready': {
    zh: '下单所需的信息还没取到，没有下单，请稍后再选一次',
    en: 'Order details aren’t loaded yet — nothing was placed. Pick it again in a moment',
  },
  'perp-chart-pick-buy-limit': { zh: '限价开多', en: 'Buy Limit' },
  'perp-chart-pick-sell-limit': { zh: '限价开空', en: 'Sell Limit' },
  'perp-chart-pick-buy-stop': { zh: '突破开多', en: 'Buy Stop' },
  'perp-chart-pick-sell-stop': { zh: '跌破开空', en: 'Sell Stop' },
  'perp-chart-pick-buy-stop-limit': {
    zh: '突破开多（限价）',
    en: 'Buy Stop Limit',
  },
  'perp-chart-pick-sell-stop-limit': {
    zh: '跌破开空（限价）',
    en: 'Sell Stop Limit',
  },
  // Confirm dialog of an order picked on the chart (#1154)
  'perp-chart-pick-confirm-v0': { zh: '确认{v0}', en: 'Confirm {v0}' },
  'perp-chart-pick-row-trigger': { zh: '触发条件', en: 'Trigger' },
  'perp-chart-pick-row-limit': { zh: '触发后限价', en: 'Limit price' },
  'perp-chart-pick-slippage-v0': { zh: '滑点 {v0}', en: 'slippage {v0}' },
  'perp-chart-pick-slippage-v0-capped-at-v1': {
    zh: '滑点 {v0}，超出交易所限价范围，按 {v1}',
    en: "slippage {v0}, capped at the exchange's {v1} limit",
  },
  // {link} opens 交易设置 › 预设 over the confirm (#1830)
  'perp-chart-pick-stop-limit-hint': {
    zh: '触发后按限价挂单，成交价不会差于限价；行情跳过限价时可能不成交，会挂在委托表里。滑点在{link}里改',
    en: 'Rests a limit once triggered: never fills worse than the limit, but may not fill if the price gaps past it (it then stays in Open orders). Change the slippage in {link}',
  },
  'perp-chart-pick-settings-presets': {
    zh: '「交易设置 › 预设」',
    en: 'Trade settings › Presets',
  },
  'perp-chart-pick-no-limit-price': {
    zh: '触发价太低，算不出限价，请用突破 / 跌破（市价）',
    en: 'Trigger too low for a limit price; use the market stop',
  },
  'perp-chart-pick-stop-hint': {
    zh: '触发后按市价成交，可能有滑点；挂单在委托表「计划委托」与图上可撤',
    en: 'Executes at market once triggered and may slip; cancel it from the Trigger orders tab or the chart',
  },
  'perp-chart-pick-min-size': { zh: '最小下单量', en: 'minimum size' },
  // A chart order sized by the market order bar's loss amount (#1974):
  // "0.0078 BTC（亏 10 USDT）". {v0} size with base, {v1} amount with quote
  'perp-chart-pick-loss-size-v0-v1': {
    zh: '{v0}（亏 {v1}）',
    en: '{v0} (lose {v1})',
  },
  'perp-chart-pick-loss-v0': { zh: '亏 {v0}', en: 'lose {v0}' },
  // Placing an order from the long / short position drawing (#2077)
  'perp-chart-position-order': { zh: '下单', en: 'Place order' },
  'perp-chart-position-order-buy-market': { zh: '市价开多', en: 'Buy Market' },
  'perp-chart-position-order-sell-market': {
    zh: '市价开空',
    en: 'Sell Market',
  },
  'perp-chart-position-order-none': {
    zh: '取不到当前价，暂时不能按这个仓位下单',
    en: 'Current price unavailable — can’t place this position yet',
  },
  'perp-chart-position-order-invalid': {
    zh: '这个仓位的止损、止盈在入场价同一侧或贴着入场价，无法下单',
    en: 'This position’s stop and target must sit on either side of the entry',
  },
  'perp-chart-position-order-past-stop': {
    zh: '现价已越过止损价，市价开仓会立即止损',
    en: 'The price is already past the stop — a market entry would stop out at once',
  },
  'perp-chart-position-order-past-target': {
    zh: '现价已越过止盈价，市价开仓会立即止盈',
    en: 'The price is already past the target — a market entry would take profit at once',
  },
  'perp-chart-position-order-over-slippage-v0-v1': {
    zh: '现价已偏离入场价 {v0}，超过滑点 {v1}，没有下单',
    en: 'The price is {v0} past the entry, beyond the {v1} slippage — not placed',
  },
  'perp-chart-position-order-confirm-v0': {
    zh: '确认{v0}',
    en: 'Confirm {v0}',
  },
  'perp-chart-position-order-hint': {
    zh: '按图上的仓位下单：数量 = 画线的亏损额 ÷ 止损距离，止盈止损按画线的价格随单挂上',
    en: 'From the position on the chart: size = the drawing’s loss ÷ the stop distance; its stop and target ride with the order',
  },
  'perp-chart-position-order-market-hint': {
    zh: '市价成交，按当前价算数量；止盈止损按标记价换算后挂到画线的价格，成交价偏离时会差一点',
    en: 'Fills at market, sized at the current price; the stop and target are converted from the mark price and may land slightly off if the fill differs',
  },
  // The position drawing's reward:risk row in its ⚙ panel (#2117)
  'perp-chart-position-rr': { zh: '盈亏比（R:R）', en: 'Reward:risk (R:R)' },
  // A position template's key, one-click placement (#2117). {v0} R:R
  'perp-chart-position-one-click-long-v0': {
    zh: '点击图表放置多头仓位（R:R {v0}），Esc 取消',
    en: 'Click the chart to place a long position (R:R {v0}) — Esc cancels',
  },
  'perp-chart-position-one-click-short-v0': {
    zh: '点击图表放置空头仓位（R:R {v0}），Esc 取消',
    en: 'Click the chart to place a short position (R:R {v0}) — Esc cancels',
  },
  'perp-chart-position-one-click-no-leverage': {
    zh: '还没读到这个合约的杠杆，算不出止损距离：改为两次点击放置',
    en: 'This contract’s leverage isn’t known yet, so the stop distance can’t be worked out — place it with two clicks instead',
  },
  // {v0} why there's no ATR (perp-loss-atr-*)
  'perp-chart-position-one-click-atr-v0': {
    zh: '{v0}。改为两次点击放置',
    en: '{v0} — place it with two clicks instead',
  },
  'perp-chart-position-one-click-invalid': {
    zh: '按交易设置的止损距离算不出这个仓位的止损 / 止盈：改为两次点击放置',
    en: 'The trade settings’ stop distance can’t make this position’s stop / target — place it with two clicks instead',
  },
  'perp-chart-position-order-row-entry': {
    zh: '画线入场价',
    en: 'Drawn entry',
  },
  'perp-chart-position-order-row-tp': { zh: '止盈', en: 'Take profit' },
  'perp-chart-position-order-row-sl': { zh: '止损', en: 'Stop loss' },
  // The same bar on the Loss unit with a percentage tier picked (#1976):
  // the size is the tier's, the legs are still attached
  'perp-chart-pick-loss-legs-hint': {
    zh: '市价下单浮窗是「亏损额」单位：数量按浮窗选的百分比档，止损按交易设置的止损距离、止盈按盈亏比随单挂上',
    en: 'The market order bar is on the Loss unit: the size is the percentage picked there, with a stop at the Trade settings’ distance and a take profit at the reward:risk attached',
  },
  // A draft line that can't be drawn with its legs under the Loss unit
  // (#1976): {v0} the reason
  'perp-chart-draft-atr-v0': {
    zh: '止损带不出来，这次操作没有生效：{v0}',
    en: 'The stop can’t be placed, so nothing was changed: {v0}',
  },
  'perp-chart-draft-loss-plain-v0': {
    zh: '待确认线没带上止损止盈：{v0}',
    en: 'The draft line has no stop or take profit: {v0}',
  },
  'perp-chart-pick-loss-hint': {
    zh: '市价下单浮窗是「亏损额」单位：数量按亏损额与止损距离算出，止损按交易设置的止损距离、止盈按盈亏比随单挂上（不含滑点，手续费按交易设置）',
    en: 'The market order bar is on the Loss unit: the size is worked out from the loss and the stop distance, with a stop at the Trade settings’ distance and a take profit at the reward:risk attached (slippage excluded; fees per Trade settings)',
  },
  // Bitget can't attach TP/SL to a plan order: the platform places them once
  // it fills (#1974)
  'perp-chart-pick-loss-platform-tpsl': {
    zh: 'Bitget 的计划委托不能随单带止盈止损：成交后由 Hoko 平台挂上，成交到挂上之间有短暂空窗',
    en: 'Bitget can’t attach TP/SL to a plan order: Hoko places them once it fills, leaving a brief gap between the fill and the legs',
  },
  'perp-chart-pick-min-size-hint': {
    zh: '市价下单浮窗里没有填数量，按合约最小下单量下单',
    en: 'No size in the market order bar, so this uses the contract’s minimum size',
  },
  'perp-chart-stop-price-crossed': {
    zh: '价格已越过触发价，未下单。请换个价位，或用市价下单',
    en: 'The price already passed the trigger; not placed. Pick another price or trade at market',
  },
  // ⊕ menu with no item to offer: the click sits on the current price, or
  // the chart hasn't loaded a price yet
  'perp-chart-draw-hline': { zh: '绘制水平线', en: 'Draw horizontal line' },
  'perp-chart-draw-hline-v0': {
    zh: '在 {v0} 绘制水平线',
    en: 'Draw horizontal line at {v0}',
  },
  'perp-chart-pick-unavailable': {
    zh: '此价贴着现价或现价未取到，换个价位',
    en: 'Too close to the current price (or none yet); pick another price',
  },
  'perp-chart-amending': { zh: '改单中…', en: 'Amending…' },
  // —— Multiple orders on the chart (#951) ——
  // Reduce-only tag on price labels: drawn on the canvas next to the size,
  // the shorter the better
  'perp-chart-ro-tag': { zh: '只减', en: 'RO' },
  'perp-chart-triggered-tpsl-order-readonly': {
    zh: '止盈止损已触发，这张平仓单由交易所挂出、还在等成交，Hoko 撤不了也改不了；要改请到交易所处理',
    en: 'This TP/SL has triggered and the exchange placed this closing order, still waiting to fill. Hoko can’t cancel or amend it — change it on the exchange.',
  },
  'perp-chart-reduce-only': { zh: '只减仓', en: 'Reduce-only' },
  'perp-chart-pick-amend-title': {
    zh: '改哪一张？',
    en: 'Which order to amend?',
  },
  'perp-chart-pick-amend-hint': {
    zh: '{n} 张委托同在 {from}，选一张改到 {to}',
    en: '{n} orders sit at {from}. Pick one to move to {to}',
  },
  // TP / SL on limit order lines (#1047): attached TP/SL takes effect with
  // the main order
  'perp-chart-order-tp-add': {
    zh: '拖动给这张委托加止盈，点击打开设置',
    en: 'Drag to add a take-profit to this order, or click to open the editor',
  },
  'perp-chart-order-tp-edit': {
    zh: '修改附带止盈',
    en: 'Edit the attached take-profit',
  },
  'perp-chart-order-sl-add': {
    zh: '拖动给这张委托加止损，点击打开设置',
    en: 'Drag to add a stop-loss to this order, or click to open the editor',
  },
  // Dragged out of an order line: judged against the order's limit price
  // (the legs exist only once it fills; same anchor as the dialog)
  'perp-chart-order-buy-tp-above': {
    zh: '买单的止盈需高于委托价',
    en: "A buy order's TP must be above its limit price",
  },
  'perp-chart-order-buy-sl-below': {
    zh: '买单的止损需低于委托价',
    en: "A buy order's SL must be below its limit price",
  },
  'perp-chart-order-sell-tp-below': {
    zh: '卖单的止盈需低于委托价',
    en: "A sell order's TP must be below its limit price",
  },
  'perp-chart-order-sell-sl-above': {
    zh: '卖单的止损需高于委托价',
    en: "A sell order's SL must be above its limit price",
  },
  // TP/SL attached to a resting order, drawn before it fills: tells it apart
  // from a position's TP/SL line at a glance
  'perp-chart-order-tpsl-attached': { zh: '挂单附带', en: 'on order' },
  // TP/SL attached to a plan (trigger) order, drawn before it triggers and
  // fills: same idea as the resting order's
  // Beside the pointer while a mouse drags a chart line / dragged-out leg
  'perp-chart-drag-esc-hint': { zh: '按 Esc 取消', en: 'Esc to cancel' },
  'perp-chart-plan-tpsl-attached': { zh: '计划附带', en: 'on plan' },
  // TP / SL on a plan order line and its attached legs (#1665): judged
  // against where the plan fills once triggered (the server's anchor)
  'perp-chart-plan-tp-add': {
    zh: '拖动给这张计划委托加止盈，点击打开设置',
    en: 'Drag to add a take-profit to this trigger order, or click to open the editor',
  },
  'perp-chart-plan-sl-add': {
    zh: '拖动给这张计划委托加止损，点击打开设置',
    en: 'Drag to add a stop-loss to this trigger order, or click to open the editor',
  },
  'perp-chart-plan-tpsl-line-title': {
    zh: '计划委托触发成交后生效。拖动改触发价（删除这条要撤掉计划委托重下）',
    en: 'Takes effect once the trigger order fires and fills. Drag to change the trigger (removing it means canceling and re-placing the order)',
  },
  'perp-chart-plan-buy-tp-above': {
    zh: '计划买单的止盈需高于触发后成交价 {px}',
    en: "A buy trigger order's TP must be above its fill price {px}",
  },
  'perp-chart-plan-buy-sl-below': {
    zh: '计划买单的止损需低于触发后成交价 {px}',
    en: "A buy trigger order's SL must be below its fill price {px}",
  },
  'perp-chart-plan-sell-tp-below': {
    zh: '计划卖单的止盈需低于触发后成交价 {px}',
    en: "A sell trigger order's TP must be below its fill price {px}",
  },
  'perp-chart-plan-sell-sl-above': {
    zh: '计划卖单的止损需高于触发后成交价 {px}',
    en: "A sell trigger order's SL must be above its fill price {px}",
  },
  'perp-chart-order-tpsl-line-title': {
    zh: '委托成交后生效。拖动改触发价，× 撤销，都会先打开设置确认',
    en: 'Takes effect once the order fills. Drag to change the trigger or × to remove it; both open the editor to confirm',
  },
  'perp-chart-order-tpsl-readonly': {
    zh: '这条止盈止损由 Hoko 分档 / 移动策略监控，到委托表的条件单里修改',
    en: 'This TP/SL is a Hoko staged / trailing strategy; change it under conditional orders in the orders table',
  },
  'perp-chart-order-sl-edit': {
    zh: '修改附带止损',
    en: 'Edit the attached stop-loss',
  },
  'perp-chart-pick-tpsl-title': {
    zh: '给哪一张加止盈止损？',
    en: 'Which order gets the TP / SL?',
  },
  'perp-chart-pick-tpsl-hint': {
    zh: '{n} 张委托同在 {price}，选一张',
    en: '{n} orders sit at {price}. Pick one',
  },
  'perp-chart-pick-cancel-title': {
    zh: '撤哪一张？',
    en: 'Which order to cancel?',
  },
  'perp-chart-pick-cancel-hint': {
    zh: '{n} 张委托同在 {price}',
    en: '{n} orders sit at {price}',
  },
  'perp-chart-cancel-all': {
    zh: '全部撤单（{n} 张）',
    en: 'Cancel all ({n})',
  },
  'perp-chart-cancel-all-confirm-hint': {
    zh: '撤单后这几张委托都不再等待成交，已成交部分不受影响。',
    en: 'These orders will stop waiting to fill. Anything already filled is unaffected.',
  },
  'perp-chart-cancel-all-confirm-title': {
    zh: '撤掉这 {n} 张委托？',
    en: 'Cancel these {n} orders?',
  },
  'perp-chart-cancel-all-confirm': {
    zh: '全部撤单',
    en: 'Cancel all',
  },
  'perp-chart-canceling': { zh: '撤单中…', en: 'Canceling…' },
  'perp-chart-pick-amend-hint-same': {
    zh: '{n} 张委托同在 {price}，选一张修改',
    en: '{n} orders sit at {price}. Pick one to amend',
  },
  'perp-chart-tap-multi-hint': {
    zh: '{n} 张委托同在这个价，下一步选具体哪一张',
    en: '{n} orders sit at this price. You will pick one next',
  },
  'perp-chart-tap-readonly': {
    zh: '这组委托不能在图上修改或撤单（追单中、非普通限价，或还没有交易所单号），请到委托列表操作',
    en: 'These orders can’t be amended or canceled from the chart (chasing, not a plain limit order, or no exchange order ID yet). Use the open orders list instead.',
  },
  'perp-chart-position-gone': {
    zh: '这个仓位已经没有了（可能已平仓或被强平）',
    en: 'This position is gone (it may have been closed or liquidated)',
  },
  'perp-chart-order-gone': {
    zh: '这张委托已经不在了（成交或已撤），没有做任何改动',
    en: 'This order is no longer open (filled or canceled). Nothing was changed.',
  },
  'perp-chart-limit-fills-now-buy': {
    zh: '限价高于最新价：提交后会立即按卖一价成交，不会挂在这个价上',
    en: 'This limit is above the last price: it fills right away at the best ask instead of resting at this price',
  },
  'perp-chart-limit-fills-now-sell': {
    zh: '限价低于最新价：提交后会立即按买一价成交，不会挂在这个价上',
    en: 'This limit is below the last price: it fills right away at the best bid instead of resting at this price',
  },
  // —— Interval dropdown (#964) ——
  'perp-chart-timeframe': { zh: '周期', en: 'Timeframe' },
  'perp-chart-timeframe-type-any-interval': {
    zh: '输入任意周期：22m、3h、2D',
    en: 'Type any interval: 22m, 3h, 2D',
  },
  'perp-chart-timeframe-minutes': { zh: '分钟', en: 'Minutes' },
  'perp-chart-timeframe-hours': { zh: '小时', en: 'Hours' },
  'perp-chart-timeframe-days-and-up': { zh: '天及以上', en: 'Days and up' },
  'perp-chart-timeframe-chart-it': { zh: '切换', en: 'chart it' },
  'perp-chart-timeframe-chart-and-pin': {
    zh: '切换并固定',
    en: 'chart and pin',
  },
  'perp-chart-timeframe-move': { zh: '移动', en: 'move' },
  'perp-chart-timeframe-pin-v0': {
    zh: '把 {v0} 固定到工具栏',
    en: 'Pin {v0} to the toolbar',
  },
  'perp-chart-timeframe-unpin-v0': {
    zh: '把 {v0} 从工具栏移除',
    en: 'Unpin {v0} from the toolbar',
  },
  'perp-chart-timeframe-set-default-v0': {
    zh: '设为默认：打开图表时用 {v0}',
    en: 'Set as default: open the chart on {v0}',
  },
  'perp-chart-timeframe-is-default-v0': {
    zh: '默认周期：打开图表时用 {v0}',
    en: 'Default: the chart opens on {v0}',
  },
  'perp-chart-timeframe-built-from-v0': {
    zh: '由 {v0} K 线合成',
    en: 'Built from {v0} candles',
  },
  'perp-chart-timeframe-invalid': {
    zh: '看不懂这个周期：写成 22m、3h、2D、1W 这样',
    en: 'Not a timeframe — try 22m, 3h, 2D or 1W',
  },
  'perp-chart-timeframe-unit-unsupported': {
    zh: '不支持秒级与年线周期',
    en: 'Second and yearly timeframes are not supported',
  },
  'perp-chart-history-starts-v0': {
    zh: 'K 线最早到 {v0}，交易所没有更早的数据',
    en: 'Candles start {v0}; the exchange has nothing earlier',
  },
  'perp-chart-timeframe-too-coarse': {
    zh: '暂不支持：这个周期的每根 K 线要由 31 根以上的原生 K 线合成',
    en: 'Not supported: each candle would be built from more than 31 base candles',
  },
  'perp-please-v0-continue': {
    zh: '请先{v0} 继续',
    en: 'Please {v0} to continue',
  },
  'perp-turn-trade-permission-key-exchange-come': {
    zh: '请到交易所把这把 Key 的交易权限勾上，改完回{v0}刷新一次即可解锁；也可以{v1}一把带交易权限的 Key。',
    en: 'Turn on trade permission for this key at the exchange. Come back to {v0} and refresh once to unlock it — or {v1} a key that already has it.',
  },
  'perp-no-open-base-perp-position': {
    zh: '当前没有 {base} 永续持仓',
    en: 'No open {base} perp position',
  },
  'perp-fills-immediately-against-opposing-quote-reference': {
    zh: '以对手价立即成交（参考 {v0}）',
    en: 'Fills immediately against the opposing quote (reference {v0})',
  },
  'perp-order-cost-quote': {
    zh: '按成本下单（{quote}）',
    en: 'Order by cost ({quote})',
  },
  'perp-default-strategy-v0-v1-so-not': {
    zh: '默认策略「{v0}」{v1}，本单未自动挂上',
    en: 'The default strategy “{v0}” {v1}, so it was not attached to this order',
  },
  'perp-automatic-sync-failed-so-data-may': {
    zh: '自动同步未成功，数据可能不新{v0}',
    en: 'Automatic sync failed, so this data may be stale{v0}',
  },
  'perp-close-v0': { zh: '平仓 · {v0}', en: 'Close · {v0}' },
  'perp-amend-v0': { zh: '改单 · {v0}', en: 'Amend · {v0}' },
  'perp-amend-trigger-order-v0': {
    zh: '改计划委托 · {v0}',
    en: 'Amend trigger order · {v0}',
  },
  'perp-amend-trigger-order-tp-sl-v0': {
    zh: '改计划委托的止盈止损 · {v0}',
    en: 'Amend trigger order TP/SL · {v0}',
  },
  'perp-take-profit-trigger-new': {
    zh: '止盈触发价（新增）',
    en: 'Take-profit trigger (new)',
  },
  'perp-stop-loss-trigger-new': {
    zh: '止损触发价（新增）',
    en: 'Stop-loss trigger (new)',
  },
  'perp-empty-field-means-order-does-not': {
    zh: '空着的那条这张单还没有，填上即为它新增一条保护：按{v0}触发、触发后市价成交。留空则不动它——清空已有的一条不等于删除，要去掉保护请撤单重挂。',
    en: 'An empty field means this order does not carry that leg yet — fill it in to add one, triggered on the {v0} and filled at market. Leave it empty to leave it alone: clearing an existing value is not a deletion, and removing protection means canceling and replacing the order.',
  },
  'perp-these-two-protective-legs-only-placed': {
    zh: '这两条保护在计划委托触发成交之后才会挂出去，所以触发价要对着触发后的成交价来定：止盈在盈利那一侧，止损在亏损那一侧。触发方式（市价/限价）与触发价类型沿用原来的设置，这里改不到。',
    en: 'These two protective legs are only placed once the trigger order fires and fills, so set their prices against that fill: take-profit on the winning side, stop-loss on the losing side. Execution (market or limit) and the trigger price type stay as they were — this form cannot change them.',
  },
  'perp-contracts-tick-size-v0-so-price': {
    zh: '该合约最小变动价位 {v0}，此价会被对齐回原委托价 {v1}，等于没改，交易所会拒绝。{v2}',
    en: "This contract's tick size is {v0}, so that price snaps back to the original {v1} — no change at all, and the exchange will refuse it. {v2}",
  },
  'perp-use-v0-instead': { zh: '改用 {v0}', en: 'Use {v0} instead' },
  'perp-contracts-tick-size-v0-so-price-adjusted': {
    zh: '该合约最小变动价位 {v0}，此价将自动调整为 {v1}',
    en: "This contract's tick size is {v0}, so this price will be adjusted to {v1}",
  },
  'perp-tick-size-v0-v1': {
    zh: '最小变动价位 {v0}{v1}',
    en: 'Tick size {v0}{v1}',
  },
  'perp-contracts-size-step-v0-so-size': {
    zh: '该合约数量步进 {v0}，此数量会被对齐回原委托量 {v1} {base}，等于没改',
    en: "This contract's size step is {v0}, so that size snaps back to the original {v1} {base} — no change at all",
  },
  'perp-contracts-size-step-v0-so-size-adjusted': {
    zh: '该合约数量步进 {v0}，此数量将自动调整为 {v1}',
    en: "This contract's size step is {v0}, so this size will be adjusted to {v1}",
  },
  'perp-once-snapped-contracts-steps-both-price': {
    zh: '按该合约步进对齐后，价与量都与原委托相同（{v0} / {v1} {base}），交易所不接受无变化的改单。请至少调整一档{v3}。',
    en: "Once snapped to this contract's steps, both price and size match the original ({v0} / {v1} {base}), and the exchange refuses a no-op amendment. Change it by at least one step{v3}.",
  },
  'perp-amends-same-order-id-does-not': {
    zh: '改的是同一张单，交易所受理后单号不变。触发方向按{v0}重新判定（高于现价 = 涨破触发）。{v1}',
    en: 'This amends the same order — the id does not change once the exchange accepts it. The trigger direction is re-derived from {v0} (above the current price = fires on the way up). {v1}',
  },
  'perp-size-v0': { zh: '数量 ({v0})', en: 'Size ({v0})' },
  'perp-bid-v0': { zh: '买 {v0}%', en: 'Bid {v0}%' },
  'perp-ask-v0': { zh: '卖 {v0}%', en: 'Ask {v0}%' },
  'perp-mark-v0': { zh: '标记 {v0}', en: 'Mark {v0}' },
  'perp-v0-perp': { zh: '{v0} 永续', en: '{v0} perp' },
  'perp-tp-tp-sl-sl': { zh: '止盈 {tp} / 止损 {sl}', en: 'TP {tp} / SL {sl}' },
  // —— Adjust leverage dialog ——
  'perp-adjust-leverage': { zh: '调整杠杆', en: 'Adjust leverage' },
  'perp-changing-leverage-also-applies-open-position': {
    zh: '杠杆调整将同时影响当前仓位和挂单的杠杆',
    en: 'Changing leverage also applies to your open position and resting orders',
  },
  // {v0} the margin mode (positions-cross / positions-isolated)
  'perp-leverage-not-set-v0': {
    zh: '这个合约在交易所还没设置过{v0}杠杆，设好后再下单',
    en: 'This contract has no leverage set on the exchange yet ({v0}) — set it, then place the order',
  },
  'perp-long-leverage': { zh: '多仓杠杆', en: 'Long leverage' },
  'perp-short-leverage': { zh: '空仓杠杆', en: 'Short leverage' },
  'perp-reading-leverage-set-exchange': {
    zh: '正在读取交易所侧的杠杆设置…',
    en: 'Reading the leverage set on the exchange…',
  },
  'perp-v0-notional-v1': {
    zh: '≈ {v0}（名义价值，按 {v1} 折算）',
    en: '≈ {v0} notional, at {v1}',
  },
  'perp-no-reference-price-available-so-notional': {
    zh: '取不到参考价，折不出名义价值',
    en: 'No reference price available, so the notional cannot be derived',
  },
  'perp-increase-1x': { zh: '加一倍', en: 'Increase by 1x' },
  'perp-decrease-1x': { zh: '减一倍', en: 'Decrease by 1x' },
  'perp-max-size-leverage': {
    zh: '调整后最大可开',
    en: 'Max size at this leverage',
  },
  'perp-available-margin-leverage-price-floored-contract': {
    zh: '可用保证金 × 倍数 ÷ 价格，再按合约步进向下取整，并留出手续费与 0.5% 的价格漂移余量。',
    en: 'Available margin × leverage ÷ price, floored to the contract size step, with room left for fees and 0.5% of price drift.',
  },
  'perp-margin-required': { zh: '所需保证金', en: 'Margin required' },
  'perp-estimated-from-size-already-entered-panel': {
    zh: '按面板上已填的数量估算；还没填数量时不显示。',
    en: 'Estimated from the size already entered on the panel; blank until you enter one.',
  },
  'perp-cross-margin-exchange-stores-single-multiplier': {
    zh: '全仓下交易所只存一个倍数，多空共用（改为逐仓 + 双向持仓才能分开设）',
    en: 'In cross margin the exchange stores a single multiplier shared by both sides. Switch to isolated margin with hedge mode to set them separately.',
  },
  'perp-account-one-way-mode-where-exchange': {
    zh: '当前是单向持仓，交易所只存一个倍数，多空共用',
    en: 'This account is in one-way mode, where the exchange stores a single multiplier shared by both sides.',
  },
  'perp-leverage-updated': { zh: '杠杆已更新', en: 'Leverage updated' },
  'perp-margin-mode-account-shares-one-multiplier': {
    zh: '当前账户在这个保证金模式下多空共用一个倍数（只有逐仓 + 双向持仓才能分开设），请把两边设成同一个值',
    en: 'In this margin mode your account shares one multiplier across both sides (only isolated margin with hedge mode can split them) — set both to the same value.',
  },
  'perp-long-leverage-already-applied-exchange-but': {
    zh: '多仓杠杆已在交易所生效，空仓未写入；面板已按交易所当前设置刷新，请核对后重新设置空仓倍数',
    en: 'Long leverage is already applied on the exchange, but the short side was not written. The panel has been refreshed from the exchange — please review and set the short leverage again.',
  },
  'perp-adjust-leverage-long-v0-x-short': {
    zh: '调整杠杆（多 {v0}x / 空 {v1}x）',
    en: 'Adjust leverage (long {v0}x / short {v1}x)',
  },
  // —— Cancel acks for position protection orders ——
  'perp-canceled-v0-they-shared-one-order': {
    zh: '已撤销：{v0}（同一张单，一起撤掉）',
    en: 'Canceled {v0} — they shared one order and went together',
  },
  'perp-v0-canceled': { zh: '{v0}已撤销', en: '{v0} canceled' },
  'perp-protection-order': { zh: '保护单', en: 'Protection order' },

  // —— Open orders › chase (the order price follows the same-side best
  // level; engine keeps amending) ——
  'perp-chase': { zh: '追单', en: 'Chase' },
  'perp-chasing': { zh: '追单中', en: 'Chasing' },
  'perp-chasing-ellipsis': { zh: '追单中…', en: 'Chasing…' },
  'perp-stop-chasing': { zh: '停止追单', en: 'Stop chasing' },
  'perp-stopping': { zh: '停止中…', en: 'Stopping…' },
  'perp-confirm-chase': { zh: '追单确认', en: 'Confirm chase' },
  'perp-chase-order': { zh: '确认追单', en: 'Chase order' },
  'perp-chase-order-book-price-once-confirmed': {
    zh: '确认要追逐订单簿价格吗？确认后，买单委托价格将调整为买一价，卖单的订单价格将调整为卖一价。',
    en: 'Chase the order book price? Once confirmed, buy orders are repriced to the best bid and sell orders to the best ask.',
  },
  'perp-order-price-following-top-book-automatically': {
    zh: '委托价正跟随盘口首档自动调整',
    en: 'The order price is following the top of the book automatically',
  },
  'perp-chasing-started-order-price-set-v0': {
    zh: '已开始追单，委托价已调整为 {v0}',
    en: 'Chasing started; order price set to {v0}',
  },
  'perp-chasing-stopped-order-stays-current-price': {
    zh: '已停止追单，委托留在当前价位',
    en: 'Chasing stopped; the order stays at its current price',
  },
  'perp-order-not-placed-hoko-so-cannot': {
    zh: '这张委托不是在本平台下的，无法追单',
    en: 'This order was not placed on Hoko, so it cannot be chased',
  },
  'perp-only-open-limit-orders-can-chased': {
    zh: '只有在途的限价委托可以追单',
    en: 'Only open limit orders can be chased',
  },
  'perp-order-book-price-unavailable-right-now': {
    zh: '暂时取不到盘口价格，请稍后重试',
    en: 'The order book price is unavailable right now. Try again shortly',
  },

  // —— Add / reduce margin (the "+" in the positions table margin column) ——
  'perp-adjust-margin': { zh: '调整保证金', en: 'Adjust margin' },
  'perp-add-margin': { zh: '增加保证金', en: 'Add margin' },
  'perp-reduce-margin': { zh: '减少保证金', en: 'Reduce margin' },
  'perp-pick-amount-share-maximum': {
    zh: '按可用比例选择数量',
    en: 'Pick an amount as a share of the maximum',
  },
  'perp-max-addable': { zh: '最多可增加', en: 'Max addable' },
  'perp-max-reducible': { zh: '最多可减少', en: 'Max reducible' },
  'perp-current-liq-price': { zh: '当前强平价', en: 'Current liq. price' },
  'perp-liq-price-after-adding': {
    zh: '增加后强平价',
    en: 'Liq. price after adding',
  },
  'perp-liq-price-after-reducing': {
    zh: '减少后强平价',
    en: 'Liq. price after reducing',
  },
  'perp-lower-settlement-currency-balance-accounts-available': {
    zh: '结算币余额与账户可用保证金里小的那个，都由交易所给出。往逐仓仓位里加的是结算币，所以两者都不能超。',
    en: 'The lower of your settlement-currency balance and the account’s available margin, both as reported by the exchange. Isolated margin is added in the settlement currency, so neither can be exceeded.',
  },
  // Once margin covers the entire notional: the liquidation price is pushed
  // below 0, i.e. liquidation is no longer possible
  'perp-no-liquidation': { zh: '不会被强平', en: 'No liquidation' },
  'perp-estimate-position-margin-unrealized-loss-initial': {
    zh: '预估：仓位保证金 + 浮亏 − 初始保证金要求。交易所按仓位档位风控算出的上限可能更低，以交易所为准；超出会被拒绝。',
    en: 'Estimate: position margin + unrealized loss − initial margin requirement. The exchange’s tier-based limit may be lower and is authoritative; exceeding it is rejected.',
  },
  'perp-estimate-shifts-current-liquidation-price-1': {
    zh: '预估：按「保证金每变动 1 单位，强平价挪动 1 ÷ 持仓量」自当前强平价推算，以交易所持仓页为准。',
    en: 'Estimate: shifts the current liquidation price by 1 ÷ position size per unit of margin changed. The exchange’s positions page is authoritative.',
  },
  'perp-exceeds-accounts-available-balance': {
    zh: '超过账户可用余额',
    en: 'Exceeds the account’s available balance',
  },
  'perp-exceeds-estimated-max-reducible-amount-exchange': {
    zh: '超过预估的最多可减少数量，交易所可能拒绝',
    en: 'Exceeds the estimated max reducible amount; the exchange may reject it',
  },
  'perp-margin-added': { zh: '保证金已增加', en: 'Margin added' },
  'perp-margin-reduced': { zh: '保证金已减少', en: 'Margin reduced' },
  'perp-exchange-has-no-isolated-margin-balance': {
    zh: '该交易所没有逐仓保证金可调整',
    en: 'This exchange has no isolated-margin balance to adjust',
  },
  'perp-exceeds-maximum-adjustable-amount-allowed-exchange': {
    zh: '超过交易所允许的最大可调整数量（面板上的「最多可减少」是估算，以交易所为准），请调小数量',
    en: 'Exceeds the maximum adjustable amount allowed by the exchange (the “max reducible” shown is an estimate; the exchange is authoritative). Reduce the amount',
  },
  'perp-position-has-open-closing-orders-exchange': {
    zh: '该仓位上有平仓委托，交易所不允许此时调整保证金，请先撤销后重试',
    en: 'This position has open closing orders; the exchange does not allow margin changes until they are cancelled',
  },

  // —— Order lifetime (the order panel cell + remaining time on open
  // orders) ——
  // "订单有效期" (Order lifetime), "分钟" (minutes), "小时" (hours), "不限"
  // (No limit) are already in the option dictionary (merged globally), so
  // they aren't redefined here — writing the same key twice would overwrite
  'perp-expiry': { zh: '有效期', en: 'Expiry' },
  'perp-leave-blank-no-expiry-order-rests': {
    zh: '留空 = 不设有效期，挂到成交或手动撤单为止',
    en: 'Leave blank for no expiry — the order rests until it fills or you cancel it',
  },
  'perp-whatever-still-unfilled-expiry-cancelled-automatically': {
    zh: '到期时仍未成交的部分自动撤销。有效期自下单时刻起算，改价改量与追单都不重新计时',
    en: 'Whatever is still unfilled at expiry is cancelled automatically. The clock starts when the order is placed — amending the price or size, or chasing, does not restart it',
  },
  'perp-expiry-can-most-v0-days': {
    zh: '有效期最长 {v0} 天',
    en: 'The expiry can be at most {v0} days',
  },
  'perp-cancelled-automatically-if-unfilled-after-v0': {
    zh: '，{v0} 小时未成交自动撤销',
    en: ', cancelled automatically if unfilled after {v0}h',
  },
  'perp-cancelled-automatically-if-unfilled-after-v0-min': {
    zh: '，{v0} 分钟未成交自动撤销',
    en: ', cancelled automatically if unfilled after {v0} min',
  },
  'perp-chart-pick-ttl-v0-v1': {
    zh: '{v0} {v1}，到期未成交自动撤销',
    en: '{v0} {v1}, canceled if still unfilled',
  },
  'perp-trade-settings-order-ttl': {
    zh: '计划订单有效期',
    en: 'Pending order expiry',
  },
  'perp-trade-settings-order-ttl-hint-v0': {
    zh: '从图表下的限价单、突破 / 跌破单，超过这个时间仍未成交的部分自动撤销；突破 / 跌破（限价）触发后没成交的限价单也算。自下单时刻起算，改价不重新计时，只影响之后下的单。留空 = 不限；默认 {v0} 分钟。下单面板的限价单按面板上自己填的有效期',
    en: 'Limit and stop orders placed from the chart are canceled if still unfilled after this long, including the limit order a triggered stop limit leaves resting. The clock starts when the order is placed, amending does not restart it, and only later orders are affected. Blank = no expiry; default {v0} minutes. Limit orders from the order panel use the expiry entered there',
  },
  'perp-trade-settings-order-ttl-unit': {
    zh: '有效期单位',
    en: 'Expiry unit',
  },
  'perp-v0-h-expiry': { zh: '有效期 {v0} 小时', en: '{v0}h expiry' },
  'perp-v0-min-expiry': { zh: '有效期 {v0} 分钟', en: '{v0} min expiry' },
  'perp-v0-whatever-still-unfilled-expiry-cancelled': {
    zh: '{v0}，到期时仍未成交的部分自动撤销（自下单时刻起算）',
    en: '{v0}. Whatever is still unfilled at expiry is cancelled automatically; the clock starts when the order is placed',
  },
  'perp-v0-min-left': { zh: '剩 {v0} 分', en: '{v0} min left' },
  'perp-1-min-left': { zh: '剩 <1 分', en: '<1 min left' },
  // Expired but engine hasn't finished cancelling (5s scan cycle + one
  // exchange round trip)
  'perp-expired-cancelling': { zh: '到期待撤', en: 'Expired, cancelling' },

  // —— Advanced limit badge (the three values Post Only / IOC / FOK are
  //    industry terms written the same in both languages, so they're not in
  //    the dictionary, see perpTifBadge in lib/perp-format.ts) ——
  'perp-advanced-limit-time-force-v0': {
    zh: '高级限价的生效机制：{v0}',
    en: 'Advanced limit time-in-force: {v0}',
  },
  // #718
  'perp-account-uses-one-way-net-position': {
    zh: '该账户是单向持仓（买卖模式），OKX 在这种模式下不支持只减仓的计划委托。可去掉「只减仓」，或在 OKX 切换为双向持仓（开平仓模式）',
    en: 'This account uses one-way (net) position mode, and OKX does not support reduce-only trigger orders in that mode. Untick "Reduce-only", or switch to long/short position mode on OKX.',
  },
  'perp-protection-updated': {
    zh: '止盈止损已更新',
    en: 'Protection updated',
  },
  'perp-protection-partly-updated': {
    zh: '止盈止损部分更新，失败的条目见弹窗',
    en: 'Protection partly updated; see the dialog for the failed items',
  },
  'perp-protection-changed-elsewhere-reloaded': {
    zh: '这个仓位的保护刚在别处变过，已为你重新载入，请核对后再提交',
    en: 'This position’s protection changed elsewhere; it has been reloaded—review it and submit again',
  },
  'perp-breakeven-needs-take-profit': {
    zh: '保本需要至少一条止盈（首档止盈成交后才抬止损）',
    en: 'Breakeven needs a take-profit (the stop moves up after the first take-profit fills)',
  },
  'perp-breakeven-tp-closes-all': {
    zh: '止盈会一次平完，没有剩余仓位可保本',
    en: 'The take-profit closes the whole position, so nothing is left to protect at breakeven',
  },
  // Breakeven ladder (#2232): the server's refusals of a ladder set
  'perp-breakeven-ladder-tp-not-fixed': {
    zh: '按档位移动止损要求各档止盈都是固定价（不含移动止盈）',
    en: 'Stepping the stop up per take-profit needs every take-profit at a fixed price (no trailing take-profit)',
  },
  'perp-breakeven-ladder-too-few-rungs': {
    zh: '按档位移动止损需要至少 3 档止盈，或 2 档且止盈合计不到 100%',
    en: 'Stepping the stop up per take-profit needs at least 3 take-profits, or 2 that leave part of the position',
  },
  'perp-leg-size-exceeds-position': {
    zh: '有一条的平仓数量超过了持仓量',
    en: 'A leg’s size exceeds the position size',
  },
  'perp-leg-size-off-lot-grid': {
    zh: '有一条的平仓数量不是合约最小变动数量的整数倍，请调整后再提交',
    en: "A leg's size isn't a whole multiple of the contract's size step; adjust it and resubmit",
  },
  'perp-leg-duplicate-price': {
    zh: '这个仓位同一侧已经有一条相同触发价的止盈 / 止损，请改价或合并成一条',
    en: 'This position already has a TP / SL on that side at the same trigger price; change the price or merge them into one',
  },
  'perp-leg-size-below-min-size': {
    zh: '有一条的平仓数量低于合约最小下单量，请调大或与其它档合并',
    en: "A leg's size is below the contract's minimum order size; increase it or merge it into another tier",
  },
  'perp-exchange-leg-size-not-amendable': {
    zh: '交易所随单挂的止盈止损改不了数量',
    en: 'The size of an exchange-attached TP/SL cannot be changed',
  },
  'perp-attached-pair-split-unsupported': {
    zh: 'Bitget 随单的止盈止损是一张单，不能只撤其中一条；清单可能刚在别处改过，请刷新后重新删除',
    en: 'On Bitget an attached TP and SL are one order and can’t be removed separately; the list may have just changed elsewhere, so refresh and remove again',
  },
  'perp-limit-offset-beyond-activation': {
    zh: '移动腿的最大滑点要小于激活价：触发那一刻委托价会 ≤ 0，挂不出去',
    en: "The trailing leg's max slippage must be below its activation price, or the limit price would be ≤ 0 when it fires",
  },
  'perp-limit-price-beyond-trigger': {
    zh: '有一档止盈止损的限价挂在了触发价难成交的一侧（平多限价高于触发价，或平空限价低于触发价），触发后可能一直不成交。请把它的限价改到触发价或更容易成交的一侧，或改成市价',
    en: 'A TP/SL leg has its limit on the hard-to-fill side of its trigger (above it when closing a long, below it when closing a short), so it may never fill once triggered. Move that limit to the trigger or the easier side, or switch it to market',
  },
  'perp-migrate-failed-original-kept': {
    zh: '换成 Hoko 监控没成功：原来那条撤不掉，已撤回替身，原保护照旧在',
    en: 'Moving to Hoko monitoring failed: the original couldn’t be canceled, so the replacement was withdrawn and the original protection stays',
  },
  'perp-migrate-unknown-replacement-kept': {
    zh: '换成 Hoko 监控的结果未知：撤原来那条时交易所没回话，替身已保留。若原来那条还在，同一价位会有两条保护，请到条件单里核对',
    en: 'Moving to Hoko monitoring has an unknown result: the exchange didn’t answer the cancel of the original, so the replacement was kept. If the original is still there, there are two protections at the same level—check under conditional orders',
  },
  'perp-migrate-failed-replacement-live': {
    zh: '换成 Hoko 监控没成功，且替身没撤回：同一价位可能有两条保护，请到条件单里撤掉一条',
    en: 'Moving to Hoko monitoring failed and the replacement couldn’t be withdrawn: there may be two protections at the same level—cancel one under conditional orders',
  },
  'perp-skipped-after-failure': {
    zh: '前面有一步没成功，这一条没撤（先保住保护）',
    en: 'Skipped because an earlier step failed (protection is kept rather than removed)',
  },
  'perp-platform-write-rolled-back': {
    zh: 'Hoko 监控的这一组没写成，全部未生效',
    en: 'The Hoko-monitored group was not written; none of it took effect',
  },
  // #1586: the stops would be raised past the price after a TP filled
  'perp-breakeven-line-crossed': {
    zh: '止盈已成交，保本线已越过现价，新止损一挂上就会触发，没有提交。取消勾选保本，或等价格回到保本线另一侧再提交',
    en: 'A take-profit already filled and the breakeven line is past the price, so the new stop would fire at once; nothing was submitted. Untick breakeven, or submit once the price is back on the safe side',
  },
  'perp-breakeven-floor-crossed': {
    zh: '保本线已在现价另一侧，现有保护正在触发，新止损一挂上就会成交，没有提交',
    en: 'The breakeven line is already past the price and the current protection is firing; a new stop would fill at once, so nothing was submitted',
  },
  'perp-protection-read-unavailable': {
    zh: '读不到交易所上的保护现状，没有改动任何东西，请稍后重试',
    en: 'Couldn’t read the current protection from the exchange; nothing was changed. Try again shortly',
  },
  // —— Chart quick trade overlay (#1040) ——
  // Not 图表快捷下单: that name was also the 订单 tab's confirmation switch (#1837)
  'perp-quick-trade': { zh: '市价下单浮窗', en: 'Market order bar' },
  'perp-quick-trade-hint': {
    zh: '在图表上显示市价开多 / 开空浮窗（桌面端可拖动，小屏贴在图表底部），按下单面板当前的账户、保证金模式与杠杆下单，不带止盈止损；图表工具条上的 ⚡ 收起 / 展开',
    en: 'Shows a market long / short bar on the chart (draggable on desktop, docked under the chart on small screens), using the order panel’s account, margin mode and leverage, without TP/SL. Use ⚡ in the chart toolbar to minimize or restore it',
  },
  'perp-quick-market-long': { zh: '市价开多', en: 'Market long' },
  'perp-quick-market-short': { zh: '市价开空', en: 'Market short' },
  'perp-quick-live': { zh: '实盘', en: 'Live' },
  'perp-quick-stale': { zh: '过期', en: 'Stale' },
  'perp-quick-stale-hint': {
    zh: '行情推送已断开，按钮上的价格不是最新的',
    en: 'Market data has stopped updating; the price shown is not current',
  },
  'perp-quick-drag': { zh: '拖动浮层', en: 'Drag to move' },
  'perp-quick-minimize': {
    zh: '收起（点图表工具条上的 ⚡ 展开）',
    en: 'Minimize (use ⚡ in the chart toolbar to restore)',
  },
  'perp-quick-expand': { zh: '展开市价下单浮窗', en: 'Show market order bar' },
  'perp-quick-collapse': {
    zh: '收起市价下单浮窗',
    en: 'Minimize market order bar',
  },
  'perp-quick-panel-not-ready': {
    zh: '下单面板还没就绪',
    en: 'The order panel isn’t ready yet',
  },
  'perp-quick-reading-leverage': {
    zh: '正在读取交易所侧的杠杆',
    en: 'Reading leverage from the exchange',
  },
  'perp-quick-tpsl-v0': { zh: '止盈止损：{v0}', en: 'TP/SL: {v0}' },
  'perp-quick-tpsl-skipped-v0': {
    zh: '止盈止损：本单不带（{v0}）',
    en: 'TP/SL: not attached ({v0})',
  },
  'perp-quick-skip-tpsl': { zh: '不带', en: 'Skip' },
  'perp-quick-carry-tpsl': { zh: '带上', en: 'Attach' },
  'perp-quick-qty-placeholder': { zh: '数量', en: 'Size' },
  'perp-quick-qty-unit': { zh: '数量单位', en: 'Size unit' },
  'perp-quick-cost-amount-v0': {
    zh: '成本 {v0}（保证金 + 手续费）',
    en: 'Cost {v0} (margin + fees)',
  },
  'perp-quick-cost-over-available': {
    zh: '超过可用保证金',
    en: 'Exceeds available margin',
  },
  'perp-quick-pct-of-max-v0': {
    zh: '最大可开的 {v0}%',
    en: '{v0}% of max',
  },
  'perp-quick-confirm-long': { zh: '确认市价开多', en: 'Confirm market long' },
  'perp-quick-confirm-short': {
    zh: '确认市价开空',
    en: 'Confirm market short',
  },
  'perp-quick-confirm-hint': {
    zh: '市价单立即按对手盘成交，成交价可能与按钮上的价不同',
    en: 'Market orders fill immediately against the book; the fill price may differ from the price shown',
  },
  'perp-quick-row-account': { zh: '账户', en: 'Account' },
  'perp-quick-row-margin': { zh: '保证金 / 杠杆', en: 'Margin / leverage' },
  'perp-quick-row-type': { zh: '类型', en: 'Type' },
  'perp-quick-row-price': { zh: '参考价', en: 'Reference price' },
  // —— Bar replay on the basic chart (#1251) ——
  // Topbar button and the control bar's name
  'perp-chart-replay': { zh: '回放', en: 'Replay' },
  'perp-chart-replay-select-start': { zh: '选起点', en: 'Select start' },
  'perp-chart-replay-start-bar': { zh: '选 K 线', en: 'Select bar' },
  'perp-chart-replay-start-date': { zh: '选日期…', en: 'Select date…' },
  'perp-chart-replay-start-earliest': {
    zh: '最早可用日期',
    en: 'First available date',
  },
  'perp-chart-replay-start-random': { zh: '随机 K 线', en: 'Random bar' },
  'perp-chart-replay-date-placeholder': {
    zh: '选择起点日期时间',
    en: 'Pick a start date and time',
  },
  'perp-chart-replay-back': { zh: '返回', en: 'Back' },
  'perp-chart-replay-go': { zh: '开始回放', en: 'Start replay' },
  'perp-chart-replay-play': { zh: '播放', en: 'Play' },
  'perp-chart-replay-pause': { zh: '暂停', en: 'Pause' },
  'perp-chart-replay-step': { zh: '下一根', en: 'Forward one bar' },
  'perp-chart-replay-speed': { zh: '速度', en: 'Speed' },
  'perp-chart-replay-back-to-live': {
    zh: '回到实时',
    en: 'Jump to real time',
  },
  'perp-chart-replay-exit': { zh: '退出回放', en: 'Exit replay' },
  'perp-chart-replay-pick-hint': {
    zh: '在图上点一根 K 线作为回放起点（Esc 取消）',
    en: 'Click a bar to start the replay from (Esc to cancel)',
  },
  'perp-chart-replay-loading': {
    zh: '加载历史 K 线…',
    en: 'Loading history…',
  },
  'perp-chart-replay-ended': {
    zh: '回放已结束，可重新选起点',
    en: 'Replay over; select a new start',
  },
  // v0 = the cursor bar's time, v1 = bars still hidden
  'perp-chart-replay-cursor-v0-v1': {
    zh: '回放至 {v0} · 剩余 {v1} 根',
    en: 'At {v0} · {v1} bars left',
  },
  // Asked when a replay ends having created drawings; v0 = how many
  'perp-chart-replay-leftover-title-v0': {
    zh: '保留回放中画的 {v0} 条线？',
    en: 'Keep the {v0} drawings made during replay?',
  },
  'perp-chart-replay-leftover-body': {
    zh: '它们会和其他画线一样保存并同步到你的其他设备。清除只删除这次回放中新画的线，之前就有的线（包括回放中改过的）不受影响。',
    en: 'Kept drawings are saved and synced to your other devices like any other. Clearing removes only the ones created during this replay; earlier drawings, including ones edited during it, stay.',
  },
  'perp-chart-replay-leftover-keep': { zh: '保留', en: 'Keep' },
  'perp-chart-replay-leftover-clear': { zh: '清除', en: 'Clear' },
  // Replay history layer (#1252). The average-cost line's label: v0 = side
  // (+ margin mode when both coexist), v1 = remaining size, v2 = ledger
  // average cost
  'perp-chart-replay-avg-v0-v1-v2': {
    zh: '历史 {v0} {v1} · 台账均价 {v2}',
    en: 'Past {v0} {v1} · ledger avg {v2}',
  },
  'perp-chart-replay-avg-partial': { zh: '部分未知', en: 'partly unknown' },
  // Hover on the average label: what this number is and is not
  'perp-chart-replay-avg-basis': {
    zh: '持仓台账在这根 K 线收盘时的剩余数量与成本均价（按开仓批次，不扣手续费），不是交易所当时显示的开仓均价',
    en: "Remaining size and average cost per the position ledger at this bar's close (by opening lot, fees excluded) — not the entry price the exchange showed then",
  },
  'perp-chart-replay-avg-partial-hint': {
    zh: '部分仓位的开仓成本未知（台账接管前就已持有），均价只按已知部分算',
    en: 'Part of the position has unknown cost (held before the ledger took over); the average covers the known part only',
  },
  // v0 = side, v1 = size: a position whose cost is entirely unknown
  'perp-chart-replay-avg-unknown-v0-v1': {
    zh: '历史 {v0} {v1} · 均价未知',
    en: 'Past {v0} {v1} · avg unknown',
  },
  'perp-chart-replay-no-ledger': {
    zh: '此时无台账数据',
    en: 'No ledger data here',
  },
  'perp-chart-replay-no-ledger-hint': {
    zh: '持仓台账从绑定账户后的第一笔成交起记录，此前的持仓与均价无从还原',
    en: 'The position ledger starts at the first fill after the account was bound; positions before it cannot be restored',
  },
  'perp-chart-replay-lots-truncated': {
    zh: '台账批次过多，未画均价线',
    en: 'Too many ledger lots; average line not drawn',
  },
  'perp-chart-replay-fills-truncated': {
    zh: '成交过多，此前的成交点未显示',
    en: 'Too many fills; earlier ones not shown',
  },
  'perp-chart-replay-fill-past': { zh: '历史成交', en: 'Past fill' },
  'perp-chart-fill-more-v0': { zh: '… 共 {v0} 笔', en: '… {v0} fills in all' },
  'perp-failed-load-replay-lots': {
    zh: '持仓台账加载失败',
    en: 'Failed to load the position ledger',
  },
  // In-flight TP/SL on resting / plan orders (#1666 / #1667)
  'perp-inflight-source-partially-filled': {
    zh: '这张单刚部分成交，已成交部分的止盈止损在仓位上，请到仓位的止盈止损里修改',
    en: 'This order just partly filled. TP/SL for the filled part is on the position now, change it in the position’s TP/SL',
  },
  'perp-inflight-source-triggered': {
    zh: '这张计划委托刚触发，止盈止损已转到仓位上，请到仓位的止盈止损里修改',
    en: 'This plan order just triggered. Its TP/SL is on the position now, change it in the position’s TP/SL',
  },
  'perp-inflight-plan-unverifiable': {
    zh: '暂时读不到这张计划委托在交易所的状态，请稍后再试',
    en: 'Couldn’t read this plan order from the exchange right now. Please try again shortly',
  },
  'perp-inflight-plan-tpsl-not-supported': {
    zh: '这家交易所的计划委托不支持修改附带止盈止损',
    en: 'This exchange’s plan orders don’t support changing attached TP/SL',
  },
  'perp-inflight-stale': {
    zh: '这张单的止盈止损刚在别处改过，已刷新，请再操作一次',
    en: 'This order’s TP/SL just changed elsewhere. Refreshed, please try again',
  },
  'perp-inflight-outcome-unknown': {
    zh: '止盈止损的提交结果未知，已刷新，请核对这张单的止盈止损',
    en: 'The TP/SL submission’s outcome is unknown. Refreshed — check this order’s TP/SL',
  },
  'perp-inflight-outcome-unknown-retry': {
    zh: '止盈止损的提交结果未知，已刷新，请核对。若没生效可点「重试」（同一次提交，不会重复挂单）',
    en: 'The TP/SL submission’s outcome is unknown. Refreshed — please check. If it didn’t apply, press Retry (same submission, nothing is placed twice)',
  },
  'perp-inflight-retry': {
    zh: '重试',
    en: 'Retry',
  },
  'perp-inflight-idempotency-conflict': {
    zh: '这次提交已处理过，未重复挂单。已刷新，请核对这张单的止盈止损后再操作',
    en: 'This submission was already processed, nothing was placed twice. Refreshed — check this order’s TP/SL before trying again',
  },
  'perp-inflight-migrate-unknown': {
    zh: '结果未知，已刷新，请核对这张单的止盈止损',
    en: 'Result unknown. Refreshed, please check this order’s TP/SL',
  },
  'perp-inflight-updated': {
    zh: '委托的止盈止损已更新',
    en: 'The order’s TP/SL is updated',
  },
  'perp-inflight-partly-updated': {
    zh: '有几条没改成，已刷新，请核对这张单的止盈止损',
    en: 'Some changes didn’t apply. Refreshed, please check this order’s TP/SL',
  },
  'perp-inflight-partially-filled-hint': {
    zh: '已部分成交，已成交部分的止盈止损在仓位上',
    en: 'Partly filled: TP/SL for the filled part is on the position',
  },
  'perp-inflight-open-position-tpsl': {
    zh: '去仓位止盈止损',
    en: 'Open position TP/SL',
  },
  'perp-inflight-loading': {
    zh: '止盈止损还在读取，请稍候再试',
    en: 'TP/SL is still loading, try again in a moment',
  },
  'perp-inflight-blocked-trailing': {
    zh: '这张单带移动止盈止损，请到委托表修改',
    en: 'This order carries a trailing TP/SL, change it in the orders table',
  },
  'perp-inflight-blocked-missing': {
    zh: '这张单有一条止盈止损没挂上，请到委托表处理',
    en: 'One TP/SL of this order isn’t in place, deal with it in the orders table',
  },
  'perp-inflight-blocked-paused': {
    zh: '计划委托已暂停',
    en: 'The plan order is paused',
  },
  'perp-inflight-below-min': {
    zh: '拆完有一档不够最小下单量',
    en: 'One of the tiers would be below the minimum order size',
  },
  'perp-inflight-too-many-tiers': {
    zh: '止盈档数已到上限',
    en: 'Take-profit tiers are at the limit',
  },
  'perp-inflight-breakeven-lost': {
    zh: '开着保本：止盈不能合成一档平满整单',
    en: 'Breakeven is on: take-profit can’t become one tier closing the whole order',
  },
  'perp-inflight-split-ask-title': {
    zh: '拆分这档止盈？',
    en: 'Split this take-profit tier?',
  },
  'perp-inflight-migrate-hint': {
    zh: '提交后这张单的止盈止损将改由 Hoko 平台监控：交易所端的附带止盈止损会撤下，成交后由 Hoko 按各档平仓',
    en: 'After this, the order’s TP/SL moves to Hoko monitoring: the exchange-side attached TP/SL is cancelled, and Hoko closes each tier once it fills',
  },
  'perp-inflight-platform-hint': {
    zh: '由 Hoko 平台监控，委托成交后生效',
    en: 'Monitored by Hoko, takes effect once the order fills',
  },
  'perp-inflight-move-ask-title': {
    zh: '修改触发价？',
    en: 'Change the trigger price?',
  },
  'perp-inflight-cancel-tp-title': {
    zh: '撤销这档止盈？',
    en: 'Cancel this take-profit?',
  },
  'perp-inflight-cancel-sl-title': {
    zh: '撤销止损？',
    en: 'Cancel the stop-loss?',
  },
  'perp-inflight-cancel-sl-last': {
    zh: '撤销后这张单成交后没有止损',
    en: 'Once filled, this order will have no stop-loss',
  },
  'perp-inflight-add-tp-title': {
    zh: '挂上这条止盈？',
    en: 'Add this take-profit?',
  },
  'perp-inflight-add-sl-title': {
    zh: '挂上这条止损？',
    en: 'Add this stop-loss?',
  },
  'perp-inflight-confirm': {
    zh: '确认',
    en: 'Confirm',
  },
  'perp-inflight-discard': {
    zh: '取消',
    en: 'Cancel',
  },
  'perp-chart-inflight-tp-add': {
    zh: '拖动以添加止盈（Hoko 监控）',
    en: 'Drag to add a take-profit (Hoko-monitored)',
  },
  'perp-chart-inflight-sl-add': {
    zh: '拖动以添加止损（Hoko 监控）',
    en: 'Drag to add a stop-loss (Hoko-monitored)',
  },
  'perp-chart-inflight-merge-into': {
    zh: '并入 止盈 {px} · 合计 {pct}%',
    en: 'Into TP {px} · {pct}% in all',
  },
  'perp-chart-inflight-leg-title': {
    zh: '拖动改价；止盈拖到另一档上合并（Hoko 监控）',
    en: 'Drag to re-price; drop a take-profit on another tier to merge (Hoko-monitored)',
  },
  // —— Our own Vela indicators (lib/vela/chart-studies.ts, #1715): MACD / RSI
  // divergence and the moving-average fan. Title case like Vela's own
  // settings rows ——
  'perp-div-title': { zh: 'MACD / RSI 顶底背离', en: 'MACD & RSI Divergence' },
  'perp-div-short-title': { zh: '背离 MACD/RSI', en: 'Div MACD/RSI' },
  'perp-div-group-pivots': { zh: '通用设置', en: 'General' },
  'perp-div-group-macd': { zh: 'MACD 设置', en: 'MACD' },
  'perp-div-group-rsi': { zh: 'RSI 设置', en: 'RSI' },
  'perp-div-group-confluence': { zh: '共振设置', en: 'Confluence' },
  'perp-div-group-style': { zh: '样式', en: 'Style' },
  'perp-div-source': { zh: '数据源', en: 'Source' },
  'perp-div-group-early': {
    zh: '提前预警（未确认，会重绘）',
    en: 'Early Warning (Unconfirmed, Repaints)',
  },
  'perp-div-left': { zh: '枢轴左侧 K 线数', en: 'Pivot Left Bars' },
  'perp-div-right': {
    zh: '枢轴右侧 K 线数（确认延迟）',
    en: 'Pivot Right Bars (Confirmation Delay)',
  },
  'perp-div-lookback': { zh: '回看 K 线数', en: 'Lookback bars' },
  'perp-div-lookback-tip': {
    zh: '只显示两个枢轴都落在最近这么多根 K 线里的背离；0 = 不限',
    en: 'Only divergences with both pivots inside this many latest bars; 0 = no limit',
  },
  'perp-div-right-tip': {
    zh: '信号在枢轴形成后 N 根 K 线确认，确认后不重绘',
    en: 'A signal is confirmed N bars after its pivot and never repaints after that',
  },
  'perp-div-min-gap': { zh: '两枢轴最小间隔', en: 'Min Bars Between Pivots' },
  'perp-div-max-gap': { zh: '两枢轴最大间隔', en: 'Max Bars Between Pivots' },
  'perp-div-price-mode': { zh: '价格比较方式', en: 'Compare Price By' },
  'perp-div-price-wick': { zh: '影线 High/Low', en: 'Wicks (High/Low)' },
  'perp-div-price-close': { zh: '收盘价 Close', en: 'Close' },
  'perp-div-pivot-base': { zh: '枢轴基准', en: 'Pivots From' },
  'perp-div-pivot-price': { zh: '价格枢轴', en: 'Price' },
  'perp-div-pivot-osc': { zh: '指标枢轴', en: 'Indicator' },
  'perp-div-pivot-base-tip': {
    zh: '价格枢轴：先找价格的摆动高低点，再比较这两个点上的指标值（更接近肉眼判断，推荐）。指标枢轴：在指标自身的峰谷上找点（TradingView 官方做法，柱状图模式下容易误报）',
    en: 'Price: find swing highs / lows on price, then compare the indicator at those two bars (closer to reading it by eye; recommended). Indicator: use the indicator’s own peaks and troughs (TradingView’s method; misfires on the histogram)',
  },
  'perp-div-show-regular': {
    zh: '显示常规背离（反转）',
    en: 'Show Regular Divergence (Reversal)',
  },
  'perp-div-show-hidden': {
    zh: '显示隐藏背离（趋势延续）',
    en: 'Show Hidden Divergence (Continuation)',
  },
  'perp-div-show-lines': {
    zh: '在价格上画背离连线',
    en: 'Draw Lines on Price',
  },
  'perp-div-show-labels': { zh: '显示标签', en: 'Show Labels' },
  'perp-div-use-macd': { zh: '启用 MACD 背离', en: 'MACD Divergence' },
  'perp-div-fast': { zh: '快线周期', en: 'Fast Length' },
  'perp-div-slow': { zh: '慢线周期', en: 'Slow Length' },
  'perp-div-signal': { zh: '信号线周期', en: 'Signal Length' },
  'perp-div-ma-type': { zh: '均线类型', en: 'MA Type' },
  'perp-div-macd-mode': { zh: 'MACD 背离模式', en: 'MACD Divergence On' },
  'perp-div-macd-dif': { zh: '只看 DIF', en: 'DIF Only' },
  'perp-div-macd-hist': { zh: '只看 柱状图', en: 'Histogram Only' },
  'perp-div-macd-separate': {
    zh: 'DIF 和 柱状图 分别显示',
    en: 'DIF and Histogram Separately',
  },
  'perp-div-macd-both': {
    zh: 'DIF+柱状图 同时背离才显示',
    en: 'Only When DIF and Histogram Both Diverge',
  },
  'perp-div-macd-mode-tip': {
    zh: '只看 DIF：趋势动能背离，信号少、更可靠。只看柱状图：动能加速度背离，更早、更敏感，假信号多。分别显示：两种各自标注，同一处都成立时合并为 MACD(DIF+柱)。同时背离才显示：最严格',
    en: 'DIF only: trend momentum, fewer and more reliable signals. Histogram only: momentum acceleration, earlier and more sensitive, more false signals. Separately: each marked on its own, merged into MACD(DIF+Hist) where both hold. Both: the strictest',
  },
  'perp-div-zero-filter': {
    zh: '零轴过滤（底背离需在零轴下 / 顶背离需在零轴上）',
    en: 'Zero-Line Filter (Bullish Below Zero, Bearish Above)',
  },
  'perp-div-use-rsi': { zh: '启用 RSI 背离', en: 'RSI Divergence' },
  'perp-div-rsi-length': { zh: 'RSI 周期', en: 'RSI Length' },
  'perp-div-zone-filter': {
    zh: '超买超卖区域过滤',
    en: 'Overbought / Oversold Filter',
  },
  'perp-div-zone-filter-tip': {
    zh: '底背离要求两枢轴之一 ≤ 超卖线；顶背离要求两枢轴之一 ≥ 超买线',
    en: 'A bullish divergence needs one of its pivots at or below oversold; a bearish one, at or above overbought',
  },
  'perp-div-overbought': { zh: '超买线', en: 'Overbought' },
  'perp-div-oversold': { zh: '超卖线', en: 'Oversold' },
  'perp-div-show-confluence': {
    zh: '标记 MACD+RSI 共振背离',
    en: 'Mark MACD + RSI Confluence',
  },
  'perp-div-confluence-window': {
    zh: '共振窗口（K 线数）',
    en: 'Confluence Window (Bars)',
  },
  'perp-div-confluence-window-tip': {
    zh: '两者常规背离在 N 根 K 线内先后出现即视为共振',
    en: 'Regular MACD and RSI divergences within N bars of each other count as confluence',
  },
  'perp-div-show-early': {
    zh: '显示潜在背离预警',
    en: 'Show Possible Divergence',
  },
  'perp-div-show-early-tip': {
    zh: '当前 K 线创新高 / 新低且指标未跟随时，立即显示灰色「潜在」标签，不等右侧 K 线确认。之后价格继续新高 / 新低或确认窗口结束，预警自动删除；确认成立时由正式标签替代。只对常规背离生效',
    en: 'When the current bar makes a new high / low and the indicator doesn’t follow, a grey “possible” label shows right away, without waiting for confirmation. It goes away when price runs further or the confirmation window ends; a confirmed divergence replaces it. Regular divergence only',
  },
  'perp-div-color-dif-bull': { zh: 'DIF 底背离', en: 'DIF Bullish' },
  'perp-div-color-dif-bear': { zh: 'DIF 顶背离', en: 'DIF Bearish' },
  'perp-div-color-hist-bull': { zh: '柱状图 底背离', en: 'Histogram Bullish' },
  'perp-div-color-hist-bear': { zh: '柱状图 顶背离', en: 'Histogram Bearish' },
  'perp-div-color-rsi-bull': { zh: 'RSI 底背离', en: 'RSI Bullish' },
  'perp-div-color-rsi-bear': { zh: 'RSI 顶背离', en: 'RSI Bearish' },
  'perp-div-color-confluence': { zh: '共振标签', en: 'Confluence' },
  'perp-div-color-early': { zh: '预警', en: 'Early Warning' },
  // On-chart label text, one line per mark ({src}: MACD(DIF) / RSI …)
  'perp-div-src-hist': { zh: 'MACD(柱)', en: 'MACD(Hist)' },
  'perp-div-src-dif-hist': { zh: 'MACD(DIF+柱)', en: 'MACD(DIF+Hist)' },
  'perp-div-bull': { zh: '{src}底背', en: '{src} Bull Div' },
  'perp-div-bear': { zh: '{src}顶背', en: '{src} Bear Div' },
  'perp-div-hidden-bull': { zh: '{src}隐藏底背', en: '{src} Hidden Bull Div' },
  'perp-div-hidden-bear': { zh: '{src}隐藏顶背', en: '{src} Hidden Bear Div' },
  'perp-div-confluence-bull': { zh: '★共振底背离', en: '★ Bullish Confluence' },
  'perp-div-confluence-bear': { zh: '★共振顶背离', en: '★ Bearish Confluence' },
  'perp-div-early-bull': { zh: '潜在底背?', en: 'Possible Bull Div?' },
  'perp-div-early-bear': { zh: '潜在顶背?', en: 'Possible Bear Div?' },
  'perp-div-early-tip': {
    zh: '未确认：价格继续新高 / 新低或 {n} 根 K 线后自动消失',
    en: 'Unconfirmed: goes away if price runs further, or after {n} bars',
  },
  'perp-fan-title': { zh: '均线多空发散', en: 'Moving Average Fan' },
  'perp-vol-title': { zh: '成交量（带均线）', en: 'Volume with MA' },
  'perp-vol-short-title': { zh: '量 MA', en: 'Vol MA' },
  'perp-vol-series': { zh: '成交量', en: 'Volume' },
  'perp-vol-group-volume': { zh: '成交量', en: 'Volume' },
  'perp-vol-colors': { zh: '上涨 / 下跌颜色', en: 'Up / down colors' },
  'perp-vol-prev-close': {
    zh: '按前一根收盘价着色',
    en: 'Color based on previous close',
  },
  'perp-vol-prev-close-tip': {
    zh: '开启：收盘价不低于前一根收盘价为上涨色；关闭：按本根收盘价对开盘价',
    en: 'On: up when the close is not below the previous close. Off: close against this bar’s open',
  },
  'perp-vol-show': { zh: '显示', en: 'Show' },
  'perp-vol-line': { zh: '线宽 / 线型', en: 'Width / line style' },
  'perp-vol-ma-1': { zh: '均线 1', en: 'MA 1' },
  'perp-vol-ma-2': { zh: '均线 2', en: 'MA 2' },
  'perp-fan-short-title': { zh: '均线发散', en: 'MA Fan' },
  'perp-fan-group': { zh: '均线多空发散', en: 'Moving Average Fan' },
  'perp-fan-length-1': { zh: '均线 1（短期）', en: 'MA 1 (Short)' },
  'perp-fan-length-2': { zh: '均线 2（长期）', en: 'MA 2 (Long)' },
  'perp-fan-use-3': { zh: '启用均线 3', en: 'Use MA 3' },
  'perp-fan-use-3-tip': {
    zh: '关掉后只看均线 1 和均线 2（均线 4 也随之不计）',
    en: 'Off: only MA 1 and MA 2 count (MA 4 goes with it)',
  },
  'perp-fan-length-3': { zh: '均线 3', en: 'MA 3' },
  'perp-fan-use-4': { zh: '启用均线 4', en: 'Use MA 4' },
  'perp-fan-length-4': { zh: '均线 4（最慢）', en: 'MA 4 (Slowest)' },
  'perp-fan-expand-bars': {
    zh: '扩张比较 K 线数',
    en: 'Expansion Lookback (Bars)',
  },
  'perp-fan-expand-bars-tip': {
    zh: '当前均线间距 > N 根 K 线前的间距，视为正在发散（净扩张，不要求逐根递增）',
    en: 'The spread now is wider than N bars ago (net growth, not bar after bar)',
  },
  'perp-fan-min-spread': { zh: '最小发散度 %', en: 'Min Spread %' },
  'perp-fan-min-spread-tip': {
    zh: '发散度 = (最高均线 − 最低均线) / 价格 × 100。低于此值视为缠绕，不算发散',
    en: 'Spread = (highest MA − lowest MA) / price × 100. Below this the averages are tangled, not fanning',
  },
  'perp-fan-trend-filter': {
    zh: '金叉 / 死叉看长期均线方向',
    en: 'Crosses Follow the Long MA',
  },
  'perp-fan-trend-filter-tip': {
    zh: '多头发散要求均线 2 走平或上升、均线 1 上扬（长期均线向下时的上穿不算金叉）；空头发散要求均线 2 走平或下跌、均线 1 下跌',
    en: 'A bullish fan needs MA 2 flat or rising and MA 1 rising (crossing up through a falling MA 2 is no golden cross); a bearish one MA 2 flat or falling and MA 1 falling',
  },
  'perp-fan-flat-atr': {
    zh: '走平阈值（ATR/根）',
    en: 'Flat Threshold (ATR/Bar)',
  },
  'perp-fan-flat-atr-tip': {
    zh: '均线方向 = 与半个周期前（均线 20 即 10 根 K 线前）相比的净变化。平均每根不超过 ATR(14) 的这个倍数视为走平，超过为上升 / 下跌',
    en: 'An average’s direction = its net move over half its length (10 bars for a 20). Less than this many ATR(14) per bar is flat; more is rising / falling',
  },
  'perp-fan-points-group': { zh: '买卖点', en: 'Buy / Sell Points' },
  'perp-fan-show-points': {
    zh: '标记买点 / 卖点 1–3',
    en: 'Mark Buy / Sell Points 1–3',
  },
  'perp-fan-show-point-1': {
    zh: '买点 / 卖点 1（黄金 / 死亡交叉）',
    en: 'Points 1 (Golden / Death Cross)',
  },
  'perp-fan-show-point-2': {
    zh: '买点 / 卖点 2（小幅跌破 / 小幅突破）',
    en: 'Points 2 (Shallow Break)',
  },
  'perp-fan-show-point-3': {
    zh: '买点 / 卖点 3（回踩不破 / 反弹不过）',
    en: 'Points 3 (Pullback / Rally Holds)',
  },
  'perp-fan-show-point-3-tip': {
    zh: '缺省关闭。关掉的类型不参与计算：同一波只出一个 2 或 3，关掉 3 时那一波的 2 照常标出',
    en: 'Off by default. A type turned off isn’t computed at all: a wave gives one 2 or 3, so with 3 off its wave still shows the 2',
  },
  'perp-fan-show-points-tip': {
    zh: '1 黄金 / 死亡交叉：交叉确认时标记，离压力位（支撑位）太近则等放量突破；2 小幅跌破 / 突破：金叉（死叉）收回且收盘站上（跌破）均线 2 时标记，有反转 K 线时可提前（标「·早」）；3 回踩不破 / 反弹不过：回踩触及均线 2 未破后，阳线（阴线）放量站上（跌破）均线 1 时标记。同一波（到创新高 / 新低为止）只出一个 2 或 3。均线 1 为短期、均线 2 为长期',
    en: '1 golden / death cross: marked when the cross confirms, or on a volume breakout if a level is too close. 2 shallow break: marked when MA 1 crosses back and the close is back across MA 2, or earlier after a reversal candle ("early"). 3 pullback / rally holds: marked when, after testing MA 2 without breaking it, a candle on volume closes back across MA 1. One 2 or 3 a wave (until a new high / low). MA 1 is the short average, MA 2 the long one',
  },
  'perp-fan-pivot-bars': { zh: '压力 / 支撑位强度', en: 'Swing Strength' },
  'perp-fan-pivot-bars-tip': {
    zh: '压力位 = 高于左右各 N 根 K 线的高点（支撑位同理取低点），右侧 N 根走完即算修正完成',
    en: 'Resistance = a high above N bars on each side (support: a low below them); the N bars after it are the correction',
  },
  'perp-fan-touch-atr': {
    zh: '买卖点 3：回踩触及区（ATR）',
    en: 'Point 3: Touch Zone (ATR)',
  },
  'perp-fan-touch-atr-tip': {
    zh: '回踩期间最低价进入均线 2 上方这么多倍 ATR(14) 以内（且当根均线 2 斜率仍 > 走平阈值）才算真正测试了均线支撑。卖点 3 看最高价与均线 2 下方',
    en: 'A pullback low within this many ATR(14) above MA 2 (with MA 2 still sloping above the flat threshold that bar) has really tested it. Point 3 sell: the high, under MA 2',
  },
  'perp-fan-pierce-atr': {
    zh: '买卖点 3：允许刺穿（ATR）',
    en: 'Point 3: Allowed Pierce (ATR)',
  },
  'perp-fan-pierce-atr-tip': {
    zh: '回踩全程收盘必须在均线 2 之上，下影线最多刺穿均线 2 这么多倍 ATR；超过、或任一根收盘跌破均线 2、或均线 2 斜率 ≤ 0，本波回踩不再出买点 3',
    en: 'Through the pullback every close stays over MA 2 and a low pierces it by at most this many ATR; past that, a close under MA 2, or MA 2 sloping 0 or down ends this wave’s point 3',
  },
  'perp-fan-dip-bars': {
    zh: '小幅跌破最多 K 线数',
    en: 'Shallow Break Max Bars',
  },
  'perp-fan-dip-bars-tip': {
    zh: '买点 / 卖点 2：均线 1 跌破（突破）均线 2 后在这么多根 K 线内收回，收回后再等这么多根让收盘站上（跌破）均线 2；这样短暂越过后的收回也不算黄金 / 死亡交叉',
    en: 'Point 2: MA 1 must be back across MA 2 within this many bars, and the close back above (below) MA 2 within as many after. Coming back from so short a stay is no golden / death cross either',
  },
  'perp-fan-cross-slope-low': {
    zh: '买卖点 1：均线 2 斜率下限（ATR/根）',
    en: 'Point 1: MA 2 Slope Floor (ATR/Bar)',
  },
  'perp-fan-cross-slope-low-tip': {
    zh: '金叉那根均线 2 的斜率要高于此值（且高于 3 根前、此前有一段下跌）才算底部反转；死叉取相反数。缺省 -0.06，容纳 V / W 底时均线的滞后',
    en: 'A golden cross is a bottom reversal only with MA 2 sloping above this (and above 3 bars before, after a real decline); negated for a death cross. -0.06 by default, room for the average’s lag at a V or W bottom',
  },
  'perp-fan-cross-slope-high': {
    zh: '买卖点 1：底部反转斜率上限（ATR/根）',
    en: 'Point 1: Reversal Slope Ceiling (ATR/Bar)',
  },
  'perp-fan-cross-slope-high-tip': {
    zh: '金叉那根均线 2 斜率不超过此值算底部反转；超过算趋势中继，不要求此前下跌，但离上方压力位要有 1 倍 ATR，否则等放量突破。死叉取相反数',
    en: 'Up to this, a golden cross is a bottom reversal; above it, a trend continuation: no prior decline needed, but 1 ATR of room under resistance or a volume breakout first. Negated for a death cross',
  },
  'perp-fan-room-atr': {
    zh: '买卖点 1：直接入场所需空间（ATR）',
    en: 'Point 1: Room to Enter on the Cross (ATR)',
  },
  'perp-fan-room-atr-tip': {
    zh: '底部反转金叉收盘价离上方最近压力位（60 根内的摆动高点）至少这么多倍 ATR 时金叉收盘即入场，否则等放量突破该压力位。死叉同理看下方支撑位',
    en: 'A bottom-reversal cross enters on its close with at least this many ATR up to the nearest resistance (a swing high within 60 bars); short of it, it waits for a volume breakout. A death cross looks at support below',
  },
  'perp-fan-breakout-bars': {
    zh: '买卖点 1：等待突破 K 线数',
    en: 'Point 1: Bars to Wait for the Breakout',
  },
  'perp-fan-breakout-bars-tip': {
    zh: '离压力位太近的金叉在这么多根 K 线内没有放量突破就作废；期间均线 1 跌回均线 2 下方、或均线 2 斜率跌到下限也作废',
    en: 'A cross too close under resistance lapses without a volume breakout within this many bars, or once MA 1 falls back under MA 2 or MA 2’s slope sinks to the floor',
  },
  'perp-fan-rise-atr': {
    zh: '均线 2 明确上升阈值（ATR/根）',
    en: 'MA 2 Clearly Rising (ATR/Bar)',
  },
  'perp-fan-rise-atr-tip': {
    zh: '买点 / 卖点 2：均线 2 平均每根的净变化超过 ATR(14) 的这个倍数才算明确上升（下降）。跌破那根与入场那根都要满足，期间走平或拐头即放弃',
    en: 'Point 2: MA 2 is clearly rising (falling) only above this many ATR(14) per bar. Needed on the dip bar and the entry bar; the setup is dropped if MA 2 flattens or turns in between',
  },
  'perp-fan-valid-bars': {
    zh: '买卖点 3：回踩有效 K 线数',
    en: 'Point 3: Bars After the Low',
  },
  'perp-fan-valid-bars-tip': {
    zh: '从回踩最低的那次触线（触线当根算第 0 根，二次探底持平或更低会重新计时）起，这么多根内没出现放量站上均线 1 的阳线就作废，直到创出波段新高',
    en: 'From the lowest touch of MA 2 (that bar is 0; an equal or lower second touch restarts the count), no up candle closing over MA 1 on volume within this many bars ends the pullback until a new wave high',
  },
  'perp-fan-point-buy': { zh: '买{n}', en: 'B{n}' },
  'perp-fan-point-sell': { zh: '卖{n}', en: 'S{n}' },
  'perp-fan-point-buy-early': { zh: '买{n}·早', en: 'B{n}·early' },
  'perp-fan-point-sell-early': { zh: '卖{n}·早', en: 'S{n}·early' },
  'perp-fan-point-buy-1': {
    zh: '买点 1 · 黄金交叉（{mode}）：均线 1 上穿均线 2，均线 2 斜率 {slope} ATR/根；{entry}',
    en: 'Buy 1 · Golden cross ({mode}): MA 1 crossed above MA 2, MA 2 sloping {slope} ATR/bar; {entry}',
  },
  'perp-fan-cross-reversal-buy': { zh: '底部反转', en: 'bottom reversal' },
  'perp-fan-cross-reversal-sell': { zh: '顶部反转', en: 'top reversal' },
  'perp-fan-cross-trend': { zh: '趋势中继', en: 'trend continuation' },
  'perp-fan-entry-open-buy': {
    zh: '金叉收盘入场，上方 60 根内没有压力位',
    en: 'entered on the cross’s close, no resistance above within 60 bars',
  },
  'perp-fan-entry-open-sell': {
    zh: '死叉收盘入场，下方 60 根内没有支撑位',
    en: 'entered on the cross’s close, no support below within 60 bars',
  },
  'perp-fan-entry-room-buy': {
    zh: '金叉收盘入场，离上方最近压力位 {level} 还有 {room} ATR',
    en: 'entered on the cross’s close, {room} ATR below the nearest resistance {level}',
  },
  'perp-fan-entry-room-sell': {
    zh: '死叉收盘入场，离下方最近支撑位 {level} 还有 {room} ATR',
    en: 'entered on the cross’s close, {room} ATR above the nearest support {level}',
  },
  'perp-fan-entry-breakout-buy': {
    zh: '金叉时离上方压力位 {level} 只有 {room} ATR，放量突破后入场',
    en: 'the cross was only {room} ATR below resistance {level}; entered when it broke out on volume',
  },
  'perp-fan-entry-breakout-sell': {
    zh: '死叉时离下方支撑位 {level} 只有 {room} ATR，放量跌破后入场',
    en: 'the cross was only {room} ATR above support {level}; entered when it broke down on volume',
  },
  'perp-fan-down-bars': {
    zh: '买卖点 1：此前下跌至少持续 K 线数',
    en: 'Point 1: Bars the Decline Must Have Lasted',
  },
  'perp-fan-down-bars-tip': {
    zh: '底部反转金叉要求交叉前 20 根里，至少这么多根的均线 2 斜率 ≤ -0.035 ATR/根（明确下跌）。横盘里一次急跌后的反抽不算底部反转。死叉取相反数（此前上涨持续）',
    en: 'A bottom-reversal golden cross needs MA 2 clearly falling (slope ≤ -0.035 ATR/bar) on at least this many of the 20 bars before it: a bounce after one sharp drop out of a range is no bottom. Negated for a death cross (a rise that lasted)',
  },
  'perp-fan-next-room': {
    zh: '买卖点 1：入场时离下一压力位至少 1 ATR',
    en: 'Point 1: At Least 1 ATR to the Next Level at Entry',
  },
  'perp-fan-next-room-tip': {
    zh: '打开后，入场那根收盘离上方下一个压力位（死叉看下方支撑位）不足 1 倍 ATR 就不标买卖点 1——突破了一道压力又顶到下一道。缺省关：V 底反弹常常紧贴着一串小压力位，会被一起剔掉',
    en: 'When on, no point 1 if the entry close sits under 1 ATR from the next level up (down for a death cross) — through one wall and straight into the next. Off by default: a V bottom’s rebound often runs into a string of small levels and would go too',
  },
  'perp-fan-cross-pattern': {
    zh: '（交叉当根收出{pattern}，突破不看量）',
    en: ' ({pattern} on the cross bar: no volume needed for the breakout)',
  },
  'perp-fan-trigger-pattern': {
    zh: '（站回均线 1 那根收出{pattern}，突破不看量）',
    en: ' ({pattern} on the trigger bar: no volume needed for the breakout)',
  },
  'perp-fan-volume-none-close': {
    zh: '（K 线无成交量，只看收盘）',
    en: ' (no volume on these candles: the close alone)',
  },
  'perp-fan-point-buy-2': {
    zh: '买点 2 · 小幅跌破：均线 1 短暂跌破明确上升的均线 2 后金叉收回，收盘重新站上均线 2（{level}）',
    en: 'Buy 2 · Shallow break: MA 1 dipped below a clearly rising MA 2 and crossed back; the close is back above MA 2 ({level})',
  },
  'perp-fan-point-buy-2-early': {
    zh: '买点 2 · 提前入场：均线 1 跌破明确上升的均线 2 时收出{pattern}{volume}；收盘重新站上均线 2（{level}）与均线 1，均线 1 拐头向上，尚未金叉',
    en: 'Buy 2 · Early entry: {pattern}{volume} as MA 1 dipped below a clearly rising MA 2; the close is back above MA 2 ({level}) and MA 1, MA 1 turning up before the cross',
  },
  'perp-fan-pattern-pinbar-buy': {
    zh: '长下影 Pinbar',
    en: 'a long-lower-wick pin bar',
  },
  'perp-fan-pattern-engulfing-buy': {
    zh: '看涨吞没',
    en: 'a bullish engulfing',
  },
  'perp-fan-pattern-piercing-buy': {
    zh: '刺透形态',
    en: 'a piercing line',
  },
  'perp-fan-pattern-star-buy': {
    zh: '启明星',
    en: 'a morning star',
  },
  'perp-fan-pattern-piercing-sell': {
    zh: '乌云盖顶',
    en: 'a dark cloud cover',
  },
  'perp-fan-pattern-star-sell': {
    zh: '黄昏之星',
    en: 'an evening star',
  },
  'perp-fan-pattern-pinbar-sell': {
    zh: '长上影 Pinbar',
    en: 'a long-upper-wick pin bar',
  },
  'perp-fan-pattern-engulfing-sell': {
    zh: '看跌吞没',
    en: 'a bearish engulfing',
  },
  'perp-fan-volume-shape3-buy': {
    zh: '量价配合：回踩阶段缩量（抛压枯竭），启动阳线放量（多头重新接管）',
    en: 'Volume agrees: the pullback on shrinking volume (selling dried up), the launch candle on a surge (buyers back in charge)',
  },
  'perp-fan-volume-shape3-sell': {
    zh: '量价配合：反弹阶段缩量（买盘乏力），启动阴线放量（空头重新接管）',
    en: 'Volume agrees: the rally on shrinking volume (buying ran out), the launch candle on a surge (sellers back in charge)',
  },
  'perp-fan-ma1-turn-buy': { zh: '均线 1 拐头向上', en: 'MA 1 turning up' },
  'perp-fan-ma1-turn-sell': { zh: '均线 1 拐头向下', en: 'MA 1 turning down' },
  'perp-fan-entry3-room-buy': {
    zh: '离前高 {level} 还有 {room} ATR，收盘入场',
    en: 'entered on the close, {room} ATR under the wave high {level}',
  },
  'perp-fan-entry3-room-sell': {
    zh: '离前低 {level} 还有 {room} ATR，收盘入场',
    en: 'entered on the close, {room} ATR over the wave low {level}',
  },
  'perp-fan-entry3-breakout-buy': {
    zh: '离前高 {level} 只有 {room} ATR，放量突破前高后入场',
    en: 'only {room} ATR under the wave high {level}; entered when it broke out on volume',
  },
  'perp-fan-entry3-breakout-sell': {
    zh: '离前低 {level} 只有 {room} ATR，放量跌破前低后入场',
    en: 'only {room} ATR over the wave low {level}; entered when it broke down on volume',
  },
  'perp-fan-pattern-harami-buy': {
    zh: '孕线突破',
    en: 'an inside-bar breakout',
  },
  'perp-fan-pattern-harami-sell': {
    zh: '孕线跌破',
    en: 'an inside-bar breakdown',
  },
  'perp-fan-volume-shape-buy': {
    zh: '量价配合：跌破均线 2 的阴线缩量（只是多头了结、没有真实卖盘），重新站上那根阳线放量（多头重新主导）',
    en: 'Volume agrees: the down candles below MA 2 came on shrinking volume (longs taking profit, no real selling), the candle back above on a surge (buyers back in charge)',
  },
  'perp-fan-volume-shape-sell': {
    zh: '量价配合：突破均线 2 的阳线缩量（只是空头平仓的无量虚涨），重新跌破那根阴线放量（新空头入场主导）',
    en: 'Volume agrees: the up candles above MA 2 came on shrinking volume (shorts covering, no real buying), the candle back below on a surge (new sellers in charge)',
  },
  'perp-fan-volume-up': { zh: '且放量', en: ' on rising volume' },
  'perp-fan-volume-none': {
    zh: '（K 线无成交量，只看形态）',
    en: ' (no volume on these candles: pattern only)',
  },
  'perp-fan-point-buy-3': {
    zh: '买点 3 · 回踩不破：均线 2 上扬（斜率 {slope} ATR/根），回踩至 {low} 触及均线 2 未破，阳线放量站上均线 1（{confirm}）；{entry}',
    en: 'Buy 3 · Pullback holds: MA 2 rising ({slope} ATR/bar), the pullback touched it at {low} without breaking it, an up candle on volume closed over MA 1 ({confirm}); {entry}',
  },
  'perp-fan-point-sell-1': {
    zh: '卖点 1 · 死亡交叉（{mode}）：均线 1 下穿均线 2，均线 2 斜率 {slope} ATR/根；{entry}',
    en: 'Sell 1 · Death cross ({mode}): MA 1 crossed below MA 2, MA 2 sloping {slope} ATR/bar; {entry}',
  },
  'perp-fan-point-sell-2': {
    zh: '卖点 2 · 小幅突破：均线 1 短暂突破明确下降的均线 2 后死叉回落，收盘重新跌破均线 2（{level}）',
    en: 'Sell 2 · Shallow break: MA 1 poked above a clearly falling MA 2 and crossed back; the close is back below MA 2 ({level})',
  },
  'perp-fan-point-sell-2-early': {
    zh: '卖点 2 · 提前入场：均线 1 突破明确下降的均线 2 时收出{pattern}{volume}；收盘重新跌破均线 2（{level}）与均线 1，均线 1 拐头向下，尚未死叉',
    en: 'Sell 2 · Early entry: {pattern}{volume} as MA 1 poked above a clearly falling MA 2; the close is back below MA 2 ({level}) and MA 1, MA 1 turning down before the cross',
  },
  'perp-fan-point-sell-3': {
    zh: '卖点 3 · 反弹不过：均线 2 下行（斜率 {slope} ATR/根），反弹至 {low} 触及均线 2 未过，阴线放量跌破均线 1（{confirm}）；{entry}',
    en: 'Sell 3 · Rally fails: MA 2 falling ({slope} ATR/bar), the rally touched it at {low} without getting through, a down candle on volume closed under MA 1 ({confirm}); {entry}',
  },
  'perp-fan-show-marks': {
    zh: '图表上标记发散起点',
    en: 'Mark Where a Fan Starts',
  },
  'perp-fan-show-averages': {
    zh: '在图上画出这几条均线',
    en: 'Plot the Averages',
  },
  'perp-fan-color-bull': { zh: '多头发散', en: 'Bullish Fan' },
  'perp-fan-color-bear': { zh: '空头发散', en: 'Bearish Fan' },
  'perp-fan-color-ma-1': { zh: '均线 1', en: 'MA 1' },
  'perp-fan-color-ma-2': { zh: '均线 2', en: 'MA 2' },
  'perp-fan-color-ma-3': { zh: '均线 3', en: 'MA 3' },
  'perp-fan-color-ma-4': { zh: '均线 4', en: 'MA 4' },
  'perp-fan-bull': { zh: '多头发散', en: 'Bull Fan' },
  'perp-fan-bear': { zh: '空头发散', en: 'Bear Fan' },
  'perp-fan-spread': { zh: '发散度 {pct}%', en: 'Spread {pct}%' },
  // The fan's multi-timeframe panel (lib/vela/ma-fan-mtf.ts, #1757)
  'perp-fan-mtf-group': { zh: '多周期状态面板', en: 'Multi-Timeframe Panel' },
  'perp-fan-mtf-show': { zh: '显示多周期状态面板', en: 'Show the Panel' },
  'perp-fan-mtf-position': { zh: '面板位置', en: 'Panel Position' },
  'perp-fan-mtf-pos-top-right': { zh: '右上', en: 'Top Right' },
  'perp-fan-mtf-pos-bottom-right': { zh: '右下', en: 'Bottom Right' },
  'perp-fan-mtf-pos-top-left': { zh: '左上', en: 'Top Left' },
  'perp-fan-mtf-pos-bottom-left': { zh: '左下', en: 'Bottom Left' },
  'perp-fan-mtf-div-window': {
    zh: '面板显示最近背离（该周期 K 线数内）',
    en: 'Recent Divergence Within (Bars)',
  },
  'perp-fan-mtf-div-window-tip': {
    zh: '「背离」列显示该周期最近一次确认背离；距背离点超过此 K 线数则显示「—」。背离按「MACD / RSI 顶底背离」指标的默认参数计算（DIF + RSI）',
    en: 'The Divergence column shows the latest confirmed divergence on that timeframe, or “—” once it is more bars back than this. Computed with the MACD / RSI Divergence study’s defaults (DIF + RSI)',
  },
  'perp-fan-mtf-slot-1': { zh: '周期 1', en: 'Timeframe 1' },
  'perp-fan-mtf-slot-2': { zh: '周期 2', en: 'Timeframe 2' },
  'perp-fan-mtf-slot-3': { zh: '周期 3', en: 'Timeframe 3' },
  'perp-fan-mtf-slot-4': { zh: '周期 4', en: 'Timeframe 4' },
  'perp-fan-mtf-slot-5': { zh: '周期 5', en: 'Timeframe 5' },
  'perp-fan-mtf-slot-6': { zh: '周期 6', en: 'Timeframe 6' },
  'perp-fan-mtf-slot-tip': {
    zh: '勾选框：面板里显示这一行。低于图表周期的会显示「关闭或低于图表周期」',
    en: 'The checkbox shows this row in the panel. Rows below the chart’s timeframe read “Off or below the chart’s timeframe”',
  },
  'perp-fan-mtf-col-tf': { zh: '周期', en: 'TF' },
  'perp-fan-mtf-col-state': { zh: '均线状态', en: 'MA State' },
  'perp-fan-mtf-col-spread': { zh: '发散度', en: 'Spread' },
  'perp-fan-mtf-col-div': { zh: '背离', en: 'Divergence' },
  'perp-fan-mtf-off': {
    zh: '关闭或低于图表周期',
    en: 'Off or below the chart’s timeframe',
  },
  'perp-fan-state-bull-fan': { zh: '多头发散', en: 'Bull Fan' },
  'perp-fan-state-bull-stack': { zh: '多头排列', en: 'Bull Stack' },
  'perp-fan-state-tangled': { zh: '缠绕/无序', en: 'Tangled' },
  'perp-fan-state-bear-stack': { zh: '空头排列', en: 'Bear Stack' },
  'perp-fan-state-bear-fan': { zh: '空头发散', en: 'Bear Fan' },
  'perp-fan-mtf-div-bear': {
    zh: '顶背{star} {n} 根前',
    en: 'Bear div{star} {n} bars ago',
  },
  'perp-fan-mtf-div-bull': {
    zh: '底背{star} {n} 根前',
    en: 'Bull div{star} {n} bars ago',
  },
  // Bar count study (lib/vela/bar-count.ts, #1756)
  'perp-bar-count-title': { zh: 'K 线计数', en: 'Bar Count' },
  'perp-bar-count-short-title': { zh: 'K 线计数', en: 'Bar Count' },
  'perp-bar-count-group': { zh: 'K 线计数', en: 'Bar Count' },
  'perp-bar-count-every': {
    zh: '每隔 X 根标一次',
    en: 'Display at Every X Bars',
  },
  'perp-bar-count-day-start': { zh: '每日从几点重新计数', en: 'Day Starts At' },
  'perp-bar-count-day-start-tip': {
    zh: 'UTC：同 TradingView 上加密货币交易所的日界（北京时间 8:00）；UTC+8：同本站日线（北京时间 0:00）；本地：按显示时区的 0 点',
    en: 'UTC: the day TradingView uses for crypto exchanges; UTC+8: the day our daily candles use; Local: midnight in your timezone',
  },
  'perp-bar-count-day-local': { zh: '本地时区', en: 'Local Time' },
  'perp-bar-count-size': { zh: '文字大小', en: 'Label Size' },
  'perp-bar-count-size-auto': { zh: '自动', en: 'Auto' },
  'perp-bar-count-size-huge': { zh: '特大', en: 'Huge' },
  'perp-bar-count-size-large': { zh: '大', en: 'Large' },
  'perp-bar-count-size-normal': { zh: '普通', en: 'Normal' },
  'perp-bar-count-size-small': { zh: '小', en: 'Small' },
  'perp-bar-count-size-tiny': { zh: '极小', en: 'Tiny' },
  'perp-bar-count-color': { zh: '文字颜色', en: 'Text Color' },
  // Hover lookback + ATR study (lib/vela/hover-ruler.ts)
  'perp-hr-title': { zh: '悬停回看与 ATR', en: 'Hover Lookback & ATR' },
  'perp-hr-short-title': { zh: '回看·ATR', en: 'Lookback ATR' },
  'perp-hr-group-range': { zh: '回看区间', en: 'Lookback' },
  'perp-hr-group-count': { zh: '计数', en: 'Count' },
  'perp-hr-group-atr': { zh: 'ATR', en: 'ATR' },
  'perp-hr-lookback': { zh: '回看根数', en: 'Lookback Bars' },
  'perp-hr-lookback-tip': {
    zh: '不含鼠标所在的那根：20 = 它前面的 20 根，第 1 根在最左、第 20 根紧挨着它',
    en: 'The hovered bar not included: 20 = the 20 bars before it; bar 1 is the leftmost, bar 20 right next to it',
  },
  'perp-hr-range-style': { zh: '区分方式', en: 'Style' },
  'perp-hr-range-none': { zh: '无', en: 'None' },
  'perp-hr-range-line': { zh: '垂直线', en: 'Vertical Line' },
  'perp-hr-range-background': { zh: '背景', en: 'Background' },
  'perp-hr-range-both': { zh: '垂直线和背景', en: 'Line and Background' },
  'perp-hr-range-color': { zh: '区分颜色', en: 'Color' },
  'perp-hr-show-count': { zh: '显示计数', en: 'Show Count' },
  'perp-hr-count-every': { zh: '每隔 X 根标一次', en: 'Label Every X Bars' },
  'perp-hr-count-every-tip': {
    zh: '从第 1 根起标：2 = 1、3、5…，1 = 每根都标',
    en: 'Counted from bar 1: 2 = 1, 3, 5…; 1 = every bar',
  },
  'perp-hr-count-color': { zh: '计数颜色', en: 'Count Color' },
  'perp-hr-show-atr': { zh: '显示 ATR', en: 'Show ATR' },
  'perp-hr-atr-length': { zh: 'ATR 周期', en: 'ATR Length' },
  'perp-hr-atr-mult': { zh: 'ATR 倍数', en: 'ATR Multiplier' },
  'perp-hr-atr-mult-tip': {
    zh: '线段长度 = 倍数 × ATR，从当前 K 线的最高价往上、最低价往下画（按「显示位置」）',
    en: 'Segment length = multiplier × ATR, from the hovered bar’s high up and / or its low down (see Position)',
  },
  'perp-hr-atr-side': { zh: '显示位置', en: 'Position' },
  'perp-hr-atr-both': { zh: '顶部和底部', en: 'Above and Below' },
  'perp-hr-atr-top': { zh: 'K 线顶部', en: 'Above the Bar' },
  'perp-hr-atr-bottom': { zh: 'K 线底部', en: 'Below the Bar' },
  'perp-hr-atr-color': { zh: '顶部颜色', en: 'Upper Color' },
  'perp-hr-atr-color-bottom': { zh: '底部颜色', en: 'Lower Color' },
  // Multi-timeframe FVG study (lib/vela/fvg.ts)
  'perp-fvg-title': {
    zh: '多周期 FVG（公允价值缺口）',
    en: 'Multi-timeframe FVG',
  },
  'perp-fvg-short-title': { zh: 'FVG', en: 'FVG' },
  'perp-fvg-group': { zh: 'FVG', en: 'FVG' },
  'perp-fvg-group-timeframes': { zh: '周期', en: 'Timeframes' },
  'perp-fvg-group-style': { zh: '样式', en: 'Style' },
  'perp-fvg-bars': { zh: '最近 N 根 K 线', en: 'Last N Bars' },
  'perp-fvg-bars-tip': {
    zh: '按每个周期自己的已收盘 K 线数：20 = 5m 看最近 20 根 5m，1W 看最近 20 根周线。只显示仍有效的 FVG：价格（含影线）走完整个缺口后消失，部分回补仍保留原来的区域',
    en: 'Counted in each timeframe’s own closed bars: 20 = the last 20 5m bars for 5m, the last 20 weekly bars for 1W. Only valid gaps show: one goes once price (wicks included) has crossed all of it; a partly filled one keeps its original zone',
  },
  'perp-fvg-follow': {
    zh: '只显示当前周期及以上',
    en: 'Current Timeframe and Above Only',
  },
  'perp-fvg-follow-tip': {
    zh: '开启：在下面勾选的周期里，从图表周期起往上显示，切换图表周期时自动跟随，最多几个见下一项。关闭：勾选的周期全部显示。回放时只显示图表自己的周期',
    en: 'On: of the timeframes checked below, only the chart’s and those above it show, following it as you switch; the next setting caps how many. Off: every checked timeframe shows. A replay shows the chart’s own timeframe only',
  },
  'perp-fvg-nearest': {
    zh: '最多显示几个周期',
    en: 'Timeframes at Most',
  },
  'perp-fvg-nearest-tip': {
    zh: '从图表周期起往上数：3 = 5m 图显示 5m、15m、1H，15m 图显示 15m、1H、4H。取消勾选其中一个时不会用更大的周期补上。只在上面的开关开启时生效',
    en: 'Counted up from the chart’s timeframe: 3 = 5m, 15m and 1H on a 5m chart, 15m, 1H and 4H on a 15m one. Unchecking one of them doesn’t bring a larger one in. Applies only while the switch above is on',
  },
  'perp-fvg-tf-5m': { zh: '5m', en: '5m' },
  'perp-fvg-tf-15m': { zh: '15m', en: '15m' },
  'perp-fvg-tf-1h': { zh: '1H', en: '1H' },
  'perp-fvg-tf-4h': { zh: '4H', en: '4H' },
  'perp-fvg-tf-12h': { zh: '12H', en: '12H' },
  'perp-fvg-tf-1d': { zh: '1D', en: '1D' },
  'perp-fvg-tf-1w': { zh: '1W', en: '1W' },
  'perp-fvg-midline': { zh: '显示中线', en: 'Show Midline' },
  'perp-fvg-midline-tip': {
    zh: '缺口上下沿正中间（50%）的价位，画成虚线；区域太矮时不画',
    en: 'The price halfway between the gap’s edges (50%), dashed; left out when the zone is too thin',
  },
  'perp-fvg-menu-range': {
    zh: '{bottom} – {top}，中线 {mid}',
    en: '{bottom} – {top}, midline {mid}',
  },
  'perp-fvg-menu-color': { zh: '颜色', en: 'Color' },
  'perp-fvg-menu-hide': { zh: '隐藏全部 {name}', en: 'Hide All {name}' },
  'perp-fvg-menu-hide-one': { zh: '只隐藏这一个', en: 'Hide Only This One' },
  'perp-fvg-menu-restore': {
    zh: '恢复单独隐藏的 FVG（{n} 个）',
    en: 'Restore Hidden FVGs ({n})',
  },
  'perp-fvg-menu-timeframes': { zh: '显示的周期', en: 'Timeframes Shown' },
  'perp-fvg-menu-nearest': {
    zh: '只显示当前周期起最近 {n} 个',
    en: 'Nearest {n} from the Chart’s Up Only',
  },
  'perp-fvg-menu-settings': { zh: '指标设置…', en: 'Indicator Settings…' },
  'perp-fvg-menu-remove': { zh: '移除 FVG 指标', en: 'Remove FVG Indicator' },
  'perp-fvg-labels': { zh: '显示周期标签', en: 'Show Timeframe Labels' },
  'perp-fvg-labels-tip': {
    zh: '在价格轴前标出每个 FVG 的周期，例如「1W FVG」，箭头朝上是上涨缺口、朝下是下跌缺口；关闭后标签全部不显示，缺口两端的涨跌色竖条仍在',
    en: 'Names each gap’s timeframe in front of the price axis, e.g. “1W FVG”, with an up arrow for a bullish gap and a down arrow for a bearish one; off hides all labels, the up / down colored bars at each gap’s ends stay',
  },
  // Session breaks study (lib/vela/session-breaks.ts)
  'perp-sess-title': { zh: '交易时段分隔', en: 'Session Breaks' },
  'perp-sess-short-title': { zh: '时段分隔', en: 'Sessions' },
  'perp-sess-group-day': {
    zh: '每日分隔（加密货币 24 小时）',
    en: 'Daily Breaks (24h Crypto)',
  },
  'perp-sess-day-break': { zh: '显示每日分隔线', en: 'Show Daily Breaks' },
  'perp-sess-day-tip': {
    zh: '加密货币全天候交易，没有开盘收盘，以每个自然日的 0 点作为一个交易时段的开始',
    en: 'Crypto trades around the clock, so each calendar day counts as one session',
  },
  'perp-sess-day-start': { zh: '每日分隔时区', en: 'Day Starts At' },
  'perp-sess-day-start-tip': {
    zh: 'UTC+8：同本站日线（北京时间 0:00，OKX / Bitget 日线开盘）；UTC：同 TradingView 上加密货币交易所的日界（北京时间 8:00）；本地：显示时区的 0 点',
    en: 'UTC+8: our daily candles (OKX / Bitget open at UTC+8 midnight); UTC: the day TradingView uses for crypto exchanges; Local: midnight in your timezone',
  },
  'perp-sess-day-color': { zh: '分隔线颜色', en: 'Line Color' },
  'perp-sess-group-markets': { zh: '股市交易时段', en: 'Stock Market Hours' },
  'perp-sess-markets-tip': {
    zh: '按交易所当地时间换算到图表上，自动跟随夏令时；只含连续竞价（不含盘前盘后），午休不着色；跳过周末；美股另按 NYSE 休市日与提前收盘（13:00）处理，其他市场不识别节假日',
    en: 'Converted from the exchange’s local time, following daylight saving. Regular trading only (no pre- or after-hours), lunch breaks unshaded. Weekends are skipped; US hours also follow NYSE holidays and early closes (13:00), other markets’ holidays are not known',
  },
  'perp-sess-market-us': {
    zh: '美股 09:30–16:00（纽约）',
    en: 'US 09:30–16:00 (New York)',
  },
  'perp-sess-market-jp': {
    zh: '日股 09:00–15:30（东京）',
    en: 'Japan 09:00–15:30 (Tokyo)',
  },
  'perp-sess-market-kr': {
    zh: '韩股 09:00–15:30（首尔）',
    en: 'Korea 09:00–15:30 (Seoul)',
  },
  'perp-sess-market-hk': {
    zh: '港股 09:30–16:00（香港）',
    en: 'Hong Kong 09:30–16:00',
  },
  'perp-sess-market-cn': {
    zh: 'A 股 09:30–15:00（上海）',
    en: 'China A 09:30–15:00 (Shanghai)',
  },
  'perp-sess-market-uk': {
    zh: '英股 08:00–16:30（伦敦）',
    en: 'UK 08:00–16:30 (London)',
  },
  'perp-sess-market-de': {
    zh: '德股 09:00–17:30（法兰克福）',
    en: 'Germany 09:00–17:30 (Frankfurt)',
  },
  'perp-sess-name-us': { zh: '美股', en: 'US' },
  'perp-sess-name-jp': { zh: '日股', en: 'JP' },
  'perp-sess-name-kr': { zh: '韩股', en: 'KR' },
  'perp-sess-name-hk': { zh: '港股', en: 'HK' },
  'perp-sess-name-cn': { zh: 'A 股', en: 'CN' },
  'perp-sess-name-uk': { zh: '英股', en: 'UK' },
  'perp-sess-name-de': { zh: '德股', en: 'DE' },
  'perp-sess-name-custom': { zh: '自定义', en: 'Custom' },
  'perp-sess-group-custom': { zh: '自定义时段', en: 'Custom Session' },
  'perp-sess-custom': { zh: '显示自定义时段', en: 'Show Custom Session' },
  'perp-sess-custom-hours': { zh: '开始 / 结束', en: 'Start / End' },
  'perp-sess-custom-hours-tip': {
    zh: '结束早于开始表示跨过午夜（如 22:00–05:00）',
    en: 'An end before the start runs past midnight (e.g. 22:00–05:00)',
  },
  'perp-sess-custom-zone': { zh: '时区', en: 'Timezone' },
  'perp-sess-custom-weekdays': {
    zh: '仅周一至周五',
    en: 'Monday to Friday Only',
  },
  'perp-sess-zone-local': { zh: '本地时区', en: 'Local Time' },
  'perp-sess-zone-new-york': { zh: '纽约', en: 'New York' },
  'perp-sess-zone-london': { zh: '伦敦', en: 'London' },
  'perp-sess-zone-frankfurt': { zh: '法兰克福', en: 'Frankfurt' },
  'perp-sess-zone-tokyo': { zh: '东京', en: 'Tokyo' },
  'perp-sess-zone-seoul': { zh: '首尔', en: 'Seoul' },
  'perp-sess-zone-hong-kong': { zh: '香港', en: 'Hong Kong' },
  'perp-sess-zone-shanghai': { zh: '上海', en: 'Shanghai' },
  'perp-sess-zone-singapore': { zh: '新加坡', en: 'Singapore' },
  'perp-sess-zone-sydney': { zh: '悉尼', en: 'Sydney' },
  'perp-sess-group-style': { zh: '样式', en: 'Style' },
  'perp-sess-market-lines': {
    zh: '开盘 / 收盘竖线',
    en: 'Open / Close Lines',
  },
  'perp-sess-shade': { zh: '交易时段背景着色', en: 'Shade Trading Hours' },
  'perp-sess-opacity': { zh: '背景不透明度（%）', en: 'Shade Opacity (%)' },
  'perp-sess-labels': { zh: '开盘线标注市场名', en: 'Label the Open' },
  'perp-sess-line-style': { zh: '线型', en: 'Line Style' },
  'perp-sess-line-solid': { zh: '实线', en: 'Solid' },
  'perp-sess-line-dashed': { zh: '虚线', en: 'Dashed' },
  'perp-sess-line-dotted': { zh: '点线', en: 'Dotted' },
  'perp-sess-line-width': { zh: '线宽', en: 'Line Width' },
  'perp-sess-intraday-only': {
    zh: '只在日内周期显示',
    en: 'Intraday Timeframes Only',
  },
  // H1 / H2 pullback count (lib/vela/bar-counting.ts)
  'perp-bc-title': { zh: 'H1/H2 回调计数', en: 'H1/H2 Pullback Count' },
  'perp-bc-short-title': { zh: 'H1/H2', en: 'H1/H2' },
  'perp-bc-group-trend': { zh: '趋势判定', en: 'Trend' },
  'perp-bc-ema-length': { zh: 'EMA 周期', en: 'EMA Length' },
  'perp-bc-ema-length-tip': {
    zh: '用这条 EMA 判断趋势：多头要求收盘在 EMA 上方（这一根的 EMA 也就在上行），空头相反（Al Brooks 常用 20 EMA）',
    en: 'The EMA that defines the trend: a bull count needs the close above it (which is the EMA rising on that bar), a bear count the reverse (Al Brooks uses the 20 EMA)',
  },
  'perp-bc-lookback': {
    zh: '趋势新高 / 新低回看根数',
    en: 'New Extreme Lookback',
  },
  'perp-bc-lookback-tip': {
    zh: '创出这么多根 K 线以来的新高（新低）并满足 EMA 条件时开始计数；之后每创一次新高（新低），计数归零',
    en: 'Counting starts at a new high (low) of this many bars that meets the EMA condition; every later new trend high (low) resets the count to zero',
  },
  'perp-bc-group-count': { zh: '计数', en: 'Count' },
  'perp-bc-show-counts': { zh: '标出每一次计数', en: 'Label Every Count' },
  'perp-bc-show-counts-tip': {
    zh: '关闭后只标出入场的那几次',
    en: 'Off: only the attempts taken as entries are labelled',
  },
  'perp-bc-count-mode': { zh: '计数方式', en: 'Count By' },
  'perp-bc-count-legs': { zh: '按波段', en: 'Legs' },
  'perp-bc-count-bars': { zh: '逐根', en: 'Bars' },
  'perp-bc-count-mode-tip': {
    zh: '按波段（缺省）：上一次计数之后回调先创出新低（新高）——上一次尝试失败——才计下一次，横盘里不会连着数。逐根：任何一根前高更低（前低更高）的 K 线都允许计下一次。最多数到 H3 / L3',
    en: 'Legs: the next count needs the pullback to make a new extreme after the last one — that attempt failed — so a sideways pullback doesn’t run up counts. Bars: any bar with a lower high (higher low) allows the next count. Counts stop at H3 / L3',
  },
  'perp-bc-group-entry': { zh: '入场', en: 'Entries' },
  'perp-bc-entries': { zh: '入场信号', en: 'Enter On' },
  'perp-bc-entries-second': { zh: '只做 H2 / L2', en: 'H2 / L2 Only' },
  'perp-bc-entries-both': { zh: 'H1 和 H2', en: 'H1 and H2' },
  'perp-bc-entries-none': { zh: '不标入场', en: 'None' },
  'perp-bc-entries-tip': {
    zh: '自动：总做 H2 / L2；回调一直没碰到 EMA（浅回调 = 强趋势）时 H1 / L1 也做。入场：突破信号 K 线（前一根）的高点买入 / 低点卖出，止损在信号 K 线另一端；同一方向同时只跟踪一笔',
    en: 'Auto: always the H2 / L2, and the H1 / L1 too when the pullback never touched the EMA (shallow = a strong trend). Buys a break above the signal bar (the bar before) or sells a break below it, stop at that bar’s other end. One entry per direction at a time',
  },
  'perp-bc-entries-auto': { zh: '自动', en: 'Auto' },
  'perp-bc-signal-filter': {
    zh: '要求合格的信号 K 线',
    en: 'Require a Signal Bar',
  },
  'perp-bc-signal-filter-tip': {
    zh: '没有信号 K 线的计数不入场（照样标出计数）。合格：反转形态（Pinbar、吞没、刺透、启明星、孕线突破），或实体占一半以上、收在顶部 / 底部三分之一、与前一根重叠不超过三分之二的 K 线',
    en: 'No signal bar, no entry (the count is still labelled). A signal bar is a reversal candle (pin bar, engulfing, piercing, star, inside-bar breakout), or a bar with a body over half its range, closing in its top / bottom third, at most two thirds inside the bar before',
  },
  'perp-bc-max-risk': { zh: '止损上限（ATR）', en: 'Max Risk (ATR)' },
  'perp-bc-max-risk-tip': {
    zh: '入场到止损超过这么多倍 ATR(14) 就放弃：止损空间过大。0 = 不限',
    en: 'An entry whose stop is more than this many ATR(14) away is passed over: the stop is too far. 0 = no cap',
  },
  'perp-bc-min-reward': {
    zh: '最小盈亏比（R）',
    en: 'Minimum Reward (R)',
  },
  'perp-bc-min-reward-tip': {
    zh: '目标是回测趋势极值；极值离入场不到这么多倍风险时，目标放到这个距离',
    en: 'The target is a test of the trend extreme; when that is closer than this many times the risk, the target moves out to it',
  },
  'perp-bc-max-hold': { zh: '最长等待（K 线数）', en: 'Maximum Hold (Bars)' },
  'perp-bc-max-hold-tip': {
    zh: '这么多根 K 线内既没到目标也没打止损，就不再跟踪',
    en: 'An entry that hits neither its target nor its stop within this many bars is dropped',
  },
  'perp-bc-show-levels': {
    zh: '画出入场 / 止损 / 目标线',
    en: 'Show Entry, Stop and Target',
  },
  'perp-bc-show-outcomes': {
    zh: '标出失败 / 达标',
    en: 'Mark Failed and Reached',
  },
  'perp-bc-show-outcomes-tip': {
    zh: '先打到止损（突破信号 K 线另一端）记为失败——失败的 H2 / L2 常意味着震荡或反转；先到目标记为达标。同一根 K 线两者都碰到按失败算，入场那根也一样',
    en: 'Hitting the stop first (the signal bar’s other end) is a failure — a failed H2 / L2 often means a range or a reversal; reaching the target first is marked too. A bar that touches both counts as a failure, the entry bar included',
  },
  'perp-bc-group-style': { zh: '样式', en: 'Style' },
  'perp-bc-show-ema': { zh: '显示 EMA', en: 'Show the EMA' },
  'perp-bc-colors': { zh: '多 / 空 / EMA 颜色', en: 'Bull / Bear / EMA' },
  'perp-bc-tip-h': {
    zh: '{name}：回调中第 {n} 次向上越过前一根 K 线的高点 {price}',
    en: '{name}: attempt {n} to end the pullback, trading above the prior bar’s high {price}',
  },
  'perp-bc-tip-l': {
    zh: '{name}：反弹中第 {n} 次向下跌破前一根 K 线的低点 {price}',
    en: '{name}: attempt {n} to end the rally, trading below the prior bar’s low {price}',
  },
  'perp-bc-tip-entry': {
    zh: '入场 {entry} · 止损 {stop} · 目标 {target}',
    en: 'Entry {entry} · stop {stop} · target {target}',
  },
  'perp-bc-tip-signal': { zh: '信号 K 线：{kind}', en: 'Signal bar: {kind}' },
  'perp-bc-tip-no-signal': {
    zh: '信号 K 线：不合格（无反转形态、实体弱或与前一根大量重叠）',
    en: 'Signal bar: none (no reversal pattern, a weak body, or mostly inside the bar before)',
  },
  'perp-bc-signal-body-bull': { zh: '强阳线', en: 'a strong bull bar' },
  'perp-bc-signal-body-bear': { zh: '强阴线', en: 'a strong bear bar' },
  'perp-bc-tip-trend-bar': {
    zh: '入场 K 线：趋势 K 线',
    en: 'Entry bar: a trend bar',
  },
  'perp-bc-tip-weak-bar': {
    zh: '入场 K 线：非趋势 K 线（力度弱）',
    en: 'Entry bar: not a trend bar (weak)',
  },
  'perp-bc-tip-h3': {
    zh: '第三次尝试常构成楔形牛旗；之后不再计数，警惕趋势反转',
    en: 'A third attempt is often a wedge bull flag; counting stops here — watch for a reversal',
  },
  'perp-bc-tip-l3': {
    zh: '第三次尝试常构成楔形熊旗；之后不再计数，警惕趋势反转',
    en: 'A third attempt is often a wedge bear flag; counting stops here — watch for a reversal',
  },
  'perp-bc-tip-new-high': {
    zh: '这根同时创出趋势新高：回调结束，计数归零',
    en: 'This bar also made the new trend high: the pullback is over and the count restarts',
  },
  'perp-bc-tip-new-low': {
    zh: '这根同时创出趋势新低：反弹结束，计数归零',
    en: 'This bar also made the new trend low: the rally is over and the count restarts',
  },
  'perp-bc-skip-signal': {
    zh: '未入场：信号 K 线不合格',
    en: 'Not taken: no signal bar',
  },
  'perp-bc-skip-risk': {
    zh: '未入场：止损空间过大',
    en: 'Not taken: the stop is too far',
  },
  'perp-bc-skip-open': {
    zh: '未入场：同方向已有一笔在跟踪',
    en: 'Not taken: an entry this way is still open',
  },
  'perp-bc-failed': { zh: '{name} 失败', en: 'Failed {name}' },
  'perp-bc-failed-tip': {
    zh: '{name} 入场后打到止损 {stop}（信号 K 线的另一端），这类失败常意味着震荡或反转',
    en: '{name} triggered, then hit its stop {stop} (the signal bar’s other end); such a failure often means a range or a reversal',
  },
  'perp-bc-reached': { zh: '{name} 达标', en: '{name} Target' },
  'perp-bc-reached-tip': {
    zh: '{name} 入场后 {n} 根 K 线到达目标 {target}',
    en: '{name} reached its target {target}, {n} bars after entry',
  },
  'perp-bc-reached-tip-same': {
    zh: '{name} 入场当根即到达目标 {target}',
    en: '{name} reached its target {target} on the entry bar',
  },
  // The chart-pattern study (lib/vela/chart-patterns.ts): names follow
  // TradingView's Chinese wording
  'perp-pat-title': { zh: 'K 线形态识别', en: 'Chart Patterns' },
  'perp-pat-short-title': { zh: '形态', en: 'Patterns' },
  'perp-pat-group-detect': { zh: '识别', en: 'Detection' },
  'perp-pat-group-kinds': { zh: '形态', en: 'Patterns' },
  'perp-pat-group-style': { zh: '样式', en: 'Style' },
  'perp-pat-lookback': { zh: '回看 K 线数', en: 'Lookback bars' },
  'perp-pat-lookback-tip': {
    zh: '只识别完整落在最近这么多根 K 线里的形态；0 = 不设回看，最多按已加载的最近 2000 根计算',
    en: 'Only patterns entirely inside this many latest bars; 0 = no lookback, scanning at most the latest 2,000 loaded bars',
  },
  'perp-pat-pivot': { zh: '转折点强度', en: 'Pivot strength' },
  'perp-pat-pivot-tip': {
    zh: '高点 / 低点两侧各要这么多根 K 线不超过它才算转折点；越大形态越大、出现也越晚（形态在最后一个转折点后这么多根 K 线才画出）',
    en: 'A swing high / low needs this many bars on each side that don’t exceed it. Larger finds bigger patterns, and later: a pattern is drawn this many bars after its last swing point',
  },
  'perp-pat-min-swing': {
    zh: '最小摆动（ATR 倍数）',
    en: 'Minimum swing (ATR)',
  },
  'perp-pat-min-swing-tip': {
    zh: '小于 ATR(14) 这么多倍的来回忽略，避免把窄幅震荡认成一串小形态',
    en: 'Swings smaller than this many ATR(14) are ignored, so a quiet stretch doesn’t read as a run of tiny patterns',
  },
  'perp-pat-tolerance': { zh: '容差（%）', en: 'Tolerance (%)' },
  'perp-pat-tolerance-tip': {
    zh: '按形态自身高度的百分比：两个顶 / 底差多少仍算「等高」、K 线可以穿出边界多少',
    en: 'As a percentage of the pattern’s own height: how far two peaks may differ and still count as equal, and how far a candle may poke through a boundary',
  },
  'perp-pat-max-shown': { zh: '最多显示', en: 'Show at most' },
  'perp-pat-show-points': { zh: '标出转折点', en: 'Mark the swing points' },
  'perp-pat-show-fill': {
    zh: '反转形态填充底色',
    en: 'Shade reversal patterns',
  },
  'perp-pat-show-breakout': {
    zh: '标出突破 / 失效 K 线',
    en: 'Mark the breakout / failure bar',
  },
  'perp-pat-show-live': {
    zh: '盘中突破提示',
    en: 'Intrabar breakout hint',
  },
  'perp-pat-show-live-tip': {
    zh: '还没收盘的那根 K 线现价已越过形态边界（颈线、上下沿、圆弧边、抛物线）时，在它上面标「盘中突破 / 盘中跌破」；已突破的形态现价又回到形态另一端之外（向上突破后跌破形态最低点、向下突破后涨过最高点）时标「盘中失效」。只是提示：以收盘为准，收回去提示随即消失',
    en: 'When the price of the bar still forming is already past a pattern’s boundary (neckline, upper / lower line, rim, parabola), tag that bar “Breaking up / Breaking down”; when a pattern that broke out is back beyond its far side (below its low after a break up, above its high after a break down), tag it “Failing”. Only a hint: the close decides, and back inside, the tag goes away',
  },
  'perp-pat-live-up': { zh: '盘中突破', en: 'Breaking up' },
  'perp-pat-live-down': { zh: '盘中跌破', en: 'Breaking down' },
  'perp-pat-live-up-title': {
    zh: '盘中向上突破（未收盘）',
    en: 'Breaking up intrabar (bar not closed)',
  },
  'perp-pat-live-down-title': {
    zh: '盘中向下跌破（未收盘）',
    en: 'Breaking down intrabar (bar not closed)',
  },
  'perp-pat-live-up-line': {
    zh: '{name}：现价在 {price} 上方',
    en: '{name}: price above {price}',
  },
  'perp-pat-live-down-line': {
    zh: '{name}：现价在 {price} 下方',
    en: '{name}: price below {price}',
  },
  'perp-pat-live-note': {
    zh: '收盘仍在线外才算突破；收回线内不算',
    en: 'Only a close beyond the line counts; back inside, it doesn’t',
  },
  'perp-pat-live-undo': { zh: '盘中失效', en: 'Failing' },
  'perp-pat-live-undo-up-title': {
    zh: '盘中涨回形态最高点上方，突破将失效（未收盘）',
    en: 'Back above the pattern’s high intrabar: the breakout is failing (bar not closed)',
  },
  'perp-pat-live-undo-down-title': {
    zh: '盘中跌回形态最低点下方，突破将失效（未收盘）',
    en: 'Back below the pattern’s low intrabar: the breakout is failing (bar not closed)',
  },
  'perp-pat-live-undo-note': {
    zh: '收盘仍在其外，突破即失效',
    en: 'A close out there undoes the breakout',
  },
  'perp-pat-bull-color': { zh: '看涨颜色', en: 'Bullish' },
  'perp-pat-bear-color': { zh: '看跌颜色', en: 'Bearish' },
  'perp-pat-neutral-color': { zh: '中性颜色', en: 'Neutral' },
  'perp-pat-void-color': { zh: '失效颜色', en: 'Void' },
  'perp-pat-kind-head-shoulders-top': {
    zh: '头肩顶',
    en: 'Head and Shoulders',
  },
  'perp-pat-kind-head-shoulders-bottom': {
    zh: '头肩底',
    en: 'Inverse Head and Shoulders',
  },
  'perp-pat-kind-double-top': { zh: '双重顶（M 顶）', en: 'Double Top' },
  'perp-pat-kind-double-bottom': { zh: '双重底（W 底）', en: 'Double Bottom' },
  'perp-pat-kind-triple-top': { zh: '三重顶', en: 'Triple Top' },
  'perp-pat-kind-triple-bottom': { zh: '三重底', en: 'Triple Bottom' },
  'perp-pat-kind-rounding-top': { zh: '圆弧顶', en: 'Rounding Top' },
  'perp-pat-kind-rounding-bottom': { zh: '圆弧底', en: 'Rounding Bottom' },
  'perp-pat-kind-123-top': { zh: '123 顶', en: '1-2-3 Top' },
  'perp-pat-kind-123-bottom': { zh: '123 底', en: '1-2-3 Bottom' },
  'perp-pat-kind-ascending-triangle': {
    zh: '上升三角形',
    en: 'Ascending Triangle',
  },
  'perp-pat-kind-descending-triangle': {
    zh: '下降三角形',
    en: 'Descending Triangle',
  },
  'perp-pat-kind-symmetrical-triangle': {
    zh: '对称三角形',
    en: 'Symmetrical Triangle',
  },
  'perp-pat-kind-rising-wedge': { zh: '上升楔形', en: 'Rising Wedge' },
  'perp-pat-kind-falling-wedge': { zh: '下降楔形', en: 'Falling Wedge' },
  'perp-pat-kind-parabolic-rise': {
    zh: '抛物线楔形（加速上涨）',
    en: 'Parabolic Wedge (rising)',
  },
  'perp-pat-kind-parabolic-fall': {
    zh: '抛物线楔形（加速下跌）',
    en: 'Parabolic Wedge (falling)',
  },
  'perp-pat-kind-rectangle': { zh: '矩形', en: 'Rectangle' },
  'perp-pat-kind-bull-flag': { zh: '上升旗形', en: 'Bull Flag' },
  'perp-pat-kind-bear-flag': { zh: '下降旗形', en: 'Bear Flag' },
  'perp-pat-kind-bull-pennant': { zh: '看涨三角旗', en: 'Bull Pennant' },
  'perp-pat-kind-bear-pennant': { zh: '看跌三角旗', en: 'Bear Pennant' },
  'perp-pat-kind-final-flag-top': {
    zh: '末端旗形（见顶）',
    en: 'Final Flag (top)',
  },
  'perp-pat-kind-final-flag-bottom': {
    zh: '末端旗形（见底）',
    en: 'Final Flag (bottom)',
  },
  'perp-pat-kind-rising-channel': {
    zh: '上升通道（见顶）',
    en: 'Rising Channel (top)',
  },
  'perp-pat-kind-falling-channel': {
    zh: '下降通道（见底）',
    en: 'Falling Channel (bottom)',
  },
  'perp-pat-fakeout-up': {
    zh: '趋势末段的旗形向上突破（收盘 {price}）后失败，收盘跌回旗形低点 {edge} 下方：假突破',
    en: 'Late in the trend the flag broke out up (close {price}) and failed, closing back below its low {edge}: a failed breakout',
  },
  'perp-pat-fakeout-down': {
    zh: '趋势末段的旗形向下突破（收盘 {price}）后失败，收盘涨回旗形高点 {edge} 上方：假突破',
    en: 'Late in the trend the flag broke out down (close {price}) and failed, closing back above its high {edge}: a failed breakout',
  },
  'perp-pat-final-watch-down': {
    zh: '趋势已走很久：若 {n} 根 K 线内收盘跌回旗形低点 {price} 下方，即成末端旗形（假突破、反转）',
    en: 'Late in the trend: a close back below the flag low {price} within {n} bars would make it a final flag (failed breakout, reversal)',
  },
  'perp-pat-final-watch-up': {
    zh: '趋势已走很久：若 {n} 根 K 线内收盘涨回旗形高点 {price} 上方，即成末端旗形（假突破、反转）',
    en: 'Late in the trend: a close back above the flag high {price} within {n} bars would make it a final flag (failed breakout, reversal)',
  },
  'perp-pat-kind-broadening': { zh: '扩散形态', en: 'Broadening Formation' },
  'perp-pat-tip-ascending-triangle': {
    zh: '上升三角形：上沿水平、低点逐步抬高的收敛整理，多为看涨。多为中继：常见于上涨途中，向上突破延续涨势；出现在下跌之后、向上突破则是见底反转。图上的形态悬停会按它之前的走势（起点之前同样长的一段，幅度至少是形态高度的一半）标出属于哪种。识别：至少 5 个转折点交替贴合两条拟合线（偏差在「容差」内），上沿基本水平（前后变化不到形态高度 15%）、下沿上升，末端宽度不到起点 0.8 倍，K 线收盘都在两线之间。第一根收盘越过某条线即突破，量度目标为起点高度。',
    en: 'Ascending triangle: a flat top over rising lows, narrowing; usually bullish. Mostly a continuation: usually within a rise, a break up carries it on; after a fall, a break up is a reversal (bottom). On the chart, its hover says which, from the move into it (the same length before its start, at least half its height). Detected when at least 5 swing points alternate on two fitted lines (within Tolerance), the top line is flat (moves less than 15% of the height), the bottom rises, the end is under 0.8× the start width, and closes stay inside. The first close beyond a line is the breakout; target = the starting height.',
  },
  'perp-pat-tip-descending-triangle': {
    zh: '下降三角形：下沿水平、高点逐步降低的收敛整理，多为看跌。多为中继：常见于下跌途中，向下跌破延续跌势；出现在上涨之后、向下跌破则是见顶反转。图上的形态悬停会按它之前的走势（起点之前同样长的一段，幅度至少是形态高度的一半）标出属于哪种。识别：至少 5 个转折点交替贴合两条拟合线（偏差在「容差」内），下沿基本水平（前后变化不到形态高度 15%）、上沿下降，末端宽度不到起点 0.8 倍。第一根收盘越过某条线即突破，量度目标为起点高度。',
    en: 'Descending triangle: a flat bottom under falling highs, narrowing; usually bearish. Mostly a continuation: usually within a fall, a break down carries it on; after a rise, a break down is a reversal (top). On the chart, its hover says which, from the move into it (the same length before its start, at least half its height). Detected when at least 5 swing points alternate on two fitted lines (within Tolerance), the bottom line is flat (moves less than 15% of the height), the top falls, and the end is under 0.8× the start width. The first close beyond a line is the breakout; target = the starting height.',
  },
  'perp-pat-tip-symmetrical-triangle': {
    zh: '对称三角形：高点降低、低点抬高，两线向中间收敛，方向待定，看突破方向。多为中继：多数顺着之前的趋势突破；反向突破即为反转。图上的形态悬停会按它之前的走势（起点之前同样长的一段，幅度至少是形态高度的一半）标出属于哪种。识别：至少 5 个转折点交替贴合两条拟合线（偏差在「容差」内），上沿下降、下沿上升，末端宽度不到起点 0.8 倍。在两线交点之前第一根收盘越过某条线即突破，量度目标为起点高度。',
    en: 'Symmetrical triangle: lower highs and higher lows closing in; direction open, the breakout decides. Mostly a continuation: most break the way the trend was going; a break the other way is a reversal. On the chart, its hover says which, from the move into it (the same length before its start, at least half its height). Detected when at least 5 swing points alternate on two fitted lines (within Tolerance), the top falls, the bottom rises, and the end is under 0.8× the start width. The first close beyond a line before the apex is the breakout; target = the starting height.',
  },
  'perp-pat-tip-rising-wedge': {
    zh: '上升楔形：两条线都向上、但越收越窄，涨势在衰竭，多为看跌。反转还是中继看出现的位置：上涨之后出现是见顶反转，下跌途中出现（一段反弹）是下跌中继，两种都看跌。图上的形态悬停会按它之前的走势（起点之前同样长的一段，幅度至少是形态高度的一半）标出属于哪种。识别：至少 5 个转折点交替贴合两条都上升的拟合线（偏差在「容差」内），末端宽度不到起点 0.8 倍。收盘跌破下沿为符合形态方向，量度目标为起点高度。',
    en: 'Rising wedge: both lines rising but narrowing, the advance tiring; usually bearish. Reversal or continuation depends on where it appears: after a rise it is a top (reversal); as a bounce within a fall it continues the fall. Bearish either way. On the chart, its hover says which, from the move into it (the same length before its start, at least half its height). Detected when at least 5 swing points alternate on two rising fitted lines (within Tolerance) and the end is under 0.8× the start width. A close below the lower line is the expected break; target = the starting height.',
  },
  'perp-pat-tip-falling-wedge': {
    zh: '下降楔形：两条线都向下、但越收越窄，跌势在衰竭，多为看涨。反转还是中继看出现的位置：下跌之后出现是见底反转，上涨途中出现（一段回调）是上涨中继，两种都看涨。图上的形态悬停会按它之前的走势（起点之前同样长的一段，幅度至少是形态高度的一半）标出属于哪种。识别：至少 5 个转折点交替贴合两条都下降的拟合线（偏差在「容差」内），末端宽度不到起点 0.8 倍。收盘突破上沿为符合形态方向，量度目标为起点高度。',
    en: 'Falling wedge: both lines falling but narrowing, the decline tiring; usually bullish. Reversal or continuation depends on where it appears: after a fall it is a bottom (reversal); as a pullback within a rise it continues the rise. Bullish either way. On the chart, its hover says which, from the move into it (the same length before its start, at least half its height). Detected when at least 5 swing points alternate on two falling fitted lines (within Tolerance) and the end is under 0.8× the start width. A close above the upper line is the expected break; target = the starting height.',
  },
  'perp-pat-tip-parabolic-rise': {
    zh: '抛物线楔形（加速上涨）：回调低点越抬越快，价格沿一条向上弯的曲线走，常以跌破曲线、急跌收场，看跌。反转形态：加速上涨的尽头，跌破后常回到起涨点附近。识别：连续 4–8 个逐个抬高的回调低点拟合抛物线（R² ≥ 0.9，每点都贴着曲线），末端斜率至少是起点的 2.5 倍，总涨幅 ≥ 3 倍「最小摆动」ATR，收盘一路在曲线上方。收盘跌破曲线即突破，量度目标为起涨点；未突破时曲线虚线延伸到右侧。',
    en: 'Parabolic rise: pullback lows rising faster and faster along an upward curve; it usually ends by breaking the curve, sharply. Bearish. A reversal: the end of a blow-off rise, often giving back to where it began. Detected when 4–8 consecutive rising pullback lows fit a parabola (R² ≥ 0.9, every point near it), the end slope is at least 2.5× the start slope, the run is at least 3× Min swing ATR, and closes stay above the curve. A close below the curve is the breakout; target = where the run began. Still holding, the curve is drawn dashed into the space on the right.',
  },
  'perp-pat-tip-parabolic-fall': {
    zh: '抛物线楔形（加速下跌）：反弹高点越压越快，价格沿一条向下弯的曲线走，常以突破曲线、急涨收场，看涨。反转形态：加速下跌的尽头，突破后常回到起跌点附近。识别：连续 4–8 个逐个降低的反弹高点拟合抛物线（R² ≥ 0.9，每点都贴着曲线），末端斜率至少是起点的 2.5 倍，总跌幅 ≥ 3 倍「最小摆动」ATR，收盘一路在曲线下方。收盘突破曲线即突破，量度目标为起跌点。',
    en: 'Parabolic fall: bounce highs falling faster and faster along a downward curve; it usually ends by breaking the curve, sharply. Bullish. A reversal: the end of a capitulation fall, often bouncing back to where it began. Detected when 4–8 consecutive falling bounce highs fit a parabola (R² ≥ 0.9, every point near it), the end slope is at least 2.5× the start slope, the drop is at least 3× Min swing ATR, and closes stay below the curve. A close above the curve is the breakout; target = where the drop began.',
  },
  'perp-pat-tip-rectangle': {
    zh: '矩形：高点大致等高、低点大致等低的横盘区间，方向待定。多为中继：顺着之前的趋势突破是中继，反向突破是反转。图上的形态悬停会按它之前的走势（起点之前同样长的一段，幅度至少是形态高度的一半）标出属于哪种。识别：至少 5 个转折点交替贴合两条拟合线（偏差在「容差」内），两条线都基本水平（前后变化不到区间高度 15%），宽度前后相差不超过 25%。收盘突破上沿或跌破下沿即突破，量度目标为区间高度。',
    en: 'Rectangle: a sideways range with roughly equal highs and equal lows; direction open. Mostly a continuation: a break the way the trend was going continues it, the other way reverses it. On the chart, its hover says which, from the move into it (the same length before its start, at least half its height). Detected when at least 5 swing points alternate on two fitted lines (within Tolerance), both lines are flat (move less than 15% of the height) and the width changes by at most 25%. A close beyond either line is the breakout; target = the range height.',
  },
  'perp-pat-tip-bull-flag': {
    zh: '上升旗形：一段明显的上涨（旗杆）后，在一条小幅下倾或水平的平行通道里缩量整理，多为看涨延续。中继形态：上涨中继，顺着旗杆方向延续。命名按旗杆方向：旗面本身是平的或略向下斜（有的教材按旗面倾斜叫它「下降旗形」）。识别：① 之前有明显的上涨——低点、高点逐级抬高的一段到旗面第一个点，涨幅 ≥ 5 倍「最小摆动」ATR，旗杆 ≥ 旗面宽度 2.5 倍，旗面回撤不超过旗杆 60%；② 旗面成交量越往后越少、持续缩量，且低于旗杆（没有成交量的行情如标记价 K 线不检查这一条）；③ 上下两条线各至少经过 2 个转折点（偏差在「容差」内）；④ 先画趋势线：从旗杆顶点出发、压住旗面所有高点，不向上倾；⑤ 再画通道线：与趋势线平行，起点 A 是趋势线起点之后的第一个回调低点，之后的低点不能明显跌穿它。图上标出 A 点。向上收盘突破为符合形态方向，量度目标为突破点加旗杆长度。',
    en: 'Bull flag: after a clear rise (the pole), a pause on shrinking volume in a parallel channel drifting flat or down; usually continues up. A continuation of the rise, along its pole. Named by the pole: the flag itself runs flat or slightly down (some texts call it a “falling flag” after its slope). Detected when: ① a clear rise came first — higher lows and higher highs into the flag, at least 5× Min swing ATR, the pole at least 2.5× the flag width and the flag giving back at most 60% of it; ② volume falls through the flag and stays under the pole’s (not checked on series without volume, such as mark price candles); ③ each line touches at least 2 swing points (within Tolerance); ④ the trend line is drawn first: from the pole’s top, resting on all the flag’s highs, not rising; ⑤ then the channel line, parallel to it, starting at A — the first pullback low after the trend line starts — with no later low clearly through it. A is marked on the chart. A close above is the expected break; target = breakout + the pole.',
  },
  'perp-pat-tip-bear-flag': {
    zh: '下降旗形：一段明显的下跌（旗杆）后，在一条小幅上倾或水平的平行通道里缩量整理，多为看跌延续。中继形态：下跌中继，顺着旗杆方向延续。命名按旗杆方向：旗面本身是平的或略向上斜（有的教材按旗面倾斜叫它「上升旗形」）。识别：① 之前有明显的下跌——高点、低点逐级降低的一段到旗面第一个点，跌幅 ≥ 5 倍「最小摆动」ATR，旗杆 ≥ 旗面宽度 2.5 倍，旗面反弹不超过旗杆 60%；② 旗面成交量越往后越少、持续缩量，且低于旗杆（没有成交量的行情如标记价 K 线不检查这一条）；③ 上下两条线各至少经过 2 个转折点（偏差在「容差」内）；④ 先画趋势线：从旗杆底点出发、托住旗面所有低点，不向下倾；⑤ 再画通道线：与趋势线平行，起点 A 是趋势线起点之后的第一个反弹高点，之后的高点不能明显升穿它。图上标出 A 点。向下收盘跌破为符合形态方向，量度目标为突破点减旗杆长度。',
    en: 'Bear flag: after a clear drop (the pole), a pause on shrinking volume in a parallel channel drifting flat or up; usually continues down. A continuation of the fall, along its pole. Named by the pole: the flag itself runs flat or slightly up (some texts call it a “rising flag” after its slope). Detected when: ① a clear fall came first — lower highs and lower lows into the flag, at least 5× Min swing ATR, the pole at least 2.5× the flag width and the flag retracing at most 60% of it; ② volume falls through the flag and stays under the pole’s (not checked on series without volume, such as mark price candles); ③ each line touches at least 2 swing points (within Tolerance); ④ the trend line is drawn first: from the pole’s bottom, under all the flag’s lows, not falling; ⑤ then the channel line, parallel to it, starting at A — the first bounce high after the trend line starts — with no later high clearly through it. A is marked on the chart. A close below is the expected break; target = breakout − the pole.',
  },
  'perp-pat-tip-bull-pennant': {
    zh: '看涨三角旗：急涨旗杆后的小型收敛三角整理，多为看涨延续。中继形态：上涨中继。识别：旗杆条件同上升旗形（旗杆 ≥ 旗面高度 2.5 倍、回撤不超过旗杆 60%），旗面两条线收敛（末端宽度不到起点 0.8 倍）。向上收盘突破为符合形态方向，量度目标为突破点加旗杆长度。',
    en: "Bull pennant: a small narrowing triangle after a sharp rise; usually continues up. A continuation of the rise. Detected with the bull flag's pole rules (pole at least 2.5× the pennant height, at most 60% given back) and two converging lines (end under 0.8× the start width). A close above is the expected break; target = breakout + the pole.",
  },
  'perp-pat-tip-bear-pennant': {
    zh: '看跌三角旗：急跌旗杆后的小型收敛三角整理，多为看跌延续。中继形态：下跌中继。识别：旗杆条件同下降旗形（旗杆 ≥ 旗面高度 2.5 倍、反弹不超过旗杆 60%），旗面两条线收敛（末端宽度不到起点 0.8 倍）。向下收盘跌破为符合形态方向，量度目标为突破点减旗杆长度。',
    en: "Bear pennant: a small narrowing triangle after a sharp drop; usually continues down. A continuation of the fall. Detected with the bear flag's pole rules (pole at least 2.5× the pennant height, at most 60% retraced) and two converging lines (end under 0.8× the start width). A close below is the expected break; target = breakout − the pole.",
  },
  'perp-pat-tip-final-flag-top': {
    zh: '末端旗形（见顶，Al Brooks）：上升趋势后段的最后一面旗，向上突破失败后反转向下。反转形态：见顶反转——旗形本来预示上涨中继，失败后反过来。识别：一面上升旗形或看涨三角旗，旗杆至少是这段趋势的第二推（之前已有一组更低的高点和低点），且离前一回调低点 ≥ 4 倍「最小摆动」ATR；它向上收盘突破后，2 倍「转折点强度」根 K 线内收盘跌回旗面最低点下方即成立（突破后先走出半个旗杆则算旗形成功）。假突破处标 ✕，量度目标为旗杆起点。',
    en: "Final flag, top (Al Brooks): the last flag late in an uptrend, whose breakout up fails and turns into a reversal down. A reversal (top): a flag that should have continued the rise, failing instead. Detected on a bull flag or pennant whose pole is at least the trend's second push (a lower high and lower low came before) and at least 4× Min swing ATR above the earlier pullback low: after its close above, a close back below the flag's lowest low within 2× Pivot strength bars makes it final (running half a pole on first means the flag worked). ✕ marks the failed breakout; target = the pole's base.",
  },
  'perp-pat-tip-final-flag-bottom': {
    zh: '末端旗形（见底，Al Brooks）：下跌趋势后段的最后一面旗，向下跌破失败后反转向上。反转形态：见底反转——旗形本来预示下跌中继，失败后反过来。识别：一面下降旗形或看跌三角旗，旗杆至少是这段趋势的第二推（之前已有一组更高的高点和低点），且离前一反弹高点 ≥ 4 倍「最小摆动」ATR；它向下收盘跌破后，2 倍「转折点强度」根 K 线内收盘涨回旗面最高点上方即成立（跌破后先走出半个旗杆则算旗形成功）。假突破处标 ✕，量度目标为旗杆起点。',
    en: "Final flag, bottom (Al Brooks): the last flag late in a downtrend, whose breakout down fails and turns into a reversal up. A reversal (bottom): a flag that should have continued the fall, failing instead. Detected on a bear flag or pennant whose pole is at least the trend's second push (a higher high and higher low came before) and at least 4× Min swing ATR below the earlier bounce high: after its close below, a close back above the flag's highest high within 2× Pivot strength bars makes it final (running half a pole on first means the flag worked). ✕ marks the failed breakout; target = the pole's base.",
  },
  'perp-pat-tip-rising-channel': {
    zh: '上升通道（见顶）：一段上涨之后，价格沿两条平行、都向上的线继续爬升（不是越收越窄的楔形），跌破下沿意味着这段涨势结束，看跌。有的教材叫它「上升旗形的上涨反转」。反转形态：见顶反转；向上突破则是涨势延续、形态失败。识别：至少 5 个转折点交替贴合两条都上升、近乎平行的拟合线（偏差在「容差」内，宽度前后变化在 ±25% 内），且不是旗形（急涨 / 急跌旗杆之后逆着或横着走的窄通道归旗形），且进入形态前的上涨（起点之前同样长的一段）至少有通道高度、且不小于「最小摆动」ATR。收盘跌破下沿为符合形态方向，量度目标为跌破点减通道高度。',
    en: 'Rising channel (top): after a rise, price keeps climbing between two parallel rising lines (not a narrowing wedge); a break below the lower line ends the advance. Bearish. Some texts call it “a rising flag reversing an advance”. A reversal (top); a break up continues the rise and the pattern failed. Detected when at least 5 swing points alternate on two rising, near-parallel fitted lines (within Tolerance, width within ±25%), not a flag (a narrow channel drifting against or across a sharp pole is one), and the rise into it (the same length before its start) is at least the channel’s height and Min swing ATR. A close below the lower line is the expected break; target = breakout − the channel height.',
  },
  'perp-pat-tip-falling-channel': {
    zh: '下降通道（见底）：一段下跌之后，价格沿两条平行、都向下的线继续下行（不是越收越窄的楔形），突破上沿意味着这段跌势结束，看涨。有的教材叫它「下降旗形的下跌反转」。反转形态：见底反转；向下跌破则是跌势延续、形态失败。识别：至少 5 个转折点交替贴合两条都下降、近乎平行的拟合线（偏差在「容差」内，宽度前后变化在 ±25% 内），且不是旗形（急涨 / 急跌旗杆之后逆着或横着走的窄通道归旗形），且进入形态前的下跌（起点之前同样长的一段）至少有通道高度、且不小于「最小摆动」ATR。收盘突破上沿为符合形态方向，量度目标为突破点加通道高度。',
    en: 'Falling channel (bottom): after a fall, price keeps sliding between two parallel falling lines (not a narrowing wedge); a break above the upper line ends the decline. Bullish. Some texts call it “a falling flag reversing a decline”. A reversal (bottom); a break down continues the fall and the pattern failed. Detected when at least 5 swing points alternate on two falling, near-parallel fitted lines (within Tolerance, width within ±25%), not a flag (a narrow channel drifting against or across a sharp pole is one), and the fall into it (the same length before its start) is at least the channel’s height and Min swing ATR. A close above the upper line is the expected break; target = breakout + the channel height.',
  },
  'perp-pat-tip-broadening': {
    zh: '扩散形态（喇叭形）：高点越来越高、低点越来越低，波动在放大，方向待定。多见于顶部；方向待定，按突破方向与之前趋势的关系分反转或中继。图上的形态悬停会按它之前的走势（起点之前同样长的一段，幅度至少是形态高度的一半）标出属于哪种。识别：至少 5 个转折点交替贴合两条发散的拟合线（偏差在「容差」内），末端宽度超过起点 1.25 倍。缺省关闭：真实 K 线上太常见，像噪音。',
    en: 'Broadening formation: higher highs and lower lows, swings widening; direction open. Most often at tops; direction open: the break versus the prior trend makes it a reversal or a continuation. On the chart, its hover says which, from the move into it (the same length before its start, at least half its height). Detected when at least 5 swing points alternate on two diverging fitted lines (within Tolerance) and the end is over 1.25× the start width. Off by default: on real charts there are too many to mean much.',
  },
  'perp-pat-tip-head-shoulders-top': {
    zh: '头肩顶：上涨后三个高点、中间最高（头），两侧肩部相近，跌破颈线后看跌。反转形态：见顶反转。识别：高-低-高-低-高 五个转折点；头比两肩高出至少 20%（相对颈线），两肩高度在「容差」内相近、到头部的时间距离相差不超过一倍，两个低点连成的颈线落差不超过头部高度 30%，且之前价格来自颈线下方。收盘跌破颈线即确认，量度目标为颈线减头部高度。',
    en: "Head and shoulders top: after a rise, three peaks with the middle one highest (the head) and similar shoulders; bearish once the neckline breaks. A reversal (top). Detected on five swing points high-low-high-low-high: the head at least 20% taller than the shoulders (from the neckline), shoulders alike within Tolerance and at most twice as far from the head as each other, a neckline through the two lows sloping less than 30% of the head's height, and price arriving from below the neckline. A close below the neckline confirms it; target = neckline − the head's height.",
  },
  'perp-pat-tip-head-shoulders-bottom': {
    zh: '头肩底：下跌后三个低点、中间最低（头），两侧肩部相近，突破颈线后看涨。反转形态：见底反转。识别：低-高-低-高-低 五个转折点；头比两肩深出至少 20%（相对颈线），两肩深度在「容差」内相近、到头部的时间距离相差不超过一倍，两个高点连成的颈线落差不超过头部深度 30%，且之前价格来自颈线上方。收盘突破颈线即确认，量度目标为颈线加头部深度。',
    en: "Inverse head and shoulders: after a fall, three troughs with the middle one lowest (the head) and similar shoulders; bullish once the neckline breaks. A reversal (bottom). Detected on five swing points low-high-low-high-low: the head at least 20% deeper than the shoulders (from the neckline), shoulders alike within Tolerance and at most twice as far from the head as each other, a neckline through the two highs sloping less than 30% of the head's depth, and price arriving from above the neckline. A close above the neckline confirms it; target = neckline + the head's depth.",
  },
  'perp-pat-tip-double-top': {
    zh: '双重顶（M 顶）：上涨后两次冲到相近高点都回落，跌破中间低点后看跌。反转形态：见顶反转。识别：两个高点价差在「容差」内（相对形态高度）、相隔至少 2 倍「转折点强度」根 K 线，之前价格来自中间低点下方。收盘跌破中间低点（颈线）即确认，量度目标为颈线减形态高度；确认前先涨过峰顶一个容差则作废；确认前又出现一个高过两峰的新高点（不论高多少），视为被取代、失效。',
    en: "Double top (M): after a rise, two pushes to about the same high that both fail; bearish once the low between them breaks. A reversal (top). Detected when the two highs differ by at most Tolerance of the pattern's height, are at least 2× Pivot strength bars apart, and price came from below the middle low. A close below that low (the neckline) confirms it; target = neckline − the height. Rising a Tolerance past the peaks first voids it, and so does a new swing high above both peaks before the break, however small (superseded).",
  },
  'perp-pat-tip-double-bottom': {
    zh: '双重底（W 底）：下跌后两次探到相近低点都反弹，突破中间高点后看涨。反转形态：见底反转。识别：两个低点价差在「容差」内（相对形态高度）、相隔至少 2 倍「转折点强度」根 K 线，之前价格来自中间高点上方。收盘突破中间高点（颈线）即确认，量度目标为颈线加形态高度；确认前先跌破谷底一个容差则作废；确认前又出现一个低于两谷的新低点（不论低多少），视为被取代、失效。',
    en: "Double bottom (W): after a fall, two drops to about the same low that both bounce; bullish once the high between them breaks. A reversal (bottom). Detected when the two lows differ by at most Tolerance of the pattern's height, are at least 2× Pivot strength bars apart, and price came from above the middle high. A close above that high (the neckline) confirms it; target = neckline + the height. Falling a Tolerance past the lows first voids it, and so does a new swing low below both lows before the break, however small (superseded).",
  },
  'perp-pat-tip-triple-top': {
    zh: '三重顶：上涨后三次冲到相近高点都回落，跌破颈线后看跌。反转形态：见顶反转。识别：高-低-高-低-高 五个转折点，三个高点互差在「容差」内，两个低点相近（差不超过 1.5 倍容差），之前价格来自颈线下方。收盘跌破两低点连成的颈线即确认，量度目标为颈线减形态高度。',
    en: 'Triple top: after a rise, three pushes to about the same high that all fail; bearish once the neckline breaks. A reversal (top). Detected on five swing points high-low-high-low-high: the three highs within Tolerance of each other, the two lows close (within 1.5× Tolerance), and price arriving from below the neckline. A close below the neckline through the two lows confirms it; target = neckline − the height.',
  },
  'perp-pat-tip-triple-bottom': {
    zh: '三重底：下跌后三次探到相近低点都反弹，突破颈线后看涨。反转形态：见底反转。识别：低-高-低-高-低 五个转折点，三个低点互差在「容差」内，两个高点相近（差不超过 1.5 倍容差），之前价格来自颈线上方。收盘突破两高点连成的颈线即确认，量度目标为颈线加形态高度。',
    en: 'Triple bottom: after a fall, three drops to about the same low that all bounce; bullish once the neckline breaks. A reversal (bottom). Detected on five swing points low-high-low-high-low: the three lows within Tolerance of each other, the two highs close (within 1.5× Tolerance), and price arriving from above the neckline. A close above the neckline through the two highs confirms it; target = neckline + the height.',
  },
  'perp-pat-tip-rounding-top': {
    zh: '圆弧顶：价格缓慢见顶、走成倒扣的碗形，看跌。反转形态：见顶反转。识别：两个相近的低点（碗沿，价差在「容差」内）之间至少 20 根、且不少于 4 倍「转折点强度」根 K 线；拟合抛物线 R² ≥ 0.75、顶点在中段，深度 ≥ 2 倍「最小摆动」ATR，至少 30% 的 K 线贴近顶部（排除尖顶）。收盘跌破较低的碗沿即突破。',
    en: 'Rounding top: a slow, rounded peak like an upturned bowl; bearish. A reversal (top). Detected between two similar lows (the rims, within Tolerance) at least 20 bars and 4× Pivot strength apart: a parabola fit with R² ≥ 0.75 and its vertex mid-span, a depth of at least 2× Min swing ATR, and at least 30% of the bars near the top (not a spike). A close below the lower rim is the breakout.',
  },
  'perp-pat-tip-rounding-bottom': {
    zh: '圆弧底：价格缓慢筑底、走成碗形，看涨。反转形态：见底反转。识别：两个相近的高点（碗沿，价差在「容差」内）之间至少 20 根、且不少于 4 倍「转折点强度」根 K 线；拟合抛物线 R² ≥ 0.75、顶点在中段，深度 ≥ 2 倍「最小摆动」ATR，至少 30% 的 K 线贴近底部（排除 V 形）。收盘突破较高的碗沿即突破。',
    en: 'Rounding bottom: a slow, rounded base like a bowl; bullish. A reversal (bottom). Detected between two similar highs (the rims, within Tolerance) at least 20 bars and 4× Pivot strength apart: a parabola fit with R² ≥ 0.75 and its vertex mid-span, a depth of at least 2× Min swing ATR, and at least 30% of the bars near the bottom (not a V). A close above the higher rim is the breakout.',
  },
  'perp-pat-tip-123-top': {
    zh: '123 顶（由多转空）：三件事都发生才算，看跌，见顶反转。① 上涨趋势线被有效跌破：趋势线要经顶部之前「高点抬高、低点抬高」阶梯上至少三个低点验证（每次触线后都创了新高），收盘跌破它 0.5 倍 ATR 以上才算，贴着线横着走不算；② 价格不再创新高：顶部之后先回落、再反弹出一个低于顶的高点；③ 价格跌破前一个小回调低点：即创造顶部的那个低点，图上画成颈线，收盘跌破即成立。①② 先后均可——先破线再出更低的高点是标准顺序，先出更低的高点再破线是变形——③ 必须最后发生，顶部之后任何一根 K 线越过顶也不算。图上按发生先后标 1、2、3。阶梯从第一个低点到顶至少涨了 5 倍「最小摆动」ATR；顶部之后第三个高点出现时仍没跌破颈线则作罢（横盘）。与头肩、三重、双重顶等形态重叠时让位给它们。成立后 20 根 K 线内收盘站上那个更低的高点即失效（它就是止损位）；量度目标为颈线减去「顶 − 颈线」。顶部同时是一次 2B（越过前高后 3 根内收盘收回）时在顶上标「2B」。',
    en: '1-2-3 top (bull to bear): all three have to happen. Bearish, a reversal (top). (1) The rising trend line is broken: the line runs through at least three lows of the staircase of higher highs and higher lows into the top (every touch followed by a new high), and a close more than 0.5× ATR below it breaks it — drifting sideways along it does not; (2) no new high: after the top a dip, then a rally that stops short of it; (3) a close below the last pullback low before the top, the low the top was made from, drawn as the neckline. (1) and (2) may come in either order — the line first, then the lower high, is the standard order; the lower high first is the variant — but (3) always comes last, and a bar above the top before then rules it out. The points are numbered in the order things happened. The staircase rises at least 5× Min swing ATR from its first low to the top; a third high after the top with no break of the neckline is a range, not a 1-2-3. Where a head and shoulders, triple or double top reads the same swings, that one is shown instead. A close back above the lower high within 20 bars undoes it (it is the stop); target = the neckline − (top − neckline). When the top was a 2B (a run past the previous high closed back under it within 3 bars), it is tagged “2B”.',
  },
  'perp-pat-tip-123-bottom': {
    zh: '123 底（由空转多）：三件事都发生才算，看涨，见底反转。① 下跌趋势线被有效突破：趋势线要经底部之前「低点降低、高点降低」阶梯上至少三个高点验证（每次触线后都创了新低），收盘突破它 0.5 倍 ATR 以上才算，贴着线横着走不算；② 价格不再创新低：底部之后先反弹、再回落出一个高于底的低点；③ 价格突破前一个小回调高点：即创造底部的那个高点，图上画成颈线，收盘突破即成立。①② 先后均可——先破线再出更高的低点是标准顺序，先出更高的低点再破线是变形——③ 必须最后发生，底部之后任何一根 K 线跌破底也不算。图上按发生先后标 1、2、3。阶梯从第一个高点到底至少跌了 5 倍「最小摆动」ATR；底部之后第三个低点出现时仍没突破颈线则作罢（横盘）。与头肩、三重、双重底等形态重叠时让位给它们。成立后 20 根 K 线内收盘跌破那个更高的低点即失效（它就是止损位）；量度目标为颈线加上「颈线 − 底」。底部同时是一次 2B（跌破前低后 3 根内收盘收回）时在底上标「2B」。',
    en: '1-2-3 bottom (bear to bull): all three have to happen. Bullish, a reversal (bottom). (1) The falling trend line is broken: the line runs through at least three highs of the staircase of lower lows and lower highs into the bottom (every touch followed by a new low), and a close more than 0.5× ATR above it breaks it — drifting sideways along it does not; (2) no new low: after the bottom a bounce, then a drop that stops short of it; (3) a close above the last pullback high before the bottom, the high the bottom was made from, drawn as the neckline. (1) and (2) may come in either order — the line first, then the higher low, is the standard order; the higher low first is the variant — but (3) always comes last, and a bar below the bottom before then rules it out. The points are numbered in the order things happened. The staircase falls at least 5× Min swing ATR from its first high to the bottom; a third low after the bottom with no break of the neckline is a range, not a 1-2-3. Where a head and shoulders, triple or double bottom reads the same swings, that one is shown instead. A close back below the higher low within 20 bars undoes it (it is the stop); target = the neckline + (neckline − bottom). When the bottom was a 2B (a run past the previous low closed back above it within 3 bars), it is tagged “2B”.',
  },
  'perp-pat-123-ev-break-top': {
    zh: '跌破上涨趋势线',
    en: 'Rising trend line broken',
  },
  'perp-pat-123-ev-break-bottom': {
    zh: '突破下跌趋势线',
    en: 'Falling trend line broken',
  },
  'perp-pat-123-ev-lh-top': {
    zh: '不再创新高（更低的高点）',
    en: 'No new high (a lower high)',
  },
  'perp-pat-123-ev-lh-bottom': {
    zh: '不再创新低（更高的低点）',
    en: 'No new low (a higher low)',
  },
  'perp-pat-123-ev-neck-top': {
    zh: '跌破前一个回调低点',
    en: 'Closed below the last pullback low',
  },
  'perp-pat-123-ev-neck-bottom': {
    zh: '突破前一个回调高点',
    en: 'Closed above the last pullback high',
  },
  'perp-pat-123-order-standard': {
    zh: '标准顺序：先破趋势线，再不创新高，最后破前低',
    en: 'Standard order: trend line broken, then no new extreme, then the pullback level broken',
  },
  'perp-pat-123-order-variant': {
    zh: '变形顺序：先不创新高，再破趋势线，最后破前低',
    en: 'Variant order: no new extreme, then trend line broken, then the pullback level broken',
  },
  'perp-pat-kind-2b-top': { zh: '2B 顶', en: '2B Top' },
  'perp-pat-kind-2b-bottom': { zh: '2B 底', en: '2B Bottom' },
  'perp-pat-tip-2b-top': {
    zh: '2B 顶（多头 2B，假突破见顶），看跌，见顶反转。大幅上涨后加速创出新高 A，明显回撤到 B，再拉升越过 A 创新高 C，3 根 K 线内收盘跌回 A 之下即成立——前高被短暂突破后立即反转。识别：进入 A 的上涨从最低点算起 ≥ 5 倍「最小摆动」ATR，最后一腿不比整段上涨的平均斜率缓（加速）；B 是其后的转折点；越过 A 之前先收盘跌破 B 的不算；C 越过 A 0.1–1 倍 ATR（刚刚高过前高，越过更多是真突破）。越过时成交量低于进入 A 的 5 根则悬停写「突破时缩量」（动能衰竭，只作提示）。图上标 A / B / C 与前高线。20 根 K 线内收盘站上 C 即失效（C 是止损位）；量度目标为 B。缺省关：在 OKX 10 个主流币 9 万根 K 线上，单独看 2B 先到目标的比例与随机游走相当（25% 对 26%），加上加速、快速拉升、缩量等条件也一样。与 123 顶同时出现时两者都画；与双重顶重叠时画 2B。',
    en: '2B top (a failed breakout at a high): bearish, a reversal (top). After a big rise that sped up into a new high A, a clear pullback to B, then a rally past A to a new high C, and a close back under A within 3 bars: the old high was broken only for a moment. Detected when the rise from its lowest low to A is at least 5× Min swing ATR and its last leg is at least as steep as the rise on average (it sped up); B is the next swing point; a close below B before price gets past A rules it out; C runs 0.1–1 ATR past A (just past it — further is a real breakout). When volume through the run past A is lower than over the 5 bars into A, the hover says so (momentum fading — a hint, not a condition). A, B, C and the prior high are drawn. A close back above C within 20 bars undoes it (C is its stop); target = B. Off by default: on 90k bars of 10 major OKX perps a 2B on its own reached its target first no more often than a random walk (25% against 26%), with or without the speed-up, quick rally or volume conditions. Shown alongside a 1-2-3 top when both read the same turn; shown over a double top that reads the same peaks.',
  },
  'perp-pat-tip-2b-bottom': {
    zh: '2B 底（空头 2B，假跌破见底），看涨，见底反转。大幅下跌后加速创出新低 A，明显反弹到 B，再下跌跌破 A 创新低 C，3 根 K 线内收盘回到 A 之上即成立——前低被短暂跌破后立即反转。识别：进入 A 的下跌从最高点算起 ≥ 5 倍「最小摆动」ATR，最后一腿不比整段下跌的平均斜率缓（加速）；B 是其后的转折点；跌破 A 之前先收盘突破 B 的不算；C 低于 A 0.1–1 倍 ATR（刚刚低过前低，跌破更多是真跌破）。跌破时成交量低于进入 A 的 5 根则悬停写「突破时缩量」（动能衰竭，只作提示）。图上标 A / B / C 与前低线。20 根 K 线内收盘跌破 C 即失效（C 是止损位）；量度目标为 B。缺省关：在 OKX 10 个主流币 9 万根 K 线上，单独看 2B 先到目标的比例与随机游走相当（25% 对 26%），加上加速、快速下跌、缩量等条件也一样。与 123 底同时出现时两者都画；与双重底重叠时画 2B。',
    en: '2B bottom (a failed breakdown at a low): bullish, a reversal (bottom). After a big fall that sped up into a new low A, a clear bounce to B, then a drop past A to a new low C, and a close back above A within 3 bars: the old low was broken only for a moment. Detected when the fall from its highest high to A is at least 5× Min swing ATR and its last leg is at least as steep as the fall on average (it sped up); B is the next swing point; a close above B before price gets past A rules it out; C runs 0.1–1 ATR past A (just past it — further is a real breakdown). When volume through the run past A is lower than over the 5 bars into A, the hover says so (momentum fading — a hint, not a condition). A, B, C and the prior low are drawn. A close back below C within 20 bars undoes it (C is its stop); target = B. Off by default: on 90k bars of 10 major OKX perps a 2B on its own reached its target first no more often than a random walk (25% against 26%), with or without the speed-up, quick drop or volume conditions. Shown alongside a 1-2-3 bottom when both read the same turn; shown over a double bottom that reads the same troughs.',
  },
  'perp-pat-prior-high': { zh: '前高', en: 'Prior high' },
  'perp-pat-prior-low': { zh: '前低', en: 'Prior low' },
  'perp-pat-role-b': { zh: 'B', en: 'B' },
  'perp-pat-role-c': { zh: 'C', en: 'C' },
  'perp-pat-2b-back-top': {
    zh: '越过前高 {price} 后 {n} 根 K 线内收盘跌回其下（假突破）',
    en: 'Ran past the prior high {price} and closed back under it within {n} bars (a fakeout)',
  },
  'perp-pat-2b-back-bottom': {
    zh: '跌破前低 {price} 后 {n} 根 K 线内收盘回到其上（假跌破）',
    en: 'Ran past the prior low {price} and closed back above it within {n} bars (a fakeout)',
  },
  'perp-pat-2b-pending-top': {
    zh: '已越过前高 {price}，3 根 K 线内收盘跌回其下即成立',
    en: 'Past the prior high {price}: a close back under it within 3 bars completes it',
  },
  'perp-pat-2b-pending-bottom': {
    zh: '已跌破前低 {price}，3 根 K 线内收盘回到其上即成立',
    en: 'Past the prior low {price}: a close back above it within 3 bars completes it',
  },
  'perp-pat-2b-fade': {
    zh: '突破时缩量（动能衰竭）',
    en: 'Lower volume on the run past it (momentum fading)',
  },
  'perp-pat-2b-tag': { zh: '2B', en: '2B' },
  'perp-pat-2b-top': {
    zh: '顶部是一次 2B：越过前高 {price} 后 {n} 根 K 线内收盘收回其下（假突破）',
    en: 'The top was a 2B: it ran past the previous high {price} and closed back under it within {n} bars (a fakeout)',
  },
  'perp-pat-2b-bottom': {
    zh: '底部是一次 2B：跌破前低 {price} 后 {n} 根 K 线内收盘收回其上（假跌破）',
    en: 'The bottom was a 2B: it ran past the previous low {price} and closed back above it within {n} bars (a fakeout)',
  },
  'perp-pat-ctx-up-reversal': {
    zh: '上涨之后出现：见顶反转',
    en: 'After a rise: a reversal (top)',
  },
  'perp-pat-ctx-down-reversal': {
    zh: '下跌之后出现：见底反转',
    en: 'After a fall: a reversal (bottom)',
  },
  'perp-pat-ctx-up-continuation': {
    zh: '上涨途中出现：上涨中继',
    en: 'Within a rise: a continuation',
  },
  'perp-pat-ctx-down-continuation': {
    zh: '下跌途中出现：下跌中继',
    en: 'Within a fall: a continuation',
  },
  'perp-pat-ctx-up-open': {
    zh: '上涨途中出现：向上突破为上涨中继，向下突破为见顶反转',
    en: 'Within a rise: a break up continues it, a break down reverses it',
  },
  'perp-pat-ctx-down-open': {
    zh: '下跌途中出现：向下突破为下跌中继，向上突破为见底反转',
    en: 'Within a fall: a break down continues it, a break up reverses it',
  },
  'perp-pat-bias-bull': { zh: '看涨', en: 'bullish' },
  'perp-pat-bias-bear': { zh: '看跌', en: 'bearish' },
  'perp-pat-bias-neutral': { zh: '方向待定', en: 'either way' },
  'perp-pat-role-ls': { zh: '左肩', en: 'LS' },
  'perp-pat-role-head': { zh: '头部', en: 'Head' },
  'perp-pat-role-rs': { zh: '右肩', en: 'RS' },
  'perp-pat-role-a': { zh: 'A', en: 'A' },
  'perp-pat-role-1': { zh: '1', en: '1' },
  'perp-pat-role-2': { zh: '2', en: '2' },
  'perp-pat-role-3': { zh: '3', en: '3' },
  'perp-pat-flag-volume-shrinking': {
    zh: '旗面持续缩量',
    en: 'Volume dried up through the flag',
  },
  'perp-pat-flag-volume-unknown': {
    zh: '此行情没有成交量，未检查缩量',
    en: 'No volume on this series: shrinking volume not checked',
  },
  'perp-pat-neckline': { zh: '颈线', en: 'Neckline' },
  'perp-pat-show-potential': { zh: '潜在形态', en: 'Potential patterns' },
  'perp-pat-show-potential-tip': {
    zh: '最近几个转折点像是 W 底 / M 顶或头肩形态的前半段、价格正走在最后一段上时，也画出来：已走完的部分画实线，还没走的用虚线推演，并标出确认价、失效价；W 底 / M 顶另看 RSI 有没有背离',
    en: 'When the last swings look like the first half of a W / M or a head and shoulders and price is on its way into the last leg, draw it too: what is done solid, the rest projected dashed, with the closes that would confirm or undo it; for a W / M, an RSI divergence check',
  },
  'perp-pat-hide-void': { zh: '隐藏失效形态', en: 'Hide void patterns' },
  'perp-pat-hide-void-tip': {
    zh: '形态失效后不再画出：突破后 20 根 K 线内收盘回到形态另一端之外（123 为那个更低的高点 / 更高的低点）、向形态相反方向突破、边界走完仍未突破、双重顶 / 底在突破颈线前出现更高的高点 / 更低的低点，都算。关掉则照常画出，标签改为「名称 · 失效」并用失效颜色标出',
    en: 'Stop drawing a pattern once it no longer stands: a close back beyond its far side (for a 1-2-3, its lower high / higher low) within 20 bars of the breakout, a break against its direction, its lines running out with no break, or (a double top / bottom) a higher high / lower low before its neckline breaks. Off, it stays, its label reading “name · void” in the void color',
  },
  'perp-pat-potential': { zh: '潜在{name}', en: 'Potential {name}' },
  'perp-pat-potential-note': {
    zh: '尚未形成：虚线是推演的后半段',
    en: 'Not formed yet: the dashed part is how it would complete',
  },
  'perp-pat-potential-confirm-up': {
    zh: '收盘突破 {price} 即确认',
    en: 'Confirmed on a close above {price}',
  },
  'perp-pat-potential-confirm-down': {
    zh: '收盘跌破 {price} 即确认',
    en: 'Confirmed on a close below {price}',
  },
  'perp-pat-potential-invalid-up': {
    zh: '收盘突破 {price} 则不成立',
    en: 'Void on a close above {price}',
  },
  'perp-pat-potential-invalid-down': {
    zh: '收盘跌破 {price} 则不成立',
    en: 'Void on a close below {price}',
  },
  'perp-pat-div-bull-formed': {
    zh: '已跌破前低 {price}，RSI 却未创新低（{prior} → {now}）：底背离',
    en: 'Below the earlier low {price}, yet RSI made no new low ({prior} → {now}): bullish divergence',
  },
  'perp-pat-div-bull-if': {
    zh: '若不走 W、跌破前低 {price}，而 RSI 守在 {prior} 之上（现 {now}），即成底背离',
    en: 'If it breaks the earlier low {price} instead while RSI stays above {prior} (now {now}): a bullish divergence',
  },
  'perp-pat-div-bear-formed': {
    zh: '已突破前高 {price}，RSI 却未创新高（{prior} → {now}）：顶背离',
    en: 'Above the earlier high {price}, yet RSI made no new high ({prior} → {now}): bearish divergence',
  },
  'perp-pat-div-bear-if': {
    zh: '若不走 M、突破前高 {price}，而 RSI 压在 {prior} 之下（现 {now}），即成顶背离',
    en: 'If it breaks the earlier high {price} instead while RSI stays below {prior} (now {now}): a bearish divergence',
  },
  'perp-pat-div-bull-short': { zh: '底背离', en: 'Bull div' },
  'perp-pat-div-bull-maybe': { zh: '底背离？', en: 'Bull div?' },
  'perp-pat-div-bear-short': { zh: '顶背离', en: 'Bear div' },
  'perp-pat-div-bear-maybe': { zh: '顶背离？', en: 'Bear div?' },
  'perp-pat-broke-up': {
    zh: '已向上突破，收盘 {price}',
    en: 'Broke out up, closing at {price}',
  },
  'perp-pat-broke-down': {
    zh: '已向下突破，收盘 {price}',
    en: 'Broke out down, closing at {price}',
  },
  'perp-pat-as-expected': {
    zh: '（符合形态方向）',
    en: ' (as the pattern implies)',
  },
  // The first line under the name, ⚠-led: a void pattern has to read as one
  // at a glance (the user, 2026-12-03), and Vela's hover is plain text
  'perp-pat-failed': {
    zh: '⚠ 形态失败：突破方向与形态相反',
    en: '⚠ Failed: it broke out against the pattern',
  },
  'perp-pat-undone-up': {
    zh: '⚠ 突破后失效：收盘 {price} 涨回形态最高点 {level} 上方',
    en: '⚠ Breakout undone: closed at {price}, back above the pattern’s high {level}',
  },
  'perp-pat-undone-down': {
    zh: '⚠ 突破后失效：收盘 {price} 跌回形态最低点 {level} 下方',
    en: '⚠ Breakout undone: closed at {price}, back below the pattern’s low {level}',
  },
  'perp-pat-undo-up': {
    zh: '再看 {n} 根 K 线：收盘涨回 {price}（形态最高点）上方则突破失效',
    en: 'For {n} more bar(s): a close back above {price} (the pattern’s high) undoes the breakout',
  },
  'perp-pat-undo-down': {
    zh: '再看 {n} 根 K 线：收盘跌回 {price}（形态最低点）下方则突破失效',
    en: 'For {n} more bar(s): a close back below {price} (the pattern’s low) undoes the breakout',
  },
  'perp-pat-held': {
    zh: '突破后 {n} 根 K 线内未反向失效，突破成立',
    en: 'Not undone within {n} bars of the breakout: it held',
  },
  'perp-pat-superseded-low': {
    zh: '⚠ 已失效：突破颈线前又出现更低的低点 {price}，被取代',
    en: '⚠ Void: a lower low {price} came before the neckline broke; superseded',
  },
  'perp-pat-superseded-high': {
    zh: '⚠ 已失效：跌破颈线前又出现更高的高点 {price}，被取代',
    en: '⚠ Void: a higher high {price} came before the neckline broke; superseded',
  },
  'perp-pat-target-hit': {
    zh: '已到达量度目标 {price}',
    en: 'Reached its measured target {price}',
  },
  'perp-pat-void-tag': { zh: '失效', en: 'void' },
  'perp-pat-forming': {
    zh: '形成中，尚未突破',
    en: 'Still forming, no breakout yet',
  },
  'perp-pat-expired': {
    zh: '⚠ 已失效：边界走完仍未突破',
    en: '⚠ Void: ran out of room without a breakout',
  },
  'perp-pat-target': {
    zh: '量度目标约 {price}',
    en: 'Measured target ≈ {price}',
  },
  'perp-pat-target-if-up': {
    zh: '若向上突破，量度目标约 {price}',
    en: 'On a breakout up, measured target ≈ {price}',
  },
  'perp-pat-target-if-down': {
    zh: '若向下突破，量度目标约 {price}',
    en: 'On a breakout down, measured target ≈ {price}',
  },
  'perp-pat-span': { zh: '跨度 {n} 根 K 线', en: 'Spans {n} bars' },
  'perp-sess-intraday-only-tip': {
    zh: '日线及以上周期每根 K 线就是一个时段，分隔线会铺满图表，同 TradingView 默认隐藏',
    en: 'On daily and longer charts every candle is a session, so the lines would cover the chart; hidden there by default, as on TradingView',
  },
  // Copy an indicator to the other charts of a split layout
  // (lib/vela/indicator-copy.ts, #1719)
  'perp-chart-copy-indicator': {
    zh: '复制到其他窗口',
    en: 'Copy to other charts',
  },
  'perp-chart-copy-title': { zh: '复制「{name}」到', en: 'Copy “{name}” to' },
  'perp-chart-copy-all': { zh: '所有其他窗口', en: 'All other charts' },
  'perp-chart-copy-cell': { zh: '窗口 {n} · {tf}', en: 'Chart {n} · {tf}' },
  'perp-chart-copy-has': { zh: '已有', en: 'Already there' },
  'perp-chart-copy-done': {
    zh: '已复制到 {n} 个窗口',
    en: 'Copied to {n} chart(s)',
  },
  // The drawing toolbar's trash button and menu (lib/vela/drawing-toolbar-
  // extras.tsx, #1728). Counts cover every chart of a split layout
  'perp-chart-remove-drawings': { zh: '移除画线', en: 'Remove drawings' },
  'perp-chart-remove-more': {
    zh: '更多移除选项',
    en: 'More remove options',
  },
  'perp-chart-remove-n-drawings': {
    zh: '移除 {n} 个画线',
    en: 'Remove {n} drawing(s)',
  },
  'perp-chart-remove-n-indicators': {
    zh: '移除 {n} 个指标',
    en: 'Remove {n} indicator(s)',
  },
  'perp-chart-remove-n-drawings-indicators': {
    zh: '移除 {d} 个画线和 {i} 个指标',
    en: 'Remove {d} drawing(s) and {i} indicator(s)',
  },
  'perp-chart-remove-always-locked': {
    zh: '总是移除锁定的画线',
    en: 'Always remove locked drawings',
  },
  'perp-chart-remove-indicators-title': {
    zh: '移除 {n} 个指标？',
    en: 'Remove {n} indicator(s)?',
  },
  'perp-chart-remove-both-title': {
    zh: '移除 {d} 个画线和 {i} 个指标？',
    en: 'Remove {d} drawing(s) and {i} indicator(s)?',
  },
  'perp-chart-remove-indicators-body': {
    zh: '你添加的指标会从所有窗口上移除，指标的移除不能撤销。',
    en: "The indicators you added are removed from every chart. Removing indicators can't be undone.",
  },
  'perp-chart-remove-both-body': {
    zh: '你添加的指标会从所有窗口上移除，指标的移除不能撤销；画线可以用撤销找回。',
    en: "The indicators you added are removed from every chart, and that can't be undone. Drawings can be brought back with Undo.",
  },
  'perp-chart-remove-confirm': { zh: '移除', en: 'Remove' },
  // The chart's right-click menu (lib/vela/chart-body-menu.ts, #1967):
  // Vela's rows reworded via locale.ts velaMessages, plus our show / hide
  // rows
  'perp-chart-menu-remove-all-drawings': {
    zh: '移除所有画图',
    en: 'Remove all drawings',
  },
  'perp-chart-menu-remove-all-indicators': {
    zh: '移除所有指标',
    en: 'Remove all indicators',
  },
  'perp-chart-key-reset-view': { zh: '重置图表视图', en: 'Reset chart view' },
  'perp-chart-menu-chart-settings': { zh: '图表设置…', en: 'Chart settings…' },
  'perp-chart-menu-show-chart': { zh: '显示图表', en: 'Show chart' },
  'perp-chart-menu-hide-chart': { zh: '隐藏图表', en: 'Hide chart' },
  'perp-chart-menu-show-buy-sell': {
    zh: '显示买入和卖出按钮',
    en: 'Show buy and sell buttons',
  },
  'perp-chart-menu-hide-buy-sell': {
    zh: '隐藏买入和卖出按钮',
    en: 'Hide buy and sell buttons',
  },
  'perp-chart-menu-show-fills': { zh: '显示成交点', en: 'Show fill markers' },
  'perp-chart-menu-hide-fills': { zh: '隐藏成交点', en: 'Hide fill markers' },
  'perp-chart-menu-show-drawings': {
    zh: '显示所有画图',
    en: 'Show all drawings',
  },
  'perp-chart-menu-hide-drawings': {
    zh: '隐藏所有画图',
    en: 'Hide all drawings',
  },
  'perp-chart-remove-cell-indicators-body': {
    zh: '只移除这个窗口里你添加的指标，其他窗口不受影响。指标的移除不能撤销。',
    en: "Only the indicators you added to this chart are removed; the other charts keep theirs. Removing indicators can't be undone.",
  },
  'perp-chart-remove-chart-indicators-body': {
    zh: '你添加的指标会从图表上移除，指标的移除不能撤销。',
    en: "The indicators you added are removed from the chart. Removing indicators can't be undone.",
  },
  // The drawing toolbar's lock button (lib/vela/drawing-toolbar-extras.tsx,
  // #1730): every chart of a split layout
  'perp-chart-lock-drawings': { zh: '锁定所有画线', en: 'Lock all drawings' },
  'perp-chart-unlock-drawings': {
    zh: '解锁所有画线',
    en: 'Unlock all drawings',
  },
  // Its menu (lib/vela/lock-menu.ts, 2026-12-18) and what the icon says it
  // does for the other two options
  'perp-chart-lock-option-drawings': { zh: '锁定画线', en: 'Lock drawings' },
  'perp-chart-lock-option-indicators': {
    zh: '锁定指标',
    en: 'Lock indicators',
  },
  'perp-chart-lock-option-all': { zh: '全部锁定', en: 'Lock all' },
  'perp-chart-lock-indicators': {
    zh: '锁定所有指标',
    en: 'Lock all indicators',
  },
  'perp-chart-unlock-indicators': {
    zh: '解锁所有指标',
    en: 'Unlock all indicators',
  },
  'perp-chart-lock-all': {
    zh: '锁定所有画线和指标',
    en: 'Lock all drawings and indicators',
  },
  'perp-chart-unlock-all': {
    zh: '解锁所有画线和指标',
    en: 'Unlock all drawings and indicators',
  },
  'perp-chart-lock-more': { zh: '更多锁定选项', en: 'More lock options' },
  // A locked indicator's blocked edit (lib/vela/indicator-lock.ts), and the
  // remove items that stay greyed out while indicators are locked
  'perp-chart-indicators-locked': {
    zh: '指标已锁定，可在左侧工具栏的锁定菜单里解锁',
    en: 'Indicators are locked. Unlock them from the lock menu on the left toolbar',
  },
  'perp-chart-indicators-locked-short': {
    zh: '指标已锁定',
    en: 'Indicators locked',
  },
  // The magnet menu's switch (lib/vela/indicator-snap.ts)
  'perp-chart-snap-to-indicators': {
    zh: '吸附到指标',
    en: 'Snap to indicators',
  },
  // The drawing toolbar's cursor menu (lib/vela/cursor-mode.ts, after
  // TradingView's)
  'perp-chart-cursor-cross': { zh: '十字', en: 'Cross' },
  'perp-chart-cursor-horizontal': { zh: '横线光标', en: 'Horizontal cursor' },
  'perp-chart-cursor-vertical': { zh: '竖线光标', en: 'Vertical cursor' },
  'perp-chart-cursor-dot': { zh: '点', en: 'Dot' },
  'perp-chart-cursor-arrow': { zh: '箭头', en: 'Arrow' },
  'perp-chart-cursor-more': { zh: '光标样式', en: 'Cursor options' },
  'perp-chart-values-tooltip': {
    zh: '长按显示数值提示',
    en: 'Values tooltip on long press',
  },
  'perp-chart-values-tooltip-settings': {
    zh: '数值提示设置…',
    en: 'Values tooltip settings…',
  },
  // The card itself (lib/vela/values-tooltip.ts)
  'perp-chart-values-open': { zh: '开', en: 'Open' },
  'perp-chart-values-high': { zh: '高', en: 'High' },
  'perp-chart-values-low': { zh: '低', en: 'Low' },
  'perp-chart-values-close': { zh: '收', en: 'Close' },
  'perp-chart-values-change': { zh: '涨跌', en: 'Change' },
  'perp-chart-values-volume': { zh: '成交量', en: 'Vol' },
  'perp-chart-values-turnover': { zh: '成交额', en: 'Turnover' },
  'perp-chart-values-turnover-prev': {
    zh: '= 前一根的 {pct}%（{prev}）',
    en: '= {pct}% of prev: {prev}',
  },
  // Its settings dialog (lib/vela/values-tooltip-settings.tsx)
  'perp-chart-values-settings-title': {
    zh: '长按数值提示',
    en: 'Values tooltip on long press',
  },
  'perp-chart-values-settings-desc': {
    zh: '长按 K 线时，除数值卡片外在图上同时画出回看计数与 ATR 线段（同「回看与 ATR」指标）。',
    en: 'While a bar is held, the chart also shows the lookback count and the ATR segments, as the Hover lookback + ATR study draws them.',
  },
  'perp-chart-values-show-count': {
    zh: '显示回看计数',
    en: 'Show lookback count',
  },
  'perp-chart-values-lookback': { zh: '回看根数', en: 'Lookback bars' },
  'perp-chart-values-show-atr': { zh: '显示 ATR', en: 'Show ATR' },
  'perp-chart-values-atr-length': { zh: 'ATR 周期', en: 'ATR length' },
  'perp-chart-values-atr-mult': { zh: 'ATR 倍数', en: 'ATR multiple' },
  // The drawing toolbar's Arrows section (lib/vela/arrow-marker.ts):
  // TradingView's "Arrow marker", a filled arrow between two points
  'perp-chart-arrow-marker': { zh: '箭头标记', en: 'Arrow marker' },
  // The measure button's tooltip (lib/vela/measure-tip.ts): name, then the
  // Shift shortcut "⇧ + click on the chart"
  'perp-chart-measure-tip-click': {
    zh: '点击图表',
    en: 'Click on the chart',
  },
  // The drawing toolbar's eye button and menu (lib/vela/hide-menu.ts,
  // #1729). Every chart of a split layout; positions and orders come back
  // on refresh
  'perp-chart-hide-drawings': { zh: '隐藏所有画线', en: 'Hide all drawings' },
  'perp-chart-hide-indicators': {
    zh: '隐藏所有指标',
    en: 'Hide all indicators',
  },
  'perp-chart-hide-trading': {
    zh: '隐藏仓位与委托',
    en: 'Hide positions and orders',
  },
  'perp-chart-hide-all': { zh: '全部隐藏', en: 'Hide all' },
  'perp-chart-hide-more': { zh: '更多隐藏选项', en: 'More hide options' },
  'perp-chart-hide-tip': { zh: '{label}（{key}）', en: '{label} ({key})' },
  'perp-chart-session-title': { zh: '交易时段', en: 'Session' },
  'perp-chart-session-none': { zh: '全天（7×24）', en: 'All hours (24/7)' },
  'perp-chart-session-none-hint': {
    zh: '永续合约的全部 K 线，不分时段',
    en: 'Every candle of the perpetual, no session filter',
  },
  'perp-chart-session-extended': {
    zh: '延长交易时段',
    en: 'Extended trading hours',
  },
  'perp-chart-session-electronic': {
    zh: '电子交易时段',
    en: 'Electronic trading hours',
  },
  'perp-chart-session-regular': {
    zh: '常规交易时段',
    en: 'Regular trading hours',
  },
  'perp-chart-session-regular-hint': {
    zh: '常规时段（按该品种交易所时间）',
    en: 'Regular session (in this market’s exchange hours)',
  },
  'perp-chart-session-extended-hint': {
    zh: '含盘前盘后，不含夜间、周末与节假日',
    en: 'Includes pre-market and after-hours; no nights, weekends or holidays',
  },
  'perp-chart-session-electronic-hint': {
    zh: '交易所电子盘时段，不含休市',
    en: 'The exchange’s electronic session; market-closed hours left out',
  },
  'perp-chart-session-closed-color': {
    zh: '休市',
    en: 'Market closed',
  },
  'perp-chart-fill-off-session': { zh: '盘外', en: 'off-session' },
  'perp-chart-fill-off-session-note': {
    zh: '含常规时段外的成交：标记画在时间上最近的 K 线上',
    en: 'Includes fills outside regular hours, marked on the nearest bar',
  },
  'perp-chart-price-pre': { zh: '盘前', en: 'Pre' },
  'perp-chart-price-post': { zh: '盘后', en: 'Post' },
  'perp-chart-price-overnight': { zh: '夜盘', en: 'Overnight' },
  'perp-chart-price-off': { zh: '盘外', en: 'Off' },
  'perp-chart-session-replay-locked': {
    zh: '回放中不能切换交易时段，请先退出回放',
    en: 'Exit the replay to switch the session',
  },
  'perp-chart-hide-key': {
    zh: '隐藏 / 显示（眼睛按钮当前那项）',
    en: 'Hide / show (the eye button’s current option)',
  },
} as const satisfies Messages;
