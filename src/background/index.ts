/**
 * Service Worker：唯一装配点（E-2）。
 * 创建适配器 → 注入合并器 → 向 UI 提供统一结果；不直接操作 DOM。
 *
 * 统一填充服务在这里：popup 按钮与页面内浮层都只发「来源 + 条目 + 字段」，
 * 真实的用户名 / 密码 / 即时验证码只在这一处取出，UI 层不持有明文。
 * 例外是「查看 / 编辑条目」（DEC-014）：扩展页显式请求详情时按需回传明文，
 * 仅存在于内存，关闭详情 / 锁定即释放（S-1 不放宽）。
 */
import { searchAcrossBackends } from '../core/merger.js';
import { isDomainListed } from '../core/domain-rules.js';
import {
  PASSKEY_SELECTION_TTL_MS,
  candidateViews,
  createPendingSelection,
  isPendingSelection,
  isSelectionExpired,
  selectedCandidate,
  type PasskeyCandidate,
  type PendingPasskeySelection,
} from '../core/passkey-selection.js';
import { buildFillPlan, resolveTotpCode, type FillField } from '../core/fill.js';
import {
  fieldsForAction,
  parseQuickAction,
  QUICK_MENU_ITEMS,
  type QuickAction,
} from '../core/quick-actions.js';
import { DEFAULT_LOCK_POLICY, isLockSnapshot, LockManager } from '../core/lock-manager.js';
import type { LockPolicy } from '../core/lock-manager.js';
import { coerceDraft, decideSaveAction } from '../core/save.js';
import { coercePatch, toItemDetail } from '../core/detail.js';
import { toSearchView, type SearchView } from '../core/suggest.js';
import { applySourceFilter } from '../core/dedupe.js';
import type {
  BackendAdapter,
  BackendSource,
  CredentialDraft,
  CredentialItem,
  ItemDetail,
  SaveResult,
  UriMatchType,
} from '../core/types.js';
import {
  createBitwardenAdapter,
  type BitwardenAdapter,
  type BitwardenMode,
  type BitwardenRemembered,
} from '../adapters/bitwarden/index.js';
import {
  isPinVaultRecord,
  isValidPin,
  openPinVault,
  pinRemainingAttempts,
  recordPinFailure,
  resetPinFailures,
  sealPinVault,
  type PinVaultRecord,
} from '../adapters/bitwarden/pin.js';
import {
  createKeePassRpcAdapter,
  type KeePassAssociation,
  type KeePassRpcAdapter,
} from '../adapters/keepassrpc/index.js';
import {
  ERROR_CODES,
  toErrorCode,
  TwoFactorRequiredError,
  VaultixError,
} from '../shared/errors.js';
import { detectBrowser } from '../core/default-filler.js';
import { logDebug, logWarn } from '../shared/logger.js';
import { redactDomain } from '../shared/url.js';
import {
  isRuntimeMessage,
  MSG,
  type FillItemMessage,
  type FillItemResponse,
  type PageSuggestionsMessage,
  type PageSuggestionsResponse,
  type PasskeyResponse,
  type SaveCheckResponse,
  type StatusResponse,
  type TwoFactorOption,
  type UnlockResponse,
} from '../shared/messages.js';

interface StoredSettings {
  readonly serverUrl?: string;
  readonly mode?: BitwardenMode;
  readonly email?: string;
  readonly association?: KeePassAssociation | null;
  readonly lockPolicy?: LockPolicy;
  readonly defaultFillSource?: BackendSource;
  readonly defaultSaveSource?: BackendSource;
  readonly autoFillOnLoad?: boolean;
  readonly blockedDomains?: readonly string[];
  readonly excludedSaveDomains?: readonly string[];
  readonly defaultUriMatch?: UriMatchType;
  /** 只显示默认库的条目（另一库不参与候选） */
  readonly singleSourceOnly?: boolean;
  /** 同一站点 + 同一账号只保留一条（默认库优先） */
  readonly dedupeDuplicates?: boolean;
}

interface PendingSave {
  readonly draft: CredentialDraft;
  readonly decision: SaveCheckResponse;
  readonly at: number;
}

const SETTINGS_KEYS = [
  'serverUrl',
  'mode',
  'email',
  'association',
  'lockPolicy',
  'defaultFillSource',
  'defaultSaveSource',
  'autoFillOnLoad',
  'blockedDomains',
  'excludedSaveDomains',
  'defaultUriMatch',
  'singleSourceOnly',
  'dedupeDuplicates',
  // PIN 快速解锁材料（DEC-015）：密文，不含明文凭证或解密后的库密钥
  'bitwardenPinVault',
];
const OFFSCREEN_URL = 'ui/offscreen.html';
/**
 * 配对（associate）需要用户在 KeePassXC 弹窗里点「允许」，而该弹窗常出现在浏览器后面；
 * 通行密钥还可能在 KeePassXC 里等待用户选择条目。因此统一放宽到 90 秒。
 */
const KEEPASS_TIMEOUT_MS = 90_000;
const CLIPBOARD_TTL_MS = 30_000;
/** 暂存的保存草稿只在短时间内有效：避免很久之后在无关页面上突然问"要保存吗" */
const PENDING_SAVE_TTL_MS = 90_000;
/** 按站点注册的内容脚本：用户在 popup 里对某个站点开启页面内填充后才会注入（M-3） */
/** 锁定计时的会话态：chrome.storage.session（内存态），service worker 回收后据此续算 */
const LOCK_SESSION_KEY = 'lockSession';
/** 活动时间戳的落盘节流：丢几秒精度无妨，避免频繁写 storage */
const LOCK_PERSIST_INTERVAL_MS = 30_000;
const IN_PAGE_SCRIPT_FILE = 'content/content.js';
const PASSKEY_SCRIPT_FILE = 'content/passkeys.js';
const PASSKEY_SELECT_HTML = 'ui/passkey-select.html';
const PASSKEY_SELECTION_PREFIX = 'passkeySelection:';
/**
 * 按站点注册的两段脚本：
 *  - 内容脚本（隔离世界）负责填充浮层与消息中继；
 *  - 通行密钥提供方必须跑在页面主世界，才能真正接管 navigator.credentials，
 *    并且在 document_start 装入，避免站点在加载时就调用 WebAuthn 而错过。
 */
const IN_PAGE_SCRIPTS = [
  { id: 'vaultix-in-page', js: [IN_PAGE_SCRIPT_FILE], runAt: 'document_idle', world: 'ISOLATED' },
  { id: 'vaultix-passkeys', js: [PASSKEY_SCRIPT_FILE], runAt: 'document_start', world: 'MAIN' },
] as const;

let settings: StoredSettings = {};
/** PIN 快速解锁材料（DEC-015）：冷启动时从 storage.local 读入，写入时同步更新 */
let pinVault: PinVaultRecord | null = null;
let bitwarden: BitwardenAdapter | null = null;
let keepass: KeePassRpcAdapter | null = null;
let lockManager: LockManager | null = null;
/**
 * 待用户确认的保存草稿。存 chrome.storage.session（内存态，浏览器关闭即失效），
 * 这样即使 service worker 在整页跳转期间被回收，下一页仍能接着提示（S-1 允许的会话态）。
 */
let pendingSave: PendingSave | null = null;
let lastLockPersist = 0;

