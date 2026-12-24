import type { Messages } from './types';

/**
 * The app shell: navigation, top bar, settings hub page, site-wide empty
 * states and fallback screens.
 * Keys are flat slugs prefixed `shell-`; reasoning in i18n/index.ts.
 */
export const shell = {
  // Language switch

  // Main navigation (the desktop top bar and mobile bottom tabs share the
  // same entries)
  'shell-dashboard': { zh: '工作台', en: 'Dashboard' },
  'shell-options': { zh: '期权', en: 'Options' },
  'shell-nav-perps': { zh: '合约', en: 'Perps' },
  'shell-assets': { zh: '资产', en: 'Assets' },
  'shell-account': { zh: '我的', en: 'Account' },

  // Auto-hide top bar, desktop and iPad (components/clothesline-nav.tsx)
  'shell-hide-top-bar': {
    zh: '收起导航栏（鼠标移到顶部中间唤出）',
    en: 'Hide top bar (hover the top center to bring it back)',
  },
  'shell-pin-top-bar': { zh: '固定导航栏', en: 'Pin top bar' },
  'shell-show-navigation': { zh: '显示导航', en: 'Show navigation' },
  'shell-top-bar-hidden-hover-here': {
    zh: '导航已收起 · 鼠标移到这里唤出',
    en: 'Top bar hidden · hover here to bring it back',
  },
  'shell-top-bar-hidden-tap-here': {
    zh: '导航已收起 · 点这里唤出',
    en: 'Top bar hidden · tap here to bring it back',
  },

  // PWA manifest (lib/pwa-manifest.ts): shortcuts and the app description in
  // the Dock / desktop icon context menu. "期权" (Options) and "合约" (Perps)
  // reuse the main nav entries above; the notifications item gets just two
  // characters in the menu
  'shell-shortcut-notifications': { zh: '通知', en: 'Notifications' },
  'shell-app-description': {
    zh: '加密期权与永续合约交易工具',
    en: 'Crypto options and perpetuals trading terminal',
  },

  // The floating "回到顶部" (Back to top) (the two options pages and the
  // perps page, see components/scroll-top-button)
  'shell-back-top': { zh: '回到顶部', en: 'Back to top' },

  // Common states
  'shell-loading': { zh: '加载中…', en: 'Loading…' },
  'shell-retry': { zh: '重试', en: 'Retry' },
  'shell-failed-load-account-information': {
    zh: '账户信息加载失败',
    en: 'Failed to load account information',
  },

  // Unified display of load failures (lib/load-errors.tsx): one in-place line
  // + a top summary banner when failures pile up
  'shell-unavailable-right-now': {
    zh: '暂时取不到',
    en: 'Unavailable right now',
  },
  'shell-count-sections-failed-load': {
    zh: '有 {count} 项数据没能加载',
    en: '{count} sections failed to load',
  },
  'shell-retry-all': { zh: '全部重试', en: 'Retry all' },
  // Appended only once the top summary banner is up (≥2 real section
  // failures), to identify the cause; the browser's offline signal alone
  // doesn't count, reasoning in the header of lib/load-errors.tsx
  'shell-device-appears-offline': {
    zh: '看起来是这台设备的网络断了。',
    en: 'This device appears to be offline.',
  },
  // The iOS / Android apps' offline banner (#2340): shown from the device's
  // own connection state, and gone by itself once it's back
  'shell-offline-reconnect-automatically': {
    zh: '网络已断开，恢复后会自动重新连接',
    en: 'You’re offline. We’ll reconnect automatically once you’re back online.',
  },

  // The iOS app lock (#2341): the settings row, the lock screen, and the
  // reason the system shows under Touch ID
  'shell-app-lock-face': { zh: 'Face ID 解锁', en: 'Face ID unlock' },
  'shell-app-lock-touch': { zh: '触控 ID 解锁', en: 'Touch ID unlock' },
  'shell-app-lock-fingerprint': { zh: '指纹解锁', en: 'Fingerprint unlock' },
  'shell-app-lock-passcode': { zh: '密码解锁', en: 'Passcode unlock' },
  'shell-app-lock-desc': {
    zh: '打开 App 或离开超过 {minutes} 分钟后，需验证才能查看',
    en: 'Verify it’s you when the app opens, or after {minutes} min away',
  },
  'shell-app-lock-unavailable': {
    zh: '请先在系统设置中设置设备密码',
    en: 'Set a device passcode in Settings first',
  },
  'shell-app-lock-reason': {
    zh: '验证身份以解锁 Hoko Terminal',
    en: 'Verify it’s you to unlock Hoko Terminal',
  },
  'shell-app-lock-locked': {
    zh: 'Hoko Terminal 已锁定',
    en: 'Hoko Terminal is locked',
  },
  'shell-app-lock-unlock': { zh: '解锁', en: 'Unlock' },
  'shell-app-lock-failed': {
    zh: '验证未通过，请重试',
    en: 'Couldn’t verify it’s you. Try again.',
  },
  'shell-app-lock-enable-failed': {
    zh: '验证未通过，未开启',
    en: 'Couldn’t verify it’s you, so the lock stays off',
  },

  // Top bar
  'shell-switch-light-mode': {
    zh: '切换为浅色模式',
    en: 'Switch to light mode',
  },
  'shell-switch-dark-mode': { zh: '切换为深色模式', en: 'Switch to dark mode' },
  'shell-learning-center': { zh: '学习中心', en: 'Learning center' },
  'shell-notifications': { zh: '通知中心', en: 'Notifications' },
  'shell-notifications-count-unread': {
    zh: '通知中心，{count} 条未读',
    en: 'Notifications, {count} unread',
  },
  'shell-account-menu': { zh: '账户', en: 'Account' },
  'shell-not-signed': { zh: '未登录', en: 'Not signed in' },
  'shell-signed': { zh: '已登录', en: 'Signed in' },
  'shell-local-development-sign-disabled': {
    zh: '本地开发（未启用登录）',
    en: 'Local development (sign-in disabled)',
  },
  'shell-account-settings': { zh: '账户与设置', en: 'Account & settings' },
  'shell-manage-tp-sl-strategies': {
    zh: '止盈止损策略管理',
    en: 'Manage TP/SL strategies',
  },
  'shell-terms-service-disclaimer': {
    zh: '服务条款与免责声明',
    en: 'Terms of Service & Disclaimer',
  },
  'shell-privacy-policy': { zh: '隐私政策', en: 'Privacy Policy' },
  'shell-log-out': { zh: '退出登录', en: 'Log out' },

  // Connection status pill
  'shell-connect-exchange': { zh: '立即绑定交易所', en: 'Connect an exchange' },
  'shell-connected-exchanges-count': {
    zh: '{count} 家交易所已连接',
    en: 'Connected exchanges: {count}',
  },
  'shell-connected-count-short': {
    zh: '已连接 {count}',
    en: 'Connected: {count}',
  },
  'shell-failing-count-short': {
    zh: '{failedCount} 家连接失败',
    en: '{failedCount} failing',
  },
  'shell-count-connected-ip-allowlist-incomplete': {
    zh: '{count} 家已连接 · IP 白名单待补',
    en: '{count} connected · IP allowlist incomplete',
  },
  'shell-1-exchange-connected-connection-failing': {
    zh: '1 家已绑定 · 连接失败',
    en: '1 exchange connected · connection failing',
  },
  'shell-count-connected-failedcount-failing': {
    zh: '{count} 家已绑定 · {failedCount} 家连接失败',
    en: '{count} connected · {failedCount} failing',
  },
  'shell-demo': { zh: '模拟盘', en: 'Demo' },
  'shell-exchange-ip-allowlist-missing-ips': {
    zh: '{exchange} 的 IP 白名单缺少 {ips}',
    en: "{exchange}'s IP allowlist is missing {ips}",
  },
  'shell-take-profit-stop-loss-trigger-orders': {
    zh: '止盈止损与触发单由另一台服务器发出，会在真正触发时被交易所拒绝。请到交易所把上述 IP 补进该 Key 的白名单（设置 → 交易所 API 管理）。',
    en: "Take-profit/stop-loss and trigger orders are sent from a different server, so the exchange will reject them at the moment they fire. Add the IP addresses above to this key's allowlist on the exchange (Settings → Exchange API).",
  },

  // Unbound empty state
  'shell-connect-exchange-start-trading': {
    zh: '绑定交易所，开始交易',
    en: 'Connect an exchange to start trading',
  },
  'shell-connect-own-exchange-account-funds-stay': {
    zh: '连接你自己的交易所账户，资金始终在交易所，Hoko 只负责让交易更简单。',
    en: 'Connect your own exchange account. Your funds stay on the exchange — Hoko only makes trading simpler.',
  },
  'shell-connect-exchange-api': {
    zh: '绑定交易所 API',
    en: 'Connect exchange API',
  },
  'shell-connect-another-exchange-api': {
    zh: '+ 绑定新交易所 API',
    en: '+ Connect another exchange API',
  },
  'shell-manage-exchange-apis': {
    zh: '管理交易所 API',
    en: 'Manage exchange APIs',
  },
  'shell-spot-perps-options-us-stocks': {
    zh: '支持现货 / 合约 / 期权 / 美股',
    en: 'Spot / Perps / Options / US Stocks',
  },
  'shell-spot-options': { zh: '支持现货 / 期权', en: 'Spot / Options' },

  // Settings hub page
  'shell-settings': { zh: '设置', en: 'Settings' },
  'shell-breadcrumb': { zh: '页面路径', en: 'Breadcrumb' },
  'shell-no-exchange-api-connected-yet': {
    zh: '尚未绑定交易所 API',
    en: 'No exchange API connected yet',
  },
  'shell-exchange-api': { zh: '交易所 API 管理', en: 'Exchange API' },
  'shell-connect-disconnect-permission-checks': {
    zh: '绑定/解绑、权限检测',
    en: 'Connect, disconnect, permission checks',
  },
  'shell-tp-sl-strategies': { zh: '止盈止损策略', en: 'TP/SL strategies' },
  'shell-create-edit-set-default': {
    zh: '创建、编辑、设为默认',
    en: 'Create, edit, set as default',
  },
  'shell-notification-settings': {
    zh: '通知设置',
    en: 'Notification settings',
  },
  'shell-push-permission-telegram-categories-quiet-hours': {
    zh: '推送授权、Telegram、分类与免打扰',
    en: 'Push permission, Telegram, categories, quiet hours',
  },
  'shell-legal': { zh: '法律条款', en: 'Legal' },
  'shell-platform-terms-policies': {
    zh: '平台条款与政策文书',
    en: 'Platform terms and policies',
  },
  'shell-terms-service': { zh: '服务条款', en: 'Terms of Service' },
  'shell-risk-disclaimer': { zh: '风险免责声明', en: 'Risk Disclaimer' },

  // Render fallback
  'shell-something-went-wrong-page': {
    zh: '页面出了点问题',
    en: 'Something went wrong on this page',
  },
  'shell-we-have-received-details-error-reloading': {
    zh: '我们已经收到这次错误的详情。刷新一下多半就好了；如果反复出现，请联系我们。',
    en: 'We have received the details of this error. Reloading usually fixes it; if it keeps happening, please contact us.',
  },
  'shell-reload': { zh: '重新加载', en: 'Reload' },
  'shell-taking-full-document': {
    zh: '正在前往条款正文…',
    en: 'Taking you to the full document…',
  },

  // PWA update prompt
  'shell-new-version-available': {
    zh: '有新版本可用',
    en: 'A new version is available',
  },
  'shell-updating-reloads-page-finish-any-order': {
    zh: '更新会重新载入页面，请先完成手上的下单操作',
    en: 'Updating reloads the page — finish any order you are placing first',
  },
  'shell-update-now': { zh: '立即更新', en: 'Update now' },
  'shell-remind-me-again-30-minutes': {
    zh: '30 分钟后再提示一次',
    en: 'Remind me again in 30 minutes',
  },
  'shell-later': { zh: '稍后', en: 'Later' },
  // Native app version check (components/client-version-gate.tsx, #2332)
  'shell-app-update-required': {
    zh: '请更新到最新版本',
    en: 'Please update to the latest version',
  },
  'shell-app-update-required-detail': {
    zh: '当前版本 {current} 已停止支持，需更新到 {min} 或以上才能继续使用。',
    en: 'Version {current} is no longer supported. Update to {min} or later to continue.',
  },
  'shell-app-update-go': { zh: '前往更新', en: 'Get the update' },
  'shell-app-update-available': {
    zh: '有新版本 {latest}',
    en: 'Version {latest} is available',
  },
  'shell-app-update-available-detail': {
    zh: '当前 {current}，更新后体验更稳定',
    en: 'You have {current}. Updating keeps things running smoothly',
  },
  // Add-to-home-screen hint (InstallHint in pwa-prompts.tsx)
  'shell-add-hoko-terminal-home-screen': {
    zh: '把 Hoko Terminal 添加到主屏幕',
    en: 'Add Hoko Terminal to your home screen',
  },
  'shell-opens-full-screen-receives-fill-liquidation': {
    zh: '全屏打开，并能收到成交与爆仓预警推送',
    en: 'Opens full screen and receives fill and liquidation alerts',
  },
  'shell-opens-full-screen-like-app-one': {
    zh: '像 App 一样全屏打开，一点即达',
    en: 'Opens full screen like an app, one tap away',
  },
  'shell-app-browser-open-page-system-browser': {
    zh: '当前是应用内浏览器，需先在系统浏览器中打开',
    en: 'This is an in-app browser — open the page in your system browser first',
  },
  'shell-dont-remind-me-14-days': {
    zh: '14 天内不再提示',
    en: 'Don’t remind me for 14 days',
  },
  'shell-install': { zh: '安装', en: 'Install' },
  'shell-show-me-how': { zh: '查看图文步骤', en: 'Show me how' },
  // Illustrated guide sheet (install-guide.tsx)
  'shell-open-browser-first': {
    zh: '先在浏览器中打开',
    en: 'Open in your browser first',
  },
  'shell-app-browsers-cant-add-pages-home': {
    zh: '应用内浏览器没有添加到主屏的入口，换到系统浏览器后再按提示添加',
    en: 'In-app browsers can’t add pages to the home screen — switch to your system browser, then follow the prompt there',
  },
  'shell-open-from-home-screen-icon-full': {
    zh: '添加后从主屏图标打开，全屏无地址栏，还能接收推送通知',
    en: 'Open it from the home-screen icon for a full-screen app without the address bar, with push notifications',
  },
  'shell-tap-safaris-share-button-bottom-ios': {
    zh: '点 Safari 底部的「分享」按钮（iOS 26 在地址栏右侧「···」里，iPad 在右上角）',
    en: 'Tap Safari’s Share button at the bottom (on iOS 26 it’s under “···” next to the address bar; top-right on iPad)',
  },
  'shell-scroll-down-share-menu-choose-add': {
    zh: '在分享菜单里往下滑，选择「添加到主屏幕」',
    en: 'Scroll down the share menu and choose “Add to Home Screen”',
  },
  'shell-tap-add-top-right-corner': {
    zh: '点右上角的「添加」',
    en: 'Tap “Add” in the top-right corner',
  },
  'shell-go-home-screen-open-hoko-terminal': {
    zh: '回到主屏，从 Hoko Terminal 图标打开',
    en: 'Go to your home screen and open Hoko Terminal',
  },
  'shell-tap-browser-menu-top-right-corner': {
    zh: '点浏览器右上角的菜单「⋮」',
    en: 'Tap the browser menu “⋮” in the top-right corner',
  },
  'shell-tap-install-dialog': {
    zh: '在弹窗里点「安装」',
    en: 'Tap “Install” in the dialog',
  },
  // Browser UI text mocked in the illustrations: the exact words of each
  // OS's English UI, so users can find them
  'shell-copy': { zh: '拷贝', en: 'Copy' },
  'shell-add-reading-list': { zh: '添加到阅读列表', en: 'Add to Reading List' },
  'shell-add-home-screen': { zh: '添加到主屏幕', en: 'Add to Home Screen' },
  'shell-add': { zh: '添加', en: 'Add' },
  'shell-new-tab': { zh: '新建标签页', en: 'New tab' },
  'shell-history': { zh: '历史记录', en: 'History' },
  'shell-bookmarks': { zh: '书签', en: 'Bookmarks' },
  'shell-install-app': { zh: '安装应用', en: 'Install app' },
  'shell-share': { zh: '分享', en: 'Share' },
  'shell-copy-link': { zh: '复制链接', en: 'Copy Link' },
  'shell-open-browser': { zh: '在浏览器中打开', en: 'Open in Browser' },
  'shell-choose-add-home-screen-install-app': {
    zh: '选择「添加到主屏幕」或「安装应用」',
    en: 'Choose “Add to Home screen” or “Install app”',
  },
  'shell-tap-top-right-corner': {
    zh: '点右上角的「···」',
    en: 'Tap “···” in the top-right corner',
  },
  'shell-choose-open-browser-safari-iphone': {
    zh: '选择「在浏览器中打开」（iPhone 选 Safari）',
    en: 'Choose “Open in Browser” (Safari on iPhone)',
  },
  // —— Chart candle colors (settings) ——
  'shell-chart-candle-colors': { zh: 'K 线涨跌颜色', en: 'Candle colors' },
  'shell-chart-candle-colors-desc': {
    zh: '全站生效：K 线与图上的委托线、仓位线，买卖按钮、盈亏、盘口与涨跌幅，随账号同步，并与图表设置里的 K 线颜色互相同步。报错与撤单等提示仍为红色',
    en: 'Applies site-wide: charts and their order / position lines, buy / sell buttons, PnL, the order book and price changes; synced to your account and with the colors in each chart’s own settings. Errors and cancel actions stay red',
  },
  'shell-chart-green-up': { zh: '绿涨红跌', en: 'Green up' },
  'shell-chart-red-up': { zh: '红涨绿跌', en: 'Red up' },
  'shell-chart-custom': { zh: '自定义', en: 'Custom' },
  'shell-chart-up-color': { zh: '上涨', en: 'Up' },
  'shell-chart-down-color': { zh: '下跌', en: 'Down' },
  // —— Language settings (settings) ——
  'shell-language': { zh: '语言', en: 'Language' },
  'shell-used-interface-push-notifications': {
    zh: '界面与推送通知都使用这里的语言',
    en: 'Used for the interface and for push notifications',
  },
  'shell-failed-load-account-settings': {
    zh: '加载账号设置失败',
    en: 'Failed to load account settings',
  },
  'shell-failed-save-language-setting': {
    zh: '保存语言设置失败',
    en: 'Failed to save the language setting',
  },
  'shell-failed-load-watchlist': {
    zh: '加载自选失败',
    en: 'Failed to load the watchlist',
  },
  'shell-failed-save-watchlist': {
    zh: '保存自选失败',
    en: 'Failed to save the watchlist',
  },
  'shell-watchlist-full-remove-few-before-adding': {
    zh: '自选已满，先取消几个再加',
    en: 'Watchlist is full — remove a few before adding more',
  },
  'shell-watchlist-groups-full': {
    zh: '分组已达上限（{v0} 个）',
    en: 'You already have the maximum of {v0} groups',
  },
  'shell-watchlist-group-gone': {
    zh: '这个分组刚在别处删除了，已刷新',
    en: 'That group was just deleted on another device — refreshed',
  },
  'shell-watchlist-group-name-taken': {
    zh: '已有同名分组',
    en: 'A group with that name already exists',
  },
  'shell-watchlist-group-name-invalid': {
    zh: '这个名称不能用',
    en: "That name can't be used",
  },
  'shell-watchlist-changed-elsewhere-drag-again': {
    zh: '自选刚在别处改过，请再拖一次',
    en: 'Your watchlist just changed on another device — please drag again',
  },
  // Desktop status bar: market data feed (components/status-bar.tsx,
  // lib/market-connection.ts). "行情推送" matches the quick-trade overlay's
  // stale hint (perp-quick-stale-hint), so both name the same thing.
  'shell-feed-market-data': { zh: '行情推送', en: 'Market data' },
  'shell-feed-connection': { zh: '推送连接', en: 'Connection' },
  'shell-feed-connected': { zh: '已连接', en: 'Connected' },
  'shell-feed-connecting': { zh: '连接中', en: 'Connecting' },
  'shell-feed-reconnecting': { zh: '重连中', en: 'Reconnecting' },
  'shell-feed-disconnected-for': {
    zh: '已断开 {dur}',
    en: 'Disconnected {dur}',
  },
  // The per-account connection cap (#2497): one connection per open window
  'shell-feed-windows': { zh: '实时窗口', en: 'Live windows' },
  'shell-feed-windows-hint': {
    zh: '你的账号现在有几个窗口在用实时推送，所有浏览器和设备合计。达到上限后，新开的窗口改为定时刷新。',
    en: 'How many windows are getting live data on your account, across all browsers and devices. Past the limit, new windows refresh on a timer instead.',
  },
  'shell-feed-over-cap': {
    zh: '实时窗口已满，定时刷新中',
    en: 'Live window limit reached · refreshing on a timer',
  },
  'shell-feed-over-cap-hint-n': {
    zh: '已有 {n} 个窗口在用实时推送（所有浏览器和设备合计），这个窗口改为每隔几秒刷新。关掉不用的窗口，这里会在半分钟内自动恢复。',
    en: '{n} windows already get live data (all browsers and devices together), so this one refreshes every few seconds. Close one you don’t need and this window reconnects within half a minute.',
  },
  'shell-feed-over-cap-hint': {
    zh: '使用实时推送的窗口太多了（所有浏览器和设备合计），这个窗口改为每隔几秒刷新。关掉不用的窗口，这里会在半分钟内自动恢复。',
    en: 'Too many windows get live data (all browsers and devices together), so this one refreshes every few seconds. Close one you don’t need and this window reconnects within half a minute.',
  },
  'shell-feed-last-update-ago': {
    zh: '最后一笔行情 {dur}前',
    en: 'Last update {dur} ago',
  },
  'shell-feed-no-updates-yet': { zh: '尚无行情推送', en: 'No updates yet' },
  'shell-feed-duration-sec': { zh: '{n} 秒', en: '{n}s' },
  'shell-feed-duration-min': { zh: '{n} 分钟', en: '{n}m' },
  'shell-feed-duration-hour': { zh: '{n} 小时', en: '{n}h' },
  'shell-feed-ago': { zh: '{dur}前', en: '{dur} ago' },
  'shell-feed-page-feeds': { zh: '本页订阅', en: 'Feeds on this page' },
  'shell-feed-page-has-no-live-feeds': {
    zh: '当前页面没有订阅实时行情',
    en: 'This page has no live feeds',
  },
  'shell-feed-fallback-polling-hint': {
    zh: '推送断开或停滞时，价格自动改走接口轮询，可能慢几秒',
    en: 'When the feed drops or stalls, prices fall back to polling and may lag by a few seconds',
  },
  // Desktop status bar: watchlist strip (components/status-bar-watchlist.tsx)
  'shell-watchlist-strip-empty': {
    zh: '在合约下拉里点星，常看的合约会出现在这里',
    en: 'Star contracts in the contract picker to pin them here',
  },
  'shell-watchlist-strip-more': {
    zh: '另外 {n} 个自选',
    en: '{n} more in watchlist',
  },
  'shell-watchlist-strip-hint': {
    zh: '拖动可排序，右键可取消自选或移到最前',
    en: 'Drag to reorder · right-click to remove or move to front',
  },
  'shell-watchlist-move-to-front': { zh: '移到最前', en: 'Move to front' },
  'shell-watchlist-remove': { zh: '取消自选', en: 'Remove from watchlist' },
  // Desktop status bar: clock and build version (components/status-bar-clock.tsx,
  // status-bar-version.tsx, #1853)
  'shell-clock-exchange-time': { zh: '交易所时间', en: 'Exchange time' },
  'shell-clock-local-time': { zh: '本机时间', en: 'Your time' },
  'shell-clock-daily-open': {
    zh: '日线在 {tz} 零点开盘',
    en: 'Daily candles open at 00:00 {tz}',
  },
  // Display time zone menu (components/time-zone-list.tsx, the status bar
  // clock and the settings row, #1873)
  'shell-time-zone': { zh: '显示时区', en: 'Time zone' },
  'shell-time-zone-desc': {
    zh: '表格、通知与底栏时钟的时间按此时区显示',
    en: 'Times in tables, notifications and the status bar clock',
  },
  'shell-time-zone-browser': { zh: '跟随浏览器', en: 'Browser' },
  'shell-time-zone-exchange': { zh: '交易所', en: 'Exchange' },
  'shell-time-zone-search': { zh: '搜索时区', en: 'Search time zones' },
  'shell-time-zone-empty': { zh: '没有匹配的时区', en: 'No matching zone' },
  'shell-time-zone-change': {
    zh: '点击切换时区',
    en: 'Click to change time zone',
  },
  'shell-version-build': { zh: '版本 {commit}', en: 'Build {commit}' },
  'shell-version-built-at': { zh: '构建于 {at}', en: 'Built {at}' },
  'shell-version-dev-build': {
    zh: '本地开发构建，没有版本号',
    en: 'Local dev build, no commit',
  },
  'shell-version-update-click': {
    zh: '有新版本，点击刷新',
    en: 'New version, click to reload',
  },

  // Desktop status bar: is the Hoko TP/SL monitor (engine) running
  // (#1856, lib/monitor-status.ts). "Hoko-monitored" vs "on the exchange"
  // follows the carrier wording used across the order / position tables
  'shell-monitor-name': { zh: '止盈止损监控', en: 'TP/SL monitor' },
  'shell-monitor-ok': { zh: '正常', en: 'OK' },
  'shell-monitor-down': { zh: '异常', en: 'Down' },
  'shell-monitor-unknown': { zh: '未知', en: 'Unknown' },
  'shell-monitor-ok-tooltip': {
    zh: '平台监控的止盈止损（分批、移动等）运行正常',
    en: 'Hoko-monitored TP/SL (staged, trailing, etc.) is running normally',
  },
  'shell-monitor-down-tooltip': {
    zh: '平台监控的止盈止损暂时不会触发；挂在交易所的止盈止损不受影响',
    en: 'Hoko-monitored TP/SL will not trigger for now; TP/SL placed on the exchange is not affected',
  },
  'shell-monitor-unknown-tooltip': {
    zh: '暂时读不到平台监控的状态，不代表监控已停止',
    en: 'The Hoko monitor status cannot be read right now; this does not mean monitoring has stopped',
  },
  // Desktop status bar: small links at the right end (#1857)
  'shell-service-status': { zh: '服务状态', en: 'Status' },
  'shell-terms': { zh: '条款', en: 'Terms' },
  'shell-privacy': { zh: '隐私', en: 'Privacy' },
  'shell-risk-disclosure': { zh: '风险提示', en: 'Risk disclosure' },
  'shell-contact-us': { zh: '联系我们', en: 'Contact us' },
  'shell-legal-support': { zh: '条款与支持', en: 'Legal & support' },
  // Desktop status bar: product logo before the connection status (#2351).
  // The tooltip is the same English line in both languages (2026-12-16
  // decision): it reads as a credit, like a "Powered by" footer, not as UI
  'shell-powered-by-hoko-terminal': {
    zh: 'Powered by Hoko Terminal',
    en: 'Powered by Hoko Terminal',
  },
  'shell-open-hoko-website': {
    zh: '打开 Hoko 官网（新窗口）',
    en: 'Open the Hoko website (new window)',
  },
} as const satisfies Messages;
