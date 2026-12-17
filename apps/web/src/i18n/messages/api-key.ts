import type { Messages } from './types';

/**
 * Hoko API Keys on the settings page (#2184, epic Agent Kit). Keys are flat
 * slugs prefixed `api-key-`; reasoning in i18n/index.ts.
 */
export const apiKey = {
  'api-key-title': { zh: 'Hoko API Key', en: 'Hoko API Key' },
  'api-key-intro': {
    zh: '给 AI 助手（Claude、Codex、Gemini 等）读取你的交易记录用。只读，不能下单，和交易所 API Key 无关。',
    en: 'Lets AI assistants (Claude, Codex, Gemini and others) read your trading records. Read-only, cannot place orders, and unrelated to your exchange API keys.',
  },
  'api-key-setup-guide': { zh: '接入说明', en: 'Setup guide' },
  'api-key-create': { zh: '创建 Key', en: 'Create key' },
  'api-key-limit-reached': {
    zh: '已达上限 {limit} 把，先吊销不用的再创建（已过期的也占名额）',
    en: 'You have reached the limit of {limit} keys. Revoke one you no longer use first (expired keys count too).',
  },
  'api-key-empty': {
    zh: '还没有 Key。创建一把，粘贴给你的 AI 助手即可。',
    en: 'No keys yet. Create one and paste it into your AI assistant.',
  },
  'api-key-load-failed': {
    zh: '暂时取不到 Key 列表',
    en: 'Could not load your keys',
  },
  'api-key-scope-read': { zh: '交易记录', en: 'Trading records' },
  'api-key-scope-notes': {
    zh: '交易笔记与手册',
    en: 'Trade notes & playbooks',
  },
  'api-key-created-at': { zh: '创建 {time}', en: 'Created {time}' },
  'api-key-last-used': { zh: '最后使用 {time}', en: 'Last used {time}' },
  'api-key-never-used': { zh: '从未使用', en: 'Never used' },
  'api-key-expires-at': { zh: '{time} 过期', en: 'Expires {time}' },
  'api-key-never-expires': { zh: '永不过期', en: 'Never expires' },
  'api-key-expired': { zh: '已过期', en: 'Expired' },
  'api-key-revoke': { zh: '吊销', en: 'Revoke' },
  'api-key-revoke-title': {
    zh: '吊销「{name}」？',
    en: 'Revoke "{name}"?',
  },
  'api-key-revoke-desc': {
    zh: '吊销后立即失效，用它的 AI 助手将无法再读取你的数据。此操作不能撤销。',
    en: 'The key stops working immediately; any AI assistant using it can no longer read your data. This cannot be undone.',
  },
  'api-key-revoke-cancel': { zh: '取消', en: 'Cancel' },
  'api-key-revoked': { zh: '已吊销', en: 'Key revoked' },
  'api-key-revoke-failed': {
    zh: '吊销失败，请重试',
    en: 'Could not revoke the key. Please try again.',
  },
  'api-key-dialog-title': {
    zh: '创建 Hoko API Key',
    en: 'Create Hoko API Key',
  },
  'api-key-name': { zh: '名称', en: 'Name' },
  'api-key-name-placeholder': {
    zh: '例如：Claude Desktop',
    en: 'e.g. Claude Desktop',
  },
  'api-key-name-empty': { zh: '请填写名称', en: 'Enter a name' },
  'api-key-name-too-long': {
    zh: '名称最多 {n} 个字',
    en: 'Name can be at most {n} characters',
  },
  'api-key-expiry': { zh: '有效期', en: 'Expires in' },
  'api-key-expiry-days': { zh: '{n} 天', en: '{n} days' },
  'api-key-expiry-never': { zh: '永不过期', en: 'Never' },
  'api-key-allow-notes': {
    zh: '允许读取交易笔记与交易手册',
    en: 'Allow reading trade notes and playbooks',
  },
  'api-key-allow-notes-hint': {
    zh: '笔记是你自己写的私人内容，不勾只能读仓位、委托、成交与复盘',
    en: 'Notes are your private writing. Unticked, the key reads positions, orders, fills and reviews only.',
  },
  'api-key-provider-notice': {
    zh: 'AI 助手读到的数据会发给你所用的 AI 服务商（如 Anthropic、OpenAI、Google），受其隐私政策约束。',
    en: 'Whatever the assistant reads is sent to the AI provider you use (e.g. Anthropic, OpenAI, Google) and is subject to their privacy policy.',
  },
  'api-key-cancel': { zh: '取消', en: 'Cancel' },
  'api-key-creating': { zh: '创建中…', en: 'Creating…' },
  'api-key-create-failed': {
    zh: '创建失败，请重试',
    en: 'Could not create the key. Please try again.',
  },
  'api-key-create-rate-limited': {
    zh: '创建太频繁，请稍后再试',
    en: 'Too many keys created just now. Try again in a minute.',
  },
  'api-key-created-title': { zh: 'Key 已创建', en: 'Key created' },
  'api-key-created-warning': {
    zh: '请现在复制保存。关闭后无法再次查看，丢了只能吊销重建。',
    en: 'Copy it now. You will not be able to see it again after closing; if lost, revoke it and create a new one.',
  },
  'api-key-copy': { zh: '复制', en: 'Copy' },
  'api-key-copied': { zh: '已复制', en: 'Copied' },
  'api-key-copy-failed': {
    zh: '复制失败，请手动选中复制',
    en: 'Copy failed. Select the key and copy it manually.',
  },
  'api-key-done': { zh: '我已保存，关闭', en: "I've saved it, close" },
} as const satisfies Messages;