async function loadSettings(): Promise<void> {
  const stored = await chrome.storage.local.get([...SETTINGS_KEYS]);
  settings = {
    ...(typeof stored.serverUrl === 'string' ? { serverUrl: stored.serverUrl } : {}),
    ...(stored.mode === 'bitwarden.cloud' || stored.mode === 'vaultwarden'
      ? { mode: stored.mode }
      : {}),
    ...(typeof stored.email === 'string' ? { email: stored.email } : {}),
    ...(isAssociation(stored.association) ? { association: stored.association } : {}),
    ...(isLockPolicy(stored.lockPolicy) ? { lockPolicy: stored.lockPolicy } : {}),
    ...(stored.defaultFillSource === 'bitwarden' || stored.defaultFillSource === 'keepassxc'
      ? { defaultFillSource: stored.defaultFillSource }
      : {}),
    ...(stored.defaultSaveSource === 'bitwarden' || stored.defaultSaveSource === 'keepassxc'
      ? { defaultSaveSource: stored.defaultSaveSource }
      : {}),
    ...(typeof stored.autoFillOnLoad === 'boolean'
      ? { autoFillOnLoad: stored.autoFillOnLoad }
      : {}),
    ...(typeof stored.singleSourceOnly === 'boolean'
      ? { singleSourceOnly: stored.singleSourceOnly }
      : {}),
    ...(typeof stored.dedupeDuplicates === 'boolean'
      ? { dedupeDuplicates: stored.dedupeDuplicates }
      : {}),
    ...(Array.isArray(stored.blockedDomains)
      ? {
          blockedDomains: stored.blockedDomains.filter(
            (item): item is string => typeof item === 'string',
          ),
        }
      : {}),
    ...(Array.isArray(stored.excludedSaveDomains)
      ? {
          excludedSaveDomains: stored.excludedSaveDomains.filter(
            (item): item is string => typeof item === 'string',
          ),
        }
      : {}),
    ...(isUriMatchType(stored.defaultUriMatch) ? { defaultUriMatch: stored.defaultUriMatch } : {}),
  };
  pinVault = isPinVaultRecord(stored.bitwardenPinVault) ? stored.bitwardenPinVault : null;
  lockManager = new LockManager(
    settings.lockPolicy ?? DEFAULT_LOCK_POLICY,
    () => Date.now(),
    () => performance.now(),
  );
  // service worker 被回收后恢复计时；否则每次回收都从零开始，超时策略等于不存在
  const sessionState = await chrome.storage.session.get([LOCK_SESSION_KEY]);
  if (isLockSnapshot(sessionState.lockSession)) lockManager.restore(sessionState.lockSession);
}

/** 只刷新域名 / URI / 来源与去重设置，不重建 LockManager（否则保存设置会把已解锁会话误锁） */
async function reloadDomainSettings(): Promise<void> {
  const stored = await chrome.storage.local.get([
    'blockedDomains',
    'excludedSaveDomains',
    'defaultUriMatch',
    'defaultFillSource',
    'singleSourceOnly',
    'dedupeDuplicates',
  ]);
  settings = {
    ...settings,
    ...(stored.defaultFillSource === 'bitwarden' || stored.defaultFillSource === 'keepassxc'
      ? { defaultFillSource: stored.defaultFillSource }
      : {}),
    ...(typeof stored.singleSourceOnly === 'boolean'
      ? { singleSourceOnly: stored.singleSourceOnly }
      : {}),
    ...(typeof stored.dedupeDuplicates === 'boolean'
      ? { dedupeDuplicates: stored.dedupeDuplicates }
      : {}),
    ...(Array.isArray(stored.blockedDomains)
      ? {
          blockedDomains: stored.blockedDomains.filter(
            (item): item is string => typeof item === 'string',
          ),
        }
      : {}),
    ...(Array.isArray(stored.excludedSaveDomains)
      ? {
          excludedSaveDomains: stored.excludedSaveDomains.filter(
            (item): item is string => typeof item === 'string',
          ),
        }
      : {}),
    ...(isUriMatchType(stored.defaultUriMatch) ? { defaultUriMatch: stored.defaultUriMatch } : {}),
  };
}

async function persistLock(force = false): Promise<void> {
  if (lockManager === null) return;
  const now = Date.now();
  if (!force && now - lastLockPersist < LOCK_PERSIST_INTERVAL_MS) return;
  lastLockPersist = now;
  await chrome.storage.session.set({ lockSession: lockManager.snapshot() });
}

/**
 * 懒评估锁定超时：不依赖定时器（MV3 里 timer 不可靠，也不值得为它申请 alarms 权限），
 * 每次处理消息、窗口焦点变化时检查一次。超时即销毁 Bitwarden 会话；KeePassXC 不受影响
 * （它由桌面端自己管理解锁状态）。
 */
async function evaluateLock(): Promise<void> {
  if (lockManager === null) return;
  const before = lockManager.getState();
  if (lockManager.tick() === before) return;
  if (before === 'unlocked') {
    await applyLock(true);
    logDebug('background.lock.expired', { ok: true });
  }
  await persistLock(true);
}

function isAssociation(value: unknown): value is KeePassAssociation {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === 'string' && typeof candidate.key === 'string';
}

function isLockPolicy(value: unknown): value is LockPolicy {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.backgroundLockMs !== 'number' || typeof candidate.idleLockMs !== 'number') {
    return false;
  }
  const timeout = candidate.vaultTimeout;
  const timeoutOk =
    timeout === undefined ||
    typeof timeout === 'number' ||
    timeout === 'never' ||
    timeout === 'onRestart' ||
    timeout === 'onSleep' ||
    timeout === 'onLocked';
  const action = candidate.vaultTimeoutAction;
  const actionOk = action === undefined || action === 'lock' || action === 'logout';
  if (!timeoutOk || !actionOk) return false;
  return ['backgroundLockNever', 'idleLockNever', 'lockOnWindowBlur', 'lockOnSleep'].every(
    (key) => candidate[key] === undefined || typeof candidate[key] === 'boolean',
  );
}

function isUriMatchType(value: unknown): value is UriMatchType {
  return (
    value === 'domain' ||
    value === 'host' ||
    value === 'exact' ||
    value === 'startsWith' ||
    value === 'regex' ||
    value === 'never'
  );
}

function asSource(value: unknown): BackendSource | null {
  return value === 'bitwarden' || value === 'keepassxc' ? value : null;
}

function isFillField(value: unknown): value is FillField {
  return value === 'username' || value === 'password' || value === 'totp';
}

/**
 * KeePassXC 握手走 Native Messaging，最坏会等 90 秒；绝不能挡在 popup 的 STATUS 前面。
 * 这里只发起一次带冷却的异步预热，完成或失败后广播 STATUS_CHANGED 让 UI 自行刷新。
 */
let keepassWarming: Promise<void> | null = null;
let lastKeepassWarmAt = 0;
const KEEPASS_WARM_COOLDOWN_MS = 5_000;
/** 搜索 / 填充等用户操作最多等预热这么久；超时仍不阻塞 Bitwarden */
const KEEPASS_WARM_WAIT_MS = 3_000;

function notifyStatusChanged(): void {
  void chrome.runtime.sendMessage({ type: MSG.STATUS_CHANGED }).catch(() => {
    // 没有 UI 在听（popup 未打开）时静默
  });
}

/**
 * 返回当前预热 promise（没有发起时返回 null）。
 * force=true 用于搜索 / 填充：忽略冷却并复用已有预热，防止 service worker 刚被回收时
 * 第一次操作因适配器尚未恢复而被静默跳过。
 */
function warmKeepass(force = false): Promise<void> | null {
  if (keepass === null) {
    keepass = createKeePassRpcAdapter({
      association: settings.association ?? null,
      timeoutMs: KEEPASS_TIMEOUT_MS,
    });
  }
  if (keepass.isReady()) return null;
  if (keepassWarming !== null) return keepassWarming;
  const now = Date.now();
  if (!force && now - lastKeepassWarmAt < KEEPASS_WARM_COOLDOWN_MS) return null;
  lastKeepassWarmAt = now;
  keepassWarming = keepass
    .initialize()
    .catch((error: unknown) => {
      logWarn('background.keepass.warm.failed', { code: toErrorCode(error) });
    })
    .finally(() => {
      keepassWarming = null;
      notifyStatusChanged();
    });
  return keepassWarming;
}

