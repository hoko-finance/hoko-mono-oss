import type { Messages } from './types';

/**
 * 「行情数据源」 on the settings page (#2284, epic #2287): the user's own
 * Alpaca / Massive keys and which source serves which asset class. Keys are
 * flat slugs prefixed `market-data-`; reasoning in i18n/index.ts.
 */
export const marketData = {
  'market-data-title': { zh: '行情数据源', en: 'Market data sources' },
  'market-data-intro': {
    zh: '行情页的美股、ETF、外汇、期货与指数，用你自己的数据源 Key 获取，只显示给你本人。免费档的数据有延迟。',
    en: 'Stocks, ETFs, forex, futures and indices on the Markets page are fetched with your own data source keys and shown to you only. Free-tier data is delayed.',
  },
  'market-data-load-failed': {
    zh: '数据源设置没取到',
    en: 'Could not load data source settings',
  },
  'market-data-coverage': {
    zh: '各类行情用哪个数据源',
    en: 'Which source serves each asset class',
  },
  'market-data-class': { zh: '类别', en: 'Class' },
  'market-data-class-stock': { zh: '股票', en: 'Stocks' },
  'market-data-class-etf': { zh: 'ETF', en: 'ETFs' },
  'market-data-class-forex': { zh: '外汇', en: 'Forex' },
  'market-data-class-futures': { zh: '期货', en: 'Futures' },
  'market-data-class-index': { zh: '指数', en: 'Indices' },
  'market-data-not-covered': {
    zh: '{provider} 没有这类行情',
    en: '{provider} does not offer this class',
  },
  'market-data-pick-source': {
    zh: '用 {provider} 获取{cls}行情',
    en: 'Use {provider} for {cls}',
  },
  'market-data-route-in-use': { zh: '使用中', en: 'In use' },
  'market-data-route-fallback': {
    zh: '{chosen} 未配置 Key，暂用 {actual}',
    en: 'No {chosen} key: using {actual}',
  },
  'market-data-route-none': { zh: '未配置 Key', en: 'No key set' },
  'market-data-route-yahoo-off': {
    zh: 'Yahoo 未开启，暂用 {actual}',
    en: 'Yahoo is off: using {actual}',
  },
  'market-data-yahoo-unofficial': { zh: '非官方', en: 'Unofficial' },
  'market-data-yahoo-no-key': { zh: '无需 Key', en: 'no key' },
  'market-data-yahoo-note': {
    zh: '覆盖股票、ETF、外汇、期货与指数，含当日盘中数据；分钟线只回溯约 30 天。开启后可在下表把它选为某类的数据源，没有可用 Key 的类别也会改用它。',
    en: "Covers stocks, ETFs, forex, futures and indices, including today's intraday data; minute bars go back about 30 days. Once on, you can pick it for a class below, and classes without a usable key use it.",
  },
  'market-data-yahoo-warning': {
    zh: '这是 Yahoo Finance 网页自己使用的非官方接口，不是 Yahoo 授权的数据服务：按 Yahoo 的条款只限个人使用，不得转给他人；接口可能延迟、限流或随时失效，数据准确性与可用性没有保证。开启后由 Hoko 的服务器代你请求。',
    en: "These are Yahoo Finance's own unofficial endpoints, not a data service Yahoo licenses: under Yahoo's terms the data is for personal use only and must not be passed on; the endpoints may lag, rate-limit or stop at any time, and accuracy and availability aren't guaranteed. Once on, Hoko's server fetches it for you.",
  },
  'market-data-yahoo-terms': { zh: 'Yahoo 服务条款', en: "Yahoo's terms" },
  'market-data-yahoo-toggle': {
    zh: '启用 Yahoo Finance 作数据源',
    en: 'Use Yahoo Finance as a data source',
  },
  'market-data-yahoo-failed': {
    zh: 'Yahoo Finance 开关没保存上，请重试',
    en: "Couldn't save the Yahoo Finance switch. Try again",
  },
  'market-data-route-plan-lacks': {
    zh: '你的 {provider} 套餐不含',
    en: 'Not in your {provider} plan',
  },
  'market-data-route-plan-fallback': {
    zh: '{chosen} 套餐不含，暂用 {actual}',
    en: 'Not in your {chosen} plan: using {actual}',
  },
  'market-data-plan-lacks': {
    zh: '你的 {provider} 套餐不含{cls}',
    en: 'Your {provider} plan has no {cls}',
  },
  'market-data-index-paid': {
    zh: 'Massive 免费档只含部分指数',
    en: "Massive's free tier has only some indices",
  },
  'market-data-route-partial': {
    zh: '部分{cls}（套餐限制）',
    en: 'Some {cls} (plan limit)',
  },
  'market-data-alpaca-note': {
    zh: '免费档：美股与 ETF，约延迟 15 分钟，每分钟 200 次',
    en: 'Free tier: US stocks and ETFs, about 15 minutes delayed, 200 requests a minute',
  },
  'market-data-massive-note': {
    zh: '免费档：股票历史 2 年，外汇与期货只到前一交易日收盘，只含部分指数，每分钟 5 次',
    en: 'Free tier: 2 years of stock history, forex and futures only up to the previous close, only some indices, 5 requests a minute',
  },
  'market-data-key-none': { zh: '未配置', en: 'Not set' },
  'market-data-key-set': {
    zh: 'Key …{hint} · 验证于 {date}',
    en: 'Key …{hint} · verified {date}',
  },
  'market-data-key-add': { zh: '填写 Key', en: 'Add key' },
  'market-data-key-replace': { zh: '更换', en: 'Replace' },
  'market-data-key-delete': { zh: '删除', en: 'Delete' },
  'market-data-key-signup': { zh: '注册免费账号', en: 'Free sign-up' },
  'market-data-key-dialog-title': {
    zh: '填写 {provider} Key',
    en: 'Add your {provider} key',
  },
  'market-data-alpaca-paper-key': {
    zh: '建议填模拟账户（Paper）的 Key：实盘账户的 Key 也能下单，模拟账户的 Key 一样能取行情。',
    en: 'Use a paper-account key: a live-account key can also place orders, and a paper key reads the same market data.',
  },
  'market-data-alpaca-key-id': { zh: 'API Key ID', en: 'API Key ID' },
  'market-data-alpaca-secret': { zh: 'Secret Key', en: 'Secret Key' },
  'market-data-massive-api-key': { zh: 'API Key', en: 'API Key' },
  'market-data-key-format': {
    zh: '只能是字母、数字、- 和 _，至少 8 位',
    en: 'Letters, digits, - and _ only, at least 8 characters',
  },
  'market-data-key-personal-use': {
    zh: '免费档只限本人使用：用这把 Key 取到的行情只显示给你自己。Key 加密保存，保存后不再显示。',
    en: 'Free tiers are for personal use: data fetched with this key is shown to you only. The key is stored encrypted and never shown again.',
  },
  'market-data-key-save': { zh: '验证并保存', en: 'Verify and save' },
  'market-data-key-saving': { zh: '验证中…', en: 'Verifying…' },
  'market-data-key-cancel': { zh: '取消', en: 'Cancel' },
  'market-data-key-saved': {
    zh: '{provider} Key 已验证并保存',
    en: '{provider} key verified and saved',
  },
  'market-data-key-invalid': {
    zh: '数据源拒绝了这把 Key，请检查是否填对',
    en: 'The data source rejected this key. Check that it is correct.',
  },
  'market-data-key-unreachable': {
    zh: '数据源暂时连不上，未保存，请稍后再试',
    en: 'Could not reach the data source. Nothing was saved; try again shortly.',
  },
  'market-data-key-rate-limited': {
    zh: '操作太频繁，请一分钟后再试',
    en: 'Too many attempts. Try again in a minute.',
  },
  'market-data-key-save-failed': {
    zh: '保存失败，请重试',
    en: 'Could not save. Please try again.',
  },
  'market-data-key-delete-title': {
    zh: '删除 {provider} Key？',
    en: 'Delete your {provider} key?',
  },
  'market-data-key-delete-desc': {
    zh: '删除后，只由它提供的行情类别在行情页将无法显示；有另一个数据源的类别会改用另一个。',
    en: 'Classes only this source serves will no longer show on the Markets page; classes the other source covers switch to it.',
  },
  'market-data-key-delete-failed': {
    zh: '删除失败，请重试',
    en: 'Could not delete. Please try again.',
  },
  'market-data-routing-failed': {
    zh: '切换失败，请重试',
    en: 'Could not switch the source. Please try again.',
  },
} satisfies Messages;
