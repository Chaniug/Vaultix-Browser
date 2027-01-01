/** 扩展内部消息协议。所有消息只在扩展进程间传递，不进入页面上下文（S-4）。 */
import type { FillField, FillPlan } from '../core/fill.js';
import type { PasskeyCandidateView } from '../core/passkey-selection.js';
import type { SaveAction, SaveTarget } from '../core/save.js';
import type { SearchView } from '../core/suggest.js';
import type {
  BackendSource,
  CredentialDraft,
  CredentialPatch,
  ItemDetail,
  SaveResult,
} from '../core/types.js';
import type { ErrorCode } from './errors.js';

export const MSG = {
  SEARCH: 'vaultix:search',
  /** 全部条目视图：不经 URL 匹配，列出所有后端的条目 */
  LIST_ALL: 'vaultix:list-all',
  /** 条目详情（DEC-014）：含明文，仅接受扩展页请求、只在内存回传 */
  GET_ITEM: 'vaultix:get-item',
  /** 局部编辑条目（DEC-014）：只带改动字段的补丁 */
  UPDATE_ITEM: 'vaultix:update-item',
  /** 低层：把已解析好的填充计划交给内容脚本写入输入框（仅 background → content） */
  FILL: 'vaultix:fill',
  /** 统一填充服务：按「来源 + 条目 + 字段」填充（popup / content → background） */
  FILL_ITEM: 'vaultix:fill-item',
  COPY: 'vaultix:copy',
  /** 复制某条目的密码或验证码；UI 只报条目，不持有明文 */
  COPY_ITEM: 'vaultix:copy-item',
  STATUS: 'vaultix:status',
  /** 设置页保存后让后台重新读取非敏感配置 */
  RELOAD_SETTINGS: 'vaultix:reload-settings',
  /** 设置页手动触发 Bitwarden 同步 */
  SYNC_NOW: 'vaultix:sync-now',
  /** 后台异步预热完成（KeePassXC 握手 / Bitwarden 会话恢复）后通知 UI 刷新 */
  STATUS_CHANGED: 'vaultix:status-changed',
  UNLOCK: 'vaultix:unlock',
  /** 设置 / 清除 PIN 快速解锁（DEC-015） */
  SETUP_PIN: 'vaultix:setup-pin',
  CLEAR_PIN: 'vaultix:clear-pin',
  LOCK: 'vaultix:lock',
  /** 清除「记住登录」材料：下次必须完整登录（含 2FA） */
  FORGET_LOGIN: 'vaultix:forget-login',
  SET_DEFAULT_SOURCE: 'vaultix:set-default-source',
  ASSOCIATE: 'vaultix:associate',
  /** 用户在设置页手动触发 KeePassXC 重连（强制跳过预热冷却） */
  RECONNECT_KEEPASS: 'vaultix:reconnect-keepass',
  /** 请求 KeePassXC 把数据库解锁窗口带到前台（triggerUnlock） */
  UNLOCK_KEEPASS: 'vaultix:unlock-keepass',
  /** 页面内浮层取当前站点的候选（不含密码） */
  PAGE_SUGGESTIONS: 'vaultix:page-suggestions',
  /** 通行密钥：可用性 / 注册 / 断言（KeePassXC 桌面端或 Bitwarden 扩展内完成密码学） */
  PASSKEY_AVAILABLE: 'vaultix:passkey-available',
  PASSKEY_REGISTER: 'vaultix:passkey-register',
  PASSKEY_GET: 'vaultix:passkey-get',
  /** 选择窗口读取待选候选 / 回传决定 / 后台异步下发结果 */
  PASSKEY_PENDING: 'vaultix:passkey-pending',
  PASSKEY_SELECT: 'vaultix:passkey-select',
  PASSKEY_RESULT: 'vaultix:passkey-result',
  SAVE_CANDIDATE: 'vaultix:save-candidate',
  PENDING_SAVE: 'vaultix:pending-save',
  SAVE_DECISION: 'vaultix:save-decision',
} as const;

export interface SearchMessage {
  readonly type: typeof MSG.SEARCH;
  readonly url: string;
}

export interface ListAllMessage {
  readonly type: typeof MSG.LIST_ALL;
}

