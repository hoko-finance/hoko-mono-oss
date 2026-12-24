import type { Messages } from './types';

/**
 * Chart price alerts (epic #2019, Discussion #2018). Keys are flat slugs
 * prefixed `price-alert-`; reasoning in i18n/index.ts.
 */
export const priceAlert = {
  'price-alert-fired-title': {
    zh: '{symbol} 价格提醒',
    en: 'Price alert: {symbol}',
  },
  // The direction actually crossed, not the condition: a `cross` alert
  // says which way it went
  'price-alert-crossed-up': { zh: '上穿 {level}', en: 'Crossed up {level}' },
  'price-alert-crossed-down': {
    zh: '下穿 {level}',
    en: 'Crossed down {level}',
  },
  'price-alert-crossed-up-line': {
    zh: '上穿画线（{level}）',
    en: 'Crossed up the line ({level})',
  },
  'price-alert-crossed-down-line': {
    zh: '下穿画线（{level}）',
    en: 'Crossed down the line ({level})',
  },
  'price-alert-now': { zh: '现价 {price}', en: 'Now {price}' },
  'price-alert-late': {
    zh: '行情曾中断，这条提醒可能延迟',
    en: 'The price feed had dropped; this alert may be late',
  },
  'price-alert-open-chart': {
    zh: '点击查看图表',
    en: 'Click to open the chart',
  },
  // —— Chart entry points and the create / edit dialog (#2023) ——
  'price-alert-action': { zh: '价格提醒', en: 'Price alert' },
  'price-alert-add': { zh: '添加提醒', en: 'Add alert' },
  'price-alert-edit': { zh: '编辑提醒', en: 'Edit alert' },
  'price-alert-add-at': {
    zh: '在 {price} 添加提醒',
    en: 'Add alert at {price}',
  },
  'price-alert-title-create': { zh: '新建价格提醒', en: 'New price alert' },
  'price-alert-title-edit': { zh: '编辑价格提醒', en: 'Edit price alert' },
  'price-alert-price': { zh: '价格', en: 'Price' },
  'price-alert-line-price': { zh: '画线当前价', en: 'Line price now' },
  'price-alert-line-follows': {
    zh: '提醒跟着画线走：拖动或修改画线，提醒随之移动；删除画线，提醒一并删除。',
    en: 'The alert follows the drawing: move or edit the line and it moves too; delete the line and the alert goes with it.',
  },
  'price-alert-line-no-value': {
    zh: '画线没有延伸到当前时间，价格到不了它，这条提醒暂时不会触发',
    en: "The line doesn't reach the current time, so the price can't cross it and the alert won't fire for now",
  },
  'price-alert-condition': { zh: '条件', en: 'Condition' },
  'price-alert-condition-cross': { zh: '穿越', en: 'Crossing' },
  'price-alert-condition-cross-up': { zh: '上穿', en: 'Crossing up' },
  'price-alert-condition-cross-down': { zh: '下穿', en: 'Crossing down' },
  // #2051 (Discussion #2049): TradingView's names
  'price-alert-condition-above': { zh: '大于', en: 'Greater than' },
  'price-alert-condition-below': { zh: '小于', en: 'Less than' },
  'price-alert-condition-enter-channel': {
    zh: '进入通道',
    en: 'Entering channel',
  },
  'price-alert-condition-exit-channel': {
    zh: '离开通道',
    en: 'Exiting channel',
  },
  'price-alert-condition-inside-channel': {
    zh: '在通道内',
    en: 'Inside channel',
  },
  'price-alert-condition-outside-channel': {
    zh: '在通道外',
    en: 'Outside channel',
  },
  // What a firing says (#2051), beside the crossed-up / -down lines
  'price-alert-fired-above': { zh: '高于 {level}', en: 'Above {level}' },
  'price-alert-fired-below': { zh: '低于 {level}', en: 'Below {level}' },
  'price-alert-fired-above-line': {
    zh: '高于画线（{level}）',
    en: 'Above the line ({level})',
  },
  'price-alert-fired-below-line': {
    zh: '低于画线（{level}）',
    en: 'Below the line ({level})',
  },
  'price-alert-fired-enter-channel': {
    zh: '进入通道 {lower} – {upper}',
    en: 'Entered the channel {lower} – {upper}',
  },
  'price-alert-fired-exit-channel': {
    zh: '离开通道 {lower} – {upper}',
    en: 'Left the channel {lower} – {upper}',
  },
  'price-alert-fired-inside-channel': {
    zh: '在通道内 {lower} – {upper}',
    en: 'Inside the channel {lower} – {upper}',
  },
  'price-alert-fired-outside-channel': {
    zh: '在通道外 {lower} – {upper}',
    en: 'Outside the channel {lower} – {upper}',
  },
  'price-alert-frequency-per-bar': {
    zh: '每根 K 线一次（{tf}）',
    en: 'Once per bar ({tf})',
  },
  'price-alert-frequency': { zh: '频率', en: 'Frequency' },
  'price-alert-frequency-once': { zh: '仅一次', en: 'Only once' },
  'price-alert-frequency-every': { zh: '每次', en: 'Every time' },
  // The dialog's fields (#2052, laid out as TradingView's)
  'price-alert-frequency-bar': { zh: '每根K线一次', en: 'Once per bar' },
  'price-alert-frequency-minute': { zh: '每分钟一次', en: 'Once per minute' },
  'price-alert-frequency-once-hint': {
    zh: '首次满足条件时触发，之后停止。',
    en: 'Fires the first time the condition is met, then stops.',
  },
  'price-alert-frequency-bar-hint': {
    zh: '每根K线内最多触发一次，条件一满足即触发。',
    en: 'At most once per bar, as soon as the condition is met.',
  },
  'price-alert-frequency-minute-hint': {
    zh: '每分钟最多触发一次。',
    en: 'At most once a minute.',
  },
  'price-alert-frequency-every-hint': {
    zh: '每次满足条件都触发，两次之间至少间隔下面选的时间。',
    en: 'Fires every time the condition is met, at least the gap below apart.',
  },
  'price-alert-name': { zh: '名称', en: 'Name' },
  'price-alert-name-line': { zh: '画线', en: 'line' },
  'price-alert-upper': { zh: '上沿', en: 'Upper bound' },
  'price-alert-lower': { zh: '下沿', en: 'Lower bound' },
  'price-alert-channel-order': {
    zh: '上沿价格必须高于下沿价格',
    en: 'The upper bound price must be above the lower bound price',
  },
  'price-alert-window': { zh: '生效时段', en: 'Active' },
  'price-alert-window-always': { zh: '始终', en: 'Always' },
  'price-alert-window-session': {
    zh: '仅在交易时段内',
    en: 'Only during trading hours',
  },
  'price-alert-window-custom': { zh: '在设定时段内', en: 'Custom hours' },
  'price-alert-window-from': { zh: '开始', en: 'From' },
  'price-alert-window-until': { zh: '结束', en: 'Until' },
  'price-alert-window-to': { zh: '至', en: 'to' },
  'price-alert-window-overnight': {
    zh: '跨午夜：从当天 {from} 到次日 {to}',
    en: 'Overnight: {from} to {to} the next day',
  },
  'price-alert-weekdays': { zh: '星期', en: 'Weekdays' },
  'price-alert-weekday-1': { zh: '周一', en: 'Mon' },
  'price-alert-weekday-2': { zh: '周二', en: 'Tue' },
  'price-alert-weekday-3': { zh: '周三', en: 'Wed' },
  'price-alert-weekday-4': { zh: '周四', en: 'Thu' },
  'price-alert-weekday-5': { zh: '周五', en: 'Fri' },
  'price-alert-weekday-6': { zh: '周六', en: 'Sat' },
  'price-alert-weekday-7': { zh: '周日', en: 'Sun' },
  'price-alert-days-required': {
    zh: '至少选一天',
    en: 'Pick at least one day',
  },
  'price-alert-hour': { zh: '时', en: 'hour' },
  'price-alert-minute': { zh: '分', en: 'minute' },
  'price-alert-time-zone': { zh: '时区', en: 'Time zone' },
  'price-alert-end': { zh: '结束', en: 'Expiration' },
  'price-alert-end-never': { zh: '永不', en: 'Never' },
  'price-alert-end-at': {
    zh: '在指定日期和时间',
    en: 'At a date and time',
  },
  'price-alert-end-count': {
    zh: '触发指定次数后',
    en: 'After a number of triggers',
  },
  'price-alert-end-count-unit': { zh: '次后结束', en: 'triggers' },
  'price-alert-end-at-past': {
    zh: '结束时间要晚于现在',
    en: 'The end time must be later than now',
  },
  'price-alert-end-count-invalid': {
    zh: '填 1–1000 的整数',
    en: 'A whole number from 1 to 1000',
  },
  'price-alert-destinations': { zh: '推送至', en: 'Send to' },
  'price-alert-in-app': { zh: '站内', en: 'In-app' },
  'price-alert-in-app-hint': {
    zh: '页面里的提示与提示音',
    en: 'A toast and a sound on the page',
  },
  'price-alert-cooldown': { zh: '最短间隔', en: 'At most once per' },
  'price-alert-cooldown-60': { zh: '1 分钟', en: '1 minute' },
  'price-alert-cooldown-300': { zh: '5 分钟', en: '5 minutes' },
  'price-alert-cooldown-900': { zh: '15 分钟', en: '15 minutes' },
  'price-alert-cooldown-3600': { zh: '1 小时', en: '1 hour' },
  'price-alert-note': { zh: '备注', en: 'Note' },
  'price-alert-note-placeholder': { zh: '选填', en: 'Optional' },
  'price-alert-note-too-long': {
    zh: '备注最多 {n} 个字',
    en: 'A note can be at most {n} characters',
  },
  'price-alert-invalid-price': {
    zh: '请输入大于 0 的价格',
    en: 'Enter a price above 0',
  },
  'price-alert-unsupported': {
    zh: '这个交易所暂不支持价格提醒（没有实时价格推送），提醒不会触发。',
    en: "Price alerts aren't available on this exchange yet (no live price feed), so the alert would never fire.",
  },
  // The per-alert channels (#2025, user decision 2026-12-08)
  'price-alert-push': { zh: '浏览器推送', en: 'Browser push' },
  'price-alert-push-hint': {
    zh: '页面关着也会弹系统通知',
    en: 'A system notification, even with every page closed',
  },
  'price-alert-push-none': {
    zh: '这个浏览器还没开启推送，勾选时会请求通知权限',
    en: "Push isn't on in this browser yet; ticking this asks for permission",
  },
  'price-alert-push-denied': {
    zh: '浏览器没有允许通知：请在浏览器的网站设置里允许 Hoko 发通知',
    en: 'The browser blocks notifications: allow them for Hoko in its site settings',
  },
  'price-alert-push-unsupported': {
    zh: '这个浏览器收不到推送（iPhone / iPad 要先把 Hoko 添加到主屏幕）',
    en: "This browser can't receive push (on iPhone / iPad, add Hoko to the Home Screen first)",
  },
  'price-alert-push-failed': {
    zh: '开启推送没有成功，可以在通知设置里重试',
    en: "Couldn't turn push on; try again in notification settings",
  },
  // The desktop app's row in place of browser push (#2336, user decision
  // 2026-12-16): same per-alert switch, delivered as a system notification
  'price-alert-desktop': { zh: '桌面通知', en: 'Desktop notifications' },
  'price-alert-desktop-hint': {
    zh: '窗口开着时（包括最小化）弹系统通知，退出 App 后收不到',
    en: 'A system notification while the app is open (minimized too); none after quitting',
  },
  'price-alert-telegram-hint': {
    zh: '发到已绑定的 Telegram',
    en: 'To your linked Telegram',
  },
  'price-alert-telegram-unbound': {
    zh: '还没绑定 Telegram。',
    en: "Telegram isn't linked yet.",
  },
  'price-alert-telegram-unavailable': {
    zh: '服务端没有接入 Telegram',
    en: "Telegram isn't set up on this server",
  },
  'price-alert-channel-setup': { zh: '去绑定', en: 'Link it' },
  'price-alert-channels-note': {
    zh: '浏览器推送与 Telegram 也受「通知设置」里的「价格提醒」开关与免打扰（23:00–08:00，次日早上补发摘要）管。',
    en: 'Browser push and Telegram also follow the "Price alerts" switch and quiet hours (23:00–08:00, caught up in a morning digest) in notification settings.',
  },
  'price-alert-create': { zh: '创建提醒', en: 'Create alert' },
  'price-alert-save': { zh: '保存', en: 'Save' },
  'price-alert-delete': { zh: '删除', en: 'Delete' },
  'price-alert-created': { zh: '已添加价格提醒', en: 'Price alert added' },
  // The add-alert key (⌥A) in the shortcuts list, and when it has no price
  'price-alert-key-add': { zh: '添加价格提醒', en: 'Add price alert' },
  'price-alert-key-no-price': {
    zh: '还没取到价格，稍后再试',
    en: 'No price yet; try again in a moment',
  },
  // The tag on the chart (left edge): what pressing it does
  'price-alert-tag-hint': {
    zh: '拖动以移动提醒，点击编辑',
    en: 'Drag to move the alert, click to edit it',
  },
  'price-alert-tag-hint-line': {
    zh: '提醒跟随画线移动，点击编辑',
    en: 'The alert moves with its drawing; click to edit it',
  },
  // Every change gets a toast, saved or not (2026-12-07, user ask)
  'price-alert-updated': { zh: '价格提醒已更新', en: 'Price alert updated' },
  'price-alert-moved': {
    zh: '价格提醒已改到 {price}',
    en: 'Price alert moved to {price}',
  },
  'price-alert-invalid': {
    zh: '没有保存：请先修正标红的内容',
    en: 'Not saved: fix the fields marked in red first',
  },
  'price-alert-delete-failed': {
    zh: '没能删除：请刷新页面后重试',
    en: "Couldn't delete: reload the page and try again",
  },
  'price-alert-save-failed': {
    zh: '没能保存：请刷新页面后重试',
    en: "Couldn't save: reload the page and try again",
  },
  'price-alert-gone': {
    zh: '这条提醒已不存在（可能在别的标签页里删掉了）',
    en: 'This alert no longer exists (it may have been deleted in another tab)',
  },
  // An undo that brings the line back brings its alerts back too
  // (price-alert-chart.ts); the second toast says so
  'price-alert-removed-with-line': {
    zh: '已同时删除这条画线上的 {n} 条提醒',
    en: 'Also deleted {n} alert(s) on the drawing',
  },
  'price-alert-restored-with-line': {
    zh: '已随画线恢复 {n} 条提醒',
    en: 'Restored {n} alert(s) with the drawing',
  },
  'price-alert-line-not-synced': {
    zh: '这条画线还没同步到主图，稍后再试',
    en: "This drawing hasn't reached the main chart yet; try again in a moment",
  },
  'price-alert-line-vertical': {
    zh: '这条画线是竖直的，没有价位，不能添加提醒',
    en: 'This line is vertical and has no price level, so it can’t carry an alert',
  },
  // —— The management panel and the firing log (#2024) ——
  'price-alert-panel': { zh: '价格提醒', en: 'Price alerts' },
  'price-alert-panel-active': {
    zh: '价格提醒（{n} 条生效中）',
    en: 'Price alerts ({n} active)',
  },
  // Permanent: phase 1 has no server-side evaluation, and the panel is
  // where users look to see why something didn't ring
  'price-alert-panel-note': {
    zh: '提醒在服务端判定，页面关着也会触发；推送渠道在每条提醒里选。',
    en: 'Alerts are checked on the server and fire with every page closed; each alert picks where it is sent.',
  },
  'price-alert-sync-failed': {
    zh: '价格提醒没有保存到服务器，已重新加载',
    en: "The price alert change didn't reach the server; reloaded",
  },
  'price-alert-import-skipped': {
    zh: '本机有 {n} 条价格提醒没能导入（已达 500 条上限）',
    en: "{n} price alerts from this browser weren't imported (the 500-alert limit)",
  },
  'price-alert-tab-alerts': { zh: '提醒 {n}', en: 'Alerts {n}' },
  'price-alert-tab-ended': { zh: '已结束 {n}', en: 'Ended {n}' },
  'price-alert-tab-log': { zh: '触发记录', en: 'Firing log' },
  'price-alert-empty-title': {
    zh: '还没有价格提醒',
    en: 'No price alerts yet',
  },
  // Only ended alerts left: "no alerts yet" would be wrong
  'price-alert-empty-running': {
    zh: '没有生效中或已暂停的提醒',
    en: 'No active or paused alerts',
  },
  'price-alert-empty-how-chart': {
    zh: '在图上右键选「添加提醒」。',
    en: 'Right-click the chart and choose “Add alert”.',
  },
  'price-alert-ended-empty': {
    zh: '没有已结束的提醒',
    en: 'No ended alerts',
  },
  'price-alert-ended-note': {
    zh: '已触发或已过期，重新启用后回到「提醒」',
    en: 'Triggered or expired; re-enable one to move it back to Alerts',
  },
  'price-alert-ended-clear': { zh: '清空已结束', en: 'Clear ended' },
  'price-alert-ended-cleared': {
    zh: '已删除 {n} 条已结束的提醒',
    en: 'Deleted {n} ended alert(s)',
  },
  'price-alert-expired-at': { zh: '过期 {time}', en: 'Expired {time}' },
  'price-alert-empty-how': {
    zh: '在图上右键选「添加提醒」，或选中一条画线后点浮条上的铃铛。',
    en: 'Right-click the chart and choose “Add alert”, or select a drawing and click the bell on its toolbar.',
  },
  'price-alert-status-active': { zh: '生效中', en: 'Active' },
  'price-alert-status-paused': { zh: '已暂停', en: 'Paused' },
  'price-alert-status-triggered': { zh: '已触发', en: 'Triggered' },
  'price-alert-status-expired': { zh: '已过期', en: 'Expired' },
  'price-alert-rearmed': { zh: '提醒已重新启用', en: 'Alert re-enabled' },
  'price-alert-rearm-past-end': {
    zh: '结束时间已过：先编辑提醒，把结束时间改到以后',
    en: 'Its end time has passed: edit the alert and move the end time later first',
  },
  'price-alert-fired-count': {
    zh: '已触发 {n} 次',
    en: 'Triggered {n}×',
  },
  'price-alert-pause': { zh: '暂停', en: 'Pause' },
  'price-alert-resume': { zh: '恢复', en: 'Resume' },
  'price-alert-rearm': { zh: '重新启用', en: 'Re-enable' },
  'price-alert-row-edit': { zh: '编辑', en: 'Edit' },
  'price-alert-level': { zh: '价位 {level}', en: 'Level {level}' },
  'price-alert-line-level': { zh: '画线 {level}', en: 'Line {level}' },
  'price-alert-line-ended': {
    zh: '画线（当前没有价位）',
    en: 'Line (no level now)',
  },
  'price-alert-every-gap': {
    zh: '每次 · 间隔 {gap}',
    en: 'Every time · {gap} apart',
  },
  'price-alert-created-at': { zh: '创建 {time}', en: 'Created {time}' },
  'price-alert-last-fired': {
    zh: '上次触发 {time}',
    en: 'Last fired {time}',
  },
  'price-alert-demo-tag': { zh: '模拟盘', en: 'Demo' },
  'price-alert-no-feed': {
    zh: '该交易所暂无实时价格推送，不会触发',
    en: 'No live price feed on this exchange; it won’t fire',
  },
  'price-alert-deleted': { zh: '已删除提醒', en: 'Alert deleted' },
  'price-alert-undo': { zh: '撤销', en: 'Undo' },
  'price-alert-log-note': {
    zh: '最近 {n} 条，页面关着时触发的也在',
    en: 'The last {n}, including those fired with no page open',
  },
  'price-alert-log-empty': {
    zh: '还没有触发过的提醒',
    en: 'Nothing has fired yet',
  },
  'price-alert-log-clear': { zh: '清空记录', en: 'Clear log' },
} as const satisfies Messages;
