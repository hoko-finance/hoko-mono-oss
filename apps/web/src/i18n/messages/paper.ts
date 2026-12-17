import type { Messages } from './types';

/**
 * Paper trading (#1901, epic #1904; 「模拟交易」 — not 「模拟盘」, which is the
 * exchange-demo badge `shell-demo`): the entry button on the live host, and
 * the banner / startup / wallet summary on the paper host
 * (lib/paper-mode.ts). Every line that shows a balance says the funds are
 * virtual: the paper host looks exactly like the live terminal otherwise,
 * and a screenshot of a $10,000 balance must not read as real money.
 */
export const paper = {
  'paper-entry': { zh: '模拟交易', en: 'Paper trading' },
  'paper-entry-hint': {
    zh: '用虚拟资金练习下单，行情与实盘相同，不连接你的交易所账户',
    en: 'Practice with virtual funds on live market data — your exchange accounts are not touched',
  },
  'paper-badge': {
    zh: '模拟交易 · 虚拟资金',
    en: 'Paper trading · virtual funds',
  },
  'paper-badge-short': { zh: '模拟交易', en: 'Paper trading' },
  // After the exchange name in confirmation dialogs (lib/trade-env-label.ts
  // `tradeEnvSuffix`): the paper counterpart of `perp-demo`
  'paper-confirm-suffix': { zh: '（模拟交易）', en: ' (paper)' },
  'paper-balance': { zh: '余额', en: 'Balance' },
  'paper-equity': { zh: '权益', en: 'Equity' },
  'paper-epoch': { zh: '第 {epoch} 轮', en: 'Round {epoch}' },
  'paper-reset': { zh: '重置', en: 'Reset' },
  'paper-back-to-live': { zh: '回实盘', en: 'Back to live' },
  'paper-reset-title': {
    zh: '重置模拟交易？',
    en: 'Reset paper trading?',
  },
  'paper-reset-desc': {
    zh: '撤掉全部挂单、平掉全部持仓，虚拟余额回到初始 {initial}，进入新的一轮。此操作不能撤销，实盘账户不受影响。',
    en: 'Cancels all open orders, closes all positions and restores the virtual balance to {initial} in a new round. This cannot be undone; your live accounts are not affected.',
  },
  'paper-reset-confirm': { zh: '确认重置', en: 'Reset' },
  'paper-reset-cancel': { zh: '取消', en: 'Cancel' },
  'paper-reset-done': {
    zh: '已重置，第 {epoch} 轮开始',
    en: 'Reset done — round {epoch} started',
  },
  'paper-reset-failed': {
    zh: '重置失败，请稍后再试',
    en: 'Reset failed, please try again later',
  },
  'paper-preparing': {
    zh: '正在准备模拟交易账户…',
    en: 'Preparing your paper trading accounts…',
  },
  'paper-prepare-failed': {
    zh: '模拟交易账户暂时准备不了',
    en: 'Paper trading accounts unavailable right now',
  },
  'paper-account-limit': {
    zh: '账户数已达上限，无法创建模拟交易账户',
    en: 'Account limit reached — paper trading accounts could not be created',
  },
  'paper-wallet-balance': {
    zh: '虚拟余额',
    en: 'Virtual balance',
  },
  'paper-wallet-equity': { zh: '虚拟权益', en: 'Virtual equity' },
  'paper-wallet-card-title': { zh: '模拟钱包', en: 'Paper wallet' },
  'paper-wallet-available': { zh: '可用', en: 'Available' },
  'paper-wallet-round': { zh: '当前轮次', en: 'Round' },
  'paper-wallet-initial': {
    zh: '本轮初始 {initial}',
    en: 'Started at {initial}',
  },
  'paper-wallet-shared': {
    zh: 'OKX、Bitget 与 Deribit 的模拟交易账户共用这一个钱包',
    en: 'The OKX, Bitget and Deribit paper accounts share this one wallet',
  },
  'paper-wallet-coin-balance': {
    zh: '{ccy} 余额（期权）',
    en: '{ccy} balance (options)',
  },
  'paper-wallet-coin-equity': {
    zh: '{ccy} 权益（期权）',
    en: '{ccy} equity (options)',
  },
  'paper-wallet-coin-col-balance': { zh: '余额', en: 'Balance' },
  'paper-wallet-coin-col-equity': { zh: '权益', en: 'Equity' },
  'paper-wallet-coin-equity-note': {
    zh: '余额 + 期权持仓市值',
    en: 'Balance + open options at mark',
  },
  'paper-wallet-coins-note': {
    zh: 'BTC / ETH 与 USDT 互不兑换：只用于币本位期权的权利金、手续费和到期结算，重置时一起恢复',
    en: 'BTC / ETH never convert to or from USDT: they pay coin-margined options’ premiums, fees and expiry settlement, and are restored with each reset',
  },
  'paper-wallet-includes-unrealized': {
    zh: '含未实现盈亏',
    en: 'Incl. unrealized PnL',
  },
  'paper-wallet-last-reset': {
    zh: '上次重置 {when}',
    en: 'Last reset {when}',
  },
  'paper-language-desc': {
    zh: '界面与站内通知都使用这里的语言',
    en: 'Used for the interface and for in-app notifications',
  },
  'paper-notification-settings-desc': {
    zh: '分类、免打扰（模拟交易只有站内通知）',
    en: 'Categories, quiet hours (paper trading has in-app notifications only)',
  },
  // —— brand on the paper host (#1926; lib/product-brand.ts) ——
  // Chart settings row for the large watermark line (`paperWatermark`)
  'paper-chart-watermark-toggle': {
    zh: '模拟交易水印',
    en: 'Paper trading watermark',
  },
  'paper-chart-watermark-toggle-hint': {
    zh: '图表背景显示「模拟交易」大字，截图时一看即知不是实盘',
    en: 'Large “Paper Trading” in the chart background, so screenshots show it is not live',
  },
  // Fixed after the connection status in the desktop status bar
  'paper-statusbar-mode': { zh: '（paper模式）', en: '(paper mode)' },
  'paper-brand-name': { zh: 'Hoko 模拟交易', en: 'Hoko Paper Trading' },
  'paper-document-title': {
    zh: 'Hoko 模拟交易 | 用虚拟资金练习永续合约与期权',
    en: 'Hoko Paper Trading | Practice perpetual futures and options with virtual funds',
  },
  'paper-app-description': {
    zh: '用虚拟资金练习永续合约与期权交易，行情与实盘相同，不连接你的交易所账户。',
    en: 'Practice perpetual futures and options with virtual funds on live market data — no exchange account connected.',
  },
  'paper-login-tagline-1': {
    zh: '用虚拟资金练习永续合约与期权，行情与实盘相同',
    en: 'Practice perpetual futures and options with virtual funds on live market data',
  },
  'paper-login-tagline-2': {
    zh: '登录即领虚拟余额，止盈止损、图表下单与实盘同一套工具',
    en: 'Sign in for a virtual balance — the same TP/SL and chart trading tools as live',
  },
  'paper-login-live-hint': {
    zh: '已有交易所账户？{v0}',
    en: 'Already have an exchange account? {v0}',
  },
  'paper-go-to-terminal': {
    zh: '前往 Hoko Terminal',
    en: 'Go to Hoko Terminal',
  },
  'paper-chart-watermark': { zh: '模拟交易', en: 'Paper Trading' },
  'paper-install-title': {
    zh: '把 Hoko 模拟交易添加到主屏幕',
    en: 'Add Hoko Paper Trading to your home screen',
  },
  'paper-install-open-from-home': {
    zh: '回到主屏，从 Hoko Terminal 图标打开',
    en: 'Go to your home screen and open Hoko Terminal',
  },
  'paper-install-guide-desc': {
    zh: '添加后从主屏图标打开，全屏无地址栏',
    en: 'Open it from the home-screen icon for a full-screen app without the address bar',
  },
  // —— product switcher and the ways to the live terminal (#1926) ——
  'paper-switcher-label': { zh: '切换产品', en: 'Switch product' },
  'paper-switcher-terminal-desc': {
    zh: '绑定交易所 API，实盘交易',
    en: 'Live trading with your exchange API',
  },
  'paper-switcher-paper-desc': {
    zh: '虚拟资金练习',
    en: 'Practice with virtual funds',
  },
  // —— in-page live / paper switch on the live host (#2352, epic #2346) ——
  'paper-trade-mode': { zh: '交易模式', en: 'Trading mode' },
  'paper-trade-mode-desc': {
    zh: '模拟交易用虚拟资金，切换后页面原地刷新',
    en: 'Paper trading uses virtual funds; switching reloads this page',
  },
  'paper-trade-mode-live': { zh: '实盘', en: 'Live' },
  'paper-trade-mode-paper': { zh: '模拟', en: 'Paper' },
  // —— self-hosted copy that started only one backend (#2375) ——
  'paper-services-live-off': {
    zh: '实盘服务未启动',
    en: 'The live trading service isn’t running',
  },
  'paper-services-paper-off': {
    zh: '模拟交易服务未启动',
    en: 'The paper trading service isn’t running',
  },
  'paper-services-open-hosted': {
    zh: '本机未启动实盘服务，在新窗口打开 Hoko 托管版',
    en: 'Live trading isn’t running here — opens Hoko’s hosted terminal in a new window',
  },
  'paper-fallback-not-allowed': {
    zh: '你的账号暂未开通模拟交易，已切回实盘',
    en: 'Paper trading isn’t enabled for this account — switched back to live',
  },
  'paper-fallback-unreachable': {
    zh: '模拟交易服务暂时连不上，已切回实盘',
    en: 'Paper trading is unavailable right now — switched back to live',
  },
  'paper-notification-live-only-title': {
    zh: '通知设置在实盘模式下修改',
    en: 'Notification settings are changed in live mode',
  },
  'paper-notification-live-only-desc': {
    zh: '推送、Telegram、分类开关与免打扰只有一份，在实盘模式下设置；模拟交易只发站内通知。',
    en: 'Push, Telegram, categories and quiet hours are one set, changed in live mode; paper trading sends in-app notifications only.',
  },
  'paper-notification-switch-live': {
    zh: '切回实盘去设置',
    en: 'Switch to live to change them',
  },
  'paper-notification-settings-live-only': {
    zh: '在实盘模式下设置',
    en: 'Changed in live mode',
  },
  'paper-mode-changed-elsewhere': {
    zh: '交易模式已在其他标签页切换，点此刷新',
    en: 'Trading mode was switched in another tab — click to reload',
  },
  'paper-live-cta-title': {
    zh: '准备好实盘了吗？',
    en: 'Ready to trade live?',
  },
  'paper-live-cta-desc': {
    zh: '绑定交易所 API，在 Hoko Terminal 用同一套工具',
    en: 'Connect your exchange API and use the same tools in Hoko Terminal',
  },
  // Joins the description and the fee-offer sentence (edition seam
  // PaperLiveOffer; the offer's own entries are the last section)
  'paper-live-cta-offer-sep': { zh: '，', en: '. ' },
  'paper-live-cta-action': {
    zh: '去绑定交易所',
    en: 'Connect an exchange',
  },
  'paper-analytics-live-cta-desc': {
    zh: '本轮已平仓 {count} 笔。绑定交易所 API，在 Hoko Terminal 用同一套工具实盘交易',
    en: '{count} trades closed this round. Connect your exchange API and trade live with the same tools in Hoko Terminal',
  },
  // —— analysis tab on the assets page (#1902) ——
  'paper-analytics-tab': { zh: '模拟交易分析', en: 'Paper analysis' },
  'paper-analytics-round-current': {
    zh: '第 {epoch} 轮（当前）',
    en: 'Round {epoch} (current)',
  },
  'paper-analytics-round-span': {
    zh: '{from} – {to}',
    en: '{from} – {to}',
  },
  'paper-analytics-loading': {
    zh: '正在计算本轮分析…',
    en: 'Computing this round’s analysis…',
  },
  'paper-analytics-unavailable': {
    zh: '分析暂时取不到',
    en: 'Analysis unavailable right now',
  },
  'paper-analytics-equity-curve': { zh: '权益曲线', en: 'Equity curve' },
  'paper-analytics-curve-note': {
    zh: '整点快照按标记价；成交时点的未平仓位按各自最近成交价估算',
    en: 'Hourly points use mark prices; at fills, open positions are valued at their last fill price',
  },
  'paper-analytics-curve-empty': {
    zh: '本轮还没有成交或快照',
    en: 'No fills or snapshots in this round yet',
  },
  'paper-analytics-curve-label': {
    zh: '权益从 {from} 到 {to}，最低 {low}，最高 {high}',
    en: 'Equity from {from} to {to}, low {low}, high {high}',
  },
  'paper-analytics-return': { zh: '收益率', en: 'Return' },
  'paper-analytics-return-note': {
    zh: '{from} → {to}',
    en: '{from} → {to}',
  },
  'paper-analytics-max-dd': { zh: '最大回撤', en: 'Max drawdown' },
  'paper-analytics-max-dd-tip': {
    zh: '权益曲线上从任一高点到其后最低点的最大跌幅',
    en: 'Largest fall on the equity curve from a peak to a later low',
  },
  'paper-analytics-max-daily-dd': {
    zh: '单日最大回撤',
    en: 'Max daily drawdown',
  },
  'paper-analytics-max-daily-dd-tip': {
    zh: '按显示时区的自然日：当日开盘权益（前一日最后一点）到当日最低点的跌幅，取最大的一天',
    en: 'Per day in your display time zone: from the day’s opening equity (the previous day’s last point) to the day’s low; the worst day',
  },
  'paper-analytics-win-rate': { zh: '胜率', en: 'Win rate' },
  'paper-analytics-win-rate-tip': {
    zh: '净盈亏 > 0 的笔数 ÷ 全部已平交易笔数；持平（= 0）的笔数算在分母里',
    en: 'Trades with net PnL > 0 ÷ all closed trades; breakeven (= 0) trades count in the denominator',
  },
  'paper-analytics-wins-losses': {
    zh: '{wins} 盈 / {losses} 亏，共 {count} 笔',
    en: '{wins} won / {losses} lost of {count}',
  },
  'paper-analytics-profit-factor': { zh: '盈亏比', en: 'Profit factor' },
  'paper-analytics-profit-factor-tip': {
    zh: '盈利笔合计 ÷ 亏损笔合计（绝对值）；没有亏损笔时不计算',
    en: 'Sum of winning trades ÷ sum of losing trades (absolute); not computed without a loss',
  },
  'paper-analytics-expectancy': { zh: '期望值', en: 'Expectancy' },
  'paper-analytics-expectancy-tip': {
    zh: '每笔已平仓位的平均净盈亏（已实现 − 手续费 ± 资金费）',
    en: 'Average net PnL per closed position (realized − fees ± funding)',
  },
  'paper-analytics-avg-hold': { zh: '平均持仓时长', en: 'Avg holding time' },
  'paper-analytics-sl-share': {
    zh: '带止损的仓位',
    en: 'Positions with a stop-loss',
  },
  'paper-analytics-sl-share-tip': {
    zh: '持仓期间任一时刻挂过止损单（止盈止损里的止损腿）的已平仓位占比',
    en: 'Share of closed positions that had a stop-loss leg at any time while open',
  },
  'paper-analytics-risk': { zh: '单笔风险', en: 'Risk per trade' },
  'paper-analytics-risk-tip': {
    zh: '带止损的仓位：|开仓均价 − 第一张止损触发价| × 仓位 ÷ 开仓时权益，取平均',
    en: 'Positions with a stop-loss: |entry − first stop trigger| × size ÷ equity at open, averaged',
  },
  'paper-analytics-risk-max': { zh: '最大 {pct}', en: 'Max {pct}' },
  'paper-analytics-costs': { zh: '成本拆分', en: 'Cost breakdown' },
  'paper-analytics-fees': { zh: '手续费', en: 'Fees' },
  'paper-analytics-funding': { zh: '资金费', en: 'Funding' },
  'paper-analytics-funding-note': {
    zh: '负数为支付，正数为收取',
    en: 'Negative = paid, positive = received',
  },
  'paper-analytics-slippage': { zh: '滑点', en: 'Slippage' },
  'paper-analytics-slippage-note': {
    zh: '成交价相对盘口中间价，{n} 笔成交；负数为成本，正数为对你有利',
    en: 'Fill price vs book mid, {n} fills; negative = cost, positive = in your favour',
  },
  'paper-analytics-open-note': {
    zh: '另有 {n} 个仓位未平，不计入交易统计',
    en: 'Still open, not counted as trades yet: {n}',
  },
  'paper-analytics-reset-closed': {
    zh: '本轮被重置作废的仓位（{n} 个，不计入交易统计）',
    en: 'Voided by the reset ({n}, not counted as trades)',
  },
  'paper-reset-closed': { zh: '重置平仓', en: 'Closed by reset' },
  'paper-reset-closed-tip': {
    zh: '模拟交易重置时直接作废的持仓：没有成交，不计盈亏',
    en: 'Voided when paper trading was reset: no fill, no PnL',
  },
  // —— the live terminal's fee offer (edition seam PaperLiveOffer) ——
  /**
   * i18n-keep — referenced only by the seam halves that fill
   * `PaperLiveOffer`: the hosted edition's cloud/components/paper-live-offer.tsx
   * (live figure) and the paper edition's
   * components/paper-public-offer.paper.tsx (fixed figure). The generic
   * open-source export drops both, so there these two have no call site;
   * they stay because they live on an open-source path both editions share.
   */
  'paper-live-offer-up-to': {
    zh: '可享受最高 {pct}% 手续费返现',
    en: 'Get up to {pct}% of your fees back',
  },
  'paper-back-to-live-offer-tip': {
    zh: '绑定交易所 API，经 Hoko 下单最高返现 {pct}% 手续费',
    en: 'Connect your exchange API and get up to {pct}% of your fees back when you trade through Hoko',
  },
} as const satisfies Messages;