/** 最多等 warm promise 指定毫秒，且不影响后续预热继续完成 */
async function waitForKeepassWarm(warm: Promise<void> | null): Promise<void> {
  if (warm === null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    warm,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, KEEPASS_WARM_WAIT_MS);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

async function ensureAdapters(): Promise<readonly BackendAdapter[]> {
  const adapters: BackendAdapter[] = [];
  if (settings.association) {
    const warm = warmKeepass();
    if (warm !== null) await waitForKeepassWarm(warm);
  }
  if (keepass !== null && keepass.isReady()) adapters.push(keepass);

  await restoreBitwardenSession();
  if (bitwarden !== null && bitwarden.isReady()) adapters.push(bitwarden);
  return adapters;
}

/** 只读取内存态会话快照，无网络 / 无 Native Messaging，可安全放在 STATUS 路径上 */
async function restoreBitwardenSession(): Promise<void> {
  if (bitwarden !== null) return;
  const snapshot = await chrome.storage.session.get(['bitwardenSession']);
  const stored = snapshot.bitwardenSession;
  if (!isSessionSnapshot(stored)) return;
  bitwarden = createBitwardenAdapter({
    serverUrl: settings.serverUrl ?? 'https://vault.bitwarden.com',
    mode: settings.mode ?? 'bitwarden.cloud',
    ...(settings.email !== undefined ? { email: settings.email } : {}),
    accessToken: stored.accessToken,
    symmetricKey: stored.symmetricKey,
    deviceId: await bitwardenDeviceId(),
    deviceType: bitwardenDeviceType(),
    ...(stored.refreshToken !== undefined ? { refreshToken: stored.refreshToken } : {}),
  });
}

function isSessionSnapshot(value: unknown): value is {
  readonly accessToken: string;
  readonly symmetricKey: string;
  readonly refreshToken?: string;
} {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.accessToken === 'string' && typeof candidate.symmetricKey === 'string';
}

/** 首页选中的默认填充库排在前，另一库兜底 */
function fillPriority(): readonly BackendSource[] {
  const primary = settings.defaultFillSource ?? 'bitwarden';
  return [primary, primary === 'bitwarden' ? 'keepassxc' : 'bitwarden'];
}

/** 按用户设置收敛来源（只显示默认库 / 同站点同账号去重），并把收起的条数带给 UI */
function viewOf(items: readonly CredentialItem[]): SearchView {
  const filtered = applySourceFilter(items, {
    defaultSource: settings.defaultFillSource ?? 'bitwarden',
    ...(settings.singleSourceOnly === true ? { singleSourceOnly: true } : {}),
    ...(settings.dedupeDuplicates === true ? { dedupeDuplicates: true } : {}),
  });
  const view = toSearchView(filtered.items);
  return filtered.removed > 0 ? { ...view, deduped: filtered.removed } : view;
}

/** 当前可以写入的来源；默认保存目标排第一 */
function writableSources(adapters: readonly BackendAdapter[]): readonly BackendSource[] {
  const preferred = settings.defaultSaveSource ?? 'bitwarden';
  return adapters
    .filter((adapter) => adapter.capabilities.write && adapter.isReady())
    .map((adapter) => adapter.source)
    .sort((a, b) => (a === preferred ? -1 : b === preferred ? 1 : 0));
}

async function searchItems(url: string, submitUrl?: string): Promise<readonly CredentialItem[]> {
  if (isDomainListed(url, settings.blockedDomains ?? [])) return [];
  const adapters = await ensureAdapters();
  return (
    await searchAcrossBackends(
      adapters,
      {
        url,
        ...(submitUrl !== undefined ? { submitUrl } : {}),
        defaultMatch: settings.defaultUriMatch ?? 'domain',
      },
      fillPriority(),
    )
  ).items;
}

/** 发起方所在 frame 的地址优先；iframe 里没有匹配时再按标签页顶层地址试一次 */
function candidateUrls(frameUrl: unknown, sender: ChromeMessageSender): readonly string[] {
  const urls = [frameUrl, sender.tab?.url].filter(
    (url): url is string => typeof url === 'string' && /^https?:\/\//i.test(url),
  );
  return [...new Set(urls)];
}

async function findItem(
  urls: readonly string[],
  source: BackendSource,
  id: string,
  submitUrl?: string,
): Promise<CredentialItem | null> {
  for (const url of urls) {
    const items = await searchItems(url, submitUrl);
    const found = items.find((item) => item.source === source && item.id === id);
    if (found !== undefined) return found;
  }
  return null;
}

/** 用户从「全部条目」显式选中：不按 URL 匹配，只按来源 + id 找条目 */
async function findAnyItem(source: BackendSource, id: string): Promise<CredentialItem | null> {
  const adapters = await ensureAdapters();
  const lists = await Promise.all(adapters.map((adapter) => adapter.listAll()));
  return lists.flat().find((item) => item.source === source && item.id === id) ?? null;
}

/** 全部条目：只列支持 listAll 的后端，屏蔽不影响查看，只影响填充 */
async function handleListAll(): Promise<SearchView> {
  const adapters = await ensureAdapters();
  const items = (await Promise.all(adapters.map((adapter) => adapter.listAll()))).flat();
  return viewOf(items);
}

/** 详情 / 编辑只接受扩展页（popup / 设置页 / 扩展内标签页），内容脚本不可调用（DEC-014） */
function isExtensionPage(sender: ChromeMessageSender): boolean {
  return typeof sender.url === 'string' && sender.url.startsWith('chrome-extension://');
}

/** 单条详情：按来源找支持 manage 的适配器，实时解密后收敛为 ItemDetail（失败返回 null） */
async function handleGetItem(
  raw: unknown,
  sender: ChromeMessageSender,
): Promise<ItemDetail | null> {
  if (!isExtensionPage(sender) || typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const source = asSource(candidate.source);
  const id = typeof candidate.id === 'string' ? candidate.id : '';
  if (source === null || id.length === 0) return null;
  const context =
    typeof candidate.url === 'string' && candidate.url.length > 0
      ? { url: candidate.url }
      : undefined;
  const adapters = await ensureAdapters();
  const adapter = adapters.find((item) => item.source === source && item.capabilities.manage);
  if (adapter === undefined) return null;
  const item = await adapter.getItem(id, context);
  return item === null ? null : toItemDetail(item);
}

/** 局部更新：校验补丁后转交适配器；无效请求 / 无权限返回 null（UI 视为失败） */
async function handleUpdateItem(
  raw: unknown,
  sender: ChromeMessageSender,
): Promise<SaveResult | null> {
  if (!isExtensionPage(sender) || typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const source = asSource(candidate.source);
  const id = typeof candidate.id === 'string' ? candidate.id : '';
  const patch = coercePatch(candidate.patch);
  if (source === null || id.length === 0 || patch === null) return null;
  const context =
    typeof candidate.url === 'string' && candidate.url.length > 0
      ? { url: candidate.url }
      : undefined;
  const adapters = await ensureAdapters();
  const adapter = adapters.find(
    (item) => item.source === source && item.capabilities.manage && item.capabilities.write,
  );
  if (adapter === undefined) return null;
  return adapter.updateItem(id, patch, context);
}

function statusResponse(remembered = false): StatusResponse {
  const bwReady = bitwarden?.isReady() ?? false;
  const kpReady = keepass?.isReady() ?? false;
  return {
    state: lockManager?.getState() ?? 'locked',
    bitwardenReady: bwReady,
    bitwardenConfigured: Boolean(settings.serverUrl && settings.email),
    keepassReady: kpReady,
    keepassConfigured: Boolean(settings.association),
    keepassDatabaseLocked: keepass?.isDatabaseLocked() ?? false,
    needsAssociation: keepass !== null && !kpReady,
    anyReady: bwReady || kpReady,
    canWrite:
      (bitwarden?.capabilities.write === true && bwReady) ||
      (keepass?.capabilities.write === true && kpReady),
    defaultFillSource: settings.defaultFillSource ?? 'bitwarden',
    singleSourceOnly: settings.singleSourceOnly === true,
    dedupeDuplicates: settings.dedupeDuplicates === true,
    bitwardenRemembered: remembered,
    pinEnabled: pinVault !== null,
    pinRemaining: pinVault === null ? 0 : pinRemainingAttempts(pinVault),
    defaultSaveSource: settings.defaultSaveSource ?? 'bitwarden',
    manageSources: [
      ...(bitwarden?.isReady() === true && bitwarden.capabilities.manage
        ? (['bitwarden'] as const)
        : []),
      ...(keepass?.isReady() === true && keepass.capabilities.manage
        ? (['keepassxc'] as const)
        : []),
    ],
  };
}

async function injectContentScript(): Promise<void> {
  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  if (tab?.id === undefined || !tab.url?.startsWith('http')) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: [IN_PAGE_SCRIPT_FILE],
    });
    // 通行密钥提供方必须注入页面主世界（该上下文没有扩展 API）
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: [PASSKEY_SCRIPT_FILE],
      world: 'MAIN',
    });
  } catch {
    // 权限未授予或页面不支持注入：静默跳过，不向用户泄露错误细节
    logWarn('content.inject.failed', { code: toErrorCode(undefined) });
  }
}

