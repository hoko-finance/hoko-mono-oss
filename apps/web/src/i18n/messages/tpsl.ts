import type { Messages } from './types';

/**
 * TP/SL: strategy templates, the attach / amend / cancel dialogs, in-flight
 * order sync, conditional order display.
 * Keys are flat slugs prefixed `tpsl-`; reasoning in i18n/index.ts.
 */
export const tpsl = {
  // —— Strategy templates: fetch and write ——
  'tpsl-failed-load-tp-sl-strategies': {
    zh: '加载止盈止损策略失败',
    en: 'Failed to load TP/SL strategies',
  },
  'tpsl-validation-failed-check-strategy-settings': {
    zh: '参数校验未通过，请检查策略设置',
    en: 'Validation failed — check the strategy settings',
  },
  'tpsl-strategy-limit-reached-50': {
    zh: '策略数量已达上限（50 个）',
    en: 'Strategy limit reached (50)',
  },
  'tpsl-failed-save-strategy-please-try-again': {
    zh: '保存策略失败，请稍后重试',
    en: 'Failed to save the strategy, please try again shortly',
  },
  'tpsl-strategy-no-longer-exists': {
    zh: '策略不存在或已被删除',
    en: 'That strategy no longer exists',
  },
  'tpsl-strategy-changed-elsewhere-refresh-try-again': {
    zh: '策略已被其它地方修改，请刷新后重试',
    en: 'The strategy was changed elsewhere — refresh and try again',
  },
  'tpsl-page-out-date-refresh-try-again': {
    zh: '页面数据已过期，请刷新后重试',
    en: 'This page is out of date — refresh and try again',
  },
  'tpsl-failed-delete-strategy-please-try-again': {
    zh: '删除策略失败，请稍后重试',
    en: 'Failed to delete the strategy, please try again shortly',
  },
  'tpsl-failed-set-default-strategy-please-try': {
    zh: '设置默认策略失败，请稍后重试',
    en: 'Failed to set the default strategy, please try again shortly',
  },

  // —— Warnings for near expiry and limit execution ——
  'tpsl-contract-expires-under-hours-hours-premium': {
    zh: '该合约距到期不足 {hours} 小时：权利金会随时间加速衰减，即使标的价格没有不利变动，按权利金触发的止损也可能被时间价值损耗提前触发。临近到期建议改用按标的价格触发的策略，或自行确认能接受这种触发方式。',
    en: 'This contract expires in under {hours} hours. Premium decays faster and faster as expiry approaches, so a premium-triggered stop can fire on time decay alone, even with no adverse move in the underlying. Close to expiry, consider a strategy triggered on the underlying price instead — or confirm you are happy with this behavior.',
  },
  'tpsl-contract-expires-under-hours-hours-premium-decays': {
    zh: '该合约距到期不足 {hours} 小时：权利金会随时间加速衰减，即使标的价格没有不利变动，按权利金触发的止损也可能被时间价值损耗提前触发。如不接受这种触发方式，可把止盈止损换绑为按标的价格触发的策略。',
    en: 'This contract expires in under {hours} hours. Premium decays faster and faster as expiry approaches, so a premium-triggered stop can fire on time decay alone, even with no adverse move in the underlying. If that is not what you want, switch the TP/SL to a strategy triggered on the underlying price.',
  },
  'tpsl-expires-hours-h-stop-may-fire': {
    zh: '临近到期 {hours}h · 止损可能被衰减提前触发',
    en: 'Expires in {hours}h · the stop may fire early on time decay',
  },
  'tpsl-limit-executed-leg-rests-limit-order': {
    zh: '限价执行的腿触发后按限价挂出，{CONDITIONAL_LIMIT_TTL_MINUTES} 分钟未成交会自动撤单，价格仍在触发线外时重新挂出；急跌等极端行情下可能无法成交，对成交确定性要求高的止损请选市价执行',
    en: 'A limit-executed leg rests as a limit order once it fires. If it has not filled within {CONDITIONAL_LIMIT_TTL_MINUTES} minutes it is canceled, and placed again if price is still past the trigger. In fast markets it may not fill at all — choose market execution for stops where certainty of exit matters.',
  },

  // —— Strategy fields ——
  'tpsl-quick-view-only': { zh: '仅简版', en: 'Quick view only' },
  'tpsl-pro-view-only': { zh: '仅专业版', en: 'Pro view only' },
  'tpsl-shared-both-views': {
    zh: '简版+专业版共享',
    en: 'Shared by both views',
  },
  'tpsl-market-trigger': { zh: '市价触发', en: 'Market trigger' },
  'tpsl-order-trigger': { zh: '委托触发', en: 'Order trigger' },
  'tpsl-risk-reward-trigger': { zh: '盈亏比触发', en: 'Risk/reward trigger' },
  'tpsl-market-execution': { zh: '市价执行', en: 'Market execution' },
  'tpsl-limit-execution': { zh: '限价执行', en: 'Limit execution' },
  'tpsl-staged-execution': { zh: '分批执行', en: 'Staged execution' },
  'tpsl-trailing-execution': { zh: '跟踪执行', en: 'Trailing execution' },
  'tpsl-trigger-source-v0': { zh: '触发源：{v0}', en: 'Trigger source: {v0}' },
  // Opened from the × on an attached leg's chart line: what confirming does
  'tpsl-order-remove-tp-v0': {
    zh: '确认后撤销这张委托附带的止盈（触发价 {v0}）',
    en: "Confirming removes this order's attached TP (trigger {v0})",
  },
  'tpsl-order-remove-sl-v0': {
    zh: '确认后撤销这张委托附带的止损（触发价 {v0}）',
    en: "Confirming removes this order's attached SL (trigger {v0})",
  },
  'tpsl-text-v1': { zh: '{text}（{v1}）', en: '{text} ({v1})' },
  'tpsl-break-even-stop-after-first-take': {
    zh: '首次止盈后保本止损(含手续费)',
    en: 'Break-even stop after the first take-profit (fees included)',
  },
  'tpsl-no-tp-sl': { zh: '不设止盈止损', en: 'No TP/SL' },
  'tpsl-order-carries-no-tp-sl-need': {
    zh: '本单不挂止盈止损，需自行盯仓',
    en: 'This order carries no TP/SL — you will need to watch it yourself',
  },

  // —— Rule descriptions ——
  'tpsl-trailing-kind-starts-after-value-favorable': {
    zh: '移动{kind} 有利方向达{value}% 启动 回调{trailingOffset}%',
    en: 'Trailing {kind} · starts after a {value}% favorable move · {trailingOffset}% retracement',
  },
  'tpsl-no-stop-level-before-activation': {
    zh: '（激活前不设止损线）',
    en: ' (no stop level before activation)',
  },
  'tpsl-staged-kind': { zh: '阶梯{kind} ', en: 'Staged {kind} ' },
  'tpsl-sign-value-close-ratio': {
    zh: '{sign}{value}%平{ratio}%',
    en: '{sign}{value}% close {ratio}%',
  },
  'tpsl-legsign-value-close-ratio': {
    zh: '{legSign}{value}% 平仓 {ratio}%',
    en: '{legSign}{value}% close {ratio}%',
  },
  'tpsl-activates-favorsign-value-retrace-abs': {
    zh: '激活 {favorSign}{value}% 回撤价差 {cb}',
    en: 'Activates at {favorSign}{value}%, retraces by {cb}',
  },
  'tpsl-trail-from-entry-retrace-abs': {
    zh: '从开仓价起跟踪 回撤价差 {cb}',
    en: 'Trail from entry, retraces by {cb}',
  },
  'tpsl-activate-favorsign-value-retrace-abs-close': {
    zh: '激活 {favorSign}{value}% 回撤价差 {cb} 平仓 {ratio}%',
    en: 'Activate at {favorSign}{value}%, retrace by {cb}, close {ratio}%',
  },
  'tpsl-activates-favorsign-value-trailingoffset-retracement': {
    zh: '激活 {favorSign}{value}% 回撤 {trailingOffset}%',
    en: 'Activates at {favorSign}{value}%, {trailingOffset}% retracement',
  },
  'tpsl-name-step-v1': { zh: '{name} 第{v1}档', en: '{name} step {v1}' },
  'tpsl-activation-price': { zh: '激活价', en: 'Activation price' },
  'tpsl-reference-price': { zh: '参照价', en: 'Reference price' },
  'tpsl-pending-order-price-not-settled-yet': {
    zh: '待定：委托价未确定',
    en: 'Pending: the order price is not settled yet',
  },
  'tpsl-computed-per-opening-order-from-orders': {
    zh: '按各开仓单成交均价分别计算',
    en: "Computed per opening order from that order's average fill price",
  },
  'tpsl-pending-v0-unavailable-computed-from-live': {
    zh: '待定：{v0}暂不可用，下单时按实时行情计算',
    en: 'Pending: {v0} is unavailable and will be computed from live prices at order time',
  },
  'tpsl-pending-needs-single-step-stop-alongside': {
    zh: '待定：需搭配单档止损',
    en: 'Pending: needs a single-step stop alongside it',
  },
  'tpsl-pending-computed-from-live-prices-order': {
    zh: '待定：下单时按实时行情计算',
    en: 'Pending: computed from live prices at order time',
  },
  'tpsl-pending-order-price-market-data-not': {
    zh: '待定：委托价/行情未确定',
    en: 'Pending: the order price or market data is not settled yet',
  },
  'tpsl-nothing-rests-fall-zero-buyers-maximum': {
    zh: '不挂单：跌到归零即买方最大亏损',
    en: "Nothing rests: a fall to zero is the buyer's maximum loss",
  },
  'tpsl-cannot-execute-trigger-price-lte-0': {
    zh: '无法执行：触发价 ≤ 0',
    en: 'Cannot execute: the trigger price is ≤ 0',
  },
  'tpsl-cannot-place-stop-distance-gte-100': {
    zh: '无法下单：止损幅度 ≥100%',
    en: 'Cannot place: the stop distance is ≥ 100%',
  },
  'tpsl-incomplete-parameters-check-them-strategy-page': {
    zh: '参数不完整，请到策略管理页检查',
    en: 'Incomplete parameters — check them on the strategy page',
  },
  'tpsl-tp-sl-details': { zh: '止盈止损详情', en: 'TP/SL details' },
  // "Remaining position" is literal since #1488: the part the stops don't
  // cover gets a breakeven backstop at the same price
  'tpsl-breakeven-note-perp': {
    zh: '首次止盈成交后，剩余仓位的止损自动移至保本价，止损没覆盖到的部分由保本兜底在同一价位平掉（持仓均价按开平两边的手续费修正，永续取实际开仓手续费与账户 taker 费率；永续不含资金费）',
    en: 'After the first take-profit fills, the stop on the remaining position moves to break-even, and a breakeven backstop closes any part your stop-losses don’t cover at the same price (entry price adjusted for fees on both sides — for perps, the actual opening fee plus your account’s taker rate; funding is not included for perps).',
  },
  'tpsl-breakeven-note-option': {
    zh: '首次止盈成交后，剩余仓位的止损自动移至保本价，止损没覆盖到的部分由保本兜底在同一价位平掉（开仓价按实际开仓手续费与同价位的平仓手续费修正；若此时现价还没覆盖手续费，先移到开仓价，避免把剩余仓位立即平掉）',
    en: 'After the first take-profit fills, the stop on the remaining position moves to break-even, and a breakeven backstop closes any part your stop-losses don’t cover at the same price (entry premium adjusted for the actual opening fee plus the closing fee at the same price; if the current premium does not yet cover those fees, the stop moves to the entry premium instead so the rest of the position is not closed immediately).',
  },
  // Breakeven backstop (#1488): the stop leg the breakeven rule adds for
  // whatever the user's stops don't cover. Shown as its own row / line, never
  // as a user stop
  'tpsl-breakeven-backstop': { zh: '保本兜底', en: 'Breakeven backstop' },
  // Breakeven ladder (#2232, Discussion #2231)
  'tpsl-ladder-switch': { zh: '按档位移动', en: 'Step up per TP' },
  'tpsl-ladder-tip': {
    zh: '第一档止盈成交后止损移到保本价；之后每档止盈成交，止损移到上一档止盈价（向开仓价让 2 个价格最小变动单位）。档位按离开仓价远近排，最近的是第一档；有成交即算该档成交。',
    en: 'When the first take-profit fills the stop moves to break-even; each later take-profit that fills moves the stop to the previous take-profit’s price (2 ticks toward the entry). Take-profits are ranked by distance from the entry, nearest first; any fill counts.',
  },
  'tpsl-ladder-sentence': {
    zh: '，之后每档止盈成交止损移到上一档止盈价',
    en: ', then each later take-profit moves the stop to the previous one',
  },
  'tpsl-ladder-tp-not-fixed': {
    zh: '各档止盈都要是固定价（移动止盈没有固定价位）',
    en: 'Every take-profit must be at a fixed price (a trailing take-profit has none)',
  },
  'tpsl-ladder-too-few-rungs': {
    zh: '需要至少 3 档止盈，或 2 档且合计不到 100%；否则与普通保本相同',
    en: 'Needs at least 3 take-profits, or 2 that leave part of the position; otherwise it is the same as plain break-even',
  },
  'tpsl-breakeven-backstop-dormant': {
    zh: '首档止盈后生效',
    en: 'Active after the first take-profit',
  },
  // Size of the backstop leg: whatever its group hasn't closed yet
  'tpsl-breakeven-backstop-remaining': { zh: '剩余仓位', en: 'Remaining' },
  'tpsl-breakeven-backstop-hint': {
    zh: '保本规则为止损没覆盖的剩余仓位加的一道止损：首档止盈成交前不生效，成交后在保本价平掉剩余仓位。它不是你设的止损，不能单独修改。',
    en: 'A stop the break-even rule adds for the part of the position your stop-losses don’t cover. It does nothing until the first take-profit fills; after that it closes the rest of the position at break-even. It isn’t a stop you set and can’t be edited on its own.',
  },
  // #1645: breakeven with no stop rule — the backstop is the whole stop
  'tpsl-breakeven-no-stop-until-first-tp': {
    zh: '首档止盈成交前没有止损；成交后保本兜底在保本价覆盖剩余仓位',
    en: 'No stop-loss until the first take-profit fills; after that a breakeven backstop covers the rest of the position at break-even',
  },
  'tpsl-breakeven-backstop-preview': {
    zh: '首档止盈成交后，保本兜底会在保本价覆盖止损没覆盖的剩余仓位',
    en: 'Once the first take-profit fills, a breakeven backstop covers the rest of the position your stop-losses don’t, at break-even',
  },

  // —— TP/SL summary on positions ——
  'tpsl-position-has-no-tp-sl-resting': {
    zh: '该仓位在交易所侧没有挂止盈止损',
    en: 'This position has no TP/SL resting on the exchange',
  },
  'tpsl-no-tp-sl-set': { zh: '未设止盈止损', en: 'No TP/SL set' },
  'tpsl-tp-triggered': { zh: '止盈已触发', en: 'TP triggered' },
  'tpsl-sl-triggered': { zh: '止损已触发', en: 'SL triggered' },
  'tpsl-awaiting-fill': { zh: '待成交', en: 'awaiting fill' },
  'tpsl-awaiting-fill-long': { zh: '等待成交', en: 'awaiting fill' },
  'tpsl-awaiting-fill-price': {
    zh: '等待成交 @ {price}',
    en: 'awaiting fill @ {price}',
  },
  'tpsl-filled-qty-filled': {
    zh: '已成交 {filled}/{qty}',
    en: '{filled}/{qty} filled',
  },
  'tpsl-exchange-has-triggered-protection-closing-order': {
    zh: '交易所已触发这条保护，代发的平仓单挂在 {price} 等待成交。它在交易所是一张普通委托，撤单或改价请到交易所 App 操作。',
    en: 'The exchange has triggered this protection; its closing order is resting at {price} awaiting a fill. On the exchange it is a regular order — cancel or reprice it in the exchange app.',
  },
  'tpsl-exchange-has-triggered-protection-closing-order-still': {
    zh: '交易所已触发这条保护，代发的平仓单还在等待成交。它在交易所是一张普通委托，撤单或改价请到交易所 App 操作。',
    en: 'The exchange has triggered this protection; its closing order is still awaiting a fill. On the exchange it is a regular order — cancel or reprice it in the exchange app.',
  },
  'tpsl-trailing-activates-v0-v1': {
    zh: '移动·激活 {v0}{v1}',
    en: 'Trailing · activates at {v0}{v1}',
  },
  'tpsl-break-even-floor-floor': {
    zh: '·保本线 {floor}',
    en: ' · break-even floor {floor}',
  },
  'tpsl-floor-break-even-floor': {
    zh: '{floor}（保本线）',
    en: '{floor} (break-even floor)',
  },
  'tpsl-includes-trailing': { zh: '·含移动', en: ' · includes trailing' },
  'tpsl-length-step-v1-v2-trailingmark': {
    zh: '{length} 档 {v1}~{v2}{trailingMark}',
    en: '{length} step(s), {v1}–{v2}{trailingMark}',
  },
  'tpsl-tp-v0-sl-v1': { zh: '止盈 {v0} / 止损 {v1}', en: 'TP {v0} / SL {v1}' },
  'tpsl-hoko-tp-v0-sl-v1': {
    zh: '平台 止盈 {v0} / 止损 {v1}',
    en: 'Hoko · TP {v0} / SL {v1}',
  },
  'tpsl-trigger-order-tp-v0-sl-v1': {
    zh: '计划委托 止盈 {v0} / 止损 {v1}',
    en: 'Trigger order · TP {v0} / SL {v1}',
  },
  'tpsl-hoko-part-monitored-fired-hoko-none': {
    zh: '「平台」段由本平台监控触发，交易所侧看不到这些挂单',
    en: 'The “Hoko” part is monitored and fired by Hoko — none of it is visible on the exchange',
  },
  'tpsl-trigger-order-part-rests-exchange-amend': {
    zh: '「计划委托」段是挂在交易所的触发单，在当前委托的「止盈止损」栏里撤改',
    en: 'The “Trigger order” part rests on the exchange — amend or cancel it under Open orders › TP/SL',
  },

  // —— Set TP/SL (options, attached per order) ——
  'tpsl-set-tp-sl': { zh: '设置止盈止损', en: 'Set TP/SL' },
  'tpsl-tp-sl': { zh: '止盈止损', en: 'TP/SL' },
  'tpsl-tp-sl-count': { zh: '止盈止损 {count}', en: 'TP/SL {count}' },

  // —— Custom rules form ——
  'tpsl-rises': { zh: '上涨', en: 'Rises' },
  'tpsl-falls': { zh: '下跌', en: 'Falls' },
  // The anchor explanation is now one sentence in the rule card's footnote
  // (after #325 replaced this table with a rule list, explaining both
  // sources sentence by sentence per "source in use" was longer and more
  // fragmented than a footnote).
  // Cross-contract legs print the converted absolute trigger price (Issue
  // #270 item 2): with only a percentage, a leg the user never touched would
  // shift wholesale as the underlying moves, with no number on screen.
  // `{label}参照 {price}` and `参照价暂不可用` are the two shared with the
  // 4c editor, at the end of this file (the #260 section).
  'tpsl-label-reference-price-trigger-trigger': {
    zh: '{label}参照 {price} · 触发价 ≈ {trigger}',
    en: '{label} reference {price} · trigger ≈ {trigger}',
  },
  'tpsl-label-reference-price-initial-stop-line': {
    zh: '{label}参照 {price} · 起始止损线 ≈ {line}',
    en: '{label} reference {price} · initial stop line ≈ {line}',
  },
  'tpsl-distance-works-out-trigger-price-0': {
    zh: '该幅度换算出的触发价 ≤ 0，这条腿挂不出来',
    en: 'That distance works out to a trigger price of 0 or less — this leg cannot be placed',
  },

  // —— Protection state ——
  'tpsl-not-set': { zh: '未设置', en: 'Not set' },

  // —— Amend / cancel ——
  'tpsl-monitoring': { zh: '监控中', en: 'Monitoring' },
  'tpsl-trigger-triggerprice': {
    zh: '触发价 {triggerPrice}',
    en: 'Trigger {triggerPrice}',
  },
  'tpsl-custom': { zh: '自定义…', en: 'Custom…' },

  // —— Conditional order amend ——
  'tpsl-amend-conditional-order': {
    zh: '修改条件单',
    en: 'Amend conditional order',
  },
  'tpsl-absolute-offset': { zh: '（绝对价差）', en: ' (absolute offset)' },
  'tpsl-already-active-activation-price-can-no': {
    zh: '（已激活，激活价不可再改）',
    en: ' (already active — the activation price can no longer be changed)',
  },
  'tpsl-ladder-step-ratios-cannot-changed-here': {
    zh: '阶梯档位比例不支持在这里修改（各档合计 = 100 是跨行的约束）。',
    en: 'Ladder step ratios cannot be changed here (the steps must total 100, which is a constraint across rows).',
  },
  'tpsl-save-changes': { zh: '保存修改', en: 'Save changes' },
  'tpsl-trigger-source-price-unavailable-direction': {
    zh: '取不到触发源的现价，无法判断到价方向，请稍后重试',
    en: 'Couldn’t read the trigger source’s current price to work out the direction. Try again shortly.',
  },

  // —— Perp position TP/SL ——
  'tpsl-protective-order-resting-right-now': {
    zh: '此刻挂着的那张保护单',
    en: 'the protective order resting right now',
  },
  'tpsl-take-profit-trigger': { zh: '止盈触发价', en: 'Take-profit trigger' },
  'tpsl-stop-loss-trigger': { zh: '止损触发价', en: 'Stop-loss trigger' },
  'tpsl-trigger-price-wrong-side': {
    zh: '触发价方向不对',
    en: 'Trigger price is on the wrong side',
  },
  'tpsl-amend': { zh: '确认改单', en: 'Amend' },
  'tpsl-placing': { zh: '挂出中…', en: 'Placing…' },

  // —— Trailing orders ——
  'tpsl-mark-v0': { zh: ' · 标记价 {v0}', en: ' · mark {v0}' },
  'tpsl-entry-v0': { zh: ' · 持仓均价 {v0}', en: ' · entry {v0}' },
  'tpsl-exceeds-position-size': {
    zh: '超出持仓数量',
    en: 'Exceeds the position size',
  },

  // —— In-flight order sync ——
  'tpsl-sync-progress': { zh: '同步进度', en: 'Sync progress' },
  'tpsl-partially-applied': { zh: '部分生效', en: 'Partially applied' },
  'tpsl-synced': { zh: '已同步', en: 'Synced' },
  'tpsl-failed-v0': { zh: '失败{v0}', en: 'failed{v0}' },
  'tpsl-error': { zh: '（{error}）', en: ' ({error})' },
  'tpsl-skipped-v0': { zh: '已跳过{v0}', en: 'skipped{v0}' },
  'tpsl-waiting': { zh: '等待中', en: 'Waiting' },
  'tpsl-retry-failures': { zh: '重试失败项', en: 'Retry the failures' },
  'tpsl-stop': { zh: '放弃', en: 'Stop' },
  'tpsl-which-orders-should-change-apply': {
    zh: '这次修改要应用到哪些订单？',
    en: 'Which orders should this change apply to?',
  },
  'tpsl-length-shown-all-count-still-synced': {
    zh: '（已展示 {length} 笔，同步的仍是全部 {count} 笔）',
    en: '({length} shown; all {count} are still synced)',
  },
  'tpsl-load-more-orders-flight': {
    zh: '加载更多在途订单',
    en: 'Load more orders in flight',
  },
  'tpsl-triggered-already-fired': {
    zh: ' {triggered} 笔已触发',
    en: ' {triggered} already fired',
  },
  'tpsl-tpslcanceled-had-protection-removed': {
    zh: ' {tpslCanceled} 笔已取消保护',
    en: ' {tpslCanceled} had protection removed',
  },
  'tpsl-nolegs-have-no-managed-legs': {
    zh: ' {noLegs} 笔无在管策略腿',
    en: ' {noLegs} have no managed legs',
  },
  'tpsl-exchangeattached-protected-exchange-side': {
    zh: ' {exchangeAttached} 笔保护在交易所侧',
    en: ' {exchangeAttached} are protected on the exchange side',
  },
  'tpsl-perpunsupported-perp-orders-flight-they-not': {
    zh: ' {perpUnsupported} 笔为在途永续委托（不会同步更新，新参数仅对新订单生效）',
    en: ' {perpUnsupported} are perp orders in flight (they are not updated; the new settings apply to new orders only)',
  },
  'tpsl-update-these-count-order-flight': {
    zh: '同步更新这 {count} 笔在途订单',
    en: 'Update these {count} order(s) in flight',
  },
  'tpsl-saving': { zh: '保存中…', en: 'Saving…' },
  'tpsl-new-orders-only-orders-flight-keep': {
    zh: '仅新订单生效（在途订单保持原参数）',
    en: 'New orders only (orders in flight keep their current settings)',
  },
  'tpsl-could-not-fetch-orders-flight': {
    zh: '无法获取在途订单',
    en: 'Could not fetch the orders in flight',
  },
  'tpsl-previous-sync-has-not-finished-check': {
    zh: '上一次同步还没结束，请先查看进度或放弃后重试',
    en: 'The previous sync has not finished — check its progress or give up on it first',
  },
  'tpsl-sync-has-finished-abandoned-cannot-retried': {
    zh: '该次同步已结束或已放弃，无法重试',
    en: 'That sync has finished or been abandoned and cannot be retried',
  },
  'tpsl-sync-has-finished': {
    zh: '该次同步已结束',
    en: 'That sync has finished',
  },
  'tpsl-operation-failed-please-try-again-shortly': {
    zh: '操作失败，请稍后重试',
    en: 'Operation failed, please try again shortly',
  },
  'tpsl-could-not-fetch-sync-progress': {
    zh: '无法获取同步进度',
    en: 'Could not fetch sync progress',
  },
  'tpsl-requeued': { zh: '已重新排队', en: 'Requeued' },
  'tpsl-sync-abandoned': { zh: '已放弃本次同步', en: 'Sync abandoned' },

  // —— Server-side reasons for attach / amend ——
  'tpsl-order-not-found-refresh-try-again': {
    zh: '未找到该委托，请刷新后重试',
    en: 'Order not found — refresh and try again',
  },
  'tpsl-not-option-order': {
    zh: '该委托不是期权委托',
    en: 'This is not an option order',
  },
  'tpsl-only-entry-orders-can-have-tp': {
    zh: '只有开仓委托可以设置止盈止损',
    en: 'Only entry orders can have TP/SL attached',
  },
  'tpsl-order-canceled-expired-so-tp-sl': {
    zh: '该委托已撤销或已过期，无法设置止盈止损',
    en: 'This order is canceled or expired, so TP/SL cannot be attached',
  },
  'tpsl-order-already-has-active-tp-sl': {
    zh: '该委托已有生效中的止盈止损（含已挂出的止盈/止损委托），请先取消再重设',
    en: 'This order already has active TP/SL (including orders already placed) — cancel it before setting a new one',
  },
  'tpsl-orders-tp-sl-rests-exchange-hoko': {
    zh: '该委托的止盈止损挂在交易所侧，本平台暂无法在其上叠加或接管；如需调整请到交易所处理，或撤销该委托后重新下单',
    en: "This order's TP/SL rests on the exchange, and Hoko cannot stack onto it or take it over. Adjust it on the exchange, or cancel the order and place it again.",
  },
  'tpsl-there-no-position-contract-any-more': {
    zh: '该合约已无持仓（可能刚被平掉），无法补挂',
    en: 'There is no position on this contract any more (it may have just been closed), so nothing can be attached',
  },
  'tpsl-lots-remaining-size-below-contracts-minimum': {
    zh: '该批次的剩余数量低于合约最小下单量，挂不出独立的保护单；可把它与相邻批次一起手动设置',
    en: "This lot's remaining size is below the contract's minimum order size, so no standalone protection order can be placed for it — set it together with an adjacent lot manually",
  },
  'tpsl-position-contract-just-changed-part-may': {
    zh: '该合约的仓位在刚才发生了变化（可能有部分平仓），请刷新仓位后再补挂',
    en: 'The position on this contract just changed (part of it may have been closed) — refresh positions and attach again',
  },
  'tpsl-exchange-side-position-could-not-read': {
    zh: '暂时读不到交易所侧仓位，为避免给已变动的仓位挂错保护，本次未挂出，请稍后重试',
    en: "The exchange-side position could not be read right now; nothing was attached so a changed position doesn't get the wrong protection — try again shortly",
  },
  'tpsl-position-contract-does-not-line-up': {
    zh: '该合约的仓位与本平台记录的开仓单对不上（可能有非本平台的平仓或建仓），请在委托行逐笔设置',
    en: 'The position on this contract does not line up with the entry orders Hoko recorded (there may have been opens or closes outside Hoko) — set it up order by order instead',
  },
  'tpsl-apply-all-positions-not-supported-yet': {
    zh: '暂不支持「应用到全部仓位」，请逐笔设置',
    en: '“Apply to all positions” is not supported yet — set it order by order',
  },
  'tpsl-part-position-not-opened-through-hoko': {
    zh: '该仓位有一部分不是经本平台建立的（成本价未知），无法按成本换算止盈止损；请对这部分逐笔设置或先平掉',
    en: 'Part of this position was not opened through Hoko, so its cost price is unknown and TP/SL cannot be derived from cost. Set that part order by order, or close it first.',
  },
  'tpsl-accounts-entry-lot-ledger-still-being': {
    zh: '该账户的建仓批次台账还在建立中（首次同步后约一分钟），请稍后重试或改用逐笔设置',
    en: "This account's entry-lot ledger is still being built (about a minute after the first sync) — try again shortly, or set it order by order",
  },
  'tpsl-no-matching-position-found-sync-try': {
    zh: '未找到对应持仓，请同步后重试',
    en: 'No matching position found — sync and try again',
  },
  'tpsl-no-usable-anchor-order-price-average': {
    zh: '缺少可用的换算锚点（委托价/成交均价），无法设置',
    en: 'No usable anchor (order price or average fill price), so this cannot be set',
  },
  'tpsl-tp-sl-orders-already-placed-flight': {
    zh: '止盈/止损委托已挂出在途，请先处理这些委托（或选择连同它们一起撤销）',
    en: 'TP/SL orders are already placed and in flight — deal with them first, or choose to cancel them along with this',
  },
  'tpsl-failed-cancel-tp-sl-orders-already': {
    zh: '撤销已挂出的止盈/止损委托失败（或该委托刚挂出、尚未拿到交易所单号），请稍后重试',
    en: 'Failed to cancel the TP/SL orders already placed (or one was just placed and has no exchange order id yet) — please try again shortly',
  },
  'tpsl-leg-just-changed-refresh-try-again': {
    zh: '该策略腿刚刚被改动过，请刷新后重试',
    en: 'This leg was just changed — refresh and try again',
  },
  'tpsl-leg-has-already-triggered-has-ended': {
    zh: '该策略腿已触发或已结束，无法修改',
    en: 'This leg has already been triggered or has ended and cannot be changed',
  },
  'tpsl-field-cannot-amended-staged-ratios-trigger': {
    zh: '该字段不支持修改（阶梯档位比例、触发源等请改用换绑）',
    en: 'This field cannot be amended — for staged ratios, trigger source and the like, switch the strategy instead',
  },
  'tpsl-trailing-tp-sl-already-active-so': {
    zh: '移动止盈止损已激活，激活价不可再改',
    en: 'The trailing TP/SL is already active, so the activation price can no longer be changed',
  },
  'tpsl-new-trigger-sits-side-would-fire': {
    zh: '新触发价落在会立刻触发的一侧（当前价已越过它），改上去会马上成交。请填到另一侧，或直接手动平仓',
    en: 'The new trigger sits on the side that would fire immediately (price has already crossed it), so it would fill at once. Put it on the other side, or close manually.',
  },
  'tpsl-nothing-changed': { zh: '没有任何改动', en: 'Nothing changed' },
  'tpsl-close-flight-contract-please-try-again': {
    zh: '该合约有平仓在途，请稍后重试',
    en: 'A close is in flight on this contract — please try again shortly',
  },
  'tpsl-tp-sl-just-fired-order-being': {
    zh: '止盈/止损刚刚触发，正在挂出委托，请等几秒后刷新重试',
    en: 'The TP/SL just fired and the order is being placed — wait a few seconds, refresh and try again',
  },
  'tpsl-operation-took-too-long-lock-released': {
    zh: '操作耗时过长、锁已被释放，已处理的部分保持不变，请刷新后重试剩余部分',
    en: 'The operation took too long and the lock was released. What was processed is unchanged — refresh and retry the rest.',
  },
  'tpsl-orders-tp-sl-being-changed-elsewhere': {
    zh: '该委托的止盈止损正在被另一处修改，请稍后重试',
    en: "This order's TP/SL is being changed elsewhere — please try again shortly",
  },
  'tpsl-service-busy-lock-service-unavailable-please': {
    zh: '服务繁忙（锁服务不可用），请稍后重试',
    en: 'Service busy (the lock service is unavailable), please try again shortly',
  },
  'tpsl-selected-strategy-does-not-apply-options': {
    zh: '所选策略不适用于期权，请重新选择',
    en: 'The selected strategy does not apply to options — pick another',
  },
  'tpsl-service-busy-please-try-again-shortly': {
    zh: '服务繁忙，请稍后重试',
    en: 'Service busy, please try again shortly',
  },
  'tpsl-operation-failed-v0-please-try-again': {
    zh: '操作失败{v0}，请稍后重试',
    en: 'Operation failed{v0}, please try again shortly',
  },
  // #1479: one tier of a staged leg skipped while the other tiers were placed
  'tpsl-take-profit-tier-v0-trigger-already-crossed': {
    zh: '第 {v0} 档止盈触发价已越过现价，未挂',
    en: 'Take-profit tier {v0} not placed: its trigger price has already been crossed',
  },
  'tpsl-stop-loss-tier-v0-trigger-already-crossed': {
    zh: '第 {v0} 档止损触发价已越过现价，未挂',
    en: 'Stop-loss tier {v0} not placed: its trigger price has already been crossed',
  },
  'tpsl-take-profit-tier-v0-trigger-invalid': {
    zh: '第 {v0} 档止盈触发价算出来不大于 0，未挂',
    en: 'Take-profit tier {v0} not placed: its trigger price works out to zero or below',
  },
  'tpsl-stop-loss-tier-v0-trigger-invalid': {
    zh: '第 {v0} 档止损触发价算出来不大于 0，未挂',
    en: 'Stop-loss tier {v0} not placed: its trigger price works out to zero or below',
  },

  // —— Action results ——
  'tpsl-updated': { zh: '已修改', en: 'Updated' },
  // —— Strategy management page ——
  'tpsl-legsign-value-close-ratio-compact': {
    zh: '{legSign}{value}%平{ratio}%',
    en: '{legSign}{value}% close {ratio}%',
  },
  'tpsl-stop-distance-must-under-100': {
    zh: '止损幅度需小于 100%',
    en: 'The stop distance must be under 100%',
  },
  'tpsl-take-profit-distance': { zh: '止盈幅度', en: 'Take-profit distance' },
  'tpsl-stop-loss-distance': { zh: '止损幅度', en: 'Stop-loss distance' },
  'tpsl-trigger-price-source': { zh: '触发价格源', en: 'Trigger price source' },
  'tpsl-favorable': { zh: '有利', en: 'favorable' },
  'tpsl-adverse': { zh: '不利', en: 'adverse' },
  'tpsl-checking-orders-flight': {
    zh: '正在确认在途订单，请稍候…',
    en: 'Checking orders in flight…',
  },
  'tpsl-could-not-check-orders-flight-try': {
    zh: '无法确认在途订单，请重试后再保存',
    en: 'Could not check orders in flight — try again before saving',
  },
  'tpsl-perpinflight-perp-order-flight-not-updated': {
    zh: '{perpInflight} 笔在途永续委托不会同步更新，新参数仅对新订单生效',
    en: '{perpInflight} perp order(s) in flight are not updated; the new settings apply to new orders only',
  },
  'tpsl-edit-name': { zh: '编辑「{name}」', en: 'Edit “{name}”' },
  'tpsl-new-tp-sl-strategy': {
    zh: '新建止盈止损策略',
    en: 'New TP/SL strategy',
  },
  // —— The "new" entry dropdown: product type branches at the entry (see
  // NewTemplateMenu) ——
  // —— Perp TP/SL strategy form (frontend-only for now) ——
  'tpsl-staged-tp-sl': { zh: '分批止盈止损', en: 'Staged TP/SL' },
  'tpsl-trailing-tp-sl': { zh: '移动止盈止损', en: 'Trailing TP/SL' },
  // The ⓘ for each of the three tabs
  // The trailing TP/SL tab compares against the activation price; the name
  // follows the scenario
  // "触发条件" (Trigger condition) isn't written again here: option.ts already
  // has it (the option conditional orders table's column header, translated
  // 'Trigger'). Writing the same Chinese twice means the later-loaded copy
  // silently overwrites the earlier — this table comes after option in
  // messages/index.ts, so that table's column header would widen with it
  'tpsl-trigger-condition-basis': {
    zh: '触发条件口径',
    en: 'Trigger condition basis',
  },
  // These three are translated short for a reason: they sit in an inline
  // dropdown within one cell, with room needed on the right for the value
  // and unit; on a 375px English UI "Price change" would squeeze the input
  // to zero width
  'tpsl-change': { zh: '涨跌幅', en: 'Change' },
  'tpsl-return': { zh: '收益率', en: 'Return' },
  'tpsl-pnl': { zh: '盈亏', en: 'P&L' },
  'tpsl-retracement': { zh: '回调幅度', en: 'Retracement' },
  'tpsl-activation-move': { zh: '激活幅度', en: 'Activation move' },
  'tpsl-strategy-name': { zh: '策略名称', en: 'Strategy name' },
  'tpsl-save-strategy': { zh: '保存策略', en: 'Save strategy' },
  'tpsl-new-strategy': { zh: '+ 新建策略', en: '+ New strategy' },
  'tpsl-no-tp-sl-strategies-yet': {
    zh: '还没有止盈止损策略',
    en: 'No TP/SL strategies yet',
  },
  'tpsl-break-even-stops-staged-tp-sl': {
    zh: '支持保本止损、阶梯止盈止损与移动止盈止损，保存后可在下单面板直接选用',
    en: 'Break-even stops, staged TP/SL and trailing TP/SL are all supported. Once saved, pick them straight from the order panel.',
  },
  'tpsl-create-first-strategy': {
    zh: '新建第一个策略',
    en: 'Create your first strategy',
  },
  'tpsl-default': { zh: '默认', en: 'Default' },
  'tpsl-set-default': { zh: '设为默认', en: 'Set as default' },
  'tpsl-edit': { zh: '编辑', en: 'Edit' },
  'tpsl-delete': { zh: '删除', en: 'Delete' },
  'tpsl-currently-default-strategy-after-deleting-there': {
    zh: ' 该策略当前为默认策略，删除后将没有默认策略。',
    en: ' This is currently the default strategy — after deleting it there will be no default.',
  },
  'tpsl-deleting': { zh: '删除中…', en: 'Deleting…' },
  'tpsl-delete-confirm': { zh: '确定删除', en: 'Delete' },
  // —— Per-tier PnL estimates (the order panel's strategy detail sheet) ——
  'tpsl-take-profit-total': { zh: '止盈合计', en: 'Take-profit total' },
  'tpsl-stop-loss-total': { zh: '止损合计', en: 'Stop-loss total' },
  'tpsl-fees-not-included': { zh: '不含手续费', en: 'Fees not included' },

  // —— Whole sentences with embedded links / values ——
  'tpsl-trigger-prices-estimated-from-current-order': {
    zh: '触发价按当前委托价与行情估算，以下单成交时的实际参照价为准 · 需要不同参数请到策略管理页调整{v0}',
    en: 'Trigger prices are estimated from the current order price and market data; the reference price at the moment of the fill is what counts · to change the parameters, edit them on the strategy page{v0}',
  },
  'tpsl-retracement-v0-v1': {
    zh: '回撤幅度{v0}{v1}',
    en: 'Retracement {v0}{v1}',
  },
  'tpsl-v0-leg': { zh: '{v0} 条策略腿', en: '{v0} leg(s)' },
  'tpsl-tick-size-v0-change-smaller-than': {
    zh: '最小变动价位 {v0}，不足一档的改动会被对齐回原值。',
    en: 'Tick size {v0} — a change smaller than one tick snaps back to the original value.',
  },
  'tpsl-v0-total-processed-v2': {
    zh: '已处理 {v0} / 共 {total}{v2}',
    en: '{v0} of {total} processed{v2}',
  },
  'tpsl-v0-order-flight-currently-protected-strategy': {
    zh: '当前有 {v0} 笔在途订单正按这个策略保护{v1}',
    en: '{v0} order(s) in flight are currently protected by this strategy{v1}',
  },
  'tpsl-excludedtotal-more-excluded-from-sync-v1': {
    zh: '另有 {excludedTotal} 笔不参与同步：{v1}{v2}{v3}{v4}{v5}。',
    en: '{excludedTotal} more are excluded from the sync: {v1}{v2}{v3}{v4}{v5}.',
  },
  'tpsl-saving-moves-from-v-v0-v': {
    zh: '保存后版本 v{v0} → v{v1}，历史订单仍按下单时版本归因',
    en: 'Saving moves it from v{v0} to v{v1}; past orders stay attributed to the version they were placed under',
  },
  'tpsl-my-strategies-v0': { zh: '我的策略{v0}', en: 'My strategies{v0}' },
  'tpsl-delete-v0': { zh: '确认删除「{v0}」？', en: 'Delete “{v0}”?' },
  'tpsl-order-panel-stops-offering-tp-sl': {
    zh: '删除后下单面板不再展示该策略；历史订单的止盈止损归因不受影响。{v0}',
    en: 'The order panel stops offering it. TP/SL attribution on past orders is unaffected.{v0}',
  },
  'tpsl-once-saved-strategy-can-picked-straight': {
    zh: '策略保存后可在对应品类的下单面板直接选用 · 期权面板会按当前委托价预览各腿触发价，交易所挂不出的执行方式由平台侧监控执行 · 永续策略随主单挂到交易所，触发价按标记价',
    en: "Once saved, a strategy can be picked straight from the order panel for its instrument type · the options panel previews each leg's trigger price from the current order price, and execution styles the exchange cannot host are monitored by Hoko · perp strategies go to the exchange with the main order, with triggers derived from the mark price",
  },
  // —— Position protection leg list (ListPane in
  // perp-position-tpsl-dialog) ——
  'tpsl-count-leg': { zh: '{count} 条 ›', en: '{count} leg(s) ›' },
  // Right end of the small protection-leg line on position cards: with no
  // legs at all, tapping opens the attach form
  'tpsl-set': { zh: '设置 ›', en: 'Set ›' },
  'tpsl-loading': { zh: '读取中…', en: 'Loading…' },
  'tpsl-cannot-canceled-alone': {
    zh: '不可单独撤销',
    en: 'Cannot be canceled alone',
  },
  'tpsl-v0-does-not-allow-canceling-protection': {
    zh: '{v0}不支持单独撤销随主单挂出的保护单（交易所侧限制，实测撤销请求一律被拒）。可以改价；要去掉它，平仓时它会自动消失。',
    en: '{v0} does not allow canceling a protection order that was attached to the main order — every cancel request is refused. You can still edit its price, and it disappears on its own when the position closes.',
  },
  'tpsl-couldnt-read-protection-legs-from-exchange': {
    zh: '没读到交易所侧的保护腿（不等于没有）。请先同步，或到交易所侧确认。',
    en: "Couldn't read protection legs from the exchange — which is not the same as having none. Sync first, or check on the exchange.",
  },
  'tpsl-trailing': { zh: '移动', en: 'Trailing' },
  'tpsl-break-even-floor-v0': {
    zh: '保本线 {v0}',
    en: 'Break-even floor {v0}',
  },
  'tpsl-canceling-takes-protection-off-immediately-leaving': {
    zh: '撤销后这条保护立即失效，仓位在该方向上不再有保护。',
    en: 'Canceling takes this protection off immediately, leaving the position unprotected in that direction.',
  },
  'tpsl-cancel': { zh: '确认撤销', en: 'Cancel it' },
  'tpsl-protection-order-submitted-main-order-placed': {
    zh: '随主单申报或在交易所 App 里挂的保护单，由交易所撮合触发。',
    en: 'A protection order submitted with the main order or placed in the exchange app; the exchange fires it.',
  },
  // —— Trailing ——
  'tpsl-callback': { zh: '回撤', en: 'Callback' },
  // —— Platform legs awaiting activation (#440: attached to unfilled orders,
  // not counted as position protection) ——
  'tpsl-awaiting-entry-fill-count': {
    zh: '等上岗（{count} 条）',
    en: 'Awaiting entry fill ({count})',
  },
  'tpsl-these-tp-sl-legs-belong-orders': {
    zh: '这些止盈止损挂在还没成交的委托上：只保护那张单成交出来的那部分，对当前仓位不起作用；委托撤销时随之作废。',
    en: 'These TP/SL legs belong to orders that have not filled yet. They only protect what those orders fill, not the current position, and are dropped if the order is canceled.',
  },
  'tpsl-takes-effect-once-order-side-price': {
    zh: '随委托 {side} {price} × {qty} 成交后生效',
    en: 'Takes effect once the order {side} {price} × {qty} fills',
  },
  'tpsl-takes-effect-once-trigger-order-cond': {
    zh: '随计划委托 {cond}{side} 触发并成交后生效',
    en: 'Takes effect once the trigger order {cond}{side} fires and fills',
  },
  'tpsl-count-more-take-effect-once-their': {
    zh: '（另有 {count} 条随委托成交后生效）',
    en: ' ({count} more take effect once their orders fill)',
  },
  'tpsl-count-more-take-effect-once-their-orders': {
    zh: '另有 {count} 条随委托成交后生效',
    en: '{count} more take effect once their orders fill',
  },
  // —— Cancel acks ——
  'tpsl-done-protective-leg-canceled': {
    zh: '已撤销 {done} 条保护腿',
    en: '{done} protective leg(s) canceled',
  },
  // —— Exchange-side group rows in the "止盈止损" (TP/SL) tab
  // (PlanTpslGroupRow / AmendPlanTpslGroupDialog) ——
  'tpsl-done-protective-leg-amended': {
    zh: '已改 {done} 条保护腿',
    en: '{done} protective leg(s) amended',
  },
  'tpsl-they-one-set-reduce-only-trigger': {
    zh: '它们是同一次补挂落下的一组只减仓计划委托，撤销后这个仓位在这些方向上都不再有交易所侧保护。',
    en: 'They are one set of reduce-only trigger orders attached in a single step. Once canceled, this position has no exchange-side protection in those directions.',
  },
  'tpsl-pair-reduce-only-trigger-orders-attached': {
    zh: '这是同一次补挂落下的一对只减仓计划委托，在交易所侧是两张单，各自原生改单。',
    en: 'This is a pair of reduce-only trigger orders attached in a single step. On the exchange they are two orders, each amended natively.',
  },
  'tpsl-reduce-only-trigger-order-amended-natively': {
    zh: '这是一张只减仓的计划委托，原生改单。',
    en: 'This is a reduce-only trigger order, amended natively.',
  },
  'tpsl-change-under-one-tick': {
    zh: '改动不足一档',
    en: 'Change is under one tick',
  },
  'tpsl-failed-leg-not-updated-see-message': {
    zh: '{failed} 条没改上（原因见提示），其余已保存',
    en: '{failed} leg(s) were not updated (see the message for why); the rest were saved',
  },
  'tpsl-legs-outcome-unknown-refreshed': {
    zh: '{unknown} 条改单结果未知（交易所超时，可能已经改上），已刷新列表，请核对后再操作',
    en: '{unknown} leg(s) have an unknown amend outcome (exchange timeout — may already be updated); the list has been refreshed, check it before acting again',
  },
  'tpsl-legs-not-updated-and-unknown': {
    zh: '{failed} 条没改上（原因见提示），{unknown} 条结果未知（可能已经改上），已刷新列表，请核对后再操作',
    en: '{failed} leg(s) were not updated (see the message for why) and {unknown} have an unknown outcome (may already be updated); the list has been refreshed, check it before acting again',
  },
  'tpsl-n-legs': { zh: '{n} 条腿', en: '{n} legs' },
  'tpsl-only-legs-edited-submitted-rest-left': {
    zh: '只提交你改过的那几条，其余腿原封不动。',
    en: 'Only the legs you edited are submitted; the rest are left untouched.',
  },
  'tpsl-done-canceled-failed-could-not-canceled': {
    zh: '已撤销 {done} 条，另 {failed} 条撤不掉（多半是刚好触发了）',
    en: '{done} canceled; {failed} could not be canceled (most likely they just triggered)',
  },
  /**
   * i18n-keep — perp TP/SL strategy form, redesigned version (retired):
   * TP / SL each pick their own shape
   *
   * The entries in this section **have no call sites, on purpose**: existing
   * strategies still hold data saved through this form, and later we'll
   * either restore this entry or write a migration — both need these
   * translations to compare against the source text.
   *
   * `i18n-keep` is for `tests/web-i18n-orphan-keys.test.ts`: that check fails
   * on unreferenced keys in the dictionary, and skips keys from this marker
   * up to the next section comment. To keep other entries, add the same
   * marker **and state the reason** — the reason is the marker's real
   * content; without it the next person will just delete the section.
   */
  'tpsl-futures-tp-sl-strategy-new': {
    zh: '+ 合约止盈止损策略（新版）',
    en: '+ Futures TP/SL strategy (new)',
  },
  'tpsl-new-futures-tp-sl-strategy': {
    zh: '新建合约止盈止损策略',
    en: 'New futures TP/SL strategy',
  },
  'tpsl-pick-form-take-profit-stop-loss': {
    zh: '止盈与止损各自选形态，策略里只存相对量，下单时按开仓价换算成触发价。',
    en: 'Pick a form for the take-profit and the stop-loss separately. A strategy stores only relative values; trigger prices are derived from the entry price at order time.',
  },
  'tpsl-one-trigger-price-type-whole-strategy': {
    zh: '整份策略共用一个触发价类型。最新价即最新成交价，最容易对上盘口；标记价与指数价抗插针。',
    en: 'One trigger price type for the whole strategy. Last price is the last traded price and matches the order book most directly; mark and index prices resist wicks.',
  },
  'tpsl-take-profit-plan': { zh: '止盈方案', en: 'Take-profit plan' },
  'tpsl-stop-loss-plan': { zh: '止损方案', en: 'Stop-loss plan' },
  'tpsl-none': { zh: '不设', en: 'None' },
  'tpsl-single': { zh: '单档', en: 'Single' },
  'tpsl-staged': { zh: '分批', en: 'Staged' },
  'tpsl-max-slippage-legacy': { zh: '最大滑点', en: 'Max slippage' },
  'tpsl-after-trigger-limit-order-placed-max-slippage': {
    zh: '触发后按「触发价 ± 最大滑点」挂限价单，往容易成交的方向让。填 0 即按触发价挂。',
    en: 'After the trigger, a limit order is placed at trigger price ± max slippage, toward the side that fills more easily. 0 places it at the trigger price.',
  },
  'tpsl-trailing-take-profit-must-activate-first': {
    zh: '移动止盈先要「激活」：下单时按开仓均价把这里的条件换算成激活价，价格达到它之后才开始跟踪；此后价格从最高点回撤达到回调幅度即市价离场。',
    en: 'A trailing take-profit must activate first: at order time this condition becomes an activation price anchored on the entry price, and tracking starts once the price reaches it. From then on, a pullback from the peak equal to the retracement exits at market.',
  },
  'tpsl-starts-following-soon-order-fills-no': {
    zh: '成交后立即跟随，不设激活条件',
    en: 'Starts following as soon as the order fills; no activation condition',
  },
  'tpsl-break-even-move-stop-loss-entry': {
    zh: '保本：首档止盈触发后，把止损移到保本价（开仓价加上开仓和平仓的手续费）',
    en: 'Break-even: after the first take-profit step fires, move the stop-loss to the break-even price (entry price plus the opening and closing fees)',
  },
  'tpsl-only-when-take-profit-staged': {
    zh: '（仅止盈为分批时可用）',
    en: '(only when the take-profit is staged)',
  },
  'tpsl-which-legs-take-effect-order-itself': {
    zh: '挂单阶段哪些腿能随单生效',
    en: 'Which legs take effect with the order itself',
  },
  'tpsl-order': { zh: '随单生效', en: 'With the order' },
  'tpsl-placed-after-fill': { zh: '成交后补挂', en: 'Placed after fill' },
  'tpsl-enter-strategy-name': {
    zh: '请填写策略名称',
    en: 'Enter a strategy name',
  },
  'tpsl-set-least-one-take-profit-stop': {
    zh: '止盈与止损至少设一项',
    en: 'Set at least one of take-profit or stop-loss',
  },
  'tpsl-retracement-required': {
    zh: '回调幅度必填',
    en: 'Retracement is required',
  },
  'tpsl-label-trigger-condition-required': {
    zh: '{label}的触发条件必填',
    en: 'The {label} trigger condition is required',
  },
  'tpsl-every-label-step-needs-trigger-condition': {
    zh: '{label}每一档的触发条件与平仓比例都要填',
    en: 'Every {label} step needs a trigger condition and a close ratio',
  },
  'tpsl-label-step-close-ratios-must-add': {
    zh: '{label}各档平仓比例合计须为 100%',
    en: '{label} step close ratios must add up to 100%',
  },
  'tpsl-break-even-only-available-staged-take': {
    zh: '保本只在止盈为分批时可用',
    en: 'Break-even is only available with a staged take-profit',
  },
  // —— TP/SL strategy form, rule list version (template-form-v3-sheet, plan
  // 2b; shared by options and perps) ——
  // Options and perps share one form (template-form-v3-sheet): product type
  // dropdown + frontend lowering for options
  'tpsl-strategy-type': { zh: '策略类型', en: 'Strategy type' },
  'tpsl-strategys-market-cannot-changed-after-creation': {
    zh: '策略的适用品类创建后不可更改；要换品类请新建一份',
    en: 'A strategy’s market cannot be changed after creation — create a new one for the other market',
  },
  'tpsl-one-rule-one-sentence-scale-out': {
    zh: '一条规则 = 一句话。想分批离场就多加几条固定规则；策略里只存相对量，下单时按开仓权利金（或所选触发源）换算成触发价。',
    en: 'One rule is one sentence. To scale out, add several fixed rules. A strategy stores only relative values; trigger prices are derived from the entry premium (or the chosen trigger source) at order time.',
  },
  // What each source means is explained by the ⓘ to the right of the
  // dropdown for the selected item (Issue #295); only the field's own facts
  // remain here, with no side-by-side "which source fits better" note
  'tpsl-whole-strategy-shares-one-trigger-price': {
    zh: '整份策略共用一个触发价格源，两条腿不能各选各的。',
    en: 'The whole strategy shares one trigger price source; the two legs cannot each pick their own.',
  },
  'tpsl-use-default-strategy-options-orders': {
    zh: '设为期权下单的默认策略',
    en: 'Use as the default strategy for options orders',
  },
  'tpsl-strategy-uses-settings-form-no-longer': {
    zh: '这份策略含本表单不再支持的设置（盈亏比触发、委托触发或两腿不同触发价格源），已按空表单打开；保存会整份换成下面填的规则。',
    en: 'This strategy uses settings this form no longer supports (risk/reward trigger, order trigger, or different trigger price sources per leg), so it opened as a blank form; saving replaces the whole strategy with the rules below.',
  },
  'tpsl-break-even-requires-option-mark-price': {
    zh: '保本要求触发价格源为期权标记价：标的源的触发价与保本价没有可比性',
    en: 'Break-even requires the option mark price as the trigger source: underlying-based trigger prices cannot be compared with the break-even price',
  },
  'tpsl-example-long-option-entry-premium-entry': {
    zh: '举例：买入期权，开仓权利金 {entry}',
    en: 'Example: long an option, entry premium {entry}',
  },
  'tpsl-title-trailing-stop-follows-high-same': {
    zh: '{title}（移动止损同样跟最高点）',
    en: '{title} (a trailing stop follows the high the same way)',
  },
  'tpsl-title-stop-loss-pct-price': {
    zh: '{title}，止损 −{pct}%（{price}）',
    en: '{title}, stop-loss −{pct}% ({price})',
  },
  'tpsl-retracement-must-greater-than-0-less': {
    zh: '回调幅度需大于 0 且小于 100%',
    en: 'Retracement must be greater than 0 and less than 100%',
  },
  'tpsl-one-rule-one-sentence-scale-out-add': {
    zh: '一条规则 = 一句话。想分批离场就多加几条固定规则；策略里只存相对量，下单时按开仓价换算成触发价。',
    en: 'One rule is one sentence. To scale out, add several fixed rules. A strategy stores only relative values; trigger prices are derived from the entry price at order time.',
  },
  'tpsl-e-g-swing-40-30-30': {
    zh: '如：波段 40/30/30',
    en: 'e.g. Swing 40/30/30',
  },
  'tpsl-use-default-strategy-futures-orders': {
    zh: '设为合约下单的默认策略',
    en: 'Use as the default strategy for futures orders',
  },
  'tpsl-no-take-profit-rules-yet': {
    zh: '还没有止盈规则',
    en: 'No take-profit rules yet',
  },
  'tpsl-no-stop-loss-rules-yet': {
    zh: '还没有止损规则',
    en: 'No stop-loss rules yet',
  },
  'tpsl-total-close-cover': {
    zh: '累计平仓 {cover}%',
    en: 'Total close {cover}%',
  },
  'tpsl-total-cover-whichever-triggers-first-closes': {
    zh: '合计 {cover}%：先触发的按自己的比例平，仓位平完后其余规则不再执行',
    en: 'Total {cover}%: whichever triggers first closes its own share; once the position is closed, the remaining rules do nothing',
  },
  'tpsl-fixed': { zh: '+ 固定', en: '+ Fixed' },
  'tpsl-add-trailing': { zh: '+ 移动', en: '+ Trailing' },
  'tpsl-break-even': { zh: '+ 保本', en: '+ Break-even' },
  'tpsl-delete-rule': { zh: '删除规则', en: 'Delete rule' },
  // Connecting words in sentences: values and dropdowns are embedded in the
  // text, and these segments are the glue between them
  'tpsl-when': { zh: '当', en: 'When' },
  'tpsl-moves-dir-direction': {
    zh: '向{dir}方向达',
    en: 'moves in the {dir} direction by',
  },
  'tpsl-use': { zh: '时，以', en: ', use a' },
  // #1640: the max slippage cell right after a limit exec; {label} is
  // `tpsl-max-slippage`, {input} the number cell together with its "%" and
  // ⓘ (one nowrap unit, so there is no separate placeholder for the ⓘ)
  'tpsl-sentence-max-slippage': {
    zh: '（{label} {input}）',
    en: ' ({label} {input})',
  },
  'tpsl-order-close': { zh: '平掉', en: 'order to close' },
  'tpsl-position': { zh: '% 仓位', en: '% of the position' },
  'tpsl-start-trailing-when-pulls-back-from': {
    zh: '后开始跟踪，从最优价格按',
    en: ', start trailing; when it pulls back from the best price by',
  },
  'tpsl-close-market': { zh: '时市价平掉', en: ', close at market' },
  'tpsl-trailing-close-ratio-suffix': {
    zh: ' 平仓 {ratio}%',
    en: ', close {ratio}%',
  },
  'tpsl-trail-from-entry-retrace-trailingoffset': {
    zh: '从开仓价起跟踪 回撤 {trailingOffset}%',
    en: 'Trail from entry, retrace {trailingOffset}%',
  },
  'tpsl-initial-stop-line': { zh: '起始止损线', en: 'Initial stop line' },
  'tpsl-trailing-sl-from-entry-retrace-trailingoffset': {
    zh: '移动止损 从开仓价起跟踪 回调{trailingOffset}%',
    en: 'Trailing SL from entry, retrace {trailingOffset}%',
  },
  'tpsl-trailing-from-entry-retrace-cb-cbunit': {
    zh: '移动 从开仓价起跟踪 回撤{cb}{cbUnit} 平{ratio}%',
    en: 'Trailing from entry, retrace {cb}{cbUnit}, close {ratio}%',
  },
  'tpsl-trail-from-entry-price-when-pulls': {
    zh: '从开仓价起跟踪，从最优价格按',
    en: 'Trail from the entry price; when it pulls back from the best price by',
  },
  'tpsl-retracement-basis': { zh: '回调口径', en: 'Retracement basis' },
  'tpsl-activation-basis': { zh: '激活条件口径', en: 'Activation basis' },
  'tpsl-ratio-bare': { zh: '比例', en: 'ratio' },
  'tpsl-spread': { zh: '价差', en: 'spread' },
  'tpsl-after-first-take-profit-fills-move': {
    zh: '首批止盈成交后，把上面的止损线移到保本价（开仓价加上开仓和平仓的手续费）',
    en: 'After the first take-profit fills, move the stop-loss above to the break-even price (entry price plus the opening and closing fees)',
  },
  'tpsl-at-most-fixed-rules-per-side': {
    zh: '每侧最多 {n} 条固定规则（分批最多 {n} 档）',
    en: 'At most {n} fixed rules per side (up to {n} staged exits)',
  },
  'tpsl-stop-loss-fixed-or-trailing-not-both': {
    zh: '止损侧固定规则与移动规则只能二选一',
    en: 'The stop-loss side takes either fixed rules or a trailing rule, not both',
  },
  'tpsl-one-trailing-rule-per-side': {
    zh: '每侧只能有一条移动规则',
    en: 'Only one trailing rule per side',
  },
  'tpsl-staged-stop-loss-always-market': {
    zh: '止损分批时一律市价执行：急跌中限价单可能追不上，挂着不成交就等于没有止损',
    en: 'Staged stop-losses always execute at market: in a fast drop a limit order may never fill, which is the same as having no stop',
  },
  'tpsl-scope-switch-basis-cleared': {
    zh: '期权只支持按涨跌幅触发、按比例回撤：{n} 处收益率 / 盈亏额 / 价差的数值已清空，请按涨跌幅重填',
    en: 'Options only support % change triggers and ratio callbacks: {n} ROI / PnL / spread value(s) were cleared — re-enter them as % change',
  },
  'tpsl-choose-basis': { zh: '请选择', en: 'Choose' },
  'tpsl-break-even-no-remaining-position': {
    zh: '止盈会一次平完（或已没有止盈），没有剩余仓位可保，这条保本规则不会生效',
    en: 'The take-profit closes the whole position (or there is none), so nothing is left to protect and this break-even rule will not take effect',
  },
  'tpsl-break-even-needs-take-profit-first': {
    zh: '保本靠「首批止盈成交」触发，要先有一条止盈规则才能加。',
    en: 'Break-even is triggered by the first take-profit fill, so add a take-profit rule first.',
  },
  'tpsl-break-even-tp-closes-all-add': {
    zh: '止盈会一次平完，没有剩余仓位可保：把止盈的平仓比例调到 100% 以下，或再加一条止盈。',
    en: 'The take-profit closes the whole position, so nothing is left to protect: set its close ratio below 100%, or add another take-profit.',
  },
  'tpsl-identical-activation-retracement-another-trailing-rule': {
    zh: '与同侧另一条移动规则的激活条件、回调幅度完全相同，两条会在同一刻一起触发——等于一条规则拆成了两条。',
    en: 'Identical activation and retracement to another trailing rule on this side: both fire at the same moment, which is one rule split in two.',
  },
  'tpsl-identical-trigger-another-rule-side-both': {
    zh: '与同侧另一条规则的触发条件完全相同，两条会在同一刻一起触发。若想分批离场，请把触发幅度错开。',
    en: 'Identical trigger to another rule on this side: both fire at the same moment. To scale out, stagger the trigger moves.',
  },
  'tpsl-spread-retracement-absolute-price-must-entered': {
    zh: '价差回撤是绝对价差（计价币），不随合约换算：500 USDT 对 BTC 合理，对低价币可能比价格本身还大，那一笔下单会被拒。策略里的移动规则恒由本平台监控执行。',
    en: 'A spread retracement is an absolute price gap in the quote currency and does not scale with the contract: 500 USDT suits BTC but may exceed a low-priced coin’s whole price, and that order will be rejected. Trailing rules in a strategy are always executed by platform-side monitoring.',
  },
  'tpsl-there-already-break-even-rule-one': {
    zh: '已经有一条保本规则了。一份策略最多一条——它只是把止损线移到保本价，移两次没有意义。',
    en: 'There is already a break-even rule. One per strategy: it only moves the stop-loss to the break-even price, and moving it twice means nothing.',
  },
  // ⓘ worked examples
  'tpsl-enter-values-see-worked-example-here': {
    zh: '填入数值后这里会给出换算示例',
    en: 'Enter the values to see a worked example here',
  },
  'tpsl-template-stores-only-relative-values-another': {
    zh: '模板里只存相对量。换个合约、换个开仓价，触发价按同样的百分比重新换算——所以同一份策略能反复套用。',
    en: 'The template stores only relative values. On another contract or entry price the trigger is recomputed from the same percentage, which is why one strategy can be reused.',
  },
  'tpsl-example-long-entry-entry': {
    zh: '举例：做多，开仓价 {entry}',
    en: 'Example: long, entry {entry}',
  },
  'tpsl-position-goes-from-before-after': {
    zh: '，仓位从 {before}% 降到 {after}%',
    en: ', position goes from {before}% to {after}%',
  },
  'tpsl-profit': { zh: '盈利', en: 'profit' },
  'tpsl-loss': { zh: '亏损', en: 'loss' },
  'tpsl-unrealized-pl-position-reaches-v-quote': {
    zh: '这笔仓位的浮动{pl} 达到 {v} {quote} → {exec}平掉 {ratio}% 仓位{tail}',
    en: 'Unrealized {pl} on this position reaches {v} {quote} → {exec} close {ratio}%{tail}',
  },
  'tpsl-pnl-basis-uses-actual-position': {
    zh: '盈亏口径按仓位实际盈亏计，与开仓价、杠杆都无关；换个仓位大小，触发的时点会跟着变。',
    en: 'The P&L basis uses the actual position P&L, independent of entry price and leverage; a different position size changes when it triggers.',
  },
  'tpsl-lev-leverage-v-return-move-price': {
    zh: '{lev}× 杠杆下，收益率 {v}% ≈ 价格走 {move}%',
    en: 'At {lev}× leverage, a {v}% return ≈ a {move}% price move',
  },
  'tpsl-price-reaches-price-sign-move-exec': {
    zh: '价格走到 {price}（{sign}{move}%）→ {exec}平掉 {ratio}% 仓位{tail}',
    en: 'Price reaches {price} ({sign}{move}%) → {exec} close {ratio}%{tail}',
  },
  'tpsl-limit-order-placed-near-price-extreme': {
    zh: '限价单挂在 {price} 附近，极端行情下可能挂不掉',
    en: 'A limit order is placed near {price}; in extreme markets it may not fill',
  },
  'tpsl-limit-order-max-slippage-near-price': {
    zh: '按最大滑点 {v}% 挂限价单，约 {price}，极端行情下可能挂不掉',
    en: 'The limit order is placed {v}% max slippage away, at about {price}; in extreme markets it may not fill',
  },
  'tpsl-activation-only-start-trailing-now-switch': {
    zh: '激活只是「从此刻开始跟踪」的开关，它本身不是触发价。跟踪开始后，每出现一个更优的价格就按「最优价 ×（1 − 回调幅度）」重算一次触发线——线只朝有利方向走，不会退回去。',
    en: 'Activation is only the “start trailing now” switch, not a trigger price. Once trailing, every new best price recomputes the trigger line as best price × (1 − retracement). The line only moves in your favour and never retreats.',
  },
  'tpsl-trigger-price-moves-market': {
    zh: '触发价会跟着行情动',
    en: 'The trigger price moves with the market',
  },
  'tpsl-active-from-entry-stop-line-starts': {
    zh: '开仓即生效：止损线从「开仓价 ×（1 − 回调幅度）」起步，之后每出现一个更高的价格就按「最高价 ×（1 − 回调幅度）」往上抬——线只朝有利方向走，不会退回去。',
    en: 'Active from entry: the stop line starts at entry price × (1 − retracement), then every new high lifts it to high × (1 − retracement). The line only moves in your favour and never retreats.',
  },
  'tpsl-stop-line-rises-market': {
    zh: '止损线会跟着行情抬',
    en: 'The stop line rises with the market',
  },
  'tpsl-right-after-entry-stop-line-entry': {
    zh: '开仓后止损线就在 {entry} × {rest}% = {line}',
    en: 'Right after entry the stop line is at {entry} × {rest}% = {line}',
  },
  'tpsl-rises-peak-stop-line-lifts-line': {
    zh: '涨到 {peak} → 止损线抬到 {line}',
    en: 'Rises to {peak} → stop line lifts to {line}',
  },
  'tpsl-price-reaches-trigger-act-trailing-starts': {
    zh: '价格走到 {trigger}（+{act}%）→ 开始跟踪，触发线 = {trigger} × {rest}% = {line}',
    en: 'Price reaches {trigger} (+{act}%) → trailing starts, trigger line = {trigger} × {rest}% = {line}',
  },
  'tpsl-runs-peak-trigger-line-lifts-line': {
    zh: '继续走到 {peak} → 触发线抬到 {line}',
    en: 'Runs on to {peak} → trigger line lifts to {line}',
  },
  'tpsl-pulls-back-from-peak-line-closed': {
    zh: '从 {peak} 回落到 {line} → 市价平仓',
    en: 'Pulls back from {peak} to {line} → closed at market',
  },
  'tpsl-break-even-moves-stop-adds-backstop': {
    zh: '保本把已有的止损线移到保本价，自己不占用平仓比例；止损合计不到 100% 时，另加一条保本兜底，首档止盈成交后在保本价平掉剩余仓位。没有止损规则时它无事可做。',
    en: 'Break-even moves the existing stop-loss line to break-even and uses no close ratio of its own. If your stop-losses add up to less than 100%, it also adds a breakeven backstop that closes the rest of the position at break-even once the first take-profit fills. Without a stop-loss rule it has nothing to do.',
  },
  'tpsl-example-needs-one-stop-loss-rule': {
    zh: '需要一条止损规则和至少两批止盈，这里才给得出示例',
    en: 'An example needs one stop-loss rule and at least two take-profit batches',
  },
  'tpsl-first-take-profit-fills-price-pct': {
    zh: '首批止盈在 {price}（+{pct}%）成交',
    en: 'First take-profit fills at {price} (+{pct}%)',
  },
  'tpsl-stop-loss-line-moves-once-from': {
    zh: '止损线立刻从 {from} 移到 {to}（开仓价）',
    en: 'Stop-loss line moves at once from {from} to {to} (entry price)',
  },
  'tpsl-if-market-falls-back-after-rest': {
    zh: '此后行情回落，剩余仓位最差在 {price} 离场 —— 不亏本金',
    en: 'If the market falls back after that, the rest exits at {price} at worst — no loss of principal',
  },
  // Validation
  'tpsl-add-least-one-take-profit-stop': {
    zh: '至少添加一条止盈或止损规则',
    en: 'Add at least one take-profit or stop-loss rule',
  },
  'tpsl-label-rule-trigger-condition-required': {
    zh: '{label}规则的触发条件必填',
    en: '{label} rule: trigger condition is required',
  },
  'tpsl-label-close-ratio-max-100': {
    zh: '{label}单条规则的平仓比例不能超过 100%',
    en: '{label}: a single rule cannot close more than 100%',
  },
  'tpsl-label-rule-close-ratio-required': {
    zh: '{label}规则的平仓比例必填',
    en: '{label} rule: close ratio is required',
  },
  'tpsl-label-trailing-rule-activation-condition-required': {
    zh: '{label}移动规则的激活条件必填',
    en: '{label} trailing rule: activation condition is required',
  },
  'tpsl-label-trailing-rule-close-ratio-required': {
    zh: '{label}移动规则的平仓比例必填',
    en: '{label} trailing rule: close ratio is required',
  },
  // Management page list summaries and badges
  'tpsl-break-even-after-first-take-profit': {
    zh: '首批止盈后保本',
    en: 'break-even after first take-profit',
  },
  // #2232: the ladder's one-line summary (rule list and strategy segment)
  'tpsl-break-even-ladder-short': {
    zh: '首批止盈后保本，之后逐档上移',
    en: 'break-even after first take-profit, then step up per take-profit',
  },
  'tpsl-break-even-ladder-stop': {
    zh: '首次止盈后保本止损(含手续费)，之后每档止盈成交止损移到上一档',
    en: 'Break-even stop after the first take-profit (fees included), then each later take-profit moves it to the previous one',
  },
  'tpsl-trailing-activate-act-unit-favour-retrace': {
    zh: '移动 有利方向达{act}{unit} 回撤{cb}{cbUnit} 平{ratio}%',
    en: 'trailing: activate at {act}{unit} in favour, retrace {cb}{cbUnit}, close {ratio}%',
  },
  'tpsl-pnl-value-usdt': { zh: '盈亏 {value} USDT', en: 'P&L {value} USDT' },
  'tpsl-head-close-ratio': {
    zh: '{head}平{ratio}%',
    en: '{head} close {ratio}%',
  },
  'tpsl-return-paren': { zh: '（收益率）', en: ' (return)' },
  'tpsl-limit': { zh: '（限价）', en: ' (limit)' },
  // #1640: a limit rule with a max slippage writes the number (list summary,
  // per-stage marks, the order panel's ⓘ preview); empty keeps "（限价）"
  'tpsl-limit-max-slippage-v0': {
    zh: '（限价，最大滑点 {v0}%）',
    en: ' (limit, max slippage {v0}%)',
  },
  'tpsl-max-slippage-v0': { zh: '最大滑点 {v0}%', en: 'Max slippage {v0}%' },
  // #1629 / #1643: the perp strategy form's trigger price types, picked in
  // each rule's sentence (one value per group: fixed TP / fixed SL / trailing)
  'tpsl-rule-trigger-price-lead': { zh: '按 {select}，', en: '{select}: ' },
  'tpsl-tp-trigger-price-type': {
    zh: '止盈触发价类型',
    en: 'Take-profit trigger price',
  },
  'tpsl-tp-trigger-price-type-hint': {
    zh: '所有固定止盈（单档与分批）共用一种触发价，改一条其余跟着变。缺省最新价：K 线上到过就触发，不会因标记价平滑而错过止盈。',
    en: 'All fixed take-profits (single and staged) share one trigger price; changing one changes the rest. Last price by default: if the candle reaches it, it fires — mark price is smoothed and can miss a take-profit.',
  },
  'tpsl-sl-trigger-price-type': {
    zh: '止损触发价类型',
    en: 'Stop-loss trigger price',
  },
  'tpsl-sl-trigger-price-type-hint': {
    zh: '所有固定止损（单档与分批）共用一种触发价，改一条其余跟着变。缺省标记价格：抗插针，不会被一根针扫掉。',
    en: 'All fixed stop-losses (single and staged) share one trigger price; changing one changes the rest. Mark price by default: it resists wicks, so one spike won’t stop you out.',
  },
  'tpsl-trailing-trigger-price-type': {
    zh: '移动规则触发价类型',
    en: 'Trailing trigger price',
  },
  'tpsl-trailing-trigger-price-type-hint': {
    zh: '移动止盈与移动止损共用一种触发价，按它激活、跟踪与触发，改一条另一条跟着变；与固定规则的触发价分开。',
    en: 'Trailing take-profit and trailing stop-loss share one trigger price — they activate, track and trigger on it; changing one changes the other. Set apart from the fixed rules.',
  },
  'tpsl-trigger-price-v0': { zh: '触发价：{v0}', en: 'Trigger price: {v0}' },
  // #1629: a perp rule list whose sides trigger on different prices names
  // each side's after its rules
  'tpsl-side-trigger-price-paren': {
    zh: '（触发价：{v0}）',
    en: ' (trigger price: {v0})',
  },
  'tpsl-rule-list-not-orderable-yet': {
    zh: '规则清单 · 暂不可下单',
    en: 'Rule list · not orderable yet',
  },
  'tpsl-rule-list-strategies-cannot-used-orders': {
    zh: '「规则清单」格式的策略暂不能用于下单，请换一个策略',
    en: 'Rule-list strategies cannot be used for orders yet; pick another strategy',
  },
  // Reasons the verdict refuses a rule list (one-to-one with the reason
  // codes of perpRulesShape in @hoko/schemas)
  'tpsl-basis-cannot-used-orders-yet': {
    zh: '这种触发口径暂不能下单，请改用涨跌幅',
    en: 'This trigger basis cannot be used for orders yet; use price change instead',
  },
  'tpsl-roi-pnl-needs-order-sizing': {
    zh: '收益率 / 盈亏额口径要按下单的杠杆与数量折算，还没读到，请稍后再试',
    en: 'Return and P&L rules are converted at the order leverage and size, which have not loaded yet; try again shortly',
  },
  'tpsl-pnl-converted-at-order-size': {
    zh: '盈亏额按下单数量折算成触发价（仓位补挂按整仓）；之后加减仓，已挂的止盈止损不会跟着移动',
    en: 'P&L amounts are converted to trigger prices at the order size (the whole position when adding to a position); adding or reducing later does not move TP/SL already placed',
  },
  'tpsl-roi-converted-at-order-leverage': {
    zh: '收益率按下单时的杠杆折算成触发价；之后再改杠杆，已挂的止盈止损不会跟着移动',
    en: 'Return is converted to a trigger price at the leverage used when the order is placed; changing leverage later does not move TP/SL already placed',
  },
  'tpsl-spread-retracement-cannot-used-orders-yet': {
    zh: '价差回撤暂不能下单，请改用比例回撤',
    en: 'Spread retracement cannot be used for orders yet; use a ratio retracement instead',
  },
  'tpsl-several-trailing-rules-one-side-cannot': {
    zh: '同一侧多条移动规则暂不能下单',
    en: 'Several trailing rules on one side cannot be used for orders yet',
  },
  'tpsl-lone-trailing-rule-must-close-100': {
    zh: '单独一条移动规则须平掉 100%',
    en: 'A lone trailing rule must close 100%',
  },
  'tpsl-left-has-no-take-profit-stays': {
    zh: '剩余 {left}% 不设止盈（保留在仓位上，仍受止损保护）',
    en: '{left}% has no take-profit (it stays in the position, still covered by the stop-loss)',
  },
  // Warning when the SL side totals < 100 (Discussion #255): the same
  // sentence in the form group header, ⓘ details, the attach dialog and
  // strategy cards
  'tpsl-stop-loss-covers-only-cover-remaining': {
    zh: '止损只覆盖 {cover}%，剩余 {left}% 仓位没有止损线，只受止盈规则约束',
    en: 'The stop-loss covers only {cover}%; the remaining {left}% has no stop-loss line and is bound only by the take-profit rules',
  },
  // The same warning when breakeven is on and a backstop will be added
  // (#1488): the gap only lasts until the first take-profit fills
  'tpsl-stop-loss-uncovered-until-first-tp': {
    zh: '首档止盈前剩余 {left}% 没有止损，之后由保本兜底覆盖',
    en: 'Until the first take-profit fills, the remaining {left}% has no stop-loss; after that the breakeven backstop covers it',
  },
  // TP side "分批 + 移动收尾" (staged + trailing finish)
  'tpsl-order-size-qty-base-stages-would': {
    zh: '按本单数量 {qty} {base}，{stages}的目标量不足最小可执行量 {min} {base_}——触发时会平掉 {min_} {base__}，比设定的比例多。',
    en: 'At this order size ({qty} {base}), {stages} would target less than the minimum executable size {min} {base_} — when triggered it closes {min_} {base__}, more than the set ratio.',
  },
  'tpsl-name-trailing-tail': {
    zh: '{name} 移动收尾',
    en: '{name} trailing tail',
  },
  'tpsl-trailing-tail-starts-value-favorable-direction': {
    zh: ' / 移动收尾 有利方向达{value}% 启动 回调{trailingOffset}% 平{ratio}%',
    en: ' / trailing tail: starts at +{value}% in the favorable direction, retrace {trailingOffset}%, closes {ratio}%',
  },
  'tpsl-activate-favorsign-value-retrace-trailingoffset-close': {
    zh: '激活 {favorSign}{value}% 回撤 {trailingOffset}% 平仓 {ratio}%',
    en: 'Activate at {favorSign}{value}%, retrace {trailingOffset}%, close {ratio}%',
  },
  'tpsl-activation-act-below-fixed-take-profit': {
    zh: '激活幅度 +{act}% 低于固定止盈的 +{fixed}%：价格可能先激活这条移动规则、回撤出场，而从未碰到那条固定档——此时它先于固定档成交（首批止盈就是它）。',
    en: 'Activation at +{act}% is below the fixed take-profit at +{fixed}%: price may activate this trailing rule and retrace out without ever reaching that fixed stage — it then fills before the fixed stage (making it the first take-profit).',
  },
  'tpsl-staged-stop-loss-rules-must-execute': {
    zh: '分批的止损规则须为市价执行',
    en: 'Staged stop-loss rules must execute at market',
  },
  'tpsl-staged-limit-stages-placed-platform-unfilled': {
    zh: '分批的限价档由平台代挂：{min} 分钟未成交会撤单，价格仍在触发线外时重新挂出',
    en: 'Staged limit stages are placed by the platform: unfilled after {min} minutes they are canceled, and placed again if price is still past the trigger',
  },
  'tpsl-staged-exits-allow-most-6-fixed': {
    zh: '分批最多 6 条固定规则',
    en: 'Staged exits allow at most 6 fixed rules',
  },
  'tpsl-staged-rules-must-have-distinct-trigger': {
    zh: '分批各条的触发幅度不能相同',
    en: 'Staged rules must have distinct trigger moves',
  },
  'tpsl-from-then-stop-line-higher-entry': {
    zh: '此后止损线取「开仓价」与「最高价 ×（1 − {cb}%）」中更高的一条，仍随行情上移',
    en: 'From then on the stop line is the higher of the entry price and best price × (1 − {cb}%), and keeps rising with the market',
  },
  'tpsl-rule-list': { zh: '规则清单', en: 'Rule list' },
  'tpsl-rule-list-format-each-rule-has': {
    zh: '规则清单格式：每条规则自己是什么形态，分批 = 同侧多条固定规则',
    en: 'Rule-list format: each rule has its own form; staged = several fixed rules on one side',
  },

  // —— Amend TP/SL (4c: positions / in-flight orders / managed option
  // legs) ——
  'tpsl-fixed-stop-loss': { zh: '+ 固定止损', en: '+ Fixed stop-loss' },
  'tpsl-fixed-take-profit': { zh: '+ 固定止盈', en: '+ Fixed take-profit' },
  'tpsl-trailing-stop-loss': { zh: '+ 移动止损', en: '+ Trailing stop-loss' },
  'tpsl-trailing-take-profit': {
    zh: '+ 移动止盈',
    en: '+ Trailing take-profit',
  },
  'tpsl-leg-must-dir-ref-v1-would': {
    zh: '{leg}须{dir}{ref}（{v1}），挂上即触发',
    en: '{leg} must be {dir} the {ref} ({v1}) — it would trigger immediately',
  },
  'tpsl-n-rule': { zh: '{n} 条', en: '{n} rule(s)' },
  'tpsl-src-op-price-exec-close-qty': {
    zh: '{src} {op} {price}，{exec}平 {qty} {base}',
    en: '{src} {op} {price}, {exec} close {qty} {base}',
  },
  'tpsl-exchange-accepted-amend-but-v0-could': {
    zh: '交易所受理了改单，但回读时没有查到{v0}——该方向此刻没有保护',
    en: 'The exchange accepted the amend, but {v0} could not be read back — that side has no protection right now',
  },
  'tpsl-exchange': { zh: '交易所在挂', en: 'On exchange' },
  'tpsl-below': { zh: '低于', en: 'below' },
  'tpsl-edit-tp-sl': { zh: '修改止盈止损', en: 'Edit TP/SL' },
  'tpsl-native-amend': { zh: '原生改单', en: 'Native amend' },
  'tpsl-reduce-only-orders-cannot-carry-tp': {
    zh: '只减仓委托不能附带止盈止损（它本身就是平仓单）。',
    en: 'Reduce-only orders cannot carry TP/SL (they are closing orders themselves).',
  },
  'tpsl-callback-pullback': { zh: '回调', en: 'Callback' },
  'tpsl-fixed-mode': { zh: '固定', en: 'Fixed' },
  'tpsl-fixed-stop-loss-enter-trigger-price': {
    zh: '固定止损：填触发价或收益率',
    en: 'Fixed stop-loss: enter a trigger price or ROE',
  },
  'tpsl-fixed-take-profit-enter-trigger-price': {
    zh: '固定止盈：填触发价或收益率',
    en: 'Fixed take-profit: enter a trigger price or ROE',
  },
  'tpsl-expected-pnl-appears-once-size': {
    zh: '填完数量与价格后这里给出预期收益',
    en: 'Expected P&L appears once size and price are filled in',
  },
  'tpsl-order-price': { zh: '委托价格', en: 'Order price' },
  'tpsl-limit-price-must-lte-v0-most': {
    zh: '委托价需 ≤ {v0}，否则大概率挂不掉',
    en: 'Limit price must be ≤ {v0}, or it will most likely not fill',
  },
  // #2041: the limit on the hard-to-fill side of its own trigger
  'tpsl-limit-above-trigger-wont-fill': {
    zh: '{leg} {trigger}：限价 {limit} 高于触发价，触发后可能一直不成交。平多是卖出，限价要 ≤ 触发价',
    en: '{leg} {trigger}: limit {limit} is above the trigger and may never fill once triggered. Closing a long sells, so the limit must be ≤ the trigger',
  },
  'tpsl-limit-below-trigger-wont-fill': {
    zh: '{leg} {trigger}：限价 {limit} 低于触发价，触发后可能一直不成交。平空是买入，限价要 ≥ 触发价',
    en: '{leg} {trigger}: limit {limit} is below the trigger and may never fill once triggered. Closing a short buys, so the limit must be ≥ the trigger',
  },
  'tpsl-limit-must-lte-trigger-v0-may': {
    zh: '平多是卖出，限价要 ≤ 触发价 {v0}，否则触发后可能一直不成交',
    en: 'Closing a long sells: the limit must be ≤ the trigger {v0}, or it may never fill once triggered',
  },
  'tpsl-limit-must-gte-trigger-v0-may': {
    zh: '平空是买入，限价要 ≥ 触发价 {v0}，否则触发后可能一直不成交',
    en: 'Closing a short buys: the limit must be ≥ the trigger {v0}, or it may never fill once triggered',
  },
  'tpsl-limit-price-must-gte-v0-most': {
    zh: '委托价需 ≥ {v0}，否则大概率挂不掉',
    en: 'Limit price must be ≥ {v0}, or it will most likely not fill',
  },
  // Short version for the hover tooltip: the card already has the sentence
  // with concrete numbers (the two above), so no numbers repeated here; the
  // button just says why it can't be clicked
  'tpsl-order-price-out-allowed-range-most': {
    zh: '委托价超出允许范围，大概率挂不掉',
    en: 'Order price is out of the allowed range and will most likely not fill',
  },
  'tpsl-callback-invalid-must-greater-than-0': {
    zh: '回调幅度不合法（需大于 0，百分比轨还需小于 100%）',
    en: 'Callback is invalid (must be greater than 0; under 100% for the percentage track)',
  },
  'tpsl-order-tp-sl-updated': {
    zh: '委托的止盈止损已改',
    en: 'Order TP/SL updated',
  },
  'tpsl-allocated': { zh: '已分配', en: 'Allocated' },
  'tpsl-allocated-size-exceeds-position-excess-not': {
    zh: '已分配数量超过持仓，超出的部分不会成交',
    en: 'Allocated size exceeds the position; the excess will not fill',
  },
  'tpsl-activated-activation-price-locked-only-callback': {
    zh: '已激活：激活价不可再改，只能改回撤幅度',
    en: 'Activated: the activation price is locked; only the callback can change',
  },
  'tpsl-market-order-has-no-order-price': {
    zh: '市价委托没有委托价可作锚点，成交后请在仓位上设置止盈止损。',
    en: 'A market order has no order price to anchor on — set TP/SL on the position after it fills.',
  },
  'tpsl-avg-fill-price': { zh: '成交均价', en: 'Avg. fill price' },
  'tpsl-close-qty-base-cb-pullback-activates': {
    zh: '回撤 {cb} 平 {qty} {base}（{src}激活价 {act}）',
    en: 'Close {qty} {base} on a {cb} pullback (activates at {src} {act})',
  },
  'tpsl-trail-from-entry-retrace-cb-close': {
    zh: '从开仓价起跟踪，回撤 {cb} 平 {qty} {base}',
    en: 'Trail from entry, retrace {cb}, close {qty} {base}',
  },
  'tpsl-trails-from': { zh: '跟踪起点', en: 'Trails from' },
  'tpsl-track-after-act-roe-close-qty': {
    zh: '收益率 {act}% 后跟踪，回撤 {cb} 平 {qty} {base}',
    en: 'Track after {act}% ROE, close {qty} {base} on a {cb} pullback',
  },
  'tpsl-leg-triggers-src-different-basis-from': {
    zh: '这条腿按{src}触发，与开仓价不同口径，本表不预估收益',
    en: 'This leg triggers on the {src}, a different basis from the entry price, so no estimate is shown here',
  },
  'tpsl-orders-protection-just-changed-elsewhere-close': {
    zh: '这张委托的保护刚刚在别处被改过，请关掉重开以免覆盖新值。',
    en: "This order's protection was just changed elsewhere — close and reopen this dialog so you do not overwrite the new values.",
  },
  'tpsl-close-reopen': { zh: '请关掉重开', en: 'Close and reopen' },
  'tpsl-pnl-converted-against-whole-position': {
    zh: '盈亏暂按整仓 {v0} {base} 折算，填了平仓数量后按该数量',
    en: 'P&L is converted against the whole position ({v0} {base}) for now; it follows the close size once you enter one',
  },
  'tpsl-amends-v0-exchange-place-no-cancel': {
    zh: '改的是交易所侧{v0}，不是撤了重挂 - 改失败时原来那张原封不动还挂着。数量不支持在这里修改，如有需要请撤掉后重新挂。',
    en: 'This amends the {v0} on the exchange in place — no cancel-and-replace; if it fails, the original stays untouched. Size cannot be changed here — cancel and re-place if you need to.',
  },
  'tpsl-amends-same-plan-order-order-id': {
    zh: '改的是同一张计划委托，交易所受理后单号不变。触发方向按新触发价与现价的相对位置重新判定。',
    en: 'This amends the same plan order; the order ID stays the same once accepted. The trigger direction is re-derived from where the new trigger sits relative to the current price.',
  },
  'tpsl-row-amend-scope': {
    zh: '只改这一行的 {n} 条，仓位的其他止盈止损不受影响；要增删档位，去持仓里的「止盈止损」。',
    en: "Only this row's {n} leg(s) change; the position's other TP/SL stay as they are. To add or remove tiers, use TP/SL on the position.",
  },
  'tpsl-edits-protection-attached-order-takes-effect': {
    zh: '改的是这张委托随单申报的保护，成交后按这里的价位生效。',
    en: 'This edits the protection attached to this order; it takes effect at these prices once the order fills.',
  },
  'tpsl-no-stop-loss-position-has-no': {
    zh: '未设止损，仓位没有下行保护',
    en: 'No stop-loss — the position has no downside protection',
  },
  'tpsl-no-take-profit': { zh: '未设止盈', en: 'No take-profit' },
  'tpsl-carrier-exchange-tip': {
    zh: '此刻真在交易所手里的那条，改它走交易所原生改单。',
    en: 'The exchange actually holds this leg right now; editing it amends the order natively.',
  },
  'tpsl-carrier-platform-tip': {
    zh: '由 Hoko 监控价格，到价后再向交易所下单。',
    en: 'Hoko watches the price and places the order on the exchange when it is reached.',
  },
  'tpsl-leg-tagged-exchange-one-exchange-actually': {
    zh: '标「交易所在挂」的是此刻真在交易所手里的那条，改它走原生改单；其余由 Hoko 监控触发。',
    en: 'The leg tagged “On exchange” is the one the exchange actually holds; it is amended natively. The rest are monitored and triggered by Hoko.',
  },
  'tpsl-activation-roe': { zh: '激活收益率', en: 'Activation ROE' },
  'tpsl-current-price': { zh: '现价', en: 'current price' },

  // —— The two close-size tracks + the basis ⓘ for limit ——
  // "按数量 / 按百分比" (By size / By percent) is a prefix dropdown inside one
  // cell, and the English must fit in the same cell: By size / By percent
  // are 7–10 characters each, the same scale as Market / Limit on the right
  'tpsl-size': { zh: '按数量平仓', en: 'By size' },
  'tpsl-percent': { zh: '按百分比平仓', en: 'By percent' },
  'tpsl-v0-base-converted-from-current-position': {
    zh: '≈ {v0} {base}（按当前持仓折算，挂出的是这个固定数量）',
    en: '≈ {v0} {base} (converted from the current position; that fixed size is what gets placed)',
  },
  'tpsl-roe-change-pnl-next-trigger': {
    zh: '触发价那一行的收益率 / 涨跌幅 / 盈亏按触发价换算，不含限价；实际成交按委托价，收益看下面那行「预期收益」。',
    en: 'The ROE / % change / P&L next to the trigger price is computed from the trigger price and ignores the limit. A limit exit fills at the limit price; see “Expected P&L” below.',
  },
  // Issue #449: the slip track cell's prefix says only "限价" (Limit), so the
  // ⓘ and placeholder text must spell out "最大滑点" (max slippage). #1626:
  // renamed from "让价", which users couldn't parse; the ⓘ says outright that
  // it is the limit offset. Not the "滑点" in trade settings (chart Stop
  // Limit entries, lib/trade-prefs.ts) — a separate setting, kept out of here.
  'tpsl-max-slippage': { zh: '最大滑点', en: 'Max slippage' },
  // Absolute order-price cell left empty: places at the trigger price
  // (#1628, `limitOrderPrice`)
  'tpsl-limit-at-trigger-price': { zh: '按触发价', en: 'At trigger' },
  'tpsl-max-slippage-limit-offset-pct': {
    zh: '最大滑点即「限价偏移」：触发后按「触发价 ± 最大滑点」挂限价单，往容易成交的方向让。成交价只会等于或优于这个价；行情走得比它还远时这张单会挂着不成交（GTC，价格回来还能成交）。不填或填 0 = 按触发价挂。',
    en: 'Max slippage is the limit offset: when it fires, a limit order is placed at trigger price ± max slippage, toward the side that fills more easily. The fill is at this price or better; if the market runs past it, the order rests unfilled (GTC, it can still fill if the price comes back). Empty or 0 = place at the trigger price.',
  },
  'tpsl-max-slippage-limit-offset-abs': {
    zh: '最大滑点即「限价偏移」（单位 {quote}）：触发后按「触发价 ± 最大滑点」挂限价单，往容易成交的方向让。成交价只会等于或优于这个价；行情走得比它还远时这张单会挂着不成交（GTC，价格回来还能成交）。不填或填 0 = 按触发价挂。',
    en: 'Max slippage is the limit offset (in {quote}): when it fires, a limit order is placed at trigger price ± max slippage, toward the side that fills more easily. The fill is at this price or better; if the market runs past it, the order rests unfilled (GTC, it can still fill if the price comes back). Empty or 0 = place at the trigger price.',
  },
  'tpsl-confirm': { zh: '确定', en: 'Confirm' },
  'tpsl-trailing-stop-loss-enter-activation-roe': {
    zh: '移动止损：填激活收益率与回调',
    en: 'Trailing stop-loss: enter activation ROE and callback',
  },
  'tpsl-trailing-take-profit-enter-activation-roe': {
    zh: '移动止盈：填激活收益率与回调',
    en: 'Trailing take-profit: enter activation ROE and callback',
  },
  'tpsl-trailing-legs-can-only-change-callback': {
    zh: '移动腿只能改回撤幅度；换激活价请撤掉后重新挂',
    en: 'Trailing legs can only change the callback; to change the activation price, cancel and re-place',
  },
  'tpsl-trailing-rules-fill-best-price-when': {
    zh: '移动规则按触发时的最优价成交，无法预估收益',
    en: 'Trailing rules fill at the best price when triggered; P&L cannot be estimated',
  },
  'tpsl-triggers-anchored-v0-v1-legs-only': {
    zh: '触发价以{v0}为锚（{v1}）：成交后腿才生效，交易所按成交价校验方向。',
    en: 'Triggers are anchored on the {v0} ({v1}): the legs only take effect after the fill, and the exchange validates direction against the fill price.',
  },
  // Limit execution on platform-monitored legs takes a slip, not an order
  // price — the reference price only exists at the moment of triggering, see
  // conditionalExecution. The label is `tpsl-max-slippage`, the same word
  // as "最大滑点 {v0}%" in the panel column.
  // Market execution selected: the order price / slip cell has nothing to
  // fill, so placeholder text explains why it's empty and unclickable,
  // instead of leaving a disabled input that looks broken
  'tpsl-executes-market': { zh: '以市价委托', en: 'Executes at market' },
  'tpsl-estimated-from-trigger-price-actual-max-slippage': {
    zh: '按触发价估算；实际最大滑点从触发那一刻的盘口价上让，成交价会有出入',
    en: 'Estimated from the trigger price. The actual max slippage is applied to the order book at the moment it fires, so the fill will differ.',
  },
  // The two slip tracks' upper bounds differ: percentage < 100, absolute
  // offset < the leg's reference price (standalone trailing orders use the
  // latter). The copy can't be shared, or it would teach users to fix it in
  // the wrong direction.
  'tpsl-max-slippage-must-under-100': {
    zh: '最大滑点需小于 100%',
    en: 'Max slippage must be under 100%',
  },
  'tpsl-max-slippage-must-greater-than-0': {
    zh: '最大滑点需大于 0',
    en: 'Max slippage must be greater than 0',
  },
  'tpsl-max-slippage-must-between-0-v0-v1': {
    zh: '最大滑点需在 0 与 {v0} {v1} 之间，否则触发时委托价为负',
    en: 'Max slippage must be between 0 and {v0} {v1}, otherwise the limit price goes negative when it triggers',
  },
  'tpsl-exchange-does-not-support-editing-attached': {
    zh: '该交易所不支持在途委托上修改附带止盈止损，请撤单后重新挂出',
    en: 'This exchange does not support editing attached TP/SL on an open order — cancel and re-place it',
  },
  'tpsl-check-rules': { zh: '请检查规则', en: 'Check the rules' },
  'tpsl-incomplete': { zh: '还没填完', en: 'Incomplete' },
  'tpsl-order-not-placed-through-hoko-so': {
    zh: '这张委托不是在本平台下的，没有可改的申报保护',
    en: 'This order was not placed through Hoko, so there is no declared protection to edit',
  },
  'tpsl-orders-tp-sl-monitored-hoko-ladder': {
    zh: '这张委托的止盈止损由本平台监控执行（分批/移动策略），请到当前委托的「止盈止损」或「移动/追踪委托」栏修改。',
    en: "This order's TP/SL is monitored by Hoko (ladder / trailing strategy) — edit it under Open orders › TP/SL or Trailing orders.",
  },
  'tpsl-orders-tp-sl-monitored-hoko-edit': {
    zh: '这张委托的止盈止损由本平台监控执行，请到当前委托的「止盈止损」或「移动/追踪委托」栏修改',
    en: "This order's TP/SL is monitored by Hoko — edit it under Open orders › TP/SL or Trailing orders",
  },
  'tpsl-expected-pnl-pnl-quote-roi': {
    zh: '预期收益 {pnl} {quote}（{roi}%）',
    en: 'Expected P&L {pnl} {quote} ({roi}%)',
  },
  // —— Conditional order rows: failure reasons (same source as engine's
  // FAIL_REASON_TEXT and the notification dictionary) ——
  'tpsl-no-matching-position-may-already-closed': {
    zh: '未找到对应持仓（可能已被平掉或强平）',
    en: 'No matching position (it may already be closed or liquidated)',
  },
  'tpsl-nothing-closable-right-now-orders-flight': {
    zh: '当前没有可平数量（可能被在途委托占住）',
    en: 'Nothing closable right now (orders in flight may be holding it)',
  },
  'tpsl-another-close-contract-still-processing': {
    zh: '该合约另一笔平仓仍在处理中',
    en: 'Another close on this contract is still processing',
  },
  'tpsl-opposite-price-outside-price-band': {
    zh: '对手价超出交易所限价范围，暂时无法成交，稍后重试',
    en: "The opposite price is outside the exchange's price band; nothing can fill right now, retrying",
  },
  'tpsl-close-lock-lapsed-before-placing': {
    zh: '平仓锁在下单前失效，另一笔平仓可能正在处理，本轮未下单',
    en: 'The close lock lapsed before placing; another close may be running, so nothing was sent this round',
  },
  'tpsl-contract-parameters-unavailable': {
    zh: '暂时取不到合约参数',
    en: 'Contract parameters are unavailable',
  },
  'tpsl-no-tradable-quote-other-side': {
    zh: '盘口暂时没有可成交的对手价',
    en: 'No tradable quote on the other side',
  },
  'tpsl-order-book-unavailable': {
    zh: '暂时读不到盘口（交易所限频或超时），稍后重试',
    en: 'The order book could not be read (exchange rate limit or timeout); retrying',
  },
  'tpsl-mark-price-unavailable': {
    zh: '暂时取不到标记价',
    en: 'The mark price is unavailable',
  },
  'tpsl-contract-multiplier-unavailable': {
    zh: '暂时取不到合约乘数',
    en: 'The contract multiplier is unavailable',
  },
  'tpsl-order-price-not-valid': {
    zh: '委托价不合法',
    en: 'The order price is not valid',
  },
  'tpsl-strategy-has-no-custom-order-price': {
    zh: '策略缺少自定义委托价',
    en: 'The strategy has no custom order price',
  },
  'tpsl-order-price-source-strategy-specifies-unavailable': {
    zh: '策略指定的委托价来源不可用',
    en: 'The order price source the strategy specifies is unavailable',
  },
  'tpsl-api-key-lacks-trade-permission': {
    zh: 'API Key 缺少交易权限',
    en: 'The API key lacks trade permission',
  },
  'tpsl-exchange-market-data-connection-unhealthy': {
    zh: '交易所行情连接异常',
    en: 'The exchange market-data connection is unhealthy',
  },
  'tpsl-order-could-not-persisted': {
    zh: '订单落库失败',
    en: 'The order could not be persisted',
  },
  'tpsl-previous-submission-had-unknown-outcome-resending': {
    zh: '上一次提交结果未知，已中止重发以免重复下单',
    en: 'The previous submission had an unknown outcome; resending was aborted to avoid a duplicate order',
  },
  'tpsl-exchange-timed-out-before-order-sent': {
    zh: '交易所响应超时，委托没有发出，稍后重试',
    en: 'The exchange timed out before the order was sent; retrying shortly',
  },
  'tpsl-exchange-timed-out-nothing-sent-safe': {
    zh: '交易所响应超时，本次操作没有提交到交易所，可直接重试',
    en: 'The exchange timed out and nothing was sent to it — safe to retry',
  },
  'tpsl-trigger-order-same-group-could-not': {
    zh: '同组计划委托撤销失败',
    en: 'A trigger order in the same group could not be canceled',
  },
  'tpsl-entry-orders-unfilled-remainder-could-not': {
    zh: '开仓委托的未成交余量撤销失败',
    en: "The entry order's unfilled remainder could not be canceled",
  },
  'tpsl-entry-order-canceled-but-fill-could': {
    zh: '开仓委托已撤销，但成交量多次核实未果，已放弃自动平仓',
    en: 'The entry order was canceled, but its fill could not be verified after repeated attempts; automatic closing was abandoned',
  },
  'tpsl-exchange-reports-entry-order-no-longer': {
    zh: '交易所回报开仓委托已不在挂单（可能已全部成交），但成交量多次核实未果，已放弃自动平仓',
    en: 'The exchange reports the entry order is no longer open (it may have fully filled), but its fill could not be verified after repeated attempts; automatic closing was abandoned',
  },
  'tpsl-trigger-sources-reference-price-underlying-index': {
    zh: '暂时取不到触发源的参照价（标的指数 / 永续价），无法换算触发价，请稍后重试',
    en: "The trigger source's reference price (underlying index / perp) is unavailable right now, so the trigger price cannot be derived — try again shortly",
  },
  'tpsl-position-closed-manually-hoko-so-protection': {
    zh: '仓位已在本平台手动平仓，保护腿随之撤销',
    en: 'The position was closed manually on Hoko, so this protection leg was withdrawn',
  },
  'tpsl-order-accepted-but-fill-could-not': {
    zh: '委托已受理，但成交量多次核实未果，已放弃重查',
    en: 'The order was accepted, but its fill could not be verified after repeated attempts; re-checking was abandoned',
  },
  'tpsl-internal-error-interrupted-execution-retrying-shortly': {
    zh: '执行过程出现内部错误，稍后重试',
    en: 'An internal error interrupted execution; retrying shortly',
  },
  'tpsl-timed-out-waiting-trigger-order-same': {
    zh: '等待同组计划委托落定超时',
    en: 'Timed out waiting for a trigger order in the same group to settle',
  },
  'tpsl-exchange-account-has-unlinked': {
    zh: '该交易所账户已解绑',
    en: 'That exchange account has been unlinked',
  },
  'tpsl-owning-trigger-order-record-no-longer': {
    zh: '归属的计划委托台账已不存在',
    en: 'The owning trigger-order record no longer exists',
  },
  'tpsl-owning-trigger-order-rejected-exchange': {
    zh: '归属的计划委托被交易所拒绝',
    en: 'The owning trigger order was rejected by the exchange',
  },
  'tpsl-contract-has-expired': {
    zh: '合约已到期',
    en: 'The contract has expired',
  },
  'tpsl-contract-delisted-not-tradable': {
    zh: '合约已下架或不可交易',
    en: 'The contract is delisted or not tradable',
  },
  'tpsl-contract-expired-before-triggered': {
    zh: '合约到期前未触发',
    en: 'The contract expired before it triggered',
  },
  'tpsl-recently-voided-last-24h': {
    zh: '最近失效（24 小时内）',
    en: 'Recently voided (last 24h)',
  },
  'tpsl-reason': { zh: '原因', en: 'Reason' },
  'tpsl-opposite-price': { zh: '对手价', en: 'Opposite price' },
  'tpsl-mid-price': { zh: '中间价', en: 'Mid price' },
  'tpsl-trigger-cond': { zh: '触发 {cond}', en: 'Trigger {cond}' },
  'tpsl-above': { zh: '高于', en: 'above' },
  // —— Option trigger price sources (lib/trigger-source-labels is the only
  // place, Discussion #294) ——
  'tpsl-underlying-index-price': {
    zh: '标的指数价',
    en: 'Underlying index price',
  },
  'tpsl-underlyings-usd-index-price-weighted-across': {
    zh: '多家现货交易所加权的标的指数价（USD），与期权链上的「标的价格」同一个数',
    en: 'The underlying\'s USD index price, weighted across several spot exchanges — the same number as the "underlying price" on the option chain',
  },
  'tpsl-underlying-last-price': {
    zh: '标的最新价',
    en: 'Underlying last price',
  },
  'tpsl-matching-perpetuals-last-traded-price-spot': {
    zh: '对应永续合约的最新成交价（现货没有独立的最新价源）',
    en: "The matching perpetual's last traded price (spot has no separate last-price feed)",
  },
  'tpsl-option-mark-price': { zh: '期权标记价', en: 'Option mark price' },
  'tpsl-exchanges-model-derived-fair-premium-contract': {
    zh: '交易所按定价模型算出的该合约公允权利金，持续更新、免疫插针；与仓位估值、面板「标记价」同一口径。缺失时回退最新成交价',
    en: 'The exchange\'s model-derived fair premium for this contract — continuously updated and immune to wicks; the same basis as position valuation and the panel\'s "mark price". Falls back to the last traded price when absent',
  },
  'tpsl-option-last-price': { zh: '期权最新价', en: 'Option last price' },
  'tpsl-option-contracts-own-last-traded-price': {
    zh: '该期权合约自身的最新成交价，与委托价同口径。冷门合约可能长时间无成交，触发会滞后，一般建议用期权标记价',
    en: "This option contract's own last traded price, on the same basis as the order price. Illiquid contracts can go a long time without a trade, so triggering may lag — the option mark price is usually the better choice",
  },
  // Old names that were withdrawn but existing legs / templates still need
  // to display (corresponding to the perp mark price)
  'tpsl-underlying-mark-price-perp-mark': {
    zh: '标的标记价',
    en: 'Underlying mark price (perp mark)',
  },
  'tpsl-mark-price-corresponding-perpetual-contract-not': {
    zh: '对应永续合约的标记价（不是这个期权自己的标记价），与标的指数价只差一个基差。已不再可选，存量策略照常按它触发',
    en: "The mark price of the corresponding perpetual contract — not this option's own mark price; it differs from the underlying index price only by the basis. No longer selectable; existing strategies keep triggering on it",
  },
  // The subject is supplied by the leg's source dropdown
  // ("[标的指数价] 向有利方向 30 % 触发" ([Underlying index price] moves
  // favorably by 30 % to trigger)), so only the predicate remains
  'tpsl-moves-favorably': { zh: '向有利方向', en: 'moves favorably by' },
  'tpsl-moves-adversely': { zh: '向不利方向', en: 'moves adversely by' },
  'tpsl-reference-price-unavailable': {
    zh: '参照价暂不可用',
    en: 'Reference price unavailable',
  },
  'tpsl-label-reference-price': {
    zh: '{label}参照 {price}',
    en: '{label} reference {price}',
  },

  // —— Relative tiers on rule cards (options "自定义" (Custom), Issue
  // #325) ——
  // Entered as distance % + ratio %: the trigger price can only be anchored
  // server-side against each opening order's own average fill price.
  // The sentence's subject is the rule's own source (supplied by the
  // dropdown); Chinese has no space between source and direction word while
  // English must have one — so each tier's sentence is its own entry, with
  // no shared placeholder
  'tpsl-fixed-stop-loss-enter-distance': {
    zh: '固定止损：填涨跌幅',
    en: 'Fixed stop-loss: enter a distance',
  },
  'tpsl-fixed-take-profit-enter-distance': {
    zh: '固定止盈：填涨跌幅',
    en: 'Fixed take-profit: enter a distance',
  },
  'tpsl-trailing-stop-loss-enter-activation-distance': {
    zh: '移动止损：填激活涨跌幅与回调',
    en: 'Trailing stop-loss: enter an activation distance and callback',
  },
  'tpsl-trailing-take-profit-enter-activation-distance': {
    zh: '移动止盈：填激活涨跌幅与回调',
    en: 'Trailing take-profit: enter an activation distance and callback',
  },
  'tpsl-src-dir-pct-exec-close-qty': {
    zh: '{src}{dir} {pct}% 时，{exec}平 {qty}',
    en: '{src} {dir} {pct}%, {exec} close {qty}',
  },
  'tpsl-src-dir-act-then-track-close': {
    zh: '{src}{dir} {act}% 后跟踪，回撤 {cb}% 平 {qty}',
    en: '{src} {dir} {act}%, then track and close {qty} on a {cb}% pullback',
  },
  // The two cells' names are paired: plain "涨跌幅" is 'Change' in English,
  // which reads like a verb as an input label
  'tpsl-trigger-distance': { zh: '触发涨跌幅', en: 'Trigger distance' },
  'tpsl-activation-distance': { zh: '激活涨跌幅', en: 'Activation distance' },
  // —— Two ways to fill the relative tier trigger cell (Issue #492): the
  // dropdown's two items are that cell's labels ——
  'tpsl-by-distance-mode': { zh: '按涨跌幅', en: 'By distance' },
  'tpsl-price': { zh: '按价格', en: 'By price' },
  'tpsl-fixed-tp-trigger-price-only': {
    zh: '固定止盈：填触发价',
    en: 'Fixed take-profit: enter a trigger price',
  },
  'tpsl-fixed-sl-trigger-price-only': {
    zh: '固定止损：填触发价',
    en: 'Fixed stop-loss: enter a trigger price',
  },
  'tpsl-rule-line-close-pct': {
    zh: '{src} {op} {price} 时，{exec}平 {qty}',
    en: '{src} {op} {price}, {exec} close {qty}',
  },
  'tpsl-when-entered-premium-price-each-opening': {
    zh: '按权利金价格填时，各笔开仓委托按各自的成交均价核对方向；价已越过成交均价的那笔不会挂上',
    en: 'When entered as a premium price, each opening order is checked against its own average fill; an order whose fill the price has already crossed will not get the leg',
  },
  // Price-entered rules in strategy summaries (no distance to print)
  'tpsl-trigger-price': { zh: '触发价 {price}', en: 'Trigger {price}' },
  'tpsl-trigger-price-close-ratio': {
    zh: '触发价 {price} 平仓 {ratio}%',
    en: 'Trigger {price}, close {ratio}%',
  },
  'tpsl-trigger-price-close-ratio-compact': {
    zh: '触发价 {price} 平 {ratio}%',
    en: 'Trigger {price} close {ratio}%',
  },
  'tpsl-trigger-entered-price-executed-platform-side': {
    zh: '按价格填的触发价由平台侧监控执行',
    en: 'A trigger entered as a price is executed by platform-side monitoring',
  },
  'tpsl-share-close-cannot-exceed-100': {
    zh: '平仓比例不能超过 100%',
    en: 'Share to close cannot exceed 100%',
  },
  'tpsl-allocated-share-exceeds-100-excess-not': {
    zh: '已分配比例超过 100%，超出的部分不会成交',
    en: 'Allocated share exceeds 100%; the excess will not fill',
  },
  'tpsl-allocation-exceeds-position-legs-execute-first': {
    zh: '已分配超过整仓，按先到先得执行：先触发的按自己的份额平，平完为止',
    en: 'Allocation exceeds the position; legs execute first come, first served: each closes its own share until the position is flat',
  },
  'tpsl-pnl-summed-over-entry-orders': {
    zh: '按各笔开仓委托的成交均价分别计算后合计',
    en: 'Summed over the entry orders, each from its own average fill price',
  },
  'tpsl-expected-pnl-appears-once-distance': {
    zh: '填完幅度与比例后这里给出预期收益',
    en: 'Expected P&L appears once the distance and share are filled in',
  },
  'tpsl-each-opening-order-has-own-average': {
    zh: '各笔开仓委托的成交均价不同，这里不预估收益',
    en: 'Each opening order has its own average fill price, so no estimate is shown here',
  },

  // —— Options "自定义" (Custom) opens up staged / trailing / breakeven
  // (Issue #326) ——
  'tpsl-all-rules-same-side-must-use': {
    zh: '同一侧的多条规则必须用同一个触发价格源：降格后它们合成一条腿，一条腿只带一个源',
    en: 'All rules on the same side must use the same trigger price source: they collapse into one leg, and a leg carries only one source',
  },
  'tpsl-side-why': { zh: '{side}：{why}', en: '{side}: {why}' },
  'tpsl-rule-uses-trigger-price-source-page': {
    zh: '有规则的触发价格源当前页面表达不出来，请刷新后重试',
    en: 'A rule uses a trigger price source this page cannot express yet — reload and try again',
  },
  'tpsl-move-stop-loss-entry-price-once': {
    zh: '首批止盈成交后，把止损线移到保本价（开仓价加上开仓和平仓的手续费）',
    en: 'Move the stop-loss to the break-even price (entry price plus the opening and closing fees) once the first take-profit fills',
  },
  // The take-profit / stop-loss halves of one rule note, each behind the ?
  // after that side's "N 条" (N rules) in the option custom form
  'tpsl-tp-side-rules-help': {
    zh: '多条固定规则就是分批：各档幅度要错开，可限价执行。至多一条移动规则，可以加在分批之后做收尾（先落袋一部分、剩下的移动出场）。各条规则要用同一个触发价格源。',
    en: 'Several fixed rules make it staged: the distances must differ, and stages may use limit orders. At most one trailing rule, which can follow the stages as a tail (bank part first, trail the rest). All rules must share a trigger price source.',
  },
  'tpsl-sl-side-rules-help': {
    zh: '多条固定规则就是分批：各档幅度要错开，只能市价执行。至多一条移动规则，固定与移动不能混排。各条规则要用同一个触发价格源。',
    en: 'Several fixed rules make it staged: the distances must differ, and stages execute at market. At most one trailing rule, and fixed and trailing rules cannot be mixed. All rules must share a trigger price source.',
  },
  // No side: callers prefix the side (the perp original hard-coded "止损侧"
  // (SL side))
  'tpsl-fixed-trailing-rules-cannot-mixed-trailing': {
    zh: '固定与移动规则不能混排（移动收尾只能跟在分批止盈后面）',
    en: 'Fixed and trailing rules cannot be mixed (a trailing tail can only follow staged take-profit)',
  },
  // The perp order panel's "自定义…" (Custom…) (Issue #444)
  'tpsl-custom-tp-sl': { zh: '自定义止盈止损', en: 'Custom TP/SL' },
  'tpsl-custom-order': { zh: '自定义（本单）', en: 'Custom (this order)' },
  'tpsl-edit-custom': { zh: '修改自定义…', en: 'Edit custom…' },
  'tpsl-applies-order-only-not-saved-strategy': {
    zh: '只对这一笔订单生效，不会存进策略列表。',
    en: 'Applies to this order only and is not saved to your strategy list.',
  },
  'tpsl-confirm-triggers-saved-change-from-v0': {
    zh: '确定时按{v0}（{v1}）换算成涨跌幅保存，开多、开空都按同一组幅度。市价单与会立即成交的限价单，下单时按当时的标记价重新换算，触发价可能与这里略有出入。',
    en: 'On confirm, triggers are saved as % change from the {v0} ({v1}); the same percentages apply whether you go long or short. Market orders and limit orders that fill immediately are re-anchored to the mark price when placed, so triggers may differ slightly from what you see here.',
  },
  'tpsl-roi-values-including-trailing-activation-converted': {
    zh: '收益率（含移动止盈的激活条件）按当前杠杆 {lev}x 折算；之后调整杠杆，保存的涨跌幅不变，对应的收益率会随之变化。',
    en: 'ROI values (including trailing activation) are converted at the current {lev}x leverage. If you change leverage later, the saved % change stays the same and the equivalent ROI changes with it.',
  },
  'tpsl-no-price-anchor-yet-wait-moment': {
    zh: '还没有价格可作锚点，请稍候或先填委托价',
    en: 'No price to anchor to yet — wait a moment or enter an order price first',
  },
  // #1629: one source per group (fixed TP / fixed SL / trailing)
  'tpsl-fixed-tp-fixed-sl-trailing-each-share-one-trigger': {
    zh: '止盈的固定规则、止损的固定规则、移动规则各自须用同一个触发价格源',
    en: 'Fixed take-profit rules, fixed stop-loss rules and trailing rules must each share one trigger price',
  },
  'tpsl-close-size-must-above-0-no': {
    zh: '平仓数量需大于 0 且不超过本单数量',
    en: 'Close size must be above 0 and no more than the order size',
  },
  'tpsl-max-slippage-must-between-0-100': {
    zh: '最大滑点需在 0% 与 100% 之间（不含 100）',
    en: 'Max slippage must be between 0% and 100% (exclusive)',
  },
  'tpsl-failed-save-tp-sl-please-try': {
    zh: '保存止盈止损失败，请稍后重试',
    en: 'Failed to save TP/SL. Please try again.',
  },
  'tpsl-custom-tp-sl-limit-reached-past': {
    zh: '24 小时内自定义止盈止损已达上限（200 次），请改用已保存的策略',
    en: 'Custom TP/SL limit reached for the past 24 hours (200). Use a saved strategy instead.',
  },
  'tpsl-after-first-take-profit-fills-move-stop': {
    zh: '首批止盈成交后，止损线移到保本价（含开平仓手续费）',
    en: 'After the first take-profit fills, move the stop-loss to the break-even price (fees included)',
  },
  'tpsl-break-even-price-entry-price-adjusted': {
    zh: '保本价 = 开仓均价按实际开仓手续费与你账户的 taker 费率修正（读不到时按约 0.12% 估），平掉不亏手续费；不含资金费。',
    en: 'Break-even price = entry price adjusted for your actual opening fee and your account’s taker rate (about 0.12% when either cannot be read), so closing there does not lose the fees. Funding is not included.',
  },
  // Why the option order panel's "自定义…" (Custom…) can't be clicked (Issue
  // #455): the form sets the underlying and call/put from the contract
  'tpsl-pick-contract-first': { zh: '先选合约', en: 'pick a contract first' },
  'tpsl-match-contract-first': {
    zh: '先匹配到合约',
    en: 'match a contract first',
  },
  // The trailing TP/SL hard stop line (#225): a fixed stop-loss held both
  // before and after activation
  'tpsl-hard-stop-side-would-trigger-immediately': {
    zh: '硬止损价落在会立刻触发的一侧（多头须低于现价、空头须高于现价），请重新填写',
    en: 'The hard stop is on the side that would trigger immediately (longs need it below the current price, shorts above). Please re-enter it',
  },
  'tpsl-new-hard-stop-side-would-trigger': {
    zh: '新硬止损价落在会立刻触发的一侧（当前价已越过它），改上去会马上平仓。请填到另一侧，或直接手动平仓',
    en: 'The new hard stop is on the side that would trigger immediately (the current price is already past it), so saving it would close the position right away. Put it on the other side, or close manually',
  },
  'tpsl-hard-stop-roe': { zh: '硬止损收益率', en: 'Hard stop ROE' },
  'tpsl-already-past-current-price-placing-would': {
    zh: '已越过现价，挂上就会立即平仓',
    en: 'Already past the current price; placing it would close immediately',
  },
  'tpsl-price-active-before-after-activation': {
    zh: '≈ {price}，激活前后都生效',
    en: '≈ {price}, active before and after activation',
  },
  'tpsl-optional-stop-also-holds-before-activation': {
    zh: '可选：激活前也守的止损线',
    en: 'Optional: a stop that also holds before activation',
  },
  'tpsl-hard-stop-price': { zh: '；硬止损 {price}', en: '; hard stop {price}' },
  'tpsl-hard-stop-past-current-price': {
    zh: '硬止损已越过现价',
    en: 'Hard stop is past the current price',
  },
  'tpsl-activated-activation-price-fixed-can-still': {
    zh: '已激活：激活价不可再改，可改回撤幅度与硬止损',
    en: 'Activated: the activation price is fixed; you can still change the pullback and the hard stop',
  },
  'tpsl-trailing-legs-can-change-pullback-hard': {
    zh: '移动腿可改回撤幅度与硬止损；换激活价请撤掉后重新挂',
    en: 'For trailing legs you can change the pullback and the hard stop; to change the activation price, cancel and place a new one',
  },
  'tpsl-attached-pair-goes-together': {
    zh: '与同一张随单的另一条一起撤',
    en: 'Removed together with the other leg of the same attached order',
  },
  'tpsl-attached-pair-confirm-title': {
    zh: '两条一起撤？',
    en: 'Remove both legs?',
  },
  'tpsl-attached-pair-confirm-body': {
    zh: 'Bitget 的随单止盈止损是一张单，撤这条会连 {other} 一起撤。',
    en: 'On Bitget an attached TP and SL are one order: removing this leg also removes {other}.',
  },
  'tpsl-attached-pair-remove-both': {
    zh: '两条一起撤',
    en: 'Remove both',
  },
  'tpsl-preview-same-attached-order': {
    zh: '同一张随单',
    en: 'same attached order',
  },
  'tpsl-breakeven-needs-take-profit': {
    zh: '没有止盈',
    en: 'No take-profit',
  },
  'tpsl-breakeven-tp-closes-all': {
    zh: '止盈会一次平完，没有剩余仓位可保',
    en: 'The take-profit closes everything, nothing left to protect',
  },
  'tpsl-exchange-legs-unreadable-list-incomplete': {
    zh: '交易所侧的保护这次没读到，清单里可能缺了它们。读不到不等于没有，别据此再加一条。',
    en: 'Exchange-side protection couldn’t be read this time, so the list may be missing it. Unreadable is not the same as none—don’t add another one because of it.',
  },
  'tpsl-protection-changed-elsewhere-reloaded': {
    zh: '这个仓位的保护刚在别处变过，已重新载入，请核对后再提交。',
    en: 'This position’s protection just changed elsewhere and has been reloaded. Review it and submit again.',
  },
  'tpsl-protection-set-footnote': {
    zh: '触发价、委托价都是绝对价，数量是币量；挂出去的就是这里填的价。止损触发后本仓位的全部止盈一并撤销。',
    en: 'Trigger and limit prices are absolute and sizes are in coins; what you enter is what gets placed. When a stop-loss fires, all take-profits on this position are canceled.',
  },
  'tpsl-breakeven-after-tp': {
    zh: '保本',
    en: 'Breakeven',
  },
  'tpsl-breakeven-after-tp-desc': {
    zh: '首档止盈成交后，止损抬到开仓均价 ± 手续费（由 Hoko 监控执行）',
    en: 'After the first take-profit fills, the stop moves to the average entry ± fees (monitored by Hoko)',
  },
  'tpsl-back-to-edit': {
    zh: '返回修改',
    en: 'Back',
  },
  'tpsl-confirm-changes': {
    zh: '确认',
    en: 'Confirm',
  },
  'tpsl-confirm-changes-count': {
    zh: '确认 {count} 项变更',
    en: 'Confirm {count} change(s)',
  },
  'tpsl-preview-title': {
    zh: '将要做的变更',
    en: 'Changes to apply',
  },
  'tpsl-preview-migrated': {
    zh: '迁移',
    en: 'Move',
  },
  'tpsl-preview-migrate-line': {
    zh: '{leg}：{from} → {to}（先挂新再撤旧）',
    en: '{leg}: {from} → {to} (new one placed before the old one is canceled)',
  },
  'tpsl-preview-placed': {
    zh: '新挂',
    en: 'Add',
  },
  'tpsl-preview-amended': {
    zh: '修改',
    en: 'Change',
  },
  'tpsl-preview-canceled': {
    zh: '撤销',
    en: 'Cancel',
  },
  'tpsl-preview-kept': {
    zh: '保留',
    en: 'Keep',
  },
  // #1539 re-review: what the submit does to the breakeven backstop, said
  // in the preview — quietly dropping it is what A / B / C were about
  'tpsl-preview-backstop-kept-v0': {
    zh: '保本兜底：保留（保本线 {v0}）',
    en: 'Breakeven backstop: kept (break-even line {v0})',
  },
  // #1586: after a TP filled, the stops a submit stores are raised to the
  // breakeven of the current average at once
  'tpsl-preview-breakeven-line-refused': {
    zh: '保本线约 {line} 已越过现价，提交会被拒绝：取消勾选保本，或等价格回到 {line} 之上再提交',
    en: 'The breakeven line (about {line}) is already past the price, so this will be refused: untick breakeven, or submit once the price is back beyond {line}',
  },
  'tpsl-preview-breakeven-floor-crossed': {
    zh: '保本线 {held} 已在现价另一侧，现有保护正在触发，提交会被拒绝',
    en: 'The breakeven line {held} is already past the price and the current protection is firing, so this will be refused',
  },
  'tpsl-preview-breakeven-line-held': {
    zh: '保本线约 {line} 已越过现价：止损先停在 {held}，价格回到 {line} 之上后再抬',
    en: 'The breakeven line (about {line}) is already past the price: the stop stays at {held} and moves up once the price is back beyond {line}',
  },
  'tpsl-preview-backstop-kept-dormant': {
    zh: '保本兜底：保留（首档止盈成交后生效）',
    en: 'Breakeven backstop: kept (takes effect after the first take-profit fills)',
  },
  // #1580: a backstop this submit creates, and a stop whose breakeven it
  // switches — both real writes the preview must list
  'tpsl-preview-backstop-placed-dormant': {
    zh: '保本兜底：新挂（首档止盈成交后生效）',
    en: 'Breakeven backstop: new (takes effect after the first take-profit fills)',
  },
  'tpsl-preview-backstop-placed-now': {
    zh: '保本兜底：新挂（首档止盈已成交，按保本线立即生效）',
    en: 'Breakeven backstop: new (the first take-profit already filled, so it starts at the break-even line right away)',
  },
  'tpsl-preview-breakeven-off-to-on': {
    zh: '保本：关 → 开',
    en: 'Breakeven: off → on',
  },
  'tpsl-preview-breakeven-on-to-off': {
    zh: '保本：开 → 关',
    en: 'Breakeven: on → off',
  },
  'tpsl-preview-ladder-off-to-on': {
    zh: '按档位移动：关 → 开',
    en: 'Step up per TP: off → on',
  },
  'tpsl-preview-ladder-on-to-off': {
    zh: '按档位移动：开 → 关',
    en: 'Step up per TP: on → off',
  },
  'tpsl-preview-backstop-canceled': {
    zh: '保本兜底：撤销',
    en: 'Breakeven backstop: canceled',
  },
  'tpsl-preview-platform-note': {
    zh: 'Hoko 监控的保护由 Hoko 引擎盯价触发，交易所 App 里看不到；迁移时新旧两条会并存几秒。',
    en: 'Hoko-monitored protection is fired by the Hoko engine and isn’t visible in the exchange app; while moving, old and new coexist for a few seconds.',
  },
  'tpsl-protection-partly-applied': {
    zh: '已完成 {done} 条，{failed} 条没成功：',
    en: '{done} applied, {failed} failed:',
  },
  // —— Option position protection set editor (#1492 phase 5) ——
  'tpsl-option-protection-footnote': {
    zh: '触发价是各条触发源上的绝对价（权利金腿填权利金，标的腿填美元价），数量按当前持仓计。所有止盈止损都由 Hoko 监控触发。',
    en: 'Trigger prices are absolute on each leg’s own source (a premium for premium legs, a USD price for underlying legs); sizes are against the current position. All TP/SL legs are fired by Hoko monitoring.',
  },
  'tpsl-option-protection-detaches-template': {
    zh: '提交后，这些止盈止损归仓位管理，不再随策略修改而同步更新。',
    en: 'After you submit, these TP/SL legs belong to the position and no longer follow edits to their strategy.',
  },
  'tpsl-option-protection-preview-note': {
    zh: '随开仓单设置的止盈止损，提交后转为按整个仓位管理；它们的开仓单不再跟随策略同步。',
    en: 'TP/SL set with an opening order becomes part of the whole position’s protection on submit; that order stops following its strategy.',
  },
  'tpsl-option-protection-order-leg-note': {
    zh: '随开仓单设置，提交后归仓位管理',
    en: 'Set with an opening order; becomes position-level on submit',
  },
  'tpsl-option-protection-qty-clamped': {
    zh: '原数量超过当前持仓，已按持仓量填入',
    en: 'Its size was larger than the position, so it’s filled in at the position size',
  },
  'tpsl-option-protection-read-only-title': {
    zh: '暂不能在这里修改',
    en: 'Can’t be changed here right now',
  },
  'tpsl-option-protection-ro-pending': {
    zh: '开仓单还没成交，成交后才生效',
    en: 'Its opening order hasn’t filled yet; it takes effect once it does',
  },
  'tpsl-option-protection-ro-triggered': {
    zh: '已触发，正在平仓',
    en: 'Fired — the close is in progress',
  },
  'tpsl-option-protection-ro-plan-pending': {
    zh: '挂在计划委托上，委托触发后才生效',
    en: 'Attached to a trigger order; takes effect once that order triggers',
  },
  'tpsl-option-protection-ro-source-open': {
    zh: '开仓单仍在成交中，成交完成后才能修改',
    en: 'Its opening order is still filling; it can be changed once the order completes',
  },
  'tpsl-option-protection-ro-source-unknown': {
    zh: '暂时读不到开仓单是否已成交完成，稍后再试',
    en: 'Can’t tell yet whether its opening order has finished filling; try again shortly',
  },
  'tpsl-option-protection-ro-qty-unknown': {
    zh: '读不到这条的平仓数量',
    en: 'Its close size can’t be read',
  },
  'tpsl-option-protection-ro-shape-unsupported': {
    zh: '这条的回撤或最大滑点是按绝对价差设的，这里无法表达',
    en: 'Its callback or max slippage is an absolute amount, which this editor can’t express',
  },
  'tpsl-option-protection-ro-unreadable': {
    zh: '读不到这条的触发条件',
    en: 'Its trigger condition can’t be read',
  },
  'tpsl-option-protection-updated': {
    zh: '止盈止损已更新',
    en: 'TP/SL updated',
  },
  'tpsl-option-protection-partly-updated': {
    zh: '止盈止损只更新了一部分，已刷新，请查看每条结果',
    en: 'TP/SL was only partly updated; refreshed — check each item',
  },
  'tpsl-option-protection-outcome-unknown-refreshed': {
    zh: '{unknown} 条结果未知（可能已经生效），已刷新列表，请核对后再操作',
    en: '{unknown} item(s) have an unknown outcome (may already have taken effect); the list has been refreshed, check it before acting again',
  },
  'tpsl-option-protection-item-outcome-unknown': {
    zh: '结果未知，可能已经生效，已刷新，请核对后再操作',
    en: 'Outcome unknown — it may already have taken effect; refreshed, check before acting again',
  },
  'tpsl-option-protection-exchange-not-supported': {
    zh: '这个交易所的期权止盈止损暂不支持',
    en: 'Option TP/SL isn’t supported on this exchange yet',
  },
  'tpsl-option-protection-expiry-unknown': {
    zh: '读不到这个合约的到期时间，无法设置止盈止损',
    en: 'This contract’s expiry can’t be read, so TP/SL can’t be set',
  },
  'tpsl-option-protection-contract-expired': {
    zh: '合约已到期',
    en: 'The contract has expired',
  },
  'tpsl-option-protection-instrument-unavailable': {
    zh: '暂时取不到合约的数量规则，无法校验平仓数量，请稍后再试',
    en: 'The contract’s size rules are unavailable, so close sizes can’t be checked — try again shortly',
  },
  'tpsl-option-protection-position-unavailable': {
    zh: '暂时读不到交易所的持仓，什么都没改。只删除、不改其他腿的提交可以照常进行，否则请稍后再试',
    en: 'Couldn’t read the position from the exchange; nothing was changed. Removing legs without editing the others still works — otherwise try again shortly',
  },
  'tpsl-option-protection-short-unsupported': {
    zh: '期权止盈止损只支持买入持仓',
    en: 'Option TP/SL is only for long (bought) positions',
  },
  'tpsl-option-protection-leg-not-adoptable': {
    zh: '有一条暂时不能修改（正在触发、开仓单仍在成交或尚未生效），已刷新，请稍后再试',
    en: 'One leg can’t be changed right now (firing, its opening order still filling, or not active yet); refreshed — try again shortly',
  },
  'tpsl-option-protection-source-not-amendable': {
    zh: '已有的一条不能换触发源：删掉它再新增一条',
    en: 'An existing leg’s trigger source can’t be changed: delete it and add a new one',
  },
  'tpsl-option-protection-kind-not-amendable': {
    zh: '已有的一条不能在固定与移动之间切换：删掉它再新增一条',
    en: 'An existing leg can’t switch between fixed and trailing: delete it and add a new one',
  },
  'tpsl-option-protection-one-source-per-side': {
    zh: '同一侧的止盈（或止损）必须用同一个触发价格源',
    en: 'All take-profits (or all stop-losses) must use the same trigger price source',
  },
  'tpsl-option-protection-reference-unavailable': {
    zh: '暂时取不到触发源的现价，什么都没改，请稍后再试',
    en: 'Couldn’t read the trigger source’s current price; nothing was changed — try again shortly',
  },
  'tpsl-option-protection-activation-not-favorable': {
    zh: '移动止盈的激活价必须在盈利方向上（权利金腿相对开仓均价，标的腿相对标的现价）',
    en: 'A trailing take-profit’s activation price must be on the profit side (of the average entry for premium legs, of the current price for underlying legs)',
  },
  'tpsl-option-protection-leg-unplannable': {
    zh: '有一条按当前价格算不出有效的触发线，请调整后再提交',
    en: 'One leg doesn’t work out to a valid trigger line at current prices; adjust it and resubmit',
  },
  'tpsl-option-protection-leg-gone': {
    zh: '有一条刚刚触发或已不在，整组未生效，已刷新，请核对后再提交',
    en: 'One leg just fired or is gone, so none of the group took effect; refreshed — review and submit again',
  },
  'tpsl-position-protection-active': {
    zh: '这个仓位的止盈止损已按整个仓位管理，请在仓位的「止盈止损」里修改或撤销',
    en: 'This position’s TP/SL is now managed for the whole position — change or cancel it from the position’s TP/SL',
  },
  'tpsl-option-protection-removal-prefilled': {
    zh: '要撤销的止盈止损已从下方列表删去，确认提交后才会撤销；其余各条保持不变。',
    en: 'The TP/SL you chose to cancel has been taken out of the list below; it’s cancelled only once you confirm, and the other legs stay as they are.',
  },
  // —— Breakeven floor (#1511, #1536). "保本线" (break-even floor) is
  // always Hoko's floor under a stop; "交易所保本价" (exchange break-even) is
  // always the exchange's own number — the two are different prices and
  // must never share a name. "below" = long / option buyer, "above" = short
  // / option seller
  'tpsl-breakeven-floor-holds-below': {
    zh: '止损不会低于保本线 {floor}',
    en: 'The stop won’t go below the break-even floor {floor}',
  },
  'tpsl-breakeven-floor-holds-above': {
    zh: '止损不会高于保本线 {floor}',
    en: 'The stop won’t go above the break-even floor {floor}',
  },
  // Suffix on a change-preview line whose new stop is held at the floor:
  // the line that will actually fire
  'tpsl-breakeven-floor-in-effect-v0': {
    zh: '（实际生效 {v0}，保本线）',
    en: ' (in effect: {v0}, break-even floor)',
  },
  // Editor / dialog row note while the floor is the line in effect; the
  // why and the user's own price are in the ⓘ next to it
  'tpsl-breakeven-floor-v0-in-effect': {
    zh: '保本线 {v0} 生效中',
    en: 'Break-even floor {v0} in effect',
  },
  // Short tag after a fixed stop's price when that price is the floor
  'tpsl-break-even-floor-tag': { zh: '（保本线）', en: ' (break-even floor)' },
  // The ⓘ behind every floor note: what the floor is, why the user's own
  // price didn't win, and that it isn't the exchange's break-even price
  'tpsl-breakeven-floor-explain-v0-v1': {
    zh: '保本线 {v0} 生效中。止盈成交后，Hoko 把止损抬到保本线（开仓均价加上手续费），之后按你设的价和保本线里更早平仓的那个触发。你设的止损 {v1} 仍保存着，改到比保本线更紧才会生效。保本线不是交易所显示的保本价：后者由交易所计算、另含资金费，两个数会略有差别。',
    en: 'Break-even floor {v0} in effect. After a take-profit filled, Hoko raised the stop to the break-even floor (average entry plus fees); from then on it fires on whichever of your price and the floor exits earlier. Your stop {v1} is still saved, and takes over once it’s tighter than the floor. The floor isn’t the exchange’s break-even price — the exchange computes that one itself and includes funding, so the two differ slightly.',
  },
  // The floor exists but the user's own stop is tighter, so the user's price
  // is what fires
  'tpsl-breakeven-floor-explain-standby-v0': {
    zh: '保本线 {v0}：止盈成交后 Hoko 给止损设的下限（开仓均价加上手续费）。你设的止损比它更紧，按你设的价触发；改到保本线之外则按保本线触发。保本线不是交易所显示的保本价：后者由交易所计算、另含资金费，两个数会略有差别。',
    en: 'Break-even floor {v0}: the limit Hoko set for the stop after a take-profit filled (average entry plus fees). Your stop is tighter, so your price fires; move it past the floor and the floor fires instead. The floor isn’t the exchange’s break-even price — the exchange computes that one itself and includes funding, so the two differ slightly.',
  },
  'tpsl-breakeven-floor-explain-v0': {
    zh: '保本线 {v0} 生效中。止盈成交后，Hoko 把止损抬到保本线（开仓均价加上手续费），止损不会再按更差的价触发。保本线不是交易所显示的保本价：后者由交易所计算、另含资金费，两个数会略有差别。',
    en: 'Break-even floor {v0} in effect. After a take-profit filled, Hoko raised the stop to the break-even floor (average entry plus fees), so it won’t fire at a worse price. The floor isn’t the exchange’s break-even price — the exchange computes that one itself and includes funding, so the two differ slightly.',
  },
} as const satisfies Messages;