/** 请求单条详情；UI 只报来源 + id（明文由后台按需取回，仅内存） */
export interface GetItemMessage {
  readonly type: typeof MSG.GET_ITEM;
  readonly source: BackendSource;
  readonly id: string;
  /** 当前站点 URL；KeePassXC 需靠它重新 get-logins 取条目（Bitwarden 忽略） */
  readonly url?: string;
}

/** 局部更新：patch 只含用户改动的字段，缺省字段由后台保留服务端最新值 */
export interface UpdateItemMessage {
  readonly type: typeof MSG.UPDATE_ITEM;
  readonly source: BackendSource;
  readonly id: string;
  readonly patch: CredentialPatch;
  /** 当前站点 URL；KeePassXC 更新时用于取现有条目与 set-login 的 url */
  readonly url?: string;
}

export interface FillMessage {
  readonly type: typeof MSG.FILL;
  readonly plan: FillPlan;
}

/** 请求填充某条凭证；真实值由 background 取出，请求方不需要也不应该持有密码 */
export interface FillItemMessage {
  readonly type: typeof MSG.FILL_ITEM;
  readonly source: BackendSource;
  readonly id: string;
  readonly fields: readonly FillField[];
  /** 发起页面的地址（iframe 场景下是 frame 自身的地址） */
  readonly url: string;
  /** 填充的同时把验证码复制到剪贴板（沿用 S-5 的 30 秒自动清空） */
  readonly copyTotp: boolean;
  /** 用户从「全部条目」显式选中时允许跨站点按 id 取条目；仍需后端能解密 */
  readonly allowAnyUrl?: boolean;
  /** 登录表单 action，用于后端按 url + submitUrl 匹配 */
  readonly submitUrl?: string;
}

export interface FillItemResponse {
  readonly ok: boolean;
  /** 实际写入的字段数 */
  readonly filled?: number;
  /**
   * 填充计划。只在请求方是内容脚本时返回——由它在自己的 frame 内写入；
   * popup 发起的填充由 background 直接下发给标签页，不回传明文。
   */
  readonly plan?: FillPlan;
  readonly code?: ErrorCode;
}

export interface CopyItemMessage {
  readonly type: typeof MSG.COPY_ITEM;
  readonly source: BackendSource;
  readonly id: string;
  readonly kind: 'username' | 'password' | 'totp';
  readonly url: string;
  readonly allowAnyUrl?: boolean;
  /** 登录表单 action，用于后端按 url + submitUrl 匹配 */
  readonly submitUrl?: string;
}

export interface StatusMessage {
  readonly type: typeof MSG.STATUS;
}

export interface SyncNowMessage {
  readonly type: typeof MSG.SYNC_NOW;
}

export interface ReloadSettingsMessage {
  readonly type: typeof MSG.RELOAD_SETTINGS;
}

export interface StatusChangedMessage {
  readonly type: typeof MSG.STATUS_CHANGED;
}

export interface UnlockMessage {
  readonly type: typeof MSG.UNLOCK;
  /** 已启用 PIN 时可用 PIN 解锁，无需主密码（DEC-015） */
  readonly pin?: string;
  readonly masterPassword?: string;
  readonly twoFactorCode?: string;
  /** 2FA 方式编号（0=TOTP, 1=邮件…），缺省为 0 */
  readonly twoFactorProvider?: number;
  /** 用户勾选「记住本机 30 天」时为 true */
  readonly twoFactorRemember?: boolean;
}

/** 可供 UI 展示的 2FA 方式；hint 是服务端给的掩码邮箱等，不含敏感信息 */
export interface TwoFactorOption {
  readonly provider: number;
  readonly label: string;
  readonly hint?: string;
}

export interface UnlockResponse {
  readonly ok: boolean;
  readonly code?: string;
  /** 需要二次验证时列出可用方式；UI 让用户选择而不是盲试 */
  readonly twoFactorOptions?: readonly TwoFactorOption[];
  /** 第一步挂起已过期：UI 应回到「输入主密码」那一步 */
  readonly needPassword?: boolean;
  /** 还没配置邮箱 / 服务地址：UI 应引导去设置页，而不是误报主密码错误 */
  readonly needAccount?: boolean;
  /** 服务器访问权限未授予：只能由用户点击的页面申请，service worker 里申请必被拒 */
  readonly needPermission?: boolean;
  /** 协议级排查摘要（HTTP 状态码 + 服务端 error 标识），不含账号 / URL / 条目数据 */
  readonly detail?: string;
  /** PIN 错误后剩余尝试次数；达到 0 时 pinCleared 为 true */
  readonly pinRemaining?: number;
  readonly pinCleared?: boolean;
}

