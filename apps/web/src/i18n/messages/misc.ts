import type { Messages } from './types';

/**
 * Dashboard, notification center and alert settings, learning center, copy
 * trading. Keys are flat slugs prefixed `misc-`; reasoning in i18n/index.ts.
 */
export const misc = {
  // —— Dashboard section names for load failures and in-place placeholders
  // (see lib/load-errors.tsx) ——
  'misc-total-equity': { zh: '总资产', en: 'Total equity' },
  'misc-total-equity-unavailable-right-now': {
    zh: '总资产暂时取不到',
    en: 'Total equity is unavailable right now',
  },
  'misc-opportunity-scan-unavailable-right-now': {
    zh: '机会扫描暂不可用',
    en: 'Opportunity scan is unavailable right now',
  },

  // —— Copy button feedback ——
  'misc-copied': { zh: '已复制', en: 'Copied' },

  // —— Dashboard ——
  'misc-account-balances-not-available-yet': {
    zh: '账户资产暂未取到',
    en: 'Account balances not available yet',
  },
  'misc-options-buy-call': { zh: '期权 · 买 Call', en: 'Options · buy a call' },
  'misc-options-buy-put': { zh: '期权 · 买 Put', en: 'Options · buy a put' },
  'misc-perps-long-short': { zh: '合约 多/空', en: 'Perps · long / short' },
  // Dashboard risk figures and the orders & alerts card (layout rework)
  'misc-without-stop-loss': { zh: '无止损仓位', en: 'Without stop-loss' },
  'misc-no-sl': { zh: '无止损', en: 'No SL' },
  'misc-nearest-liquidation': { zh: '最近强平距离', en: 'Nearest liquidation' },
  'misc-to-liquidation': { zh: '距强平', en: 'To liq.' },
  'misc-perps-v0-options-v1': {
    zh: '永续 {v0} · 期权 {v1}',
    en: 'Perps {v0} · Options {v1}',
  },
  'misc-every-perp-has-stop-loss': {
    zh: '永续仓位都已设止损',
    en: 'Every perp has a stop-loss',
  },
  'misc-no-perp-positions': { zh: '暂无永续仓位', en: 'No perp positions' },
  'misc-v0-not-read': { zh: '另有 {v0} 个未读到', en: '{v0} more not read' },
  'misc-no-liquidation-price': {
    zh: '没有带强平价的仓位',
    en: 'No position with a liquidation price',
  },
  'misc-orders-alerts': { zh: '挂单与提醒', en: 'Orders & alerts' },
  'misc-open-orders': { zh: '挂单', en: 'Open orders' },
  'misc-conditional-orders': { zh: '条件单', en: 'Conditional orders' },
  'misc-price-alerts': { zh: '价格提醒', en: 'Price alerts' },
  'misc-latest-open-orders': { zh: '最近挂单', en: 'Latest open orders' },
  'misc-no-open-orders': { zh: '暂无挂单', en: 'No open orders' },
  'misc-exchange-accounts': { zh: '交易所账户', en: 'Exchange accounts' },
  'misc-sign-up-connect-live-api-key': {
    zh: '注册并绑定实盘 API',
    en: 'Sign up and connect a live API key',
  },
  'misc-set-up-tp-sl-strategy': {
    zh: '设置止盈止损策略',
    en: 'Set up a TP/SL strategy',
  },
  'misc-make-first-live-trade': {
    zh: '完成首笔实盘交易',
    en: 'Make your first live trade',
  },
  'misc-loading-positions': { zh: '持仓加载中…', en: 'Loading positions…' },
  'misc-open-trade': { zh: '去开一笔 →', en: 'Open a trade →' },
  'misc-instrument': { zh: '交易品种', en: 'Instrument' },
  'misc-unrealized-pnl': { zh: '浮动收益', en: 'Unrealized P&L' },
  'misc-markets-glance': { zh: '行情速览', en: 'Markets at a glance' },
  'misc-24h-change': { zh: '24h 涨跌', en: '24h change' },
  'misc-todays-trade-ideas': { zh: '今日机会推荐', en: "Today's trade ideas" },
  'misc-scanning': { zh: '机会扫描中…', en: 'Scanning…' },
  // Today's opportunities: funding rate turned negative (#220)
  'misc-v0-funding-rate-turned-negative': {
    zh: '{v0} 资金费率转负',
    en: '{v0} funding rate turned negative',
  },
  'misc-long-positions-receive-funding-mind-leverage': {
    zh: '做多持仓可收取资金费，注意杠杆风险',
    en: 'Long positions receive funding. Mind the leverage risk',
  },
  'misc-basis-okx-v0-predicted-next-v1': {
    zh: '依据：OKX {v0} 下一期预测 {v1}（上一期 {v2}），{v3}',
    en: 'Basis: OKX {v0} predicted next {v1} (last {v2}), {v3}',
  },
  'misc-settles-about-v0-h-v1-m': {
    zh: '约 {v0} 小时 {v1} 分后结算',
    en: 'settles in about {v0}h {v1}m',
  },
  'misc-settles-about-v0-m': {
    zh: '约 {v0} 分后结算',
    en: 'settles in about {v0}m',
  },
  'misc-nothing-matches-today-check-back-later': {
    zh: '今日暂无符合条件的机会，稍后再来看看',
    en: 'Nothing matches today — check back later',
  },
  'misc-expires-today': { zh: '今日到期', en: 'Expires today' },
  'misc-up': { zh: '涨', en: 'Up' },
  'misc-down': { zh: '跌', en: 'Down' },
  'misc-implying-v0-move': {
    zh: '，隐含预期波动 {v0}%',
    en: ', implying a {v0}% move',
  },

  // —— Learning center ——
  'misc-course-compounding-small-account': {
    zh: '系列课程 · 小资金复利',
    en: 'Course · compounding a small account',
  },
  'misc-starting-500-why-risk-only-1': {
    zh: '用 $500 起步：为什么每笔只冒 1% 的险',
    en: 'Starting with $500: why you risk only 1% per trade',
  },
  'misc-6-lessons-2-completed-finish-unlock': {
    zh: '6 节 · 已完成 2 节 · 学完解锁「复利计划」仓位模板',
    en: '6 lessons · 2 completed · finish to unlock the “compounding plan” position template',
  },
  'misc-continue': { zh: '继续学习', en: 'Continue' },
  'misc-01-what-option-think-insurance': {
    zh: '01 · 期权是什么：买保险的思维',
    en: '01 · What an option is: think of it as insurance',
  },
  'misc-5-min-calls-puts-premium-expiry': {
    zh: '5 分钟 · 图解 Call/Put、权利金、到期',
    en: '5 min · calls and puts, premium and expiry, illustrated',
  },
  'misc-02-maximum-loss-break-even': {
    zh: '02 · 最大亏损与盈亏平衡',
    en: '02 · Maximum loss and break-even',
  },
  'misc-6-min-reading-three-numbers-order': {
    zh: '6 分钟 · 看懂下单卡上的三个数字',
    en: '6 min · reading the three numbers on the order card',
  },
  'misc-03-risking-1-per-trade-sizing': {
    zh: '03 · 每笔 1% 风险：仓位怎么算',
    en: '03 · Risking 1% per trade: sizing the position',
  },
  'misc-8-min-built-calculator-generates-position': {
    zh: '8 分钟 · 附内置计算器，直接生成仓位模板',
    en: '8 min · with a built-in calculator that generates a position template',
  },
  'misc-04-take-profit-stop-loss-let': {
    zh: '04 · 止盈止损：让纪律替你执行',
    en: '04 · Take-profit and stop-loss: let discipline do the work',
  },
  'misc-7-min-hands-template-feature': {
    zh: '7 分钟 · 配合模板功能实操',
    en: '7 min · hands-on with the template feature',
  },
  'misc-05-leverage-liquidation-price-perp-pitfalls': {
    zh: '05 · 杠杆与爆仓价：合约避坑',
    en: '05 · Leverage and liquidation price: perp pitfalls',
  },
  'misc-9-min-funding-rates-liquidation-engine': {
    zh: '9 分钟 · 资金费率、强平机制',
    en: '9 min · funding rates and the liquidation engine',
  },
  'misc-06-compounding-curve-after-100-trades': {
    zh: '06 · 复利曲线：坚持 100 笔之后',
    en: '06 · The compounding curve: after 100 trades',
  },
  'misc-6-min-expected-value-drawdown-control': {
    zh: '6 分钟 · 期望值与回撤控制',
    en: '6 min · expected value and drawdown control',
  },
  'misc-completed': { zh: '已完成 ✓', en: 'Completed ✓' },
  'misc-progress': { zh: '进行中 →', en: 'In progress →' },
  'misc-not-started': { zh: '未开始', en: 'Not started' },
  'misc-contextual-prompts-picking-aggressive-tier-quick': {
    zh: '场景化入口：简版下单选「激进」档时 → 弹出第 03 课卡片 · 合约杠杆 >20x 时 → 弹出第 05 课卡片（可关闭，不阻断操作）',
    en: 'Contextual prompts: picking the “aggressive” tier in the quick order card surfaces lesson 03; leverage above 20x surfaces lesson 05. Both are dismissible and never block you.',
  },
  'misc-try-option-trade': { zh: '去试一笔期权', en: 'Try an option trade' },
  'misc-after-lessons-01-03-practice-1': {
    zh: '学完第 01–03 课，用简版下单卡实践「1% 风险」',
    en: 'After lessons 01–03, practice the 1% rule with the quick order card',
  },
  'misc-review-perp-leverage': {
    zh: '查看合约杠杆',
    en: 'Review perp leverage',
  },
  'misc-goes-lesson-05-understand-liquidation-price': {
    zh: '第 05 课配套：先看懂爆仓价，再动杠杆',
    en: 'Goes with lesson 05: understand the liquidation price before touching leverage',
  },
  'misc-follow-steady-strategy': {
    zh: '跟一个稳健策略',
    en: 'Follow a steady strategy',
  },
  'misc-not-confident-yet-start-compounding-low': {
    zh: '还没把握？从低回撤策略开始积累复利',
    en: 'Not confident yet? Start compounding with a low-drawdown strategy',
  },

  // —— Copy trading ——
  'misc-copy-trade-nav': { zh: '跟单', en: 'Copy' },
  'misc-copy-trading-bilingual': { zh: '跟单 Copy', en: 'Copy trading' },
  'misc-perpetuals': { zh: '永续合约', en: 'Perpetuals' },
  'misc-low-risk': { zh: '低风险', en: 'Low risk' },
  'misc-paused': { zh: '已暂停', en: 'Paused' },
  'misc-my-copy-trades': { zh: '我的跟单', en: 'My copy trades' },
  'misc-no-traders-yet': { zh: '暂无交易员', en: 'No traders yet' },
  'misc-no-copy-trades-yet': { zh: '暂无跟单', en: 'No copy trades yet' },

  // —— Notification center list ——
  'misc-all': { zh: '全部', en: 'All' },
  'misc-system': { zh: '系统', en: 'System' },
  'misc-just-now': { zh: '刚刚', en: 'Just now' },
  'misc-v0-min-ago': { zh: '{v0} 分钟前', en: '{v0} min ago' },
  'misc-v0-h-ago': { zh: '{v0} 小时前', en: '{v0} h ago' },
  'misc-yesterday': { zh: '昨天', en: 'Yesterday' },
  'misc-v0-ago': { zh: '{v0} 天前', en: '{v0} d ago' },
  'misc-no-notifications': { zh: '暂无通知', en: 'No notifications' },

  // —— Alert settings ——
  'misc-browser-does-not-support-system-notifications': {
    zh: '当前浏览器不支持系统通知',
    en: 'This browser does not support system notifications',
  },
  'misc-notification-permission-not-granted': {
    zh: '通知权限未授予',
    en: 'Notification permission not granted',
  },
  'misc-category-switched-off': {
    zh: '该分类的开关已关闭',
    en: 'This category is switched off',
  },
  'misc-quiet-hours-active': {
    zh: '当前处于免打扰时段',
    en: 'Quiet hours are active',
  },
  'misc-failed-send-notification-please-try-again': {
    zh: '通知发送失败，请重试',
    en: 'Failed to send the notification, please try again',
  },
  'misc-browser-does-not-support-web-push': {
    zh: '当前浏览器不支持 Web Push',
    en: 'This browser does not support Web Push',
  },
  'misc-build-has-no-push-public-key': {
    zh: '本次构建未配置推送公钥（VITE_VAPID_PUBLIC_KEY）',
    en: 'This build has no push public key configured (VITE_VAPID_PUBLIC_KEY)',
  },
  'misc-subscription-failed-please-try-again': {
    zh: '订阅失败，请重试',
    en: 'Subscription failed, please try again',
  },
  'misc-timed-out-waiting-browser-show-notification': {
    zh: '等待浏览器弹出通知超时',
    en: 'Timed out waiting for the browser to show the notification',
  },
  'misc-service-worker-not-active-yet-reload': {
    zh: 'Service Worker 还没激活，刷新页面后重试',
    en: 'The service worker is not active yet — reload the page and try again',
  },
  'misc-timed-out-reaching-push-service-check': {
    zh: '连接推送服务超时，请检查网络后重试',
    en: 'Timed out reaching the push service — check your network and try again',
  },
  'misc-ios-only-lets-installed-apps-ask': {
    zh: 'iOS 只允许已安装的应用申请通知权限。点浏览器底部的「分享」→「添加到主屏幕」， 再从主屏图标打开本页开启通知。',
    en: 'iOS only lets installed apps ask for notification permission. Tap Share at the bottom of the browser → Add to Home Screen, then open this page from the home-screen icon to enable notifications.',
  },
  'misc-needs-service-worker-notification-apis-which': {
    zh: '需要 Service Worker 与 Notification API（部分 App 内嵌浏览器没有）。 用系统浏览器打开可恢复；站内通知列表不受影响。',
    en: 'This needs the Service Worker and Notification APIs, which some in-app browsers lack. Opening the page in the system browser restores it; the in-app notification list is unaffected.',
  },
  'misc-notification-permission-denied': {
    zh: '通知权限已被拒绝',
    en: 'Notification permission was denied',
  },
  'misc-browser-remembered-earlier-denial-so-clicking': {
    zh: '浏览器记住了上一次的拒绝，站内再点也不会弹窗。请在地址栏左侧的站点设置里 把「通知」改回「允许」，再回到本页。',
    en: 'The browser remembered the earlier denial, so clicking here will not prompt again. Set Notifications back to Allow in the site settings (left of the address bar), then come back to this page.',
  },
  'misc-notifications': { zh: '通知已开启', en: 'Notifications are on' },
  'misc-denied-notification-permission': {
    zh: '你拒绝了通知权限',
    en: 'You denied notification permission',
  },
  'misc-once-fill-reports-tp-sl-triggers': {
    zh: '开启后，成交回报、止盈止损触发与爆仓预警会以系统通知送达； 具体收哪几类由下面的开关决定。',
    en: 'Once on, fill reports, TP/SL triggers and liquidation warnings arrive as system notifications. The switches below decide which categories you actually get.',
  },
  'misc-add-home-screen': { zh: '安装到主屏', en: 'Add to home screen' },
  'misc-installed-home-screen': {
    zh: '已安装到主屏',
    en: 'Installed to the home screen',
  },
  'misc-background-push-off': {
    zh: '后台推送已关闭',
    en: 'Background push is off',
  },
  'misc-failed-turn-off-please-try-again': {
    zh: '关闭失败，请重试',
    en: 'Failed to turn it off, please try again',
  },
  'misc-background-push': { zh: '后台推送已开启', en: 'Background push is on' },
  'misc-device-subscribed-takes-effect-once-server': {
    zh: '本机订阅已就绪，等服务端推送台账接入后生效',
    en: 'This device is subscribed; it takes effect once the server-side push ledger is wired up',
  },
  'misc-subscription-created-but-could-not-reported': {
    zh: '订阅已创建，但上报服务端失败，请稍后重试',
    en: 'The subscription was created but could not be reported to the server — please try again shortly',
  },
  'misc-hoko-terminal-test-notification': {
    zh: 'Hoko Terminal · 测试通知',
    en: 'Hoko Terminal · test notification',
  },
  'misc-sent-from-device-confirm-notification-path': {
    zh: '这条通知由本机发出，用于确认通知链路正常',
    en: 'Sent from this device to confirm the notification path works',
  },
  'misc-test-notification-sent': {
    zh: '测试通知已发出',
    en: 'Test notification sent',
  },
  'misc-test-notification-did-not-appear-v0': {
    zh: '测试通知未能弹出：{v0}',
    en: 'The test notification did not appear: {v0}',
  },
  'misc-subscribed-background-push-notifications-arrive-even': {
    zh: '后台推送已订阅：应用关掉后仍能收到。',
    en: 'Subscribed to background push: notifications arrive even with the app closed.',
  },
  'misc-not-subscribed-background-push-now-notifications': {
    zh: '尚未订阅后台推送：目前只有页面开着时才收得到通知。',
    en: 'Not subscribed to background push: for now, notifications only arrive while the page is open.',
  },
  'misc-build-has-no-push-public-key-so': {
    zh: '本次构建未配置推送公钥，后台推送不可用；页面开着时的通知照常工作。',
    en: 'This build has no push public key, so background push is unavailable. Notifications still work while the page is open.',
  },
  'misc-browser-does-not-support-web-push-so': {
    zh: '当前浏览器不支持 Web Push，只有页面开着时才收得到通知。',
    en: 'This browser does not support Web Push, so notifications only arrive while the page is open.',
  },
  // #2338: on macOS / Windows closing the window hides it to the menu bar /
  // tray and notifications keep coming; only quitting stops them (on Linux
  // closing the window quits)
  'misc-desktop-app-notifications-while-window-open': {
    zh: '桌面 App：App 运行时（包括窗口最小化、关到菜单栏 / 托盘）通知会弹成系统通知；退出 App 后收不到，请绑定 Telegram 兜底。',
    en: 'Desktop app: while the app runs (window minimized or closed to the menu bar / tray included), notifications show as system notifications. Once the app quits, nothing arrives — bind Telegram as a fallback.',
  },
  // The desktop app's settings card (#2338, components/desktop-app-section.tsx)
  'misc-desktop-tray-price': {
    zh: '菜单栏 / 托盘行情',
    en: 'Menu bar / tray price',
  },
  'misc-desktop-tray-price-desc': {
    zh: '在菜单栏（macOS）或托盘显示一个自选合约的最新价，取当前交易所',
    en: 'Shows one watchlist contract’s last price in the menu bar (macOS) or tray, on the current exchange',
  },
  'misc-desktop-tray-price-auto': {
    zh: '自选第一个',
    en: 'First in watchlist',
  },
  'misc-desktop-off': { zh: '关闭', en: 'Off' },
  'misc-desktop-shortcut': {
    zh: '全局快捷键',
    en: 'Global shortcut',
  },
  'misc-desktop-shortcut-desc': {
    zh: '在任何应用里按下即显示 / 隐藏主窗口',
    en: 'Shows / hides the main window from any app',
  },
  'misc-desktop-shortcut-taken': {
    zh: '这个组合键被其他应用占用了，请换一个',
    en: 'Another app already uses this shortcut; pick a different one',
  },
  'misc-desktop-shortcut-failed': {
    zh: '快捷键没改成，请重试',
    en: "Couldn't change the shortcut, please try again",
  },
  'misc-turn-off-background-push': {
    zh: '关闭后台推送',
    en: 'Turn off background push',
  },
  'misc-turn-background-push': {
    zh: '开启后台推送',
    en: 'Turn on background push',
  },
  'misc-send-test-notification': {
    zh: '发送测试通知',
    en: 'Send a test notification',
  },
  'misc-telegram-linked': { zh: 'Telegram 绑定成功', en: 'Telegram linked' },
  'misc-failed-get-link': {
    zh: '获取绑定链接失败',
    en: 'Failed to get the link',
  },
  'misc-copied-paste-into-bot-chat-send': {
    zh: '已复制，去 Bot 对话里粘贴发送即可',
    en: 'Copied — paste it into the bot chat and send',
  },
  'misc-copy-failed-please-note-command-down': {
    zh: '复制失败，请手动记下这段命令',
    en: 'Copy failed — please note the command down manually',
  },
  'misc-server-has-no-telegram-bot-configured': {
    zh: '服务端尚未配置 Telegram Bot（TELEGRAM_BOT_TOKEN），该通道暂不可用。',
    en: 'The server has no Telegram bot configured (TELEGRAM_BOT_TOKEN), so this channel is unavailable for now.',
  },
  'misc-once-linked-fill-reports-tp-sl': {
    zh: '绑定后，成交回报、止盈止损触发、到期与爆仓预警会同时发到 Telegram。 收哪几类由下面的开关决定，与系统推送同一套规则。',
    en: 'Once linked, fill reports, TP/SL triggers, expiry and liquidation warnings also go to Telegram. The switches below decide which categories you get — the same rules as system push.',
  },
  'misc-unnamed-chat': { zh: '未命名会话', en: 'Unnamed chat' },
  'misc-group-chat': { zh: '群聊', en: 'Group chat' },
  'misc-last-delivery-failed-bot-may-blocked': {
    zh: '上次投递失败，可能已在 Telegram 里屏蔽了 Bot',
    en: 'The last delivery failed — the bot may be blocked in Telegram',
  },
  'misc-telegram-delivery-v0': {
    zh: 'Telegram 投递 {v0}',
    en: 'Telegram delivery {v0}',
  },
  'misc-unlink': { zh: '解除绑定', en: 'Unlink' },
  'misc-telegram-has-opened-if-did-not': {
    zh: '已为你打开 Telegram。若没有自动跳转，把下面这段发给 Bot：',
    en: 'Telegram has been opened for you. If it did not jump automatically, send this to the bot:',
  },
  'misc-send-bot-finish-linking': {
    zh: '把下面这段发给 Bot 完成绑定：',
    en: 'Send this to the bot to finish linking:',
  },
  'misc-copy-command': { zh: '复制绑定命令', en: 'Copy the command' },
  'misc-valid-10-minutes-single-use-collapses': {
    zh: '10 分钟内有效，且只能用一次。绑定成功后这里会自动收起。',
    en: 'Valid for 10 minutes and single-use. This collapses on its own once linked.',
  },
  'misc-link-another-chat': { zh: '再绑一个会话', en: 'Link another chat' },
  'misc-link-telegram': { zh: '绑定 Telegram', en: 'Link Telegram' },
  'misc-server-sent-test-notification-push-telegram': {
    zh: '测试通知已由服务端发出（Push + Telegram）',
    en: 'The server sent a test notification (push + Telegram)',
  },
  'misc-send-failed': { zh: '发送失败', en: 'Send failed' },
  'misc-send-server-side-test': {
    zh: '发送服务端测试',
    en: 'Send a server-side test',
  },
  'misc-refresh': { zh: '刷新状态', en: 'Refresh' },
  'misc-app': { zh: '站内', en: 'In-app' },
  'misc-recorded-notification-center-every-category-recorded': {
    zh: '记进通知中心列表。所有分类都会记，它是全量档案——开关只管「打不打扰你」，不影响这里能不能查到。',
    en: 'Recorded in the notification center. Every category is recorded — this is the complete archive. The switches only decide whether you get interrupted, never whether it is findable here.',
  },
  'misc-push': { zh: '推送', en: 'Push' },
  'misc-system-push-which-arrives-app-closed': {
    zh: '系统推送（应用关掉也能收到）与 Telegram。两者走同一套分类开关与免打扰规则。',
    en: 'System push (which arrives with the app closed) and Telegram. Both follow the same category switches and quiet hours.',
  },
  'misc-label-desc': { zh: '{label}：{desc}', en: '{label}: {desc}' },
  'misc-liquidation-broken-stop-alerts-excepted': {
    zh: '爆仓 / 止损失效除外',
    en: 'liquidation & broken-stop alerts excepted',
  },
  'misc-quiet-hours': { zh: '免打扰时段', en: 'Quiet hours' },
  // —— Whole sentences with embedded links / values ——
  'misc-v0-add-hoko-terminal-home-screen': {
    zh: '{v0}先把 Hoko Terminal 添加到主屏',
    en: '{v0}Add Hoko Terminal to your home screen first',
  },
  'misc-v0-turn-system-notifications': {
    zh: '{v0}开启系统通知',
    en: '{v0}Turn on system notifications',
  },
  'misc-v0-turn-notifications': {
    zh: '{v0}开启通知',
    en: '{v0}Turn on notifications',
  },
  'misc-v0-notifications-v1': {
    zh: '{v0}通知已开启{v1}',
    en: '{v0}Notifications are on{v1}',
  },
  'misc-quiet-hours-active-v0-v1-everything': {
    zh: '当前处于免打扰时段（{v0}–{v1}），除爆仓预警与「止损无法执行」的账户异常外，其余通知会被静音。',
    en: 'Quiet hours are active ({v0}–{v1}): everything is muted except liquidation warnings and account problems that stop your stop-loss from executing.',
  },
  'misc-v0-telegram-notifications': {
    zh: '{v0}Telegram 通知',
    en: '{v0}Telegram notifications',
  },
  // English puts "only" after the channel: "only In-app" read as a fragment (#1930)
  'misc-only-v0': { zh: '仅{v0}', en: '{v0} only' },
  'misc-quiet-hours-v0-v1': {
    zh: '免打扰 {v0}–{v1}（{tz}）',
    en: 'Quiet hours {v0}–{v1} ({tz})',
  },
  'misc-unread-unread': { zh: '{unread} 条未读', en: '{unread} unread' },
  'misc-v0-mark-all-read': { zh: '{v0}全部已读', en: '{v0}Mark all read' },
  'misc-failed-load-notifications-v0': {
    zh: '加载通知失败{v0}',
    en: 'Failed to load notifications{v0}',
  },
  'misc-v0-load-more': { zh: '{v0}加载更多', en: '{v0}Load more' },
  'misc-missingcount-account-failed-connect-excluded-from': {
    zh: '{missingCount} 个账户连接失败，未计入合计',
    en: '{missingCount} account(s) failed to connect and are excluded from the total',
  },
  'misc-accounts-excluded-from-total': {
    zh: '查看未计入合计的账户',
    en: 'Accounts excluded from the total',
  },
  'misc-getting-started-v0-v1': {
    zh: '新手任务 {v0}/{v1}',
    en: 'Getting started {v0}/{v1}',
  },
  'misc-positions-failedcount-account-could-not-fetched': {
    zh: '{failedCount}个账户的持仓未取到 {v1}',
    en: 'Positions for {failedCount} account(s) could not be fetched {v1}',
  },
  'misc-no-open-positions-v0': {
    zh: '当前没有持仓 {v0}',
    en: 'No open positions {v0}',
  },
  'misc-positions-failedcount-account-could-not-fetched-so': {
    zh: '{failedCount} 个账户的持仓未取到，列表可能不全',
    en: 'Positions for {failedCount} account(s) could not be fetched, so this list may be incomplete',
  },
  'misc-open-positions-v0': { zh: '当前持仓{v0}', en: 'Open positions{v0}' },
  'misc-showing-first-position-rows-v1': {
    zh: '仅显示前 {POSITION_ROWS} 条，共 {v1} 条',
    en: 'Showing the first {POSITION_ROWS} of {v1}',
  },
  'misc-v0-v1-steady-tier': {
    zh: '{v0} {v1} · 稳健档',
    en: '{v0} {v1} · steady tier',
  },
  'misc-v0-option-needs-v2-move-break': {
    zh: '{v0} 期权，回本需{v1} {v2}{v3}',
    en: '{v0} option — needs a {v2} move to break even{v3}',
  },
  'misc-based-last-24h-v0-data-from': {
    zh: '依据：近 24h {v0} · 数据来自 OKX',
    en: 'Based on the last 24h: {v0} · data from OKX',
  },
} as const satisfies Messages;