/**
 * 按站点授权（M-3）：把内容脚本注册到「用户已授权的站点」上。
 * 不申请全站通配权限——用户在 popup 里对某个站点点一次「本站启用」，才在该站点自动生效。
 */
async function syncInPageScripts(): Promise<void> {
  const granted = await chrome.permissions.getAll();
  const matches = (granted.origins ?? []).filter((origin) => origin.startsWith('https://'));
  const registeredIds = new Set(
    (await chrome.scripting.getRegisteredContentScripts()).map((script) => script.id),
  );

  for (const script of IN_PAGE_SCRIPTS) {
    const registered = registeredIds.has(script.id);
    if (matches.length === 0) {
      if (registered) await chrome.scripting.unregisterContentScripts({ ids: [script.id] });
      continue;
    }
    if (registered) {
      await chrome.scripting.updateContentScripts([{ id: script.id, matches }]);
      continue;
    }
    await chrome.scripting.registerContentScripts([
      {
        id: script.id,
        matches,
        js: [...script.js],
        runAt: script.runAt,
        world: script.world,
        allFrames: true,
      },
    ]);
  }
}

async function ensureOffscreen(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['CLIPBOARD'],
    justification: '定时清空剪贴板中的一次性凭证',
  });
}

/** 复制到剪贴板并定时清空（S-5） */
async function copyToClipboard(text: string): Promise<void> {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ type: MSG.COPY, text, ttlMs: CLIPBOARD_TTL_MS });
}

/** 2FA provider 编号 → UI 文案。编号与官方 TwoFactorProviderType 一致。 */
const TWO_FACTOR_LABELS: Readonly<Record<number, string>> = {
  0: '验证器应用（TOTP）',
  1: '邮件验证码',
  2: 'Duo',
  3: 'YubiKey',
  5: '记住本机的设备',
  6: '组织 Duo',
  7: '通行密钥（WebAuthn）',
  8: '恢复代码',
};

function twoFactorOptions(error: TwoFactorRequiredError): readonly TwoFactorOption[] {
  return error.providers.map((entry) => ({
    provider: entry.provider,
    label: TWO_FACTOR_LABELS[entry.provider] ?? `验证方式 ${String(entry.provider)}`,
    ...(entry.hint !== undefined ? { hint: entry.hint } : {}),
  }));
}

const DEVICE_ID_KEY = 'bitwardenDeviceId';
/** 「记住登录」材料（DEC-012）：两样都由主密码派生密钥加密，可落盘 */
const REMEMBERED_KEY = 'bitwardenRemembered';

function isRemembered(value: unknown): value is BitwardenRemembered {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.protectedKey === 'string' &&
    candidate.protectedKey.length > 0 &&
    typeof candidate.refreshTokenEnc === 'string' &&
    candidate.refreshTokenEnc.length > 0
  );
}

async function readRemembered(): Promise<BitwardenRemembered | null> {
  const stored = await chrome.storage.local.get([REMEMBERED_KEY]);
  const value = stored[REMEMBERED_KEY];
  return isRemembered(value) ? value : null;
}

async function writeRemembered(value: BitwardenRemembered | null): Promise<void> {
  if (value === null) {
    await chrome.storage.local.remove([REMEMBERED_KEY]);
    return;
  }
  await chrome.storage.local.set({ [REMEMBERED_KEY]: value });
}

/** PIN 材料与主密码「记住登录」一并作废：退出登录 / 清除已保存的登录时调用 */
async function clearLocalVaultMaterials(): Promise<void> {
  pinVault = null;
  await chrome.storage.local.remove([REMEMBERED_KEY, 'bitwardenPinVault']);
}

async function writePinVault(value: PinVaultRecord | null): Promise<void> {
  pinVault = value;
  if (value === null) {
    await chrome.storage.local.remove(['bitwardenPinVault']);
    return;
  }
  await chrome.storage.local.set({ bitwardenPinVault: value });
}

/** 设置 PIN：必须先用主密码解锁，才能把当前会话材料用 PIN 重新封装落盘（DEC-015） */
async function handleSetupPin(pin: string): Promise<{ ok: boolean; code?: string }> {
  if (!isValidPin(pin)) return { ok: false, code: ERROR_CODES.INVALID_CREDENTIALS };
  // service worker 被回收后内存会话会丢，先从 storage.session 恢复，否则会误报未解锁
  await restoreBitwardenSession();
  const session = bitwarden?.exportSession() ?? null;
  if (session === null || session.refreshToken === undefined || !settings.email) {
    return { ok: false, code: ERROR_CODES.INVALID_CREDENTIALS };
  }
  const record = await sealPinVault(
    {
      email: settings.email,
      symmetricKey: session.symmetricKey,
      refreshToken: session.refreshToken,
    },
    pin,
  );
  await writePinVault(record);
  return { ok: true };
}

/**
 * 设备标识必须稳定：官方客户端在登录与每次刷新都复用同一个值。
 * 每次随机会让服务端不断新建设备，并可能让 refresh_token 的设备绑定失效。
 * 它不是密钥，可以放 storage.local。
 */
async function bitwardenDeviceId(): Promise<string> {
  const stored = await chrome.storage.local.get([DEVICE_ID_KEY]);
  const existing = stored[DEVICE_ID_KEY];
  if (typeof existing === 'string' && existing.length > 0) return existing;
  const id = globalThis.crypto.randomUUID();
  await chrome.storage.local.set({ [DEVICE_ID_KEY]: id });
  return id;
}

/** Bitwarden DeviceType：2=Chrome 扩展，3=Firefox 扩展，5=Edge 扩展 */
function bitwardenDeviceType(): string {
  const data = (
    navigator as unknown as { userAgentData?: { brands?: readonly { brand: string }[] } }
  ).userAgentData;
  const kind = detectBrowser(navigator.userAgent, data?.brands?.map((item) => item.brand) ?? []);
  return kind === 'edge' ? '5' : kind === 'firefox' ? '3' : '2';
}

/**
 * 两步登录的中间态：第一步（主密码）已通过、等待第二步（2FA 验证码）。
 * 主密码只在后台内存里留 PENDING_LOGIN_TTL_MS，绝不写入 storage（S-1）。
 */ interface PendingBitwardenLogin {
  readonly email: string;
  readonly masterPassword: string;
  readonly at: number;
}
let pendingBitwardenLogin: PendingBitwardenLogin | null = null;
const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;

/** 登录 / 解锁成功后的统一收尾：会话快照进内存、记住登录落盘、锁定计时复位 */
async function finalizeUnlock(): Promise<void> {
  const snapshot = bitwarden?.exportSession() ?? null;
  if (snapshot !== null) {
    await chrome.storage.session.set({ bitwardenSession: snapshot });
  }
  const remembered = bitwarden?.exportRemembered() ?? null;
  if (remembered !== null) {
    await writeRemembered(remembered);
  }
  lockManager?.handle('UNLOCK');
  await persistLock(true);
  pendingBitwardenLogin = null;
}

/**
 * 按锁定动作收尾：锁定只清内存会话；动作是「退出登录」时连记住的登录一起清掉。
 */
async function applyLock(auto: boolean): Promise<void> {
  bitwarden?.lock();
  pendingBitwardenLogin = null;
  await chrome.storage.session.remove(['bitwardenSession']);
  if (auto && (settings.lockPolicy?.vaultTimeoutAction ?? 'lock') === 'logout') {
    await clearLocalVaultMaterials();
  }
}

