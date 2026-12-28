import type { Messages } from './types';

/**
 * Copy of the multi-chart 「行情」 (Markets) page (pages/markets.tsx). Keys
 * are flat slugs prefixed `markets-` (prefix = file name, reasoning in
 * i18n/index.ts)
 */
export const markets = {
  'markets-nav': { zh: '行情', en: 'Markets' },
  'markets-key-fullscreen': { zh: '切换全屏', en: 'Toggle full screen' },
  'markets-fullscreen-hint': {
    zh: '按 Esc 退出全屏',
    en: 'Press Esc to exit full screen',
  },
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
  'markets-account': { zh: '交易账户', en: 'Trading account' },
  'markets-view-only': { zh: '只看行情', en: 'Prices only' },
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
  // Several named layouts (#2488). The default one's name in both languages
  // is reserved in MARKETS_LAYOUT_RESERVED_KEYS (packages/schemas): change
  // them together
  'markets-layout-default': { zh: '默认布局', en: 'Default layout' },
  'markets-layout-menu': { zh: '布局', en: 'Layout' },
  'markets-layout-menu-hint': {
    zh: '切换、新建和管理布局；每套布局各自保存窗口、标的和画线',
    en: 'Switch, create and manage layouts; each one keeps its own windows, symbols and drawings',
  },
  // The window's title (tab, app window)
  'markets-layout-window-title': {
    zh: '{name} · 行情',
    en: '{name} · Markets',
  },
  // Marks a layout another window has open
  'markets-layout-in-use': { zh: '使用中', en: 'In use' },
  'markets-layout-open-window': {
    zh: '在新窗口打开',
    en: 'Open in new window',
  },
  'markets-layout-open-window-v0': {
    zh: '在新窗口打开「{v0}」',
    en: 'Open “{v0}” in a new window',
  },
  // Desktop app: the layout is open in another of its windows
  'markets-layout-show-window': {
    zh: '切到已打开的窗口',
    en: 'Go to its window',
  },
  'markets-layout-show-window-v0': {
    zh: '切到「{v0}」所在的窗口',
    en: 'Go to the window showing “{v0}”',
  },
  'markets-layout-open-window-in-use': {
    zh: '「{name}」已经在另一个窗口打开了',
    en: '“{name}” is already open in another window',
  },
  'markets-layout-open-window-blocked': {
    zh: '没有看到新窗口打开，可能被浏览器拦下了。请允许本站打开弹出窗口，再点一次。',
    en: 'The new window didn’t open; your browser may have blocked it. Allow pop-ups for this site, then try again.',
  },
  // An installed app opened again: its windows that didn't come back (#2554)
  'markets-restore-title': {
    zh: '上次打开的行情窗口还有 {n} 个没恢复',
    en: 'Markets windows not reopened yet: {n}',
  },
  'markets-restore-hint-chromium': {
    zh: '浏览器拦下了自动打开，现在每点一次「恢复」只能打开一个。在浏览器的网站设置里，把本站的「弹出式窗口和重定向」设为允许，以后会自动恢复。',
    en: 'Your browser blocked them, so each click on Reopen opens just one. In the browser’s site settings, allow “Pop-ups and redirects” for this site to have them reopen automatically.',
  },
  'markets-restore-hint': {
    zh: '浏览器拦下了自动打开。如果浏览器设置里能允许本站打开弹出窗口，允许后会自动恢复。',
    en: 'Your browser blocked them. If its settings let you allow pop-ups for this site, they’ll reopen automatically.',
  },
  'markets-restore-open': { zh: '恢复', en: 'Reopen' },
  'markets-restore-opening': { zh: '正在打开…', en: 'Opening…' },
  'markets-restore-dismiss': { zh: '不恢复', en: 'Don’t reopen' },
  'markets-layout-new': { zh: '新建空白布局', en: 'New blank layout' },
  'markets-layout-copy': { zh: '复制当前布局', en: 'Copy this layout' },
  'markets-layout-rename': { zh: '重命名', en: 'Rename' },
  'markets-layout-rename-v0': { zh: '重命名「{v0}」', en: 'Rename “{v0}”' },
  'markets-layout-delete': { zh: '删除', en: 'Delete' },
  'markets-layout-delete-v0': { zh: '删除「{v0}」', en: 'Delete “{v0}”' },
  'markets-layout-delete-title': {
    zh: '删除布局「{name}」？',
    en: 'Delete the layout “{name}”?',
  },
  'markets-layout-delete-body': {
    zh: '这套布局的窗口、指标和画线会一起删除，无法恢复。',
    en: 'Its windows, indicators and drawings are deleted with it. This can’t be undone.',
  },
  'markets-layout-delete-in-use': {
    zh: '它正在另一个窗口打开：删除后，那个窗口里的改动不再保存。',
    en: 'It is open in another window: once deleted, changes made there are no longer saved.',
  },
  'markets-layout-deleting': { zh: '正在删除…', en: 'Deleting…' },
  'markets-layout-loading': {
    zh: '正在读取布局列表…',
    en: 'Loading your layouts…',
  },
  'markets-layout-list-failed': {
    zh: '布局列表没读到，可能不完整',
    en: 'Couldn’t load your layouts; this list may be incomplete',
  },
  'markets-layout-list-retry': { zh: '重试', en: 'Retry' },
  'markets-layout-limit': {
    zh: '最多 {max} 套布局。删除一套后才能新建。',
    en: 'Up to {max} layouts. Delete one to create another.',
  },
  'markets-layout-name': { zh: '布局名称', en: 'Layout name' },
  'markets-layout-name-suggested': { zh: '布局 {n}', en: 'Layout {n}' },
  'markets-layout-name-empty': { zh: '请输入名称', en: 'Enter a name' },
  'markets-layout-name-long': {
    zh: '名称最多 {max} 个字符',
    en: 'Up to {max} characters',
  },
  'markets-layout-name-reserved': {
    zh: '「{name}」是默认布局的名称，换一个吧',
    en: '“{name}” is the default layout’s name. Pick another one.',
  },
  'markets-layout-name-taken': {
    zh: '已经有叫「{name}」的布局了',
    en: 'There’s already a layout named “{name}”',
  },
  'markets-layout-create': { zh: '创建', en: 'Create' },
  'markets-layout-save': { zh: '保存', en: 'Save' },
  'markets-layout-saving': { zh: '正在保存…', en: 'Saving…' },
  'markets-layout-cancel': { zh: '取消', en: 'Cancel' },
  'markets-layout-failed-retry': {
    zh: '没能连上服务器，请稍后再试一次',
    en: 'Couldn’t reach the server. Try again in a moment.',
  },
  'markets-layout-failed-rejected': {
    zh: '你的账户没能存下（内容过大或存档已满）。删除不用的布局或画线后再试。',
    en: 'Your account couldn’t store it (too large or storage full). Delete layouts or drawings you don’t need, then try again.',
  },
  'markets-layout-failed-missing': {
    zh: '这套布局已经被删除了',
    en: 'This layout has been deleted',
  },
  'markets-layout-failed-unreadable': {
    zh: '布局列表由更新的版本保存，这个页面还读不了。请刷新页面更新后再试。',
    en: 'Your layout list was saved by a newer version that this page can’t read. Reload to update, then try again.',
  },
  // The address names a layout the account doesn't have
  'markets-layout-not-found': {
    zh: '那套布局不存在或已被删除，已打开默认布局',
    en: 'That layout doesn’t exist or was deleted. Showing the default layout.',
  },
  'markets-layout-readonly': {
    zh: '这套布局正在另一个窗口使用，这里的改动不会保存',
    en: 'This layout is in use in another window. Changes here aren’t saved.',
  },
  'markets-layout-free': {
    zh: '使用这套布局的窗口已关闭，这里的改动还没有保存',
    en: 'The window using this layout was closed. Changes here haven’t been saved.',
  },
  'markets-layout-deleted': {
    zh: '这套布局已被删除，这里的改动不会保存',
    en: 'This layout was deleted. Changes here aren’t saved.',
  },
  // Opened while the account's layout couldn't be read (lib/markets/state.ts)
  'markets-layout-unread': {
    zh: '还没读到账号里的布局，正在重试。这期间的改动不会保存',
    en: 'Couldn’t load this layout from your account yet; retrying. Changes made meanwhile aren’t saved.',
  },
  'markets-layout-newer': {
    zh: '已读到账号里的布局，和这里显示的不同。这里的改动还没有保存',
    en: 'Your account’s layout has loaded and differs from what’s shown. Changes here haven’t been saved.',
  },
  'markets-layout-load-saved': {
    zh: '载入账号里的布局',
    en: 'Load the saved layout',
  },
  'markets-layout-take-over-hint': {
    zh: '「改在这里编辑」会载入它最新保存的内容',
    en: '“Edit here instead” loads its latest saved content',
  },
  'markets-layout-save-as': { zh: '另存为新布局', en: 'Save as new layout' },
  // A popped-out chart window (desktop app)
  'markets-popout-save-as': { zh: '另存为布局', en: 'Save as layout' },
  'markets-popout-save-as-hint': {
    zh: '这个窗口的画线和指标不会自动保存；另存为布局后，可以在「行情」页的布局菜单里打开',
    en: 'This window’s drawings and indicators aren’t kept. Save them as a layout to open from the Markets page’s layout menu.',
  },
  'markets-popout-saved': {
    zh: '已存为布局「{name}」，可在「行情」页的布局菜单里打开。这个窗口之后的改动不会存进去。',
    en: 'Saved as the layout “{name}”. Open it from the Markets page’s layout menu. Later changes in this window aren’t added to it.',
  },
  'markets-layout-take-over': {
    zh: '改在这里编辑',
    en: 'Edit here instead',
  },
  'markets-layout-taking-over': {
    zh: '正在接手（最多几秒）…',
    en: 'Taking over (a few seconds at most)…',
  },
  'markets-layout-take-over-failed': {
    zh: '没能接手这套布局，请再试一次',
    en: 'Couldn’t take the layout over. Try again.',
  },
  'markets-layout-take-over-title': {
    zh: '放弃这里的改动？',
    en: 'Discard the changes made here?',
  },
  'markets-layout-take-over-body': {
    zh: '继续会载入这套布局最新保存的内容，你在这个窗口里的改动不会保留。想留下它们，请先「另存为新布局」。',
    en: 'This loads the layout’s latest saved content; the changes you made in this window are lost. To keep them, use “Save as new layout” first.',
  },
  'markets-layout-take-over-confirm': {
    zh: '放弃改动并载入',
    en: 'Discard and load',
  },
  'markets-layout-go-default': {
    zh: '打开默认布局',
    en: 'Open the default layout',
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
  'markets-search-turnover-24h': { zh: '24h 成交额', en: '24h turnover' },
  'markets-stats-open-interest': { zh: '持仓量', en: 'Open interest' },
  'markets-title-open-interest': { zh: '持仓 {v0}', en: 'OI {v0}' },
  'markets-search-key-move': { zh: '选择', en: 'Move' },
  'markets-search-key-open': { zh: '打开', en: 'Open' },
  'markets-search-key-tab': { zh: '切换类别', en: 'Switch category' },
  'markets-search-key-close': { zh: '关闭', en: 'Close' },
  'markets-search-keys-hint': {
    zh: '↑↓ 选择，回车打开，Tab 切换类别，Esc 关闭',
    en: '↑↓ to move, Enter to open, Tab to switch category, Esc to close',
  },
} as const satisfies Messages;
