import type { Messages } from './types';

/**
 * The OAuth consent page (`/oauth/consent`) and the settings page's
 * "Connected apps" list (#2202, epic #2187): AI apps (claude.ai, ChatGPT,
 * local MCP clients) connecting to the user's Hoko account. Keys are flat
 * slugs prefixed `oauth-`; reasoning in i18n/index.ts.
 */
export const oauth = {
  'oauth-consent-title': {
    zh: '连接应用到你的 Hoko 账户',
    en: 'Connect an app to your Hoko account',
  },
  'oauth-consent-loading': { zh: '正在读取授权请求…', en: 'Loading request…' },
  'oauth-consent-load-failed': {
    zh: '暂时取不到授权请求',
    en: 'Could not load the request',
  },
  'oauth-consent-app-wants-access': {
    zh: '想要读取你的 Hoko 数据',
    en: 'wants to read your Hoko data',
  },
  'oauth-consent-verified-by': {
    zh: '已验证：应用信息由 {host} 提供',
    en: 'Verified: app details served by {host}',
  },
  'oauth-consent-self-declared-name': {
    zh: '自称「{name}」',
    en: 'Calls itself "{name}"',
  },
  'oauth-consent-unverified': {
    zh: '未验证的应用',
    en: 'Unverified app',
  },
  'oauth-consent-unverified-desc': {
    zh: '任何人都可以用任意名字注册应用，这个名字不能证明它是谁。只在你自己刚刚发起这次连接时才继续。',
    en: 'Anyone can register an app under any name, so this name proves nothing about who it is. Only continue if you just started this connection yourself.',
  },
  'oauth-consent-redirect-label': {
    zh: '允许后将跳转到',
    en: 'After you allow, you will be sent to',
  },
  'oauth-consent-loopback-warning': {
    zh: '这会把访问权限交给你这台电脑上运行的程序。只有在你自己刚刚在本机发起这次连接时才继续。',
    en: 'This hands access to a program running on this computer. Only continue if you just started this connection on this computer yourself.',
  },
  'oauth-consent-foreign-redirect-warning': {
    zh: '授权码会发往 {redirect}，不是上面验证过的 {host}。只有在你确认这个地址属于该应用时才继续。',
    en: 'The approval will be sent to {redirect}, not to the verified {host} above. Only continue if you are sure this address belongs to that app.',
  },
  'oauth-consent-scopes-title': {
    zh: '这个应用将可以',
    en: 'This app will be able to',
  },
  'oauth-consent-scope-read': {
    zh: '读取你的交易记录（只读，不能下单、撤单或改动账户）',
    en: 'Read your trading records (read-only: it cannot place or cancel orders or change your account)',
  },
  'oauth-consent-scope-notes': {
    zh: '读取交易笔记与交易手册',
    en: 'Read your trade notes and playbooks',
  },
  'oauth-consent-scope-notes-requested': {
    zh: '应用申请了这一项。笔记是你自己写的私人内容，不勾也能正常连接。',
    en: 'The app asked for this. Notes are your private writing; the connection works without it.',
  },
  'oauth-consent-scope-notes-optional': {
    zh: '可选。笔记是你自己写的私人内容，不勾只能读仓位、委托、成交与复盘。',
    en: 'Optional. Notes are your private writing; unticked, the app reads positions, orders, fills and reviews only.',
  },
  'oauth-consent-provider-notice': {
    zh: '应用读到的数据会发给它背后的 AI 服务商，受其隐私政策约束。连接会一直有效，直到你在「设置 → 已授权的应用」里吊销，或连续 30 天未使用。',
    en: "Whatever the app reads is sent to the AI provider behind it and is subject to that provider's privacy policy. The connection stays until you revoke it in Settings → Connected apps, or it goes unused for 30 days.",
  },
  'oauth-consent-allow': { zh: '允许', en: 'Allow' },
  'oauth-consent-deny': { zh: '拒绝', en: 'Deny' },
  'oauth-consent-allowing': { zh: '正在允许…', en: 'Allowing…' },
  'oauth-consent-denying': { zh: '正在拒绝…', en: 'Denying…' },
  'oauth-consent-action-failed': {
    zh: '操作没有完成，请重试',
    en: 'That did not go through. Please try again.',
  },
  'oauth-consent-done': {
    zh: '正在跳回 {host}…',
    en: 'Sending you back to {host}…',
  },
  'oauth-consent-done-hint': {
    zh: '如果没有自动跳转，回到应用即可，可以关闭此页。',
    en: 'If nothing happens, go back to the app. You can close this page.',
  },
  'oauth-consent-missing-title': {
    zh: '授权链接无效',
    en: 'Invalid authorization link',
  },
  'oauth-consent-not-found-title': {
    zh: '找不到这个授权请求',
    en: 'Authorization request not found',
  },
  'oauth-consent-not-found-desc': {
    zh: '链接可能不完整或已经用过。请回到应用重新发起连接。',
    en: 'The link may be incomplete or already used. Go back to the app and start the connection again.',
  },
  'oauth-consent-expired-title': {
    zh: '授权请求已过期',
    en: 'Authorization request expired',
  },
  'oauth-consent-expired-desc': {
    zh: '授权请求只在 10 分钟内有效。请回到应用重新发起连接。',
    en: 'Authorization requests are valid for 10 minutes. Go back to the app and start the connection again.',
  },
  'oauth-consent-handled-title': {
    zh: '这个授权请求已经处理过',
    en: 'This request was already handled',
  },
  'oauth-consent-handled-desc': {
    zh: '它已经被允许或拒绝。如需重新连接，请回到应用重新发起。',
    en: 'It was already allowed or denied. To connect again, start over from the app.',
  },
  'oauth-consent-framed-title': {
    zh: '不能在其他页面中授权',
    en: 'Cannot authorize inside another page',
  },
  'oauth-consent-framed-desc': {
    zh: '为了防止你在不知情的情况下点到「允许」，授权页只能直接打开。',
    en: 'So that nobody can trick you into clicking "Allow", this page only works when opened directly.',
  },
  'oauth-consent-go-home': { zh: '回到 Hoko', en: 'Go to Hoko' },
  'oauth-apps-title': { zh: '已授权的应用', en: 'Connected apps' },
  'oauth-apps-intro': {
    zh: '通过 OAuth 连接到你账户的 AI 应用（如 claude.ai、ChatGPT）。只读，不能下单。不再使用的随时吊销；连续 30 天未使用的会自动失效。',
    en: 'AI apps (such as claude.ai and ChatGPT) connected to your account through OAuth. Read-only, cannot place orders. Revoke any you no longer use; connections unused for 30 days expire on their own.',
  },
  'oauth-apps-empty': {
    zh: '还没有已授权的应用。',
    en: 'No connected apps.',
  },
  'oauth-apps-load-failed': {
    zh: '暂时取不到已授权的应用',
    en: 'Could not load connected apps',
  },
  'oauth-apps-redirect': {
    zh: '跳转到 {host}',
    en: 'Redirects to {host}',
  },
  'oauth-apps-connected-at': {
    zh: '授权 {time}',
    en: 'Connected {time}',
  },
  'oauth-apps-revoke': { zh: '吊销', en: 'Revoke' },
  'oauth-apps-revoke-title': {
    zh: '吊销「{name}」的授权？',
    en: 'Revoke access for "{name}"?',
  },
  'oauth-apps-revoke-desc': {
    zh: '吊销后立即失效，这个应用将无法再读取你的数据。要再用，得在应用里重新连接并授权。',
    en: 'Access ends immediately; the app can no longer read your data. To use it again, reconnect it from the app and approve again.',
  },
  'oauth-apps-revoke-cancel': { zh: '取消', en: 'Cancel' },
  'oauth-apps-revoked': { zh: '已吊销', en: 'Access revoked' },
  'oauth-apps-revoke-failed': {
    zh: '吊销失败，请重试',
    en: 'Could not revoke access. Please try again.',
  },
} as const satisfies Messages;