async function handleUnlock(message: {
  readonly pin?: string;
  readonly masterPassword?: string;
  readonly twoFactorCode?: string;
  readonly twoFactorProvider?: number;
  readonly twoFactorRemember?: boolean;
}): Promise<UnlockResponse> {
  // 官方云不依赖用户填的服务地址；自建必须填
  const serverUrl =
    settings.serverUrl ??
    (settings.mode === 'vaultwarden' ? undefined : 'https://vault.bitwarden.com');
  if (!serverUrl || !settings.email) {
    // 没配账号时不能报「主密码错误」——那会误导用户反复重输
    return { ok: false, code: ERROR_CODES.INVALID_CREDENTIALS, needAccount: true };
  }
  // PIN 快速解锁（DEC-015）：无需主密码、无需 2FA，直接用 PIN 解封本机材料换 access token
  if (message.pin !== undefined && message.pin.length > 0) {
    const current = pinVault;
    if (current === null) {
      return { ok: false, code: ERROR_CODES.INVALID_CREDENTIALS, needPassword: true };
    }
    let material;
    try {
      material = await openPinVault(current, message.pin);
    } catch {
      const next = recordPinFailure(current);
      await writePinVault(next);
      return {
        ok: false,
        code: ERROR_CODES.DECRYPT_FAILED,
        pinCleared: next === null,
        ...(next !== null ? { pinRemaining: pinRemainingAttempts(next) } : {}),
      };
    }
    try {
      bitwarden = createBitwardenAdapter({
        serverUrl,
        mode: settings.mode ?? 'bitwarden.cloud',
        email: settings.email,
        deviceId: await bitwardenDeviceId(),
        deviceType: bitwardenDeviceType(),
      });
      const nextRefresh = await bitwarden.unlockWithPinMaterial(material);
      // refresh token 可能轮换：立即用 PIN 重新封装，避免下次仍用旧 token
      if (nextRefresh !== material.refreshToken) {
        await writePinVault(
          await sealPinVault(
            {
              email: settings.email,
              symmetricKey: material.symmetricKey,
              refreshToken: nextRefresh,
            },
            message.pin,
            current.iterations,
          ),
        );
      } else {
        const reset = resetPinFailures(current);
        if (reset !== current) await writePinVault(reset);
      }
      await finalizeUnlock();
      return { ok: true };
    } catch (error) {
      bitwarden = null;
      const code = toErrorCode(error);
      logWarn('background.unlock.pin.failed', { backend: 'bitwarden', code });
      return {
        ok: false,
        code,
        ...(code === ERROR_CODES.PERMISSION_DENIED ? { needPermission: true } : {}),
      };
    }
  }
  const provided = message.masterPassword;
  const resume = provided === undefined || provided.length === 0;
  let masterPassword = provided;
  if (resume) {
    const pending = pendingBitwardenLogin;
    if (
      pending === null ||
      pending.email !== settings.email ||
      Date.now() - pending.at > PENDING_LOGIN_TTL_MS
    ) {
      pendingBitwardenLogin = null;
      return { ok: false, code: ERROR_CODES.INVALID_CREDENTIALS, needPassword: true };
    }
    masterPassword = pending.masterPassword;
  }
  if (masterPassword === undefined || masterPassword.length === 0) {
    return { ok: false, code: ERROR_CODES.INVALID_CREDENTIALS, needPassword: true };
  }
  // 记住登录：主密码对得上就直接解锁，免 2FA、免密码授权（DEC-012）
  const remembered = await readRemembered();
  if (remembered !== null) {
    try {
      bitwarden = createBitwardenAdapter({
        serverUrl,
        mode: settings.mode ?? 'bitwarden.cloud',
        email: settings.email,
        deviceId: await bitwardenDeviceId(),
        deviceType: bitwardenDeviceType(),
      });
      await bitwarden.unlockRemembered(remembered, masterPassword);
      await finalizeUnlock();
      return { ok: true };
    } catch (error) {
      // 主密码不符或 refresh token 已失效：回落到完整登录
      logWarn('background.unlock.remembered.failed', { code: toErrorCode(error) });
      bitwarden = null;
    }
  }
  try {
    bitwarden = createBitwardenAdapter({
      serverUrl,
      mode: settings.mode ?? 'bitwarden.cloud',
      email: settings.email,
      masterPassword,
      deviceId: await bitwardenDeviceId(),
      deviceType: bitwardenDeviceType(),
      ...(message.twoFactorCode !== undefined ? { twoFactorCode: message.twoFactorCode } : {}),
      ...(message.twoFactorProvider !== undefined
        ? { twoFactorProvider: message.twoFactorProvider }
        : {}),
      ...(message.twoFactorRemember === true ? { twoFactorRemember: true } : {}),
    });
    await bitwarden.login();
    await finalizeUnlock();
    return { ok: true };
  } catch (error) {
    const code = toErrorCode(error);
    const detail = error instanceof VaultixError ? error.detail : undefined;
    logWarn('background.unlock.failed', { backend: 'bitwarden', code });
    // 2FA 需要把可用方式带回 UI，让用户选择 TOTP / 邮件，而不是只提示笼统失败
    if (error instanceof TwoFactorRequiredError) {
      // 记住第一步的密码：第二步只填验证码，不再要求重输主密码
      pendingBitwardenLogin = { email: settings.email, masterPassword, at: Date.now() };
      return {
        ok: false,
        code,
        twoFactorOptions: twoFactorOptions(error),
        ...(detail !== undefined ? { detail } : {}),
      };
    }
    pendingBitwardenLogin = null;
    if (code === ERROR_CODES.PERMISSION_DENIED) {
      // 权限只能由用户点击的页面申请（service worker 没有用户手势），交给 UI 处理
      return { ok: false, code, needPermission: true, ...(detail !== undefined ? { detail } : {}) };
    }
    return { ok: false, code, ...(detail !== undefined ? { detail } : {}) };
  }
}

/** 给 popup 的候选：只有显示所需字段，不含密码 */
async function handleSearch(url: unknown): Promise<SearchView> {
  if (typeof url !== 'string') return { items: [], ambiguous: false };
  if (isDomainListed(url, settings.blockedDomains ?? [])) {
    return { items: [], ambiguous: false, blocked: true };
  }
  const started = Date.now();
  const items = await searchItems(url);
  logDebug('background.search', {
    ok: items.length > 0,
    durationMs: Date.now() - started,
  });
  return viewOf(items);
}

async function handlePageSuggestions(
  raw: PageSuggestionsMessage,
  sender: ChromeMessageSender,
): Promise<PageSuggestionsResponse> {
  const urls = candidateUrls(raw.url, sender);
  const blocked = urls.some((url) => isDomainListed(url, settings.blockedDomains ?? []));
  let items: readonly CredentialItem[] = [];
  for (const url of urls) {
    items = await searchItems(url, raw.submitUrl);
    if (items.length > 0) break;
  }
  const adapters = await ensureAdapters();
  return {
    ...viewOf(items),
    ...(blocked ? { blocked: true } : {}),
    autoFillOnLoad: settings.autoFillOnLoad !== false,
    anyReady: adapters.length > 0,
  };
}

/** 即时验证码：KeePassXC 现取（会过期）；Bitwarden 由种子算出 */
async function fetchFreshTotp(item: CredentialItem, wanted: boolean): Promise<string | undefined> {
  if (!wanted || item.source !== 'keepassxc') return undefined;
  // 候选搜索结果里没有 TOTP 时不再额外发 get-totp：否则每个无验证码条目都要多等一次 RPC，
  // 代理慢 / 超时会让整个填充一直卡住。
  if (item.totp === undefined || item.totp.length === 0) return undefined;
  return keepass?.getTotp(item.id);
}

async function handleFillItem(
  raw: FillItemMessage,
  sender: ChromeMessageSender,
): Promise<FillItemResponse> {
  const source = asSource(raw.source);
  if (source === null || typeof raw.id !== 'string' || typeof raw.url !== 'string') {
    return { ok: false, code: ERROR_CODES.UNKNOWN };
  }
  const fields = raw.fields.filter(isFillField);
  const item =
    raw.allowAnyUrl === true
      ? await findAnyItem(source, raw.id)
      : await findItem(candidateUrls(raw.url, sender), source, raw.id, raw.submitUrl);
  if (item === null) return { ok: false, code: ERROR_CODES.BACKEND_NOT_READY };

  const fresh = await fetchFreshTotp(item, fields.includes('totp'));
  const plan = await buildFillPlan(item, fields, fresh !== undefined ? { freshTotp: fresh } : {});
  if (Object.keys(plan).length === 0) return { ok: false, filled: 0 };
  if (raw.copyTotp && plan.totp !== undefined) await copyToClipboard(plan.totp);

  // 内容脚本发起：把计划交回给它，在它自己的 frame 里写入
  if (sender.tab?.id !== undefined) return { ok: true, plan };

  // popup 发起：下发给当前标签页，不回传明文
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id === undefined) return { ok: false };
  await injectContentScript();
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: MSG.FILL, plan });
    const filled = typeof response.filled === 'number' ? response.filled : 0;
    return { ok: filled > 0, filled };
  } catch {
    // 页面不支持注入（浏览器内部页、应用商店等）
    return { ok: false, filled: 0, code: ERROR_CODES.UNKNOWN };
  }
}

