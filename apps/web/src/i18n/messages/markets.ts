import type { Messages } from './types';

/**
 * Copy of the multi-chart 「行情」 (Markets) page (pages/markets.tsx). Keys
 * are flat slugs prefixed `markets-` (prefix = file name, reasoning in
 * i18n/index.ts)
 */
export const markets = {
  'markets-nav': { zh: '行情', en: 'Markets' },
  'markets-key-fullscreen': { zh: '切换全屏', en: 'Toggle full screen' },
  'markets-axis-plus': {
    zh: '在此价画线或添加提醒',
    en: 'Draw a line or add an alert at this price',
  },
  'markets-alert-venue-unsupported': {
    zh: '这个交易所的行情暂不支持价格提醒',
    en: 'Price alerts aren’t available for this exchange’s charts yet',
  },
  'markets-wide-screen-only': {
    zh: '多图行情暂只支持大屏，请在电脑或横屏平板上打开（宽度至少 1024 像素）。',
    en: 'The multi-chart view needs a large screen for now. Open it on a computer or a landscape tablet (at least 1024 px wide).',
  },
  'markets-active-window-hint': {
    zh: '搜索品种（⌘K）；品种与周期作用于当前选中的窗口（点一下窗口即可选中）',
    en: 'Search symbols (⌘K); the symbol and interval apply to the selected window (click a window to select it)',
  },
  'markets-trade': { zh: '去交易', en: 'Trade' },
  // Desktop app only (#2338): a window's chart in an app window of its own
  'markets-open-in-window': { zh: '在新窗口打开', en: 'Open in New Window' },
  'markets-open-in-window-failed': {
    zh: '没能打开新窗口（最多同时开 6 个）',
    en: "Couldn't open a new window (up to 6 at a time)",
  },
  'markets-trade-symbol': {
    zh: '去合约页交易 {symbol}',
    en: 'Trade {symbol} on Perps',
  },
  'markets-trade-hint': {
    zh: '在合约页打开 {exchange} {symbol}（选中窗口的合约）',
    en: 'Open {exchange} {symbol} on the Perps page (the selected window)',
  },
  'markets-save-rejected': {
    zh: '布局没能保存到账户（内容过大或存档已满），本机仍保留一份',
    en: "Couldn't save the layout to your account (too large or storage full); this device keeps a copy",
  },
  'markets-load-failed': {
    zh: '{symbol} 的 K 线加载失败，稍后会自动重试',
    en: 'Candles for {symbol} failed to load; retrying shortly',
  },
  'markets-data-key-needed': {
    zh: '{symbol} 需要你在设置里填数据源 Key（或这把 Key 的套餐不含这类行情）',
    en: '{symbol} needs a data source key in Settings (or the key’s plan does not include this data)',
  },
  'markets-data-interval-not-served': {
    zh: '这个数据源没有这么细的周期，已切回',
    en: 'This data source has no bars that fine. Switched back.',
  },
  'markets-search-title': { zh: '搜索品种', en: 'Symbol search' },
  'markets-search-placeholder': {
    zh: '搜索代码或名称，如 BTC、AAPL、EURUSD',
    en: 'Search a ticker or name, e.g. BTC, AAPL, EURUSD',
  },
  'markets-search-cancel': { zh: '取消', en: 'Cancel' },
  'markets-search-tab-all': { zh: '全部', en: 'All' },
  'markets-search-tab-stock': { zh: '股票', en: 'Stocks' },
  'markets-search-tab-etf': { zh: 'ETF', en: 'ETFs' },
  'markets-search-tab-crypto': { zh: '加密货币', en: 'Crypto' },
  'markets-search-tab-futures': { zh: '期货', en: 'Futures' },
  'markets-search-tab-forex': { zh: '外汇', en: 'Forex' },
  'markets-search-tab-index': { zh: '指数', en: 'Indices' },
  'markets-search-kind-perp': { zh: '永续', en: 'Perpetual' },
  'markets-search-kind-spot': { zh: '现货', en: 'Spot' },
  'markets-search-kind-stock': { zh: '股票', en: 'Stock' },
  'markets-search-kind-etf': { zh: 'ETF', en: 'ETF' },
  'markets-search-kind-future': { zh: '期货', en: 'Futures' },
  'markets-search-kind-fx': { zh: '外汇', en: 'Forex' },
  'markets-search-kind-index': { zh: '指数', en: 'Index' },
  'markets-search-session-pre': { zh: '盘前', en: 'Pre-market' },
  'markets-search-session-regular': { zh: '盘中', en: 'Market open' },
  'markets-search-session-post': { zh: '盘后', en: 'After hours' },
  'markets-search-session-overnight': { zh: '夜盘', en: 'Overnight' },
  'markets-search-session-extended': { zh: '延长时段', en: 'Extended hours' },
  'markets-search-session-closed': { zh: '休市', en: 'Market closed' },
  'markets-search-session-underlying': {
    zh: '标的：{state}',
    en: 'Underlying: {state}',
  },
  'markets-search-venue-failed': {
    zh: '{venues} 的品种列表没取到，稍后再打开试试',
    en: "Couldn't load {venues}'s symbol list; try again shortly",
  },
  'markets-search-trigger': {
    zh: '搜索品种（⌘K）',
    en: 'Search symbols (⌘K)',
  },
  'markets-search-session-always': { zh: '7×24 交易', en: 'Trades 24/7' },
  'markets-search-venue': { zh: '交易场所', en: 'Venue' },
  'markets-search-all-venues': { zh: '所有交易场所', en: 'All venues' },
  'markets-search-watchlist': { zh: '自选', en: 'Watchlist' },
  'markets-search-watch-group': {
    zh: '自选 · {group}',
    en: 'Watchlist · {group}',
  },
  'markets-search-popular': { zh: '热门', en: 'Popular' },
  'markets-search-watched': { zh: '已在自选', en: 'In watchlist' },
  'markets-search-no-match': {
    zh: '没有匹配的品种',
    en: 'No matching symbols',
  },
  'markets-search-other-ways': {
    zh: '其他交易形式',
    en: 'Other ways to trade',
  },
  'markets-search-needs-key': {
    zh: '{category}行情需要你自己的 {provider} Key',
    en: '{category} need your own {provider} key',
  },
  'markets-search-needs-key-why': {
    zh: '免费档只许个人使用，所以由你在设置里填自己的 Key，行情经你的账户取。也可以在设置里开启 Yahoo Finance（非官方接口，无需 Key）。',
    en: 'The free tier is for personal use only, so you add your own key in Settings and the data is fetched under your account. You can also turn on Yahoo Finance there (unofficial endpoints, no key).',
  },
  'markets-search-plan-lacks': {
    zh: '你的 {provider} 套餐不含{category}行情',
    en: 'Your {provider} plan has no {category} data',
  },
  'markets-search-plan-lacks-why': {
    zh: '这把 Key 请求{category}时数据源回了「套餐不含」。升级套餐后，在设置里重新保存 Key 即可。',
    en: 'The source refused {category} for this key as outside its plan. After upgrading, save the key again in Settings.',
  },
  'markets-search-plan-lacks-row': { zh: '套餐不含', en: 'Not in plan' },
  'markets-search-open-settings': { zh: '去设置', en: 'Open Settings' },
  'markets-search-go-settings': {
    zh: '去设置填 Key',
    en: 'Add a key in Settings',
  },
  'markets-search-more-with-key': {
    zh: '填 Key 后可搜：',
    en: 'Add a key to search:',
  },
  'markets-search-key-move': { zh: '选择', en: 'Move' },
  'markets-search-key-open': { zh: '打开', en: 'Open' },
  'markets-search-key-tab': { zh: '切换类别', en: 'Switch category' },
  'markets-search-key-close': { zh: '关闭', en: 'Close' },
  'markets-search-keys-hint': {
    zh: '↑↓ 选择，回车打开，Tab 切换类别，Esc 关闭',
    en: '↑↓ to move, Enter to open, Tab to switch category, Esc to close',
  },
} as const satisfies Messages;
