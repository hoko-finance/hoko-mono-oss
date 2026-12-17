import type { Messages } from './types';

/**
 * "交易笔记" (trade notes, named "交易理由" until 2026-12-05) (#1982, Discussion #1980): the editor
 * dialog, the read-only renderer and the note icon. Keys are flat slugs
 * prefixed `trade-note-`; reasoning in i18n/index.ts.
 */
export const tradeNote = {
  'trade-note-title': { zh: '交易笔记', en: 'Trade note' },
  'trade-note-placeholder': {
    zh: '为什么开这一单、依据是什么、计划在哪出…',
    en: 'Why this trade, what it rests on, where you plan to exit…',
  },
  'trade-note-bullet-list': { zh: '无序列表', en: 'Bulleted list' },
  'trade-note-ordered-list': { zh: '有序列表', en: 'Numbered list' },
  'trade-note-bold': { zh: '加粗', en: 'Bold' },
  'trade-note-italic': { zh: '斜体', en: 'Italic' },
  'trade-note-formatting': { zh: '格式', en: 'Formatting' },
  'trade-note-chars': {
    zh: '已写 {n} 字，上限 {max} 字',
    en: '{n} of {max} characters',
  },
  'trade-note-too-long': {
    zh: '超出 {max} 字上限，删减后才能保存',
    en: 'Over the {max}-character limit; shorten it to save',
  },
  'trade-note-invalid': {
    zh: '内容结构无法保存，请删掉部分段落后重试',
    en: "This content can't be saved; remove some paragraphs and try again",
  },
  'trade-note-save': { zh: '保存', en: 'Save' },
  'trade-note-saving': { zh: '保存中…', en: 'Saving…' },
  'trade-note-delete': { zh: '删除', en: 'Delete' },
  'trade-note-confirm-delete': { zh: '确认删除', en: 'Confirm delete' },
  'trade-note-empty-saves-as-delete': {
    zh: '清空后保存即删除这条笔记',
    en: 'Saving it empty deletes this note',
  },
  'trade-note-loading-editor': {
    zh: '编辑器加载中…',
    en: 'Loading editor…',
  },
  'trade-note-editor-load-failed': {
    zh: '编辑器加载失败，请关闭后重试',
    en: 'The editor failed to load; close and try again',
  },
  // Order forms (#1983): the entry row next to the submit button
  'trade-note-order-add': { zh: '添加交易笔记', en: 'Add trade note' },
  'trade-note-order-edit': { zh: '编辑', en: 'Edit' },
  'trade-note-order-edit-aria': {
    zh: '编辑交易笔记',
    en: 'Edit trade note',
  },
  'trade-note-order-sent-with-order': {
    zh: '随下一笔委托提交',
    en: 'Sent with your next order',
  },
  'trade-note-order-not-saved': {
    zh: '交易笔记未保存，可在委托表 / 仓位表里补写',
    en: "The trade note wasn't saved; add it from the orders or positions table",
  },
  'trade-note-order-plan-later': {
    zh: '计划委托触发下单后，可在委托表补写交易笔记',
    en: 'Add a trade note from the orders table once the trigger order fires',
  },
  'trade-note-kind-open': { zh: '开仓', en: 'Open' },
  'trade-note-kind-add': { zh: '加仓', en: 'Add' },
  'trade-note-kind-position': { zh: '持仓', en: 'Position' },
  'trade-note-view-note': { zh: '查看交易笔记', en: 'View trade note' },
  'trade-note-add-note': { zh: '写交易笔记', en: 'Add trade note' },
  // Order / position tables (#1984) and the shared write layer
  'trade-note-table-add': { zh: '添加笔记', en: 'Add note' },
  'trade-note-table-edit': { zh: '编辑笔记', en: 'Edit note' },
  'trade-note-table-add-position': {
    zh: '补写持仓笔记',
    en: 'Add position note',
  },
  'trade-note-table-edit-position': {
    zh: '编辑持仓笔记',
    en: 'Edit position note',
  },
  'trade-note-table-order-notes-read-only': {
    zh: '开仓 / 加仓笔记随委托保存，在委托上修改',
    en: 'Open / add notes belong to their orders; edit them there',
  },
  'trade-note-table-not-found': {
    zh: '这笔委托或仓位已不存在，刷新后再试',
    en: 'This order or position no longer exists; refresh and try again',
  },
  'trade-note-table-rate-limited': {
    zh: '保存太频繁，请稍后再试',
    en: 'Too many saves; try again in a moment',
  },
  'trade-note-table-save-failed': {
    zh: '交易笔记保存失败，请重试',
    en: "Couldn't save the trade note; try again",
  },
  'trade-note-table-delete-failed': {
    zh: '交易笔记删除失败，请重试',
    en: "Couldn't delete the trade note; try again",
  },
  // Key figures above the editor (the order / position the note is about).
  // Short labels: the unit is in each value
  'trade-note-fact-order-price': { zh: '委托价', en: 'Order price' },
  'trade-note-fact-trigger-price': { zh: '触发价', en: 'Trigger price' },
  'trade-note-fact-order-qty': { zh: '委托数量', en: 'Order size' },
  'trade-note-fact-order-value': { zh: '委托价值', en: 'Order value' },
  'trade-note-fact-entry-price': { zh: '持仓均价', en: 'Entry price' },
  'trade-note-fact-position-qty': { zh: '持仓数量', en: 'Position size' },
  'trade-note-fact-margin': { zh: '保证金', en: 'Margin' },
  'trade-note-fact-entry-premium': { zh: '开仓权利金', en: 'Entry premium' },
  'trade-note-fact-position-value': { zh: '持仓价值', en: 'Position value' },
} as const satisfies Messages;