async function handleCopyItem(raw: unknown, sender: ChromeMessageSender): Promise<{ ok: boolean }> {
  if (typeof raw !== 'object' || raw === null) return { ok: false };
  const request = raw as Record<string, unknown>;
  const source = asSource(request.source);
  if (
    source === null ||
    typeof request.id !== 'string' ||
    typeof request.url !== 'string' ||
    (request.kind !== 'username' && request.kind !== 'password' && request.kind !== 'totp')
  ) {
    return { ok: false };
  }
  const item =
    request.allowAnyUrl === true
      ? await findAnyItem(source, request.id)
      : await findItem(
          candidateUrls(request.url, sender),
          source,
          request.id,
          typeof request.submitUrl === 'string' ? request.submitUrl : undefined,
        );
  if (item === null) return { ok: false };
  if (request.kind === 'username') {
    if (item.username.length === 0) return { ok: false };
    await copyToClipboard(item.username);
    return { ok: true };
  }
  if (request.kind === 'password') {
    await copyToClipboard(item.password);
    return { ok: true };
  }
  const fresh = await fetchFreshTotp(item, true);
  const code = await resolveTotpCode(item.totp, fresh !== undefined ? { freshTotp: fresh } : {});
  if (code === undefined || code.length === 0) return { ok: false };
  await copyToClipboard(code);
  return { ok: true };
}

/**
 * 键盘快捷键与右键菜单共用的入口。
 * 只携带「首个匹配条目 + 要填的字段」，明文密码仍由统一填充服务在后台取出；
 * 命令与菜单项本身不含任何条目内容（S-1 / S-4）。
 */
async function runQuickAction(action: QuickAction): Promise<void> {
  await settingsReady;

  if (action === 'show-candidates') {
    try {
      await chrome.action.openPopup();
    } catch {
      // 缺少用户手势或浏览器不支持：静默，不打扰页面
    }
    return;
  }

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id === undefined || typeof tab.url !== 'string' || !/^https?:\/\//i.test(tab.url)) {
    return;
  }

  const items = await searchItems(tab.url);
  if (items.length === 0) return;
  const item =
    action === 'fill-totp'
      ? items.find((candidate) => candidate.totp !== undefined && candidate.totp.length > 0)
      : items[0];
  if (item === undefined) return;

  // sender 传空对象：让填充 / 复制处理走「后台发起 → 下发到当前标签页」分支，
  // 不把明文回传给任何 UI（S-4）。
  const sender: ChromeMessageSender = {};
  if (action === 'copy-password') {
    await handleCopyItem(
      { source: item.source, id: item.id, kind: 'password', url: tab.url },
      sender,
    );
    return;
  }
  const fields = fieldsForAction(action);
  if (fields.length === 0) return;
  await handleFillItem(
    {
      type: MSG.FILL_ITEM,
      source: item.source,
      id: item.id,
      fields,
      url: tab.url,
      copyTotp: false,
    },
    sender,
  );
}

// ---------- 保存草稿 ----------

function parseSaveDecision(value: unknown): SaveCheckResponse | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.action !== 'create' && candidate.action !== 'update') return null;
  const sources = Array.isArray(candidate.sources)
    ? candidate.sources.filter((source): source is BackendSource => asSource(source) !== null)
    : [];
  if (sources.length === 0) return null;
  if (candidate.action === 'create') return { action: 'create', sources };

  const rawTarget = candidate.target;
  if (typeof rawTarget !== 'object' || rawTarget === null) return null;
  const target = rawTarget as Record<string, unknown>;
  const source = asSource(target.source);
  if (
    source === null ||
    typeof target.id !== 'string' ||
    typeof target.name !== 'string' ||
    typeof target.username !== 'string'
  ) {
    return null;
  }
  return {
    action: 'update',
    target: { source, id: target.id, name: target.name, username: target.username },
    sources,
  };
}

async function setPendingSave(next: PendingSave | null): Promise<void> {
  pendingSave = next;
  if (next === null) await chrome.storage.session.remove(['pendingSave']);
  else await chrome.storage.session.set({ pendingSave: next });
}

async function currentPendingSave(): Promise<PendingSave | null> {
  if (pendingSave === null) {
    const stored = await chrome.storage.session.get(['pendingSave']);
    const record = stored.pendingSave;
    if (typeof record !== 'object' || record === null) return null;
    const candidate = record as Record<string, unknown>;
    const draft = coerceDraft(candidate.draft);
    const decision = parseSaveDecision(candidate.decision);
    if (draft === null || decision === null || typeof candidate.at !== 'number') return null;
    pendingSave = { draft, decision, at: candidate.at };
  }
  if (Date.now() - pendingSave.at > PENDING_SAVE_TTL_MS) {
    await setPendingSave(null);
    return null;
  }
  return pendingSave;
}

async function evaluateSaveCandidate(value: unknown): Promise<SaveCheckResponse> {
  const draft = coerceDraft(value);
  if (draft === null) return { action: 'none', sources: [] };
  if (isDomainListed(draft.url, settings.excludedSaveDomains ?? [])) {
    return { action: 'none', sources: [] };
  }
  const adapters = await ensureAdapters();
  const items = await searchItems(draft.url);
  const decision = decideSaveAction(items, draft, writableSources(adapters));
  if (decision.action !== 'none') {
    await setPendingSave({ draft, decision, at: Date.now() });
  }
  logDebug('background.save.check', { ok: decision.action !== 'none' });
  return decision;
}

async function handleSaveDecision(
  source: BackendSource | null,
): Promise<SaveResult | { ok: false }> {
  const pending = await currentPendingSave();
  if (source === null) {
    if (pending !== null) await setPendingSave(null);
    return { ok: false };
  }
  if (pending === null || !pending.decision.sources.includes(source)) return { ok: false };

  const adapters = await ensureAdapters();
  const adapter = adapters.find((item) => item.source === source && item.capabilities.write);
  if (adapter === undefined) return { ok: false };

  const target = pending.decision.target;
  const draft =
    target !== undefined && target.source === source
      ? { ...pending.draft, uuid: target.id }
      : pending.draft;
  const result = await adapter.save(draft);
  if (result.ok) await setPendingSave(null);
  return result;
}

// ---------- 通行密钥 ----------

function senderOrigin(sender: ChromeMessageSender): string | null {
  const raw = sender.url ?? sender.tab?.url;
  if (typeof raw !== 'string') return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/** 只做形状校验：真正的合法性校验在 KeePassXC 里（域名 / challenge 长度 / 算法等） */
function isPasskeyOptionsValid(
  value: unknown,
  kind: 'register' | 'get',
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const options = value as Record<string, unknown>;
  const challenge = options.challenge;
  if (typeof challenge !== 'string' || challenge.length < 16 || challenge.length > 512)
    return false;
  if (kind === 'register') {
    const user = options.user;
    if (typeof user !== 'object' || user === null) return false;
    const id = (user as Record<string, unknown>).id;
    if (typeof id !== 'string' || id.length === 0) return false;
  }
  try {
    return JSON.stringify(options).length <= 64 * 1024;
  } catch {
    return false;
  }
}

// ---------- 多凭据选择：暂存 / 开窗 / 回传 ----------

function selectionKey(requestId: string): string | null {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) return null;
  return `${PASSKEY_SELECTION_PREFIX}${requestId}`;
}

async function readPendingSelection(requestId: string): Promise<PendingPasskeySelection | null> {
  const key = selectionKey(requestId);
  if (key === null) return null;
  const stored = await chrome.storage.session.get(key);
  const value = stored[key];
  return isPendingSelection(value) ? value : null;
}

async function writePendingSelection(pending: PendingPasskeySelection): Promise<void> {
  const key = selectionKey(pending.requestId);
  if (key === null) return;
  await chrome.storage.session.set({ [key]: pending });
}

