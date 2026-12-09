/**
 * 候选瘦身：把内部 CredentialItem 收敛成给 UI / 内容脚本看的 Suggestion。
 *
 * 目的（S-1 / 最小暴露）：搜索结果不再携带明文密码。popup 与页面内浮层只需要
 * 「显示什么」和「点谁」，真正的密码只在用户确认填充的那一刻由统一填充服务取用。
 * source 仍由适配器写入、此处原样透传，UI 只读（S-6）。
 */
import type { BackendSource, CredentialItem } from './types.js';

export interface Suggestion {
  readonly id: string;
  readonly source: BackendSource;
  readonly name: string;
  readonly username: string;
  /** 条目带验证码种子或即时码 */
  readonly hasTotp: boolean;
  /** 服务端条目自带的逐项自动填充覆盖；undefined 表示跟随全局设置 */
  readonly autoFillOnLoad?: boolean;
  /** 第一个已保存 URI，用于「打开站点改密」；不含密码 */
  readonly url?: string;
}

export interface SearchView {
  readonly items: readonly Suggestion[];
  /** 多个来源同时命中（D-02：只提示，不阻塞） */
  readonly ambiguous: boolean;
  /** 当前域名被用户屏蔽，UI 应给出"已屏蔽"提示而不是"无匹配" */
  readonly blocked?: boolean;
  /** 因「只显示默认库」或「同站点同账号去重」被收起的条数 */
  readonly deduped?: number;
}

export function toSuggestion(item: CredentialItem): Suggestion {
  const override = item.meta?.autofillOnPageLoad;
  return {
    id: item.id,
    source: item.source,
    name: item.name,
    username: item.username,
    hasTotp: item.totp !== undefined && item.totp.length > 0,
    ...(typeof override === 'boolean' ? { autoFillOnLoad: override } : {}),
    ...(typeof item.uris?.[0]?.uri === 'string' ? { url: item.uris[0].uri } : {}),
  };
}

export function toSearchView(items: readonly CredentialItem[]): SearchView {
  const sources = new Set(items.map((item) => item.source));
  return { items: items.map(toSuggestion), ambiguous: sources.size > 1 };
}
