/**
 * 来源收敛：用户可在设置里选择「只显示默认库」或「同一站点同一账号只保留一条」。
 *
 * 纯函数、无浏览器 API 依赖，便于单测（T-1）。
 * 去重只影响展示与候选数量，不改动任何后端数据；真正填充时仍按条目 id 取用。
 */
import type { BackendSource, CredentialItem } from './types.js';

export interface SourceFilterOptions {
  /** 用户选定的默认库；同键冲突时它优先保留 */
  readonly defaultSource: BackendSource;
  /** 只显示默认库的条目（另一个库完全不参与候选） */
  readonly singleSourceOnly?: boolean;
  /** 同一站点 + 同一账号只保留一条 */
  readonly dedupeDuplicates?: boolean;
}

export interface SourceFilterResult {
  readonly items: readonly CredentialItem[];
  /** 被过滤 / 去重掉的条数，供 UI 提示「已合并 N 条」 */
  readonly removed: number;
}

/** 第一个已保存 URI 的 host；解析失败时退回原串，保证键稳定 */
function hostOf(item: CredentialItem): string {
  const uri = item.uris?.[0]?.uri;
  if (typeof uri !== 'string' || uri.length === 0) return '';
  try {
    return new URL(uri).host.toLowerCase();
  } catch {
    return uri.toLowerCase();
  }
}

/** 去重键：站点 host + 账号（大小写与首尾空格不敏感） */
export function dedupeKey(item: CredentialItem): string {
  return `${hostOf(item)}|${item.username.trim().toLowerCase()}`;
}

export function applySourceFilter(
  items: readonly CredentialItem[],
  options: SourceFilterOptions,
): SourceFilterResult {
  // 默认库整体排前：既让「优先级更高」可见，也让去重时保留的是默认库那一条
  const rank = (source: BackendSource): number => (source === options.defaultSource ? 0 : 1);
  const sorted = [...items].sort((a, b) => rank(a.source) - rank(b.source));

  if (options.singleSourceOnly === true) {
    const kept = sorted.filter((item) => item.source === options.defaultSource);
    return { items: kept, removed: sorted.length - kept.length };
  }

  if (options.dedupeDuplicates !== true) return { items: sorted, removed: 0 };

  const seen = new Set<string>();
  const kept: CredentialItem[] = [];
  for (const item of sorted) {
    const key = dedupeKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(item);
  }
  return { items: kept, removed: sorted.length - kept.length };
}