async function clearPendingSelection(requestId: string): Promise<void> {
  const key = selectionKey(requestId);
  if (key === null) return;
  await chrome.storage.session.remove(key);
}

/** 过期或用户直接关窗：作废请求并给页面一个明确的失败，不让它一直等 */
async function expirePendingSelection(pending: PendingPasskeySelection): Promise<void> {
  await clearPendingSelection(pending.requestId);
  await chrome.windows.remove(pending.windowId).catch(() => undefined);
}

async function deliverPasskeyResult(
  pending: PendingPasskeySelection,
  result: PasskeyResponse,
): Promise<void> {
  try {
    await chrome.tabs.sendMessage(pending.tabId, {
      type: MSG.PASSKEY_RESULT,
      requestId: pending.requestId,
      result,
    });
  } catch {
    logWarn('background.passkey.result.failed', { code: toErrorCode(undefined) });
  }
}

async function completePasskeySelection(
  pending: PendingPasskeySelection,
  candidateId: string | null,
): Promise<void> {
  await clearPendingSelection(pending.requestId);
  await chrome.windows.remove(pending.windowId).catch(() => undefined);

  const candidate = selectedCandidate(pending, candidateId);
  let result: PasskeyResponse = { ok: false, errorCode: 31 };
  if (candidate !== null && bitwarden !== null && bitwarden.supportsPasskeys()) {
    try {
      const payload = await bitwarden.passkeysGet(pending.options, pending.origin, candidate);
      const rawCode = payload.errorCode;
      if (rawCode !== undefined) {
        const code = typeof rawCode === 'number' ? rawCode : Number(rawCode);
        result = { ok: false, errorCode: Number.isFinite(code) ? code : 31 };
      } else {
        result = { ok: true, credential: payload };
      }
    } catch (error) {
      logWarn('background.passkey.selection.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
    }
  }
  await deliverPasskeyResult(pending, result);
}

async function findPendingByWindow(windowId: number): Promise<PendingPasskeySelection | null> {
  const stored = await chrome.storage.session.get(null);
  for (const [key, value] of Object.entries(stored)) {
    if (!key.startsWith(PASSKEY_SELECTION_PREFIX)) continue;
    if (isPendingSelection(value) && value.windowId === windowId) return value;
  }
  return null;
}

/** 打开独立选择窗口：候选只带随机 id 与展示字段，私钥与后端标识不进 UI */
async function openPasskeySelection(input: {
  readonly requestId: string;
  readonly tabId: number;
  readonly origin: string;
  readonly options: Record<string, unknown>;
  readonly candidates: readonly PasskeyCandidate[];
}): Promise<PasskeyResponse> {
  const url = chrome.runtime.getURL(
    `${PASSKEY_SELECT_HTML}?id=${encodeURIComponent(input.requestId)}`,
  );
  let windowId: number | undefined;
  try {
    const created = await chrome.windows.create({
      url,
      type: 'popup',
      width: 420,
      height: 540,
      focused: true,
    });
    windowId = created.id;
  } catch {
    logWarn('background.passkey.window.failed', { code: toErrorCode(undefined) });
  }
  if (windowId === undefined) return { ok: false, errorCode: 31 };

  const pending = createPendingSelection({ ...input, windowId }, () => crypto.randomUUID());
  await writePendingSelection(pending);
  // service worker 回收后 timer 可能丢失；UI 请求与回传时都会重新检查 expiresAt
  setTimeout(() => {
    void (async () => {
      const current = await readPendingSelection(input.requestId);
      if (current !== null && isSelectionExpired(current)) await expirePendingSelection(current);
    })();
  }, PASSKEY_SELECTION_TTL_MS + 1000);
  return { ok: false, pending: true };
}

async function handlePasskey(
  kind: 'register' | 'get',
  options: unknown,
  sender: ChromeMessageSender,
  requestId?: string,
): Promise<{
  ok: boolean;
  fallback?: boolean;
  credential?: Record<string, unknown>;
  errorCode?: number;
}> {
  // 只接受来自内容脚本（页面）的请求；扩展页面自己发起没有意义
  if (sender.tab === undefined || sender.tab.id === undefined) {
    return { ok: false, fallback: true };
  }
  const tabId = sender.tab.id;
  const origin = senderOrigin(sender);
  if (origin === null || !isPasskeyOptionsValid(options, kind))
    return { ok: false, fallback: true };

  await ensureAdapters();

  // 优先用桌面端 KeePassXC（私钥留在桌面）；不可用时回落到 Bitwarden 扩展内密码学。
  // 两条路径都只收「来源 + options」，明文私钥不会进入 UI（S-4）。
  interface PasskeyProvider {
    readonly backend: 'keepassxc' | 'bitwarden';
    readonly invoke: (
      kind: 'register' | 'get',
      selected?: PasskeyCandidate,
    ) => Promise<Record<string, unknown>>;
  }
  let provider: PasskeyProvider | null = null;
  if (keepass !== null && keepass.supportsPasskeys()) {
    const kp = keepass;
    provider = {
      backend: 'keepassxc',
      invoke: (k) =>
        k === 'register' ? kp.passkeysRegister(options, origin) : kp.passkeysGet(options, origin),
    };
  } else if (bitwarden !== null && bitwarden.supportsPasskeys()) {
    const bw = bitwarden;
    provider = {
      backend: 'bitwarden',
      invoke: (k, selected) =>
        k === 'register'
          ? bw.passkeysRegister(options, origin)
          : bw.passkeysGet(options, origin, selected),
    };
  }
  if (provider === null) return { ok: false, fallback: true };

  let selected: PasskeyCandidate | undefined;
  if (kind === 'get' && provider.backend === 'bitwarden' && bitwarden !== null) {
    const candidates = await bitwarden.listPasskeyCandidates(options, origin);
    if (candidates.length === 0) return { ok: false, errorCode: 31 };
    if (candidates.length > 1) {
      const id =
        typeof requestId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(requestId)
          ? requestId
          : crypto.randomUUID();
      return openPasskeySelection({
        requestId: id,
        tabId,
        origin,
        options,
        candidates,
      });
    }
    selected = candidates[0];
  }

  try {
    const payload = await provider.invoke(kind, selected);
    const rawCode = payload.errorCode;
    if (rawCode !== undefined) {
      const code = typeof rawCode === 'number' ? rawCode : Number(rawCode);
      logWarn('background.passkey.failed', {
        backend: provider.backend,
        code: toErrorCode(undefined),
      });
      return { ok: false, errorCode: Number.isFinite(code) ? code : 31 };
    }
    return { ok: true, credential: payload };
  } catch (error) {
    logWarn('background.passkey.failed', {
      backend: provider.backend,
      code: toErrorCode(error),
    });
    return { ok: false, errorCode: 31 };
  }
}

// ---------- 消息分发 ----------

/**
 * service worker 冷启动后的第一条消息，必须等配置读完再处理：
 * 否则适配器会在「没读到配对信息」的状态下被创建，之后整个生命周期都显示未连接。
 */
const settingsReady = loadSettings().catch((error: unknown) => {
  logWarn('background.settings.failed', { code: toErrorCode(error) });
});

chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (!isRuntimeMessage(raw)) return false;

  void (async () => {
    try {
      await settingsReady;
      // 先判定是否已超时（超时就作废会话），再把本次请求记为活动
      await evaluateLock();
      if (raw.type !== MSG.LOCK) {
        lockManager?.handle('ACTIVITY');
        void persistLock();
      }
      switch (raw.type) {
        case MSG.RELOAD_SETTINGS:
          await reloadDomainSettings();
          sendResponse({ ok: true });
          break;
        case MSG.STATUS:
          // 只做内存态会话读取；Native Messaging 握手异步预热，完成后由 STATUS_CHANGED 通知 UI
          await restoreBitwardenSession();
          void warmKeepass();
          sendResponse(statusResponse((await readRemembered()) !== null));
          break;
        case MSG.UNLOCK:
          sendResponse(await handleUnlock(raw));
          break;
        case MSG.SETUP_PIN:
          sendResponse(await handleSetupPin(raw.pin));
          break;
        case MSG.CLEAR_PIN:
          await writePinVault(null);
          sendResponse({ ok: true });
          break;
        case MSG.SET_DEFAULT_SOURCE:
          settings = { ...settings, defaultFillSource: raw.source };
          await chrome.storage.local.set({ defaultFillSource: raw.source });
          sendResponse({ ok: true });
          break;
        case MSG.LOCK:
          await applyLock(false);
          lockManager?.handle('LOCK');
          await persistLock(true);
          sendResponse({ ok: true });
          break;
        case MSG.FORGET_LOGIN:
          await clearLocalVaultMaterials();
          sendResponse({ ok: true });
          break;
        case MSG.SEARCH:
          sendResponse(await handleSearch(raw.url));
          break;
        case MSG.LIST_ALL:
          sendResponse(await handleListAll());
          break;
        case MSG.GET_ITEM:
          sendResponse(await handleGetItem(raw, sender));
          break;
        case MSG.UPDATE_ITEM:
          sendResponse(await handleUpdateItem(raw, sender));
          break;
        case MSG.PAGE_SUGGESTIONS:
          sendResponse(await handlePageSuggestions(raw, sender));
          break;
        case MSG.FILL_ITEM:
          sendResponse(await handleFillItem(raw, sender));
          break;
        case MSG.COPY_ITEM:
          sendResponse(await handleCopyItem(raw, sender));
          break;
        case MSG.PASSKEY_AVAILABLE:
          await ensureAdapters();
          sendResponse({
            available:
              keepass?.supportsPasskeys() === true || bitwarden?.supportsPasskeys() === true,
          });
          break;
        case MSG.PASSKEY_REGISTER:
          sendResponse(await handlePasskey('register', raw.options, sender));
          break;
        case MSG.PASSKEY_GET:
          sendResponse(await handlePasskey('get', raw.options, sender, raw.requestId));
          break;
        case MSG.PASSKEY_PENDING: {
          const pending = await readPendingSelection(raw.requestId);
          if (pending === null || isSelectionExpired(pending)) {
            if (pending !== null) await expirePendingSelection(pending);
            sendResponse(null);
            break;
          }
          sendResponse({
            candidates: candidateViews(pending),
            origin: pending.origin,
            expiresAt: pending.expiresAt,
          });
          break;
        }
        case MSG.PASSKEY_SELECT: {
          const pending = await readPendingSelection(raw.requestId);
          if (pending === null || isSelectionExpired(pending)) {
            if (pending !== null) await expirePendingSelection(pending);
            sendResponse({ ok: false });
            break;
          }
          // 只接受自己弹出的那个窗口里的点击
          if (sender.tab?.windowId !== pending.windowId) {
            sendResponse({ ok: false });
            break;
          }
          // 等签名完成再回执：消息通道保持打开，避免 service worker 在处理中回收
          await completePasskeySelection(pending, raw.candidateId);
          sendResponse({ ok: true });
          break;
        }
        case MSG.SYNC_NOW:
          if (bitwarden !== null && bitwarden.isReady()) {
            try {
              await bitwarden.refresh();
              sendResponse({ ok: true });
            } catch {
              sendResponse({ ok: false });
            }
          } else {
            sendResponse({ ok: false });
          }
          break;
        case MSG.RECONNECT_KEEPASS:
          void warmKeepass(true);
          sendResponse(statusResponse());
          break;
        case MSG.UNLOCK_KEEPASS: {
          if (keepass === null) {
            keepass = createKeePassRpcAdapter({
              association: settings.association ?? null,
              timeoutMs: KEEPASS_TIMEOUT_MS,
            });
          }
          try {
            await keepass.requestUnlock();
            void warmKeepass(true);
            sendResponse(statusResponse());
          } catch (error) {
            const code = toErrorCode(error);
            logWarn('background.keepass.unlock.failed', { backend: 'keepassxc', code });
            sendResponse({ ok: false, code });
          }
          break;
        }
        case MSG.ASSOCIATE: {
          if (!keepass) {
            keepass = createKeePassRpcAdapter({
              association: settings.association ?? null,
              timeoutMs: KEEPASS_TIMEOUT_MS,
            });
          }
          // 配对失败不抛到外层：把错误码带回 UI，让用户知道是超时还是通道问题
          try {
            const association = await keepass.associate();
            settings = { ...settings, association };
            await chrome.storage.local.set({ association });
            // 配对信息已写入，让设置页刷新「已连接 / 已配对但未连接」状态
            notifyStatusChanged();
            sendResponse({ ok: true });
          } catch (error) {
            const code = toErrorCode(error);
            logWarn('background.associate.failed', { backend: 'keepassxc', code });
            sendResponse({ ok: false, code });
          }
          break;
        }
        case MSG.SAVE_CANDIDATE:
          sendResponse(await evaluateSaveCandidate(raw.draft));
          break;
        case MSG.PENDING_SAVE: {
          const pending = await currentPendingSave();
          sendResponse(
            pending === null
              ? null
              : {
                  username: pending.draft.username,
                  host: redactDomain(pending.draft.url),
                  decision: pending.decision,
                },
          );
          break;
        }
        case MSG.SAVE_DECISION:
          sendResponse(await handleSaveDecision(raw.source));
          break;
        case MSG.COPY:
          await ensureOffscreen();
          await chrome.runtime.sendMessage(raw);
          sendResponse({ ok: true });
          break;
        default:
          sendResponse(null);
      }
    } catch (error) {
      logWarn('background.message.failed', { code: toErrorCode(error) });
      sendResponse(null);
    }
  })();
  return true;
});

