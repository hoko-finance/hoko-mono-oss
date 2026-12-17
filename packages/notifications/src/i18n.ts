import { type Db, schema } from '@hoko/db';
import { type UserLang, userLang } from '@hoko/schemas';
import { eq } from 'drizzle-orm';

/**
 * Localization of notification copy.
 *
 * Keys are flat slugs, the same convention as the frontend's
 * `apps/web/src/i18n` (#213, rationale in its index.ts):
 * `nt(lang, 'cond-kind-executed-symbol', {…})`; each entry lists all
 * languages side by side (`{ zh, en }`), so a missing language turns the
 * build red, and `nt()` won't compile with a slug absent from the
 * dictionary — back when the Chinese text was the key, `nt()` took a bare
 * `string`, and a single typo would just silently leak Chinese into English
 * notifications.
 *
 * A slug's first segment is the **notification category**, mapping one-to-one
 * to the dictionary's sections:
 * `account` account line · `fill` fill reports · `pnl` close-PnL line ·
 * `expiry` option expiry reminders · `ttl` order-TTL-expiry cancels · `reap`
 * positionless protective legs canceled · `claim` child orders placed by the
 * exchange · `cond` conditional-order execution · `fail` execution-failure
 * reasons (followed directly by engine's failure code; final-state wording
 * adds `-final`) · `void` conditional orders voided on expiry · `liq`
 * liquidation alerts · `wrong-sl` stop-loss on the far side of the
 * liquidation price · `price` chart price alerts (#2025) · `copy`
 * copy-trading errors · `test` test notification ·
 * `fault` account auth faults · `tg` Telegram conversation · `quiet` the
 * quiet-hours digest. A new kind of
 * notification gets a new prefix, registered in
 * tests/notify-i18n-messages.test.ts.
 *
 * The biggest difference from the frontend is **where the language comes
 * from**: there's no localStorage here, and no ambient "current user" — one
 * emit serves one userId, and the language must be read explicitly from the
 * account, so every copy function takes a `lang` parameter (see
 * emitNotification's render).
 */

export type NotifyLang = UserLang;

/**
 * Chinese is used when the account has no language set.
 *
 * Different from the frontend's "follow the browser" criterion, and it has to
 * be: when the server sends a notification the user most likely doesn't have
 * the page open, so there's no browser language to follow. It falls back to
 * Chinese because this product's existing users and source copy are Chinese;
 * once the user picks a language on the login or settings page the account
 * has a value, and this fallback no longer applies.
 */
export const DEFAULT_NOTIFY_LANG: NotifyLang = 'zh';

const PLACEHOLDER = /\{(\w+)\}/g;

export type NtParams = Record<string, string | number | undefined>;

/**
 * Notification dictionary: `slug → { zh, en }` (conventions in the file
 * header).
 *
 * Only **user-visible** text goes here: titles, bodies, the environment label
 * in the account line. Dedupe keys, thread keys and landing paths aren't copy
 * and stay out.
 *
 * Exported only for the checks in the repo-root
 * tests/notify-i18n-messages.test.ts; sending notifications always goes
 * through `nt()`.
 */
