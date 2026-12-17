import type { Messages } from './types';

/**
 * Notification center and alert settings (including Telegram binding,
 * do-not-disturb, push permission). Keys are flat slugs prefixed `notify-`;
 * reasoning in i18n/index.ts.
 */
export const notify = {
  // —— Fetch / write failures ——
  'notify-failed-load-notifications': {
    zh: '加载通知失败',
    en: 'Failed to load notifications',
  },
  'notify-failed-load-unread-count': {
    zh: '加载未读数失败',
    en: 'Failed to load the unread count',
  },
  'notify-failed-mark-read': {
    zh: '标记已读失败',
    en: 'Failed to mark as read',
  },
  'notify-failed-load-telegram-connection-status': {
    zh: '加载 Telegram 绑定状态失败',
    en: 'Failed to load Telegram connection status',
  },
  'notify-server-has-no-telegram-bot-configured': {
    zh: '服务端尚未配置 Telegram Bot',
    en: 'The server has no Telegram bot configured yet',
  },
  'notify-failed-get-link-please-try-again': {
    zh: '获取绑定链接失败，请稍后重试',
    en: 'Failed to get the link, please try again shortly',
  },
  'notify-update-failed-please-try-again-shortly': {
    zh: '更新失败，请稍后重试',
    en: 'Update failed, please try again shortly',
  },
  'notify-failed-unlink-please-try-again-shortly': {
    zh: '解除绑定失败，请稍后重试',
    en: 'Failed to unlink, please try again shortly',
  },
  'notify-too-many-attempts-try-again-minute': {
    zh: '点得太快了，过一分钟再试',
    en: 'Too many attempts — try again in a minute',
  },
  'notify-send-failed-please-try-again-shortly': {
    zh: '发送失败，请稍后重试',
    en: 'Send failed, please try again shortly',
  },

  // —— Categories ——
  'notify-fill-reports': { zh: '成交回报', en: 'Fill reports' },
  'notify-tp-sl-triggered': { zh: '止盈止损触发', en: 'TP/SL triggered' },
  'notify-expiry-alerts-option-expiry-order-lifetime': {
    zh: '到期提醒（期权到期 / 订单有效期）',
    en: 'Expiry alerts (option expiry / order lifetime)',
  },
  // Only positions a Hoko order opened get liquidation / wrong-side stop-loss
  // warnings (#1346): one opened in the exchange's own app gets none, and the
  // label is where a user looking for its missing alert finds out why
  'notify-liquidation-warnings-margin-buffer-over-50': {
    zh: '爆仓价预警（Hoko 下单开的仓位，保证金缓冲消耗 >50%）',
    en: 'Liquidation warnings (positions opened via Hoko, margin buffer over 50% used)',
  },
  'notify-account-problems-api-key-invalid-ip': {
    zh: '账户异常（API Key 失效 / IP 未加白）',
    en: 'Account problems (API key invalid / IP not allowlisted)',
  },
  'notify-price-alerts': { zh: '价格提醒', en: 'Price alerts' },

  // The iOS app's push card on the settings page (#2343,
  // components/notification-settings.tsx `NativePushCard`)
  'notify-native-push-checking': {
    zh: '正在读取通知权限…',
    en: 'Checking notification permission…',
  },
  'notify-native-push-off-title': {
    zh: '开启推送通知',
    en: 'Turn on push notifications',
  },
  'notify-native-push-off-desc': {
    zh: '开启后，成交回报、止盈止损触发、爆仓预警等会推送到这台设备，App 关着也能收到',
    en: 'Fills, TP/SL triggers and liquidation warnings are pushed to this device, even with the app closed',
  },
  'notify-native-push-enable': { zh: '开启通知', en: 'Turn on' },
  'notify-native-push-denied-title': {
    zh: '通知已在系统设置中关闭',
    en: 'Notifications are off in Settings',
  },
  'notify-native-push-denied-desc': {
    zh: '在「设置 → Hoko Terminal → 通知」里打开「允许通知」后回到这里即可',
    en: 'Turn on Allow Notifications in Settings → Hoko Terminal → Notifications, then come back',
  },
  'notify-native-push-open-settings': { zh: '打开设置', en: 'Open Settings' },
  'notify-native-push-registering': {
    zh: '正在注册推送…',
    en: 'Registering for push…',
  },
  'notify-native-push-on-title': {
    zh: '推送通知已开启',
    en: 'Push notifications on',
  },
  'notify-native-push-on-desc': {
    zh: '成交、止盈止损等通知会推送到这台设备，App 关着也能收到',
    en: 'Fills, TP/SL triggers and other alerts reach this device, even with the app closed',
  },
  'notify-native-push-not-configured': {
    zh: '已允许通知，但服务器暂未开通 App 推送，暂时收不到；开通后无需重新设置',
    en: "Notifications are allowed, but the server can't send app push yet. Nothing to redo once it can",
  },
  'notify-native-push-failed-title': {
    zh: '推送注册失败',
    en: 'Could not register for push',
  },
  'notify-native-push-failed-desc': {
    zh: '这台设备没能完成推送注册，请检查网络后重试',
    en: "This device couldn't finish registering for push. Check the connection and retry",
  },
  'notify-native-push-retry': { zh: '重试', en: 'Retry' },
  'notify-native-push-unavailable': {
    zh: '这台设备暂时无法使用推送',
    en: 'Push is unavailable on this device',
  },
  'notify-native-push-test': { zh: '发送测试推送', en: 'Send test push' },
  'notify-native-push-test-sent': {
    zh: '已发送，几秒内应收到推送',
    en: 'Sent. It should arrive within seconds',
  },
} as const satisfies Messages;
