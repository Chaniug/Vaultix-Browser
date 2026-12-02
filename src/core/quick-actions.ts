/**
 * 快捷动作（键盘命令 + 右键菜单）的纯映射层。
 *
 * 两个入口共用一份动作定义：manifest.commands 的 id 与 contextMenus 的 menuItemId
 * 都带 `vaultix-` 前缀，解析后得到同一个 QuickAction。这里只做字符串到字段的
 * 映射，不碰 Chrome API、不持有凭证，便于单测。
 *
 * 安全约束（S-1 / S-4）：快捷动作只用「首个匹配条目 + 字段」向统一填充服务发请求，
 * 明文密码始终留在 background，菜单标题也不含任何条目内容。
 */
import type { FillField } from './fill.js';

export type QuickAction = 'fill-login' | 'fill-totp' | 'copy-password' | 'show-candidates';

export const QUICK_COMMAND_PREFIX = 'vaultix-';

export const QUICK_ACTIONS: readonly QuickAction[] = [
  'fill-login',
  'fill-totp',
  'copy-password',
  'show-candidates',
];

export interface QuickMenuItem {
  /** 与 manifest.commands 中的 id 一致 */
  readonly id: string;
  readonly title: string;
}

/** 右键菜单只提供固定动作；动态列出条目会泄露名称且不随页面变化可靠刷新 */
export const QUICK_MENU_ITEMS: readonly QuickMenuItem[] = [
  { id: `${QUICK_COMMAND_PREFIX}fill-login`, title: '用 Vaultix 填充登录信息' },
  { id: `${QUICK_COMMAND_PREFIX}fill-totp`, title: '用 Vaultix 填充验证码' },
  { id: `${QUICK_COMMAND_PREFIX}copy-password`, title: '用 Vaultix 复制密码' },
  { id: `${QUICK_COMMAND_PREFIX}show-candidates`, title: '用 Vaultix 选择凭证…' },
];

/** 同时接受命令 id（带前缀）和裸动作名，方便测试与内部调用 */
export function parseQuickAction(value: unknown): QuickAction | null {
  if (typeof value !== 'string') return null;
  const bare = value.startsWith(QUICK_COMMAND_PREFIX)
    ? value.slice(QUICK_COMMAND_PREFIX.length)
    : value;
  return QUICK_ACTIONS.find((action) => action === bare) ?? null;
}

/** 需要写入输入框的字段；复制与展示类动作不填字段 */
export function fieldsForAction(action: QuickAction): readonly FillField[] {
  switch (action) {
    case 'fill-login':
      return ['username', 'password'];
    case 'fill-totp':
      return ['totp'];
    default:
      return [];
  }
}