export const NOTIFY_MESSAGES = {
  // —— Account line ——
  'account-demo': { zh: '（模拟盘）', en: ' (demo)' },

  // —— Fill reports (api) ——
  'fill-filled': { zh: '已成交', en: 'Filled' },
  'fill-partially-filled': { zh: '部分成交', en: 'Partially filled' },
  'fill-title': { zh: '{status} · {symbol}', en: '{status} · {symbol}' },
  'fill-body': {
    zh: '{market}{side} {quantity}{price}',
    en: '{market} {side} {quantity}{price}',
  },
  'fill-perp': { zh: '永续', en: 'Perp' },
  'fill-option': { zh: '期权', en: 'Option' },
  'fill-spot': { zh: '现货', en: 'Spot' },
  'fill-buy': { zh: '买入', en: 'buy' },
  'fill-sell': { zh: '卖出', en: 'sell' },

  // —— Close-PnL line (pnlLine in format.ts, shared by four event sources) ——
  'pnl-realized': {
    zh: '本笔盈亏 {amount} {currency}（{detail}）',
    en: 'Realized P&L {amount} {currency} ({detail})',
  },
  'pnl-realized-under': {
    zh: '本笔盈亏 {direction}不足 {amount} {currency}（{detail}）',
    en: 'Realized P&L: {direction} under {amount} {currency} ({detail})',
  },
  'pnl-price-pct': { zh: '价格 {pct}', en: 'price {pct}' },
  'pnl-roe-pct': { zh: '收益率 {pct}', en: 'ROE {pct}' },
  'pnl-before-fees': { zh: '未计手续费', en: 'before fees' },
  // Separator between items inside the parentheses: full-width comma for
  // Chinese, comma + space for English
  'pnl-detail-sep': { zh: '，', en: ', ' },
  'pnl-profit': { zh: '盈利', en: 'profit' },
  'pnl-loss': { zh: '亏损', en: 'loss' },

  // —— Option expiry reminders (api) ——
  'expiry-option-expiring-about-hours-h-left': {
    zh: '期权临近到期 · 剩余约 {hours} 小时',
    en: 'Option expiring · about {hours}h left',
  },
  'expiry-symbol-settles-automatically-expiry-close-early': {
    zh: '{symbol} 到期后将自动结算，可提前平仓锁定盈亏。',
    en: '{symbol} settles automatically at expiry. Close early to lock in your P&L.',
  },

  // —— Order TTL expiry cancels (engine ttlScan) ——
  'ttl-order-expired-symbol': {
    zh: '⏰ 订单有效期已到 · {symbol}',
    en: '⏰ Order expired · {symbol}',
  },
  'ttl-expired-unfilled': {
    zh: '有效期 {ttl} 分钟已到，该委托未成交，已自动撤销。',
    en: 'Its {ttl}-minute lifetime is up. The order never filled and has been canceled automatically.',
  },
  'ttl-expired-partially-filled': {
    zh: '有效期 {ttl} 分钟已到，已成交 {filled}，剩余 {rest} 已自动撤销。',
    en: 'Its {ttl}-minute lifetime is up. {filled} filled; the remaining {rest} has been canceled automatically.',
  },

  // —— Positionless protective legs auto-canceled (api) ——
  'reap-protective-order-auto-canceled-symbol': {
    zh: '保护单已自动撤销 · {symbol}',
    en: 'Protective order auto-canceled · {symbol}',
  },
  'reap-long': { zh: '多头', en: 'Long' },
  'reap-short': { zh: '空头', en: 'Short' },
  'reap-side-position-gone-so-reduce-only': {
    zh: '{side}仓位已不在，这张只减仓的保护委托没有仓可平。',
    en: 'Your {side} position is gone, so this reduce-only protective order has nothing left to close.',
  },
  'reap-there-no-position-left-contract-so': {
    zh: '该合约已无仓位，这张只减仓的保护委托没有仓可平。',
    en: 'There is no position left on this contract, so this reduce-only protective order has nothing to close.',
  },
  'reap-canceled-one-triggering-price': {
    zh: '已撤销触发价 {price} 的那条。',
    en: 'Canceled the one triggering at {price}.',
  },
  'reap-left-place-would-fire-next-position': {
    zh: '留着它会在你下次建仓时触发，平掉那笔新仓。',
    en: 'Left in place, it would fire on your next position and close it.',
  },

  // —— Exchange-placed child orders claimed (api, see
  // notifyExchangeTriggerExecuted) ——
  'claim-kind-triggered-symbol': {
    zh: '{kind}已触发 · {symbol}',
    en: '{kind} triggered · {symbol}',
  },
  'claim-protective-order': { zh: '保护单', en: 'Protective order' },
  'claim-exchange-action-quantity-price-per-strategy': {
    zh: '交易所已按策略{action} {quantity}{price}。',
    en: 'The exchange {action} {quantity}{price} per your strategy.',
  },
  'claim-closed': { zh: '平仓', en: 'closed' },
  'claim-opened': { zh: '建仓', en: 'opened' },
  'claim-at-price': { zh: ' @ {price}', en: ' @ {price}' },
  'claim-exchange-placed-order-see-order-list': {
    zh: '交易所已代为下单，成交进度以委托列表为准。',
    en: 'The exchange placed the order — see the order list for fill progress.',
  },

  // —— Conditional-order execution (engine) ——
  'cond-kind-executed-symbol': {
    zh: '{kind}已执行 · {symbol}',
    en: '{kind} executed · {symbol}',
  },
  'cond-kind-failed-symbol': {
    zh: '⚠️ {kind}执行失败 · {symbol}',
    en: '⚠️ {kind} failed · {symbol}',
  },
  'cond-take-profit': { zh: '止盈', en: 'Take-profit' },
  'cond-stop-loss': { zh: '止损', en: 'Stop-loss' },
  // Breakeven backstop leg (#1488): the stop the breakeven rule adds for the
  // part of the position the user's own stops don't cover
  'cond-breakeven-backstop': { zh: '保本兜底止损', en: 'Breakeven backstop' },
  'cond-trigger-order': { zh: '计划委托', en: 'Trigger order' },
  'cond-scheduled-close': { zh: '定时平仓', en: 'Scheduled close' },
  'cond-filled-quantity': { zh: '已成交 {quantity}', en: 'filled {quantity}' },
  'cond-filled-quantity-total-rest-still-book': {
    zh: '已成交 {quantity} / 共 {total}，其余仍在挂单',
    en: 'filled {quantity} of {total}, the rest is still on the book',
  },
  'cond-order-placed-waiting-fill': {
    zh: '委托已挂出，等待成交',
    en: 'order placed, waiting to fill',
  },
  'cond-trigger-price-result': {
    zh: '触发价 {price}，{result}。',
    en: 'Trigger {price} — {result}.',
  },
  'cond-result-sentence': { zh: '{result}。', en: '{result}.' },
  'cond-tp-sl-could-not-attached-order': {
    zh: '⚠️ 该委托的止盈止损未能自动挂出，请手动检查。',
    en: '⚠️ TP/SL could not be attached to this order automatically — please check it yourself.',
  },
  'cond-trigger-price-why': {
    zh: '触发价 {price}。{why}',
    en: 'Trigger {price}. {why}',
  },
  'cond-reason-reason': { zh: '原因：{reason}。', en: 'Reason: {reason}.' },
  'cond-exchange-did-not-accept-order': {
    zh: '交易所未接受这笔委托。',
    en: 'The exchange did not accept this order.',
  },
  'cond-monitoring-continues-try-again-keep-eye': {
    zh: '系统仍在监控该合约并会继续尝试，请留意持仓风险。',
    en: 'Monitoring continues and it will try again — keep an eye on your position risk.',
  },
  'cond-conditional-order-has-stopped-please-check': {
    zh: '该条件单已停止，请手动检查持仓。',
    en: 'This conditional order has stopped — please check your position.',
  },

  // —— Conditional orders voided on expiry (engine, see
  // notifyConditionalExpired) ——
  'void-kind-expired-symbol': {
    zh: '⏰ {kind}已失效 · {symbol}',
    en: '⏰ {kind} expired · {symbol}',
  },
  'void-contract-has-expired-trigger-price-price': {
    zh: '合约已到期，触发价 {price} 始终没有被触达。',
    en: 'The contract has expired and the trigger price {price} was never reached.',
  },
  'void-contract-has-expired-trigger-condition-never': {
    zh: '合约已到期，触发条件始终没有被满足。',
    en: 'The contract has expired and the trigger condition was never met.',
  },
  'void-order-void-not-placed': {
    zh: '这笔委托已作废，不会再下单。',
    en: 'This order is void and will not be placed.',
  },

  // Execution-failure reasons (one-to-one with engine's FAIL_REASON_TEXT)
  'fail-no-position': {
    zh: '未找到对应持仓（可能已被平掉或强平）',
    en: 'No matching position (it may already be closed or liquidated)',
  },
  'fail-nothing-closable': {
    zh: '当前没有可平数量（可能被在途委托占住）',
    en: 'Nothing closable right now (orders in flight may be holding it)',
  },
  'fail-close-locked': {
    zh: '该合约另一笔平仓仍在处理中',
    en: 'Another close on this contract is still processing',
  },
  // #1546 / #1571: the close lock was lost before the order went out —
  // nothing was sent, another close may be running; retried like close_locked
  // Audit T3: the opposite price itself is outside the exchange's price band
  // — no fillable price now; soft retry until the band moves (#1571: had no
  // text, the notice went out without a reason)
  'fail-price-band-blocked': {
    zh: '对手价超出交易所限价范围，暂时无法成交，稍后重试',
    en: "The opposite price is outside the exchange's price band; nothing can fill right now, retrying",
  },
  'fail-close-lock-lost': {
    zh: '平仓锁在下单前失效，另一笔平仓可能正在处理，本轮未下单',
    en: 'The close lock lapsed before placing; another close may be running, so nothing was sent this round',
  },
  'fail-meta-unavailable': {
    zh: '暂时取不到合约参数',
    en: 'Contract parameters are unavailable',
  },
  'fail-no-liquidity': {
    zh: '盘口暂时没有可成交的对手价',
    en: 'No tradable quote on the other side',
  },
  'fail-book-unavailable': {
    zh: '暂时读不到盘口（交易所限频或超时），稍后重试',
    en: 'The order book could not be read (exchange rate limit or timeout); retrying',
  },
  'fail-no-mark': {
    zh: '暂时取不到标记价',
    en: 'The mark price is unavailable',
  },
  'fail-no-multiplier': {
    zh: '暂时取不到合约乘数',
    en: 'The contract multiplier is unavailable',
  },
  'fail-insufficient-balance': {
    zh: '账户可用保证金不足',
    en: 'Insufficient available margin',
  },
  'fail-claimed-close-canceled-unfilled': {
    zh: '交易所代发的平仓委托未成交即被撤销（可能已无仓可平）。',
    en: 'The closing order the exchange placed was canceled without filling (the position may already be gone).',
  },
  'fail-claimed-order-canceled-unfilled': {
    zh: '交易所代发的委托未成交即被撤销。',
    en: 'The order the exchange placed was canceled without filling.',
  },
  'fail-ioc-partial': {
    zh: '盘口深度不足，只成交了部分，其余未成交',
    en: 'Not enough depth on the book — only part filled, the rest did not',
  },
  'fail-ack-unknown': {
    zh: '交易所未及时确认这笔委托',
    en: 'The exchange did not confirm this order in time',
  },
  'fail-invalid-limit-price': {
    zh: '委托价不合法',
    en: 'The order price is not valid',
  },
  'fail-custom-price-missing': {
    zh: '策略缺少自定义委托价',
    en: 'The strategy has no custom order price',
  },
  'fail-price-option-missing': {
    zh: '策略指定的委托价来源不可用',
    en: 'The order price source the strategy specifies is unavailable',
  },
  'fail-contract-expired': { zh: '合约已到期', en: 'The contract has expired' },
  'fail-contract-not-found': {
    zh: '合约已下架或不可交易',
    en: 'The contract is delisted or not tradable',
  },
  'fail-no-trade-permission': {
    zh: 'API Key 缺少交易权限',
    en: 'The API key lacks trade permission',
  },
  'fail-market-circuit-open': {
    zh: '交易所行情连接异常',
    en: 'The exchange market-data connection is unhealthy',
  },
  'fail-persist-failed': {
    zh: '订单落库失败',
    en: 'The order could not be persisted',
  },
  'fail-attempt-id-burnt': {
    zh: '上一次提交结果未知，已中止重发以免重复下单',
    en: 'The previous submission had an unknown outcome; resending was aborted to avoid a duplicate order',
  },
  'fail-pre-write-timeout': {
    zh: '交易所响应超时，委托没有发出，稍后重试',
    en: 'The exchange timed out before the order was sent; retrying shortly',
  },
  'fail-entry-cancel-failed': {
    zh: '同组计划委托撤销失败',
    en: 'A trigger order in the same group could not be canceled',
  },
  'fail-source-cancel-failed': {
    zh: '开仓委托的未成交余量撤销失败',
    en: "The entry order's unfilled remainder could not be canceled",
  },
  'fail-source-fill-unverified': {
    zh: '开仓委托已撤销但成交量未能核实，等待重查',
    en: 'The entry order was canceled but its fill could not be verified; re-checking',
  },
  'fail-source-gone-unverified': {
    zh: '交易所回报开仓委托已不在挂单（可能已成交），成交量未能核实，等待重查',
    en: 'The exchange reports the entry order is no longer open (it may have filled), but its fill could not be verified; re-checking',
  },
  'fail-ioc-fill-unverified': {
    zh: '平仓委托已受理但成交量未能核实，等待重查',
    en: 'The close order was accepted but its fill could not be verified; re-checking',
  },
  'fail-carried-short': {
    zh: '上一次触发的平仓委托已核实成交，仓位随后增加，剩余部分待补平',
    en: 'The close order from the previous trigger was verified as filled, but the position grew since; the remainder is pending',
  },
  'fail-carried-resting-unverified': {
    zh: '上一次触发的平仓委托仍挂着，撤单结果未能核实，稍后重试',
    en: 'The close order from the previous trigger is still open and its cancellation could not be verified; retrying shortly',
  },
  // Final-state wording for the same two codes (engine's
  // FAIL_REASON_TEXT_FINAL, sent once retries are exhausted)
  'fail-source-fill-unverified-final': {
    zh: '开仓委托已撤销，但成交量多次核实未果，已放弃自动平仓',
    en: 'The entry order was canceled, but its fill could not be verified after repeated attempts; automatic closing was abandoned',
  },
  'fail-source-gone-unverified-final': {
    zh: '交易所回报开仓委托已不在挂单（可能已全部成交），但成交量多次核实未果，已放弃自动平仓',
    en: 'The exchange reports the entry order is no longer open (it may have fully filled), but its fill could not be verified after repeated attempts; automatic closing was abandoned',
  },
  'fail-ioc-fill-unverified-final': {
    zh: '委托已受理，但成交量多次核实未果，已放弃重查',
    en: 'The order was accepted, but its fill could not be verified after repeated attempts; re-checking was abandoned',
  },
  'fail-execute-threw': {
    zh: '执行过程出现内部错误，稍后重试',
    en: 'An internal error interrupted execution; retrying shortly',
  },
  'fail-entry-in-flight-timeout': {
    zh: '等待同组计划委托落定超时',
    en: 'Timed out waiting for a trigger order in the same group to settle',
  },

  // —— Chart price alerts (engine, #2025); same words as the page's toast ——
  'price-alert-symbol': {
    zh: '{symbol} 价格提醒',
    en: 'Price alert: {symbol}',
  },
  'price-crossed-up': { zh: '上穿 {level}', en: 'Crossed up {level}' },
  'price-crossed-down': { zh: '下穿 {level}', en: 'Crossed down {level}' },
  'price-crossed-up-line': {
    zh: '上穿画线（{level}）',
    en: 'Crossed up the line ({level})',
  },
  'price-crossed-down-line': {
    zh: '下穿画线（{level}）',
    en: 'Crossed down the line ({level})',
  },
  'price-above': { zh: '高于 {level}', en: 'Above {level}' },
  'price-below': { zh: '低于 {level}', en: 'Below {level}' },
  'price-above-line': {
    zh: '高于画线（{level}）',
    en: 'Above the line ({level})',
  },
  'price-below-line': {
    zh: '低于画线（{level}）',
    en: 'Below the line ({level})',
  },
  'price-entered-channel': {
    zh: '进入通道 {lower} – {upper}',
    en: 'Entered the channel {lower} – {upper}',
  },
  'price-left-channel': {
    zh: '离开通道 {lower} – {upper}',
    en: 'Left the channel {lower} – {upper}',
  },
  'price-inside-channel': {
    zh: '在通道内 {lower} – {upper}',
    en: 'Inside the channel {lower} – {upper}',
  },
  'price-outside-channel': {
    zh: '在通道外 {lower} – {upper}',
    en: 'Outside the channel {lower} – {upper}',
  },
  'price-now': { zh: '现价 {price}', en: 'Now {price}' },
  'price-may-be-late': {
    zh: '行情曾中断，这条提醒可能延迟',
    en: 'The price feed had dropped; this alert may be late',
  },

  // —— Liquidation alerts (engine) ——
  'liq-liquidation-warning-symbol': {
    zh: '⚠️ 爆仓预警 · {symbol}',
    en: '⚠️ Liquidation warning · {symbol}',
  },
  'liq-about-used-margin-buffer-used-up': {
    zh: '保证金缓冲已消耗约 {used}%，当前价距爆仓价还有 {distance}%（爆仓价 {price}）。',
    en: 'About {used}% of your margin buffer is used up; the price is still {distance}% away from liquidation (at {price}).',
  },
  // Fallback when a dirty entry price makes the buffer-used ratio
  // uncomputable (can only be triggered by the absolute "distance to
  // liquidation <2%" fallback tier)
  'liq-current-price-about-distance-from-liquidation': {
    zh: '当前价距爆仓价约 {distance}%（爆仓价 {price}）。',
    en: 'The current price is about {distance}% from liquidation (at {price}).',
  },
  // A separate line rather than appended to the two sentences above: the
  // downgraded notification for a position with an effective stop-loss
  // omits it
  'liq-add-margin-reduce-position': {
    zh: '请补充保证金或减仓。',
    en: 'Add margin or reduce the position.',
  },
  // Downgraded tier (covered by an effective stop-loss; only this one is sent
  // per day)
  'liq-stop-loss-price-full-size-market': {
    zh: '你的止损在 {price}（满仓市价），会先于爆仓触发，因此这个仓今天只提醒这一次。',
    en: 'Your stop-loss at {price} (full size, market) fires before liquidation, so this position is only flagged once today.',
  },
  // Names the reason when protection doesn't hold (reported at every tier as
  // usual); values map one-to-one to StopLossFlaw
  'liq-stop-loss-sits-far-side-liquidation': {
    zh: '你挂的止损落在爆仓价的另一侧，永远轮不到它先触发，请检查触发价。',
    en: 'Your stop-loss sits on the far side of the liquidation price, so it can never fire first. Check its trigger price.',
  },
  'liq-stop-loss-so-close-liquidation-price': {
    zh: '你挂的止损离爆仓价太近，滑点足以让它落在爆仓之后，等于没有保护。',
    en: 'Your stop-loss is so close to the liquidation price that slippage alone can land it after liquidation — it protects nothing.',
  },
  'liq-stop-loss-executes-limit-order-which': {
    zh: '你挂的止损是限价执行，跳空行情里可能挂不出去，不能指望它兜底。',
    en: 'Your stop-loss executes as a limit order, which may never fill in a gapping market — do not count on it.',
  },
  'liq-stop-loss-currently-paused-not-fire': {
    zh: '你挂的止损当前处于暂停状态，此刻不会触发。',
    en: 'Your stop-loss is currently paused and will not fire.',
  },
  'liq-stop-loss-covers-only-about-covered': {
    zh: '你挂的止损只覆盖约 {covered}% 的仓位，其余部分照样会爆。',
    en: 'Your stop-loss covers only about {covered}% of the position; the rest can still be liquidated.',
  },
  'liq-price-has-already-crossed-stop-loss': {
    zh: '当前价已越过你的止损触发价，仓位却还在——那条止损没有按预期成交。',
    en: 'The price has already crossed your stop-loss trigger yet the position is still open — that stop did not fill as expected.',
  },

  // —— Stop-loss on the far side of the liquidation price (engine; a separate
  // notification from the tiered alerts above) ——
  'wrong-sl-stop-loss-wrong-side-liquidation-symbol': {
    zh: '⚠️ 止损挂在了爆仓价的另一侧 · {symbol}',
    en: '⚠️ Stop-loss on the wrong side of liquidation · {symbol}',
  },
  'wrong-sl-stop-loss-triggers-trigger-but-position': {
    zh: '你挂的止损触发价是 {trigger}，而这个仓的爆仓价是 {liq}。',
    en: 'Your stop-loss triggers at {trigger}, but this position gets liquidated at {liq}.',
  },
  'wrong-sl-long-positions-stop-has-sit-above': {
    zh: '多头的止损价要高于爆仓价才轮得到它先触发；现在价格跌下去会先被强平，这条止损等于不存在。',
    en: "A long position's stop has to sit above the liquidation price to fire first. As it stands, a falling price liquidates you before the stop is ever reached — it protects nothing.",
  },
  'wrong-sl-short-positions-stop-has-sit-below': {
    zh: '空头的止损价要低于爆仓价才轮得到它先触发；现在价格涨上去会先被强平，这条止损等于不存在。',
    en: "A short position's stop has to sit below the liquidation price to fire first. As it stands, a rising price liquidates you before the stop is ever reached — it protects nothing.",
  },
  'wrong-sl-move-trigger-other-side-liquidation-price': {
    zh: '请把触发价改到爆仓价的另一侧，或补充保证金把爆仓价推开。',
    en: 'Move the trigger to the other side of the liquidation price, or add margin to push that price further away.',
  },

  // —— Copy-trading errors (engine) ——
  'copy-copying-paused-automatically-trader': {
    zh: '跟单已自动暂停 · {trader}',
    en: 'Copying paused automatically · {trader}',
  },
  'copy-copy-order-failed-trader-n-max': {
    zh: '跟单下单失败 · {trader}（第 {n}/{max} 次）',
    en: 'Copy order failed · {trader} ({n}/{max})',
  },
  'copy-stopped-following-after-max-consecutive-failures': {
    zh: '连续 {max} 次失败，已停止跟随。原因：{reason}',
    en: 'Stopped following after {max} consecutive failures. Reason: {reason}',
  },
  'copy-reason-copying-pauses-automatically-after-max': {
    zh: '{reason}。连续 {max} 次失败将自动暂停跟单。',
    en: '{reason}. Copying pauses automatically after {max} consecutive failures.',
  },
  // —— "发送测试通知" (Send test notification) (bypasses emitNotification,
  // see api's notifications route) ——
  'test-hoko-test-notification': {
    zh: 'Hoko 测试通知',
    en: 'Hoko test notification',
  },
  'test-all-set-receive-hoko-trading-notifications': {
    zh: '你已经可以收到 Hoko 的交易通知了。',
    en: 'You are all set to receive Hoko trading notifications.',
  },

  // —— Account auth faults (api sync / engine conditional orders, #416) ——
  'fault-exchange-rejected-hokos-requests-ip-not': {
    zh: '交易所拒绝了 Hoko 的请求：IP 不在白名单',
    en: "Exchange rejected Hoko's requests: IP not allowlisted",
  },
  'fault-api-key-has-ip-allowlist-doesnt': {
    zh: '该 API Key 配置了 IP 白名单，但不包含 Hoko 服务器的出口 IP。请把出口 IP 加入白名单（无需重新绑定），IP 见工作台顶部提示。',
    en: "This API key has an IP allowlist that doesn't include Hoko's server egress IP. Add the egress IP to the allowlist (no need to reconnect the key) — the IP is shown at the top of the Dashboard.",
  },
  'fault-exchange-rejected-hokos-requests-api-key': {
    zh: '交易所拒绝了 Hoko 的请求：API Key 已失效',
    en: "Exchange rejected Hoko's requests: API key no longer valid",
  },
  'fault-key-may-have-deleted-expired-may': {
    zh: 'Key 可能已被删除、过期，或与所选环境（实盘 / 模拟盘）不符。请到交易所核对后重新绑定。',
    en: 'The key may have been deleted or expired, or it may not match the selected environment (live / demo). Check it on the exchange, then connect it again.',
  },
  'fault-account-has-tp-sl-orders-managed': {
    zh: '该账户上有 Hoko 托管的止盈止损，处理之前它们无法执行。',
    en: 'This account has TP/SL orders managed by Hoko — they cannot execute until this is fixed.',
  },

  // —— Telegram ——
  'tg-view-hoko': { zh: '在 Hoko 中查看', en: 'View in Hoko' },
  'tg-linked-fill-reports-tp-sl-triggers': {
    zh: '✅ 绑定成功。成交回报、止盈止损触发、到期与爆仓预警会发到这里。\n随时发送 /stop 可以解除。',
    en: '✅ Linked. Fill reports, TP/SL triggers, expiry and liquidation warnings will arrive here.\nSend /stop at any time to unlink.',
  },
  'tg-code-already-used-chat-linked-nothing': {
    zh: '✅ 此验证码已被使用，当前对话已绑定成功，不用重复操作。\n成交回报、止盈止损触发、到期与爆仓预警都会发到这里。随时发送 /stop 可以解除。',
    en: '✅ This code was already used and this chat is linked — nothing more to do.\nFill reports, TP/SL triggers, expiry and liquidation warnings all arrive here. Send /stop at any time to unlink.',
  },
  'tg-code-already-used-chat-linked-but': {
    zh: '此验证码已被使用，当前对话已绑定，但投递当前是关闭状态（可能是此前投递失败被自动停用）。请回 Hoko 的通知中心重新开启。',
    en: 'This code was already used and this chat is linked, but delivery is currently off (it may have been disabled automatically after repeated failures). Turn it back on under Notifications in Hoko.',
  },
  'tg-unlinked-chat-no-longer-receive-hoko': {
    zh: '已解除绑定，这里不会再收到 Hoko 的通知。',
    en: 'Unlinked. This chat will no longer receive Hoko notifications.',
  },
  'tg-linked-delivering-send-stop-unlink': {
    zh: '已绑定，通知投递中。发送 /stop 可解除。',
    en: 'Linked and delivering. Send /stop to unlink.',
  },
  'tg-linked-but-delivery-currently-off-may': {
    zh: '已绑定，但投递当前是关闭状态（可能是此前投递失败被自动停用）。请回 Hoko 的通知中心重新开启。',
    en: 'Linked, but delivery is currently off (it may have been disabled automatically after repeated failures). Turn it back on under Notifications in Hoko.',
  },
  // —— Quiet-hours digest (#1962) ——
  // Says up front that these are **late**, and the intro repeats it: a fill
  // from 04:47 arriving at 08:00 must not read as a fresh order
  'quiet-digest-title': {
    zh: '🌙 免打扰时段补发 · {count} 条',
    en: '🌙 Held during quiet hours · {count}',
  },
  'quiet-digest-intro': {
    zh: '以下消息发生在免打扰时段（{window}），现在补发，不是新的委托或成交。时间为 {tz}。',
    en: 'These came in during your quiet hours ({window}) and are delivered now. They are not new orders or fills. Times are {tz}.',
  },
  // Push shows a few lines at most: the same message, one line
  'quiet-digest-push-intro': {
    zh: '免打扰时段的补发，不是新的委托或成交（{tz}）',
    en: 'Held during quiet hours, not new orders or fills ({tz})',
  },
  'quiet-digest-more': {
    zh: '另有 {count} 条未列出，在 Hoko 通知中心查看全部。',
    en: '{count} more not shown. See them all under Notifications in Hoko.',
  },
} as const satisfies Readonly<
  Record<string, Readonly<Record<NotifyLang, string>>>
