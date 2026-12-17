import type { Messages } from './types';

/**
 * Trade confirmations (#1039): the toggle list in trade settings (the order
 * panel's gear), the risk warning, and the order panel's confirm dialog.
 * Keys are flat slugs prefixed `confirm-`; reasoning in i18n/index.ts.
 * The mapping of actions to entry points is on ConfirmAction in
 * lib/confirm-prefs.ts; when the copy changes, check it against that.
 */
export const confirm = {
  // —— Toggle list (trade settings › Orders › confirmations) ——
  'confirm-section-title': { zh: '交易二次确认', en: 'Trade confirmations' },
  'confirm-section-desc': {
    zh: '关掉的项，操作时不再弹确认框，点击即执行。设置跟账号走，换设备同步。',
    en: 'Turned-off items skip the confirmation dialog and execute on click. Saved to your account and synced across devices.',
  },
  // Grouped by what the user is doing (#1817), see CONFIRM_GROUPS
  'confirm-group-orders': { zh: '下单', en: 'Placing orders' },
  'confirm-group-amend-cancel': {
    zh: '改单与撤单',
    en: 'Amending & cancelling',
  },
  'confirm-group-close': { zh: '平仓', en: 'Closing' },
  // The entry row in the chart settings drawer: describes the purpose if
  // nothing was turned off, otherwise how many are off (perp orders are off
  // by default and don't count)
  'confirm-entry-off-count': {
    zh: '已关闭 {count} 项确认',
    en: 'Turned off: {count}',
  },

  // —— Each action: name + which entry points it covers ——
  'confirm-perp-order-panel': { zh: '合约下单', en: 'Perp orders' },
  'confirm-perp-order-panel-desc': {
    zh: '下单面板的开多 / 开空（市价、限价、计划委托）',
    en: 'Long / short buttons in the order panel (market, limit, trigger)',
  },
  // Named for the action, not the entry points: 浮窗 in the name read as if
  // this also showed / hid the market order bar (图表 tab, #1837)
  'confirm-quick-order': {
    zh: '从图表下单（市价 / 限价 / 突破）',
    en: 'Orders from the chart (market / limit / stop)',
  },
  'confirm-quick-order-desc': {
    zh: '图表上的市价下单浮窗，以及价格轴 ⊕ / 右键菜单里的限价开多 / 开空、突破开多 / 跌破开空（打开 = 先弹确认；关掉 = 点了直接下单，数量取浮窗里的，没填按最小下单量）。开了「图表 › 图上挂单先画待确认线」时，⊕ / 右键菜单选的单改为先画待确认线、不弹框',
    en: 'The market order bar on the chart, and Buy / Sell Limit and Buy / Sell Stop from the price-axis ⊕ or right-click menu (on = confirm first; off = clicking places the order, sized by the bar, or the minimum size if it is empty). With Chart › Draft line for chart orders on, ⊕ / right-click picks are drawn as a draft line instead, with no dialog',
  },
  // Listed under 图表 › 从图表交易 since #1839: a mode, not a confirmation
  'confirm-chart-pick-line': {
    zh: '图上挂单先画待确认线',
    en: 'Draft line for chart orders',
  },
  'confirm-chart-pick-line-desc': {
    zh: '打开后，价格轴 ⊕ / 右键菜单选的限价、突破 / 跌破单先在图上画成待确认线，线上有「确认」「放弃」：点「确认」直接下单、不弹框，点「放弃」删掉这条线；这时「订单 › 从图表下单」对这些单不再起作用（市价下单浮窗仍按它）。关掉 = 选了就按「从图表下单」的设置先确认或直接下单。手指长按选的单不走这条，总是弹框',
    en: 'When on, Limit and Stop orders picked from the price-axis ⊕ or right-click menu are first drawn as a draft line with Confirm and Discard: Confirm places it straight away, no dialog; Discard removes the line. Orders › Orders from the chart then no longer applies to these (the market order bar still follows it). Off = picking follows Orders from the chart (confirm first, or place directly). Orders picked by finger don’t use this and always ask',
  },
  'confirm-cancel-order': { zh: '撤单', en: 'Cancel order' },
  'confirm-cancel-order-desc': {
    zh: '委托表的撤单按钮、图上委托线的 ×',
    en: 'Cancel in the orders table, × on a chart order line',
  },
  'confirm-cancel-all': { zh: '全部撤单', en: 'Cancel all' },
  'confirm-cancel-all-desc': {
    zh: '图上同价多张委托的「全部撤单」',
    en: '“Cancel all” for several orders at one price on the chart',
  },
  'confirm-cancel-all-locked': {
    zh: '一次撤多张，始终确认',
    en: 'Cancels several orders at once, always confirmed',
  },
  'confirm-drag-amend': {
    zh: '拖线改单（委托 / 止盈止损）',
    en: 'Drag to amend (orders / TP / SL)',
  },
  'confirm-drag-amend-desc': {
    zh: '拖动图上的委托线或止盈止损线，松手后按新价直接提交（打开 = 先弹改单窗口）',
    en: 'Drag a chart order line or TP / SL line and release to submit at the new price (on = open the amend dialog first)',
  },
  'confirm-close-all': { zh: '市价全平', en: 'Market close all' },
  'confirm-close-all-desc': {
    zh: '仓位行的「市价全平」、图上开仓线的 ×',
    en: '“Market close all” on a position row, × on a chart entry line',
  },
  'confirm-reverse': { zh: '反手', en: 'Reverse' },
  'confirm-reverse-desc': {
    zh: '仓位行的「反手」',
    en: '“Reverse” on a position row',
  },
  'confirm-reverse-locked': {
    zh: '一次两笔市价单（先平后开），始终确认',
    en: 'Two market orders (close, then open), always confirmed',
  },
  'confirm-cancel-take-profit': { zh: '撤止盈', en: 'Cancel take-profit' },
  'confirm-cancel-take-profit-desc': {
    zh: '图上止盈线的 ×',
    en: '× on a chart take-profit line',
  },
  'confirm-cancel-stop-loss': { zh: '撤止损', en: 'Cancel stop-loss' },
  'confirm-cancel-stop-loss-desc': {
    zh: '撤掉一条止损，在哪撤都算',
    en: 'Removing a stop-loss, from anywhere',
  },
  'confirm-cancel-stop-loss-locked': {
    zh: '撤完仓位可能失去保护，始终确认',
    en: 'The position may be left unprotected, always confirmed',
  },
  'confirm-drag-tpsl': { zh: '拖出止盈止损', en: 'Drag out TP / SL' },
  'confirm-drag-tpsl-desc': {
    zh: '从图上开仓线或限价委托线拖出止盈 / 止损，松手即挂（打开 = 先弹止盈止损编辑器）',
    en: 'Drag a TP / SL off a chart entry line or limit order line, placed on release (on = open the TP / SL editor first)',
  },
  'confirm-protection-preview': {
    zh: '止盈止损变更预览',
    en: 'TP / SL change preview',
  },
  'confirm-protection-preview-desc': {
    zh: '止盈止损编辑器提交前的变更清单（这批里有撤止损时照旧显示）',
    en: 'The change list before submitting the TP / SL editor (still shown when a stop-loss is removed)',
  },

  // —— Risk warning when an item is first turned off (once per item) ——
  'confirm-risk-title': {
    zh: '关闭「{label}」的确认？',
    en: 'Turn off confirmation for “{label}”?',
  },
  'confirm-risk-body': {
    zh: '关闭后点击即执行，无法撤回。随时可以在这里重新打开。',
    en: 'Once off, a click executes immediately and cannot be undone. You can turn it back on here at any time.',
  },
  'confirm-risk-keep': { zh: '保持确认', en: 'Keep it on' },
  'confirm-risk-turn-off': { zh: '关闭确认', en: 'Turn off' },

  // —— Order panel confirm dialog (only shown when "合约下单" (Perp orders)
  // is turned on in settings) ——
  'confirm-order-title': { zh: '确认下单', en: 'Confirm order' },
  'confirm-order-type': { zh: '委托类型', en: 'Order type' },
} as const satisfies Messages;
