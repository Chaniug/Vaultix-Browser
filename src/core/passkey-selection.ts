/**
 * 多凭据选择：后台暂存的候选与 UI 可见视图。
 *
 * 安全边界（S-4）：UI 只拿到随机 opaque id 与展示用的名称/用户名；
 * cipherId、credentialId 与私钥始终留在后台，选择结果由后台映射回真实凭据。
 * 本模块不依赖浏览器 API，便于单测。
 */

/** 适配器交给后台的真实候选（含后端内部标识，禁止发给 UI） */
export interface PasskeyCandidate {
  readonly cipherId: string;
  readonly credentialId: string;
  readonly name: string;
  readonly username: string;
  readonly rpId: string;
}

/** 后台保存的候选项：opaque id → 真实候选 */
export interface IndexedPasskeyCandidate {
  readonly id: string;
  readonly candidate: PasskeyCandidate;
}

/** 待用户选择的请求；存 chrome.storage.session，service worker 回收后仍可继续 */
export interface PendingPasskeySelection {
  readonly requestId: string;
  readonly tabId: number;
  readonly windowId: number;
  readonly origin: string;
  readonly options: Record<string, unknown>;
  readonly entries: readonly IndexedPasskeyCandidate[];
  readonly expiresAt: number;
}

/** UI 可见的候选：没有后端标识，也没有任何密钥材料 */
export interface PasskeyCandidateView {
  readonly id: string;
  readonly name: string;
  readonly username: string;
  readonly rpId: string;
}

/** 与页面主世界 120 秒请求超时留出余量；超时后交回浏览器原生实现 */
export const PASSKEY_SELECTION_TTL_MS = 90_000;

export function createPendingSelection(
  input: {
    readonly requestId: string;
    readonly tabId: number;
    readonly windowId: number;
    readonly origin: string;
    readonly options: Record<string, unknown>;
    readonly candidates: readonly PasskeyCandidate[];
  },
  nextId: () => string,
  now = Date.now(),
): PendingPasskeySelection {
  return {
    requestId: input.requestId,
    tabId: input.tabId,
    windowId: input.windowId,
    origin: input.origin,
    options: input.options,
    entries: input.candidates.map((candidate) => ({ id: nextId(), candidate })),
    expiresAt: now + PASSKEY_SELECTION_TTL_MS,
  };
}

/** UI 只拿展示字段；opaque id 用来回传选择，不能反推出 cipher / credential */
export function candidateViews(pending: PendingPasskeySelection): readonly PasskeyCandidateView[] {
  return pending.entries.map(({ id, candidate }) => ({
    id,
    name: candidate.name,
    username: candidate.username,
    rpId: candidate.rpId,
  }));
}

/** 无效 id（取消、过期、伪造）一律返回 null，由后台转成 NotAllowedError */
export function selectedCandidate(
  pending: PendingPasskeySelection,
  id: unknown,
): PasskeyCandidate | null {
  if (typeof id !== 'string' || id.length === 0) return null;
  return pending.entries.find((entry) => entry.id === id)?.candidate ?? null;
}

export function isSelectionExpired(pending: PendingPasskeySelection, now = Date.now()): boolean {
  return now >= pending.expiresAt;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** storage.session 的内容不可信，读回时必须做形状校验 */
export function isPendingSelection(value: unknown): value is PendingPasskeySelection {
  if (!isRecord(value)) return false;
  if (
    typeof value.requestId !== 'string' ||
    typeof value.tabId !== 'number' ||
    typeof value.windowId !== 'number' ||
    typeof value.origin !== 'string' ||
    typeof value.expiresAt !== 'number' ||
    !isRecord(value.options) ||
    !Array.isArray(value.entries)
  ) {
    return false;
  }
  return value.entries.every((entry) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !isRecord(entry.candidate))
      return false;
    const item = entry.candidate;
    return (
      typeof item.cipherId === 'string' &&
      typeof item.credentialId === 'string' &&
      typeof item.name === 'string' &&
      typeof item.username === 'string' &&
      typeof item.rpId === 'string'
    );
  });
}
