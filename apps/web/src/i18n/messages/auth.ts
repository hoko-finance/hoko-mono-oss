import type { Messages } from './types';

/**
 * Login, terms consent, and the fallback screen for an expired session.
 * Keys are flat slugs prefixed `auth-`; reasoning in i18n/index.ts.
 */
export const auth = {
  // Login page
  'auth-trade-through-own-exchange-account-funds': {
    zh: '连接你自己的交易所账户下单，资金始终留在交易所。',
    en: 'Trade through your own exchange account — your funds never leave the exchange.',
  },
  'auth-sign-connect-api-set-up-tp': {
    zh: '登录即可绑定 API、创建止盈止损策略并开始交易。',
    en: 'Sign in to connect your API, set up TP/SL strategies and start trading.',
  },
  'auth-session-has-expired-idle-too-long': {
    zh: '登录状态已失效（长时间未操作或凭证过期），请重新登录。',
    en: 'Your session has expired (idle too long, or the credentials lapsed). Please sign in again.',
  },
  'auth-log-sign-up': { zh: '登录 / 注册', en: 'Log in / Sign up' },
  'auth-sign-email-code-google-account': {
    zh: '支持邮箱验证码、Google 账号登录',
    en: 'Sign in with an email code or your Google account',
  },
  // The same hint where only email is offered: the iOS / Android / desktop
  // apps (`loginMethods`, src/platform)
  'auth-sign-email-code': {
    zh: '支持邮箱验证码登录',
    en: 'Sign in with an email code',
  },
  'auth-please-read-accept-terms-above-first': {
    zh: '请先阅读并勾选上方条款',
    en: 'Please read and accept the terms above first',
  },

  // Terms checkbox (whole sentence in the dictionary: Chinese and English
  // word order differ, so link positions are set by placeholders, see
  // i18n/trans.tsx)
  'auth-i-have-read-agree-terms-disclaimer-privacy': {
    zh: '我已阅读并同意{terms}、{disclaimer}与{privacy}，理解数字资产与期权交易的高风险，并确认自行承担全部交易后果。',
    en: 'I have read and agree to the {terms}, the {disclaimer} and the {privacy}. I understand the high risks of digital-asset and options trading, and I accept full responsibility for the outcome of my trades.',
  },
  // The paper host (perps only, #1930): same sentence without options
  'auth-i-have-read-agree-terms-disclaimer-privacy-paper': {
    zh: '我已阅读并同意{terms}、{disclaimer}与{privacy}，理解数字资产交易的高风险，并确认自行承担全部交易后果。',
    en: 'I have read and agree to the {terms}, the {disclaimer} and the {privacy}. I understand the high risks of digital-asset trading, and I accept full responsibility for the outcome of my trades.',
  },
  'auth-terms-service': { zh: '《服务条款》', en: 'Terms of Service' },
  'auth-risk-disclaimer': { zh: '《风险免责声明》', en: 'Risk Disclaimer' },
  'auth-privacy-policy': { zh: '《隐私政策》', en: 'Privacy Policy' },

  // Terms consent gate
  'auth-terms-have-updated': {
    zh: '条款已更新',
    en: 'The terms have been updated',
  },
  'auth-before-start-please-accept-terms': {
    zh: '开始前，请先确认条款',
    en: 'Before you start, please accept the terms',
  },
  'auth-terms-disclaimer-privacy-have-changed': {
    zh: '服务条款、风险免责声明与隐私政策有更新，请重新阅读并同意后继续使用。',
    en: 'The Terms of Service, the Risk Disclaimer and the Privacy Policy have been updated. Please read and accept them again to continue.',
  },
  'auth-trading-carries-substantial-risk-please-read': {
    zh: '交易涉及重大风险，请阅读并同意以下文件后继续。',
    en: 'Trading carries substantial risk. Please read and accept the documents below to continue.',
  },
  'auth-submission-failed-please-try-again': {
    zh: '提交失败，请重试',
    en: 'Submission failed, please try again',
  },
  'auth-submitting': { zh: '提交中…', en: 'Submitting…' },
  'auth-accept-continue': { zh: '同意并继续', en: 'Accept and continue' },

  // Session expired / login service timeout
  'auth-session-expired-signing-out': {
    zh: '登录状态已失效，正在退出…',
    en: 'Session expired, signing out…',
  },
  'auth-session-expired': { zh: '登录状态已失效', en: 'Session expired' },
  'auth-server-no-longer-accepts-these-credentials': {
    zh: '服务端不再接受当前身份（长时间未操作或凭证过期）。请重新载入页面； 若反复出现，多半是浏览器缓存了旧版本。',
    en: 'The server no longer accepts these credentials (idle too long, or the credentials lapsed). Please reload the page; if it keeps happening, your browser is most likely still running a cached old build.',
  },
  'auth-reload': { zh: '重新载入', en: 'Reload' },
  'auth-loading-timed-out': { zh: '加载超时', en: 'Loading timed out' },
  'auth-sign-service-taking-too-long-become': {
    zh: '登录服务迟迟未就绪，可能是当前网络暂时连不上登录服务， 或浏览器缓存了旧版本。请重新载入试试；若反复出现，请更换网络后再试。',
    en: 'The sign-in service is taking too long to become ready. Your network may not be able to reach it right now, or your browser cached an old build. Try reloading; if it keeps happening, switch networks and try again.',
  },

  // Credential / terms endpoints
  'auth-could-not-obtain-session-token-check': {
    zh: '登录凭证获取失败，请检查网络后重试',
    en: 'Could not obtain a session token — check your connection and try again',
  },
  'auth-local-dev-user': { zh: '本地开发身份', en: 'Local dev user' },
  'auth-failed-load-consent-status': {
    zh: '加载条款同意状态失败',
    en: 'Failed to load consent status',
  },
  'auth-failed-submit-consent': {
    zh: '提交同意失败',
    en: 'Failed to submit consent',
  },
  'auth-failed-load-getting-started-tasks': {
    zh: '加载新手任务失败',
    en: 'Failed to load the getting-started tasks',
  },
} as const satisfies Messages;
