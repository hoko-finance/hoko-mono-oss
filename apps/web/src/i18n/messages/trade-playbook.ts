import type { Messages } from './types';

/**
 * "交易手册" (trade playbooks, #2079): the user's own trading rules and
 * checklists. Keys are flat slugs prefixed `trade-playbook-`; reasoning in
 * i18n/index.ts. The editor's shared buttons (lists, bold, italic) reuse
 * the trade note's entries — same words, one translation to keep in step.
 */
export const tradePlaybook = {
  'trade-playbook-title': { zh: '交易手册', en: 'Trade playbook' },
  'trade-playbook-placeholder': {
    zh: '写下你的交易规则、开仓前检查清单、常用形态…',
    en: 'Your trading rules, pre-trade checklist, favourite setups…',
  },
  'trade-playbook-formatting': { zh: '格式', en: 'Formatting' },
  'trade-playbook-heading-2': { zh: '标题', en: 'Heading' },
  'trade-playbook-heading-3': { zh: '小标题', en: 'Subheading' },
  'trade-playbook-task-list': { zh: '勾选清单', en: 'Checklist' },
  // The checkbox's accessible name; {text} is the item's text
  'trade-playbook-task-checkbox': {
    zh: '勾选：{text}',
    en: 'Check off: {text}',
  },
  'trade-playbook-task-empty': { zh: '空白项', en: 'empty item' },
  'trade-playbook-chars': {
    zh: '已写 {n} 字，上限 {max} 字',
    en: '{n} of {max} characters',
  },
  'trade-playbook-loading-editor': {
    zh: '编辑器加载中…',
    en: 'Loading editor…',
  },
  'trade-playbook-editor-load-failed': {
    zh: '编辑器加载失败，请刷新后重试',
    en: 'The editor failed to load; refresh and try again',
  },
  // The panel (#2083)
  'trade-playbook-open': { zh: '打开交易手册', en: 'Open trade playbook' },
  'trade-playbook-close': { zh: '关闭交易手册', en: 'Close trade playbook' },
  'trade-playbook-key-toggle': {
    zh: '打开 / 关闭交易手册',
    en: 'Open / close trade playbook',
  },
  'trade-playbook-drag': { zh: '拖动', en: 'Drag to move' },
  'trade-playbook-dock': { zh: '停靠到图表右侧', en: 'Dock to the right' },
  'trade-playbook-undock': { zh: '弹出为浮窗', en: 'Pop out as a window' },
  'trade-playbook-dock-resize': {
    zh: '拖动调整宽度',
    en: 'Drag to resize',
  },
  'trade-playbook-loading': { zh: '加载中…', en: 'Loading…' },
  'trade-playbook-empty': {
    zh: '还没有交易手册。把入场、止盈、止损和仓位的规则写下来，下单前对照检查。',
    en: 'No playbooks yet. Write down your rules for entries, take profits, stops and sizing, and check them before you trade.',
  },
  'trade-playbook-list': { zh: '我的手册（{n}）', en: 'Playbooks ({n})' },
  'trade-playbook-new': { zh: '新建手册', en: 'New playbook' },
  'trade-playbook-untitled': { zh: '未命名手册', en: 'Untitled playbook' },
  'trade-playbook-select': { zh: '选择手册', en: 'Choose a playbook' },
  'trade-playbook-rename': { zh: '重命名', en: 'Rename' },
  'trade-playbook-name': { zh: '手册名称', en: 'Playbook name' },
  'trade-playbook-delete': { zh: '删除', en: 'Delete' },
  'trade-playbook-delete-title': {
    zh: '删除「{title}」？',
    en: 'Delete “{title}”?',
  },
  'trade-playbook-delete-desc': {
    zh: '删除后所有设备上都看不到这份手册，无法恢复。',
    en: 'It disappears from every device and can’t be restored.',
  },
  'trade-playbook-delete-cancel': { zh: '取消', en: 'Cancel' },
  'trade-playbook-delete-confirm': { zh: '删除', en: 'Delete' },
  'trade-playbook-delete-failed': {
    zh: '删除失败，请重试',
    en: 'Couldn’t delete; try again',
  },
  'trade-playbook-create-failed': {
    zh: '新建失败，请重试',
    en: 'Couldn’t create the playbook; try again',
  },
  'trade-playbook-rename-failed': {
    zh: '重命名失败，请重试',
    en: 'Couldn’t rename; try again',
  },
  'trade-playbook-limit': {
    zh: '最多 {limit} 份手册，删掉不用的再新建',
    en: 'You can keep up to {limit} playbooks; delete one to make room',
  },
  'trade-playbook-saving': { zh: '保存中…', en: 'Saving…' },
  'trade-playbook-saved': { zh: '已保存', en: 'Saved' },
  'trade-playbook-save-failed': { zh: '保存失败', en: 'Not saved' },
  'trade-playbook-retry': { zh: '重试', en: 'Retry' },
  'trade-playbook-too-long': {
    zh: '超过 {max} 字上限，缩短后才会保存',
    en: 'Over the {max}-character limit; shorten it to save',
  },
  'trade-playbook-conflict': {
    zh: '这份手册已在其他设备上修改',
    en: 'This playbook was changed on another device',
  },
  'trade-playbook-conflict-load': { zh: '载入最新', en: 'Load latest' },
  'trade-playbook-conflict-overwrite': {
    zh: '用我的覆盖',
    en: 'Keep mine',
  },
  'trade-playbook-not-found': {
    zh: '这份手册已被删除',
    en: 'This playbook was deleted',
  },
  'trade-playbook-not-saved': {
    zh: '「{title}」最后的修改没有保存上',
    en: 'The last changes to “{title}” weren’t saved',
  },
} as const satisfies Messages;