>;

function interpolate(text: string, params?: NtParams): string {
  if (!params) return text;
  return text.replace(PLACEHOLDER, (whole, name: string) =>
    name in params ? String(params[name]) : whole,
  );
}

export type NotifyKey = keyof typeof NOTIFY_MESSAGES;

/** Translates one piece of notification copy */
export function nt(
  lang: NotifyLang,
  key: NotifyKey,
  params?: NtParams,
): string {
  return interpolate(NOTIFY_MESSAGES[key][lang], params);
}

/**
 * Gets the user's notification language.
 *
 * If the user isn't found, the column is empty or holds an unrecognized
 * value, fall back to DEFAULT_NOTIFY_LANG — language is a **presentation**
 * attribute of a notification and must never stop it from being sent.
 */
export async function resolveUserLang(
  db: Db,
  userId: string,
): Promise<NotifyLang> {
  // try wraps the whole thing rather than just `.catch()`: the latter catches
  // rejections but not "throws while accessing a property"
  try {
    const row = await db.query.users.findFirst({
      columns: { lang: true },
      where: eq(schema.users.id, userId),
    });
    const parsed = userLang.safeParse(row?.lang);
    return parsed.success ? parsed.data : DEFAULT_NOTIFY_LANG;
  } catch {
    return DEFAULT_NOTIFY_LANG;
  }
}