// 站点授权变化（用户在 popup 里开关，或在浏览器扩展页里改"站点访问权限"）时同步内容脚本注册
const syncInPage = (): void => {
  void syncInPageScripts().catch((error: unknown) => {
    logWarn('background.inpage.sync.failed', { code: toErrorCode(error) });
  });
};
chrome.permissions.onAdded.addListener(syncInPage);
chrome.permissions.onRemoved.addListener(syncInPage);
void settingsReady.then(syncInPage);

// 用户直接关掉选择窗口 = 取消，必须回传失败，不能让页面一直挂着
chrome.windows.onRemoved.addListener((windowId) => {
  void findPendingByWindow(windowId)
    .then((pending) => {
      if (pending !== null) void completePasskeySelection(pending, null);
    })
    .catch((error: unknown) => {
      logWarn('background.passkey.window.removed.failed', { code: toErrorCode(error) });
    });
});

// ---------- 快捷动作：键盘命令 + 右键菜单 ----------
/** 每次 service worker 启动重建菜单，保证 id 不重复、标题与代码同步 */
const setupQuickMenu = (): void => {
  void chrome.contextMenus
    .removeAll()
    .then(() => {
      for (const item of QUICK_MENU_ITEMS) {
        chrome.contextMenus.create({
          id: item.id,
          title: item.title,
          contexts: ['editable'],
        });
      }
    })
    .catch((error: unknown) => {
      logWarn('background.menu.setup.failed', { code: toErrorCode(error) });
    });
};
setupQuickMenu();
chrome.runtime.onInstalled.addListener(setupQuickMenu);

const dispatchQuickAction = (value: unknown): void => {
  const action = parseQuickAction(value);
  if (action === null) return;
  void runQuickAction(action).catch((error: unknown) => {
    logWarn('background.quickaction.failed', { code: toErrorCode(error) });
  });
};
chrome.commands.onCommand.addListener(dispatchQuickAction);
chrome.contextMenus.onClicked.addListener((info) => {
  dispatchQuickAction(info.menuItemId);
});

// 窗口失去 / 获得焦点：后台锁定计时靠它，否则"切到别的应用 5 分钟后锁定"无法判定
try {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (lockManager === null) return;
    const wasUnlocked = lockManager.getState() === 'unlocked';
    if (windowId === chrome.windows.WINDOW_ID_NONE) lockManager.enterBackground();
    else lockManager.handle('RESUME');
    // 只在「本次事件使解锁态转为锁定」时收尾；已经锁定时反复失焦 / 聚焦
    // 不能再次当成自动锁定，否则「退出登录」动作会在用户还没解锁时就清掉 PIN 材料
    if (wasUnlocked && lockManager.getState() === 'locked') void applyLock(true);
    void persistLock(true);
  });
} catch (error) {
  logWarn('background.focus.unavailable', { code: toErrorCode(error) });
}