export interface SetupPinMessage {
  readonly type: typeof MSG.SETUP_PIN;
  readonly pin: string;
}

export interface ClearPinMessage {
  readonly type: typeof MSG.CLEAR_PIN;
}

export interface LockMessage {
  readonly type: typeof MSG.LOCK;
}

export interface ForgetLoginMessage {
  readonly type: typeof MSG.FORGET_LOGIN;
}

/** 首页切换默认填充库：选中库优先，另一库兜底。 */
export interface SetDefaultSourceMessage {
  readonly type: typeof MSG.SET_DEFAULT_SOURCE;
  readonly source: BackendSource;
}

export interface AssociateMessage {
  readonly type: typeof MSG.ASSOCIATE;
}

export interface ReconnectKeePassMessage {
  readonly type: typeof MSG.RECONNECT_KEEPASS;
}

export interface UnlockKeePassMessage {
  readonly type: typeof MSG.UNLOCK_KEEPASS;
}

export interface CopyMessage {
  readonly type: typeof MSG.COPY;
  readonly text: string;
  readonly ttlMs?: number;
}

export interface PageSuggestionsMessage {
  readonly type: typeof MSG.PAGE_SUGGESTIONS;
  readonly url: string;
  /** 登录表单 action；没有表单时由内容脚本给 origin + pathname */
  readonly submitUrl?: string;
}

/** 通行密钥可用性探测（页面主世界通过中继询问） */
export interface PasskeyAvailableMessage {
  readonly type: typeof MSG.PASSKEY_AVAILABLE;
}

/**
 * 通行密钥请求。options 是已序列化的 WebAuthn 选项（二进制已转 base64url）；
 * origin 不由发送方提供——后台一律用 sender.url 的 origin，避免伪造域名。
 */
export interface PasskeyOptionsMessage {
  readonly type: typeof MSG.PASSKEY_REGISTER | typeof MSG.PASSKEY_GET;
  readonly options: Record<string, unknown>;
  /** 页面侧请求 id：多候选时后台用它把异步结果送回同一个中继 */
  readonly requestId?: string;
}

export interface PasskeyResponse {
  readonly ok: boolean;
  /** 扩展不负责这次请求，交回浏览器原生实现 */
  readonly fallback?: boolean;
  /** 成功时是 PublicKeyCredential JSON（base64 字符串） */
  readonly credential?: Record<string, unknown>;
  /** 失败时是 WebAuthn 错误码 */
  readonly errorCode?: number;
  /** true = 已弹出选择窗口，结果通过 PASSKEY_RESULT 异步下发 */
  readonly pending?: boolean;
}

/** 选择窗口按 requestId 取候选；只有展示字段，没有私钥与后端标识 */
export interface PasskeyPendingMessage {
  readonly type: typeof MSG.PASSKEY_PENDING;
  readonly requestId: string;
}

export interface PasskeyPendingResponse {
  readonly candidates: readonly PasskeyCandidateView[];
  readonly origin: string;
  readonly expiresAt: number;
}

/** candidateId = null 表示用户取消 */
export interface PasskeySelectMessage {
  readonly type: typeof MSG.PASSKEY_SELECT;
  readonly requestId: string;
  readonly candidateId: string | null;
}

export interface PasskeyResultMessage {
  readonly type: typeof MSG.PASSKEY_RESULT;
  readonly requestId: string;
  readonly result: PasskeyResponse;
}

/** content 检测到表单提交后上报的保存候选（明文仅在扩展进程内存流转，S-1/S-4） */
export interface SaveCandidateMessage {
  readonly type: typeof MSG.SAVE_CANDIDATE;
  readonly draft: CredentialDraft;
}

/** popup 拉取当前待确认的保存候选 */
export interface PendingSaveMessage {
  readonly type: typeof MSG.PENDING_SAVE;
}

