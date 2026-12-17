import type { Messages } from './types';

/**
 * Account deletion (#2333, App Store 5.1.1(v)): the settings page's danger
 * zone and the "account deleted" screen. Keys are flat slugs prefixed
 * `account-`; reasoning in i18n/index.ts.
 */
export const account = {
  'account-delete-title': { zh: '删除账号', en: 'Delete account' },
  'account-delete-desc': {
    zh: '停用此账号，销毁绑定的密钥并删除个人数据。此操作不可撤销。',
    en: 'Deactivates this account, destroys the keys bound to it and deletes your personal data. This cannot be undone.',
  },
  'account-delete-button': { zh: '删除账号…', en: 'Delete account…' },
  'account-delete-dialog-title': {
    zh: '永久删除账号？',
    en: 'Permanently delete your account?',
  },
  'account-delete-will-happen': {
    zh: '删除后会立即：',
    en: 'Deleting takes effect immediately:',
  },
  'account-delete-item-conditional': {
    zh: '取消 {n} 笔由 Hoko 托管的条件单（止盈止损、计划、移动止损等）',
    en: 'Cancels {n} conditional orders Hoko manages for you (TP/SL, plans, trailing stops)',
  },
  'account-delete-item-alerts': {
    zh: '删除 {n} 个价格提醒',
    en: 'Deletes {n} price alerts',
  },
  'account-delete-item-propagations': {
    zh: '放弃 {n} 个进行中的止盈止损策略同步',
    en: 'Abandons {n} TP/SL strategy updates still in progress',
  },
  'account-delete-item-accounts': {
    zh: '解绑 {n} 个交易所账户，API Key 立即销毁',
    en: 'Unbinds {n} exchange accounts and destroys their API keys',
  },
  'account-delete-item-agent': {
    zh: '吊销 {n} 个 Hoko API Key 与已连接的应用',
    en: 'Revokes {n} Hoko API keys and connected apps',
  },
  'account-delete-item-channels': {
    zh: '移除 {n} 个通知渠道（Telegram、推送）',
    en: 'Removes {n} notification channels (Telegram, push)',
  },
  'account-delete-item-personal': {
    zh: '删除交易笔记、交易手册、自选、图表画线与指标、通知记录、行情数据源 Key，清空账号上的邮箱与语言',
    en: 'Deletes your trade notes, playbooks, watchlists, chart drawings and indicators, notification history and market data keys, and clears the email and language on the account',
  },
  'account-delete-item-login': {
    zh: '从登录服务（Privy）一并删除你的登录身份与登录邮箱',
    en: 'Deletes your login, including your login email, from our login provider (Privy)',
  },
  'account-delete-exchange-untouched': {
    zh: '交易所上的挂单和持仓不受影响，删除后请自行到交易所管理。',
    en: 'Orders and positions on the exchanges are not touched. Manage them on the exchange after deleting.',
  },
  'account-delete-exchange-orders': {
    zh: '交易所上现有 {n} 笔挂单（含计划委托，按最近一次同步）。',
    en: 'There are {n} open orders on the exchanges (plan orders included, as last synced).',
  },
  'account-delete-exchange-lifetime': {
    zh: '其中 {n} 笔设了有效期：删除后 Hoko 不会再在到期时替你撤单。',
    en: '{n} of them have a lifetime: Hoko will no longer cancel them for you when it runs out.',
  },
  'account-delete-records-kept': {
    zh: '成交、仓位、资金费等交易记录与账本会匿名保留，用于对账与税务。',
    en: 'Trading records (fills, positions, funding) and ledgers are kept anonymously for reconciliation and tax.',
  },
  'account-delete-irreversible': {
    zh: '删除不可撤销。之后再用同一邮箱登录，会注册一个全新的空账号，不会恢复任何旧数据。',
    en: 'This cannot be undone. Logging in with the same email later creates a brand-new, empty account; none of the old data comes back.',
  },
  'account-delete-confirm-email': {
    zh: '输入你的登录邮箱以确认',
    en: 'Type your login email to confirm',
  },
  'account-delete-confirm-phrase': {
    zh: '输入 {phrase} 以确认',
    en: 'Type {phrase} to confirm',
  },
  'account-delete-confirm-mismatch': {
    zh: '与当前登录身份不一致',
    en: 'This does not match your login',
  },
  'account-delete-cancel': { zh: '取消', en: 'Cancel' },
  'account-delete-submit': { zh: '永久删除', en: 'Delete permanently' },
  'account-delete-submitting': { zh: '删除中…', en: 'Deleting…' },
  'account-delete-done': { zh: '账号已删除', en: 'Your account was deleted' },
  'account-delete-failed': {
    zh: '删除失败，请稍后重试',
    en: 'Deleting failed. Please try again later.',
  },
  'account-delete-rate-limited': {
    zh: '操作太频繁，请稍后再试',
    en: 'Too many attempts. Please try again later.',
  },
  'account-delete-preview-failed': {
    zh: '读取删除信息失败',
    en: 'Could not load what deleting would affect',
  },
  'account-delete-loading': { zh: '加载中…', en: 'Loading…' },
  'account-deleted-title': {
    zh: '该账号已删除',
    en: 'This account was deleted',
  },
  'account-deleted-desc': {
    zh: '这个登录对应的 Hoko 账号已删除，数据无法恢复。退出登录后，可以用同一邮箱重新登录，注册一个全新的账号；如果重新登录后仍看到此页，请稍后再试。',
    en: 'The Hoko account for this login was deleted and its data can’t be recovered. Log out, then log in again with the same email to create a brand-new account. If you still see this page after logging in again, please try again later.',
  },
} as const satisfies Messages;