/**
 * 用户对保存提示的决定：确认写入某个来源，或忽略（source = null）。
 * 草稿始终留在后台，确认时不需要也不应该把密码再传回来。
 */
export interface SaveDecisionMessage {
  readonly type: typeof MSG.SAVE_DECISION;
  readonly source: BackendSource | null;
}

export type RuntimeMessage =
  | SearchMessage
  | ListAllMessage
  | GetItemMessage
  | UpdateItemMessage
  | FillMessage
  | FillItemMessage
  | CopyItemMessage
  | StatusMessage
  | StatusChangedMessage
  | SyncNowMessage
  | ReloadSettingsMessage
  | UnlockMessage
  | SetupPinMessage
  | ClearPinMessage
  | LockMessage
  | ForgetLoginMessage
  | SetDefaultSourceMessage
  | AssociateMessage
  | ReconnectKeePassMessage
  | UnlockKeePassMessage
  | CopyMessage
  | PageSuggestionsMessage
  | PasskeyAvailableMessage
  | PasskeyOptionsMessage
  | PasskeyPendingMessage
  | PasskeySelectMessage
  | PasskeyResultMessage
  | SaveCandidateMessage
  | PendingSaveMessage
  | SaveDecisionMessage;

export interface StatusResponse {
  /** Bitwarden 会话状态；KeePassXC 不受此状态约束（桌面端自行解锁） */
  readonly state: 'locked' | 'unlocked' | 'suspended';
  readonly bitwardenReady: boolean;
  readonly bitwardenConfigured: boolean;
  readonly keepassReady: boolean;
  /** 是否已有配对信息；用来区分「未配对」与「已配对但掉线」 */
  readonly keepassConfigured: boolean;
  /** 通道在线但数据库已锁定：应提示在桌面端解锁，而不是重新配对 */
  readonly keepassDatabaseLocked: boolean;
  readonly needsAssociation: boolean;
  readonly canWrite: boolean;
  /** 是否有任一后端可取用凭证 */
  readonly anyReady: boolean;
  /** 默认填充库（首页选择）：选中库优先，另一库兜底 */
  readonly defaultFillSource: BackendSource;
  /** 默认保存目标，来自设置页 */
  readonly defaultSaveSource: BackendSource;
  /** 支持查看 / 编辑已有条目的来源（DEC-014）；UI 据此显示详情 / 编辑入口 */
  readonly manageSources: readonly BackendSource[];
  /** 只显示默认库的条目（另一库不参与候选） */
  readonly singleSourceOnly: boolean;
  /** 同一站点 + 同一账号只保留一条（默认库优先） */
  readonly dedupeDuplicates: boolean;
  /** 是否已记住登录：重启后只需主密码解锁，免 2FA 与完整登录 */
  readonly bitwardenRemembered: boolean;
  /** 是否已启用 PIN 快速解锁（DEC-015） */
  readonly pinEnabled: boolean;
  /** PIN 连续输错剩余次数（未启用 PIN 时为 0） */
  readonly pinRemaining: number;
}

export interface PageSuggestionsResponse extends SearchView {
  /** 设置页的「打开网页时自动填充」开关 */
  readonly autoFillOnLoad: boolean;
  /** 是否有任一后端可用（为 false 时浮层给出连接引导而不是「无匹配」） */
  readonly anyReady: boolean;
}

/** 保存候选的判定结果：新建 / 更新已有条目 / 无需处理 */
export interface SaveCheckResponse {
  readonly action: SaveAction;
  readonly target?: SaveTarget;
  readonly sources: readonly BackendSource[];
}

/** 后台暂存的保存草稿：判定结果 + 显示用的用户名与域名，不含密码 */
export interface PendingSaveResponse {
  readonly username: string;
  readonly host: string;
  readonly decision: SaveCheckResponse;
}

export type MessageResponse =
  | SearchView
  | StatusResponse
  | UnlockResponse
  | SaveResult
  | ItemDetail
  | SaveCheckResponse
  | PendingSaveResponse
  | FillItemResponse
  | PageSuggestionsResponse
  | PasskeyResponse
  | PasskeyPendingResponse
  | { ok: boolean }
  | null;

export function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && Object.values(MSG).includes(type as never);
}
