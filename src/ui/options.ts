/** Options UI：只保存非敏感配置；主密码与派生密钥永不写入 storage.local（S-1）。 */
import { normalizeDomainRule } from '../core/domain-rules.js';
import {
  DEFAULT_FILLER_STEPS,
  defaultManagerState,
  detectBrowser,
  passwordSettingsUrl,
  type BrowserKind,
} from '../core/default-filler.js';
import type { UriMatchType } from '../core/types.js';
import {
  MSG,
  type StatusResponse,
  type TwoFactorOption,
  type UnlockResponse,
} from '../shared/messages.js';
import { normalizeServerUrl } from '../shared/url.js';
import { STRINGS } from './strings.js';
import {
  ANIMATIONS_KEY,
  DENSITY_KEY,
  initAppearance,
  isDensity,
  isTheme,
  loadAnimations,
  loadDensity,
  loadTheme,
  saveTheme,
} from './theme.js';

function valueOf(id: string): string {
  const element = document.getElementById(id);
  return element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
    ? element.value
    : '';
}

function domainText(value: unknown): string {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').join('\n')
    : '';
}

/** 每行一个域名，保存时归一化并去重；非法行直接丢弃 */
function parseDomains(id: string): readonly string[] {
  const seen = new Set<string>();
  for (const line of valueOf(id).split(/\r?\n/)) {
    const normalized = normalizeDomainRule(line);
    if (normalized !== null) seen.add(normalized);
  }
  return [...seen];
}

function isUriMatch(value: unknown): value is UriMatchType {
  return (
    value === 'domain' ||
    value === 'host' ||
    value === 'exact' ||
    value === 'startsWith' ||
    value === 'regex' ||
    value === 'never'
  );
}

function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element: ${id}`);
  return element;
}

function setValue(id: string, value: string): void {
  const element = byId(id);
  if (element instanceof HTMLInputElement || element instanceof HTMLSelectElement) {
    element.value = value;
  }
}

function setChecked(id: string, value: boolean): void {
  const element = byId(id);
  if (element instanceof HTMLInputElement) element.checked = value;
}

function checkedOf(id: string): boolean {
  const element = document.getElementById(id);
  return element instanceof HTMLInputElement ? element.checked : false;
}

async function load(): Promise<void> {
  await initAppearance();
  const [theme, density, animations] = await Promise.all([
    loadTheme(),
    loadDensity(),
    loadAnimations(),
  ]);
  setValue('theme', theme);
  setValue('density', density);
  setChecked('animations', animations);

  const stored = await chrome.storage.local.get([
    'serverUrl',
    'mode',
    'email',
    'lockPolicy',
    'defaultSaveSource',
    'autoFillOnLoad',
    'blockedDomains',
    'excludedSaveDomains',
    'defaultUriMatch',
    'defaultFillSource',
    'singleSourceOnly',
    'dedupeDuplicates',
  ]);
  if (typeof stored.serverUrl === 'string') setValue('server-url', stored.serverUrl);
  if (stored.mode === 'bitwarden.cloud' || stored.mode === 'vaultwarden') {
    setValue('mode', stored.mode);
  }
  if (typeof stored.email === 'string') setValue('email', stored.email);
  // 锁定时长以 lockPolicy 为准：保存时写入的就是这个键
  if (typeof stored.lockPolicy === 'object' && stored.lockPolicy !== null) {
    const policy = stored.lockPolicy as Record<string, unknown>;
    setValue('vault-timeout', deriveVaultTimeout(policy));
    setValue('vault-timeout-action', policy.vaultTimeoutAction === 'logout' ? 'logout' : 'lock');
  }
  if (stored.defaultSaveSource === 'bitwarden' || stored.defaultSaveSource === 'keepassxc') {
    setValue('default-save-source', stored.defaultSaveSource);
  }
  // 未设置过时默认开启（后台用的是同一套默认值）
  setChecked('auto-fill-on-load', stored.autoFillOnLoad !== false);
  setValue('blocked-domains', domainText(stored.blockedDomains));
  setValue('excluded-save-domains', domainText(stored.excludedSaveDomains));
  if (isUriMatch(stored.defaultUriMatch)) setValue('default-uri-match', stored.defaultUriMatch);
  if (stored.defaultFillSource === 'bitwarden' || stored.defaultFillSource === 'keepassxc') {
    setValue('default-fill-source', stored.defaultFillSource);
  }
  setChecked('single-source-only', stored.singleSourceOnly === true);
  setChecked('dedupe-duplicates', stored.dedupeDuplicates === true);
  await refreshAllowAll();
  await renderAssociationStatus();
  await renderSites();
  renderDefaultFiller();
  await renderDefaultManager();
  await renderPinStatus();
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;

function toast(text: string, error = false): void {
  const el = byId('saved');
  if (toastTimer !== null) clearTimeout(toastTimer);
  el.textContent = text;
  el.className = error ? 'toast show error' : 'toast show';
  toastTimer = setTimeout(() => {
    el.className = 'toast';
    el.textContent = '';
    toastTimer = null;
  }, 2600);
}

/** 读旧配置时把老的「后台 / 空闲」两个计时器折算成单一解锁时长 */
function deriveVaultTimeout(policy: Record<string, unknown>): string {
  const timeout = policy.vaultTimeout;
  if (
    typeof timeout === 'number' ||
    timeout === 'never' ||
    timeout === 'onRestart' ||
    timeout === 'onSleep' ||
    timeout === 'onLocked'
  ) {
    return String(timeout);
  }
  if (policy.idleLockNever === true || policy.backgroundLockNever === true) return 'never';
  const ms = typeof policy.idleLockMs === 'number' ? policy.idleLockMs : 15 * 60_000;
  return String(Math.max(1, Math.round(ms / 60_000)));
}

/** 保存时把解锁时长同时写回旧字段，避免旧版本读不到策略 */
function legacyLockFields(timeout: string): {
  backgroundLockMs: number;
  idleLockMs: number;
  backgroundLockNever: boolean;
  idleLockNever: boolean;
  lockOnWindowBlur: boolean;
  lockOnSleep: boolean;
} {
  const minutes = Number(timeout);
  if (Number.isFinite(minutes) && minutes > 0) {
    const ms = minutes * 60_000;
    return {
      backgroundLockMs: ms,
      idleLockMs: ms,
      backgroundLockNever: false,
      idleLockNever: false,
      lockOnWindowBlur: true,
      lockOnSleep: true,
    };
  }
  // 立即 / 关闭浏览器时 / 休眠时 / 从不：运行期不靠计时器自动锁
  return {
    backgroundLockMs: 5 * 60_000,
    idleLockMs: 15 * 60_000,
    backgroundLockNever: true,
    idleLockNever: true,
    lockOnWindowBlur: timeout === '0',
    lockOnSleep: timeout === 'onSleep' || timeout === 'onLocked',
  };
}

async function save(): Promise<void> {
  const mode = valueOf('mode') === 'vaultwarden' ? 'vaultwarden' : 'bitwarden.cloud';
  const vaultTimeoutRaw = valueOf('vault-timeout');
  const vaultTimeout = /^\d+$/.test(vaultTimeoutRaw) ? Number(vaultTimeoutRaw) : vaultTimeoutRaw;
  const legacy = legacyLockFields(vaultTimeoutRaw);
  const theme = valueOf('theme');
  // 自建才需要服务地址；官方云固定用官方域名，避免空地址让登录直接失败
  const serverUrl =
    mode === 'vaultwarden'
      ? normalizeServerUrl(valueOf('server-url'))
      : 'https://vault.bitwarden.com';
  if (serverUrl === null) {
    toast('服务地址无效：需要 https:// 开头（本机可用 http://localhost）', true);
    return;
  }
  setValue('server-url', serverUrl);
  try {
    if (isTheme(theme)) await saveTheme(theme);
    await chrome.storage.local.set({
      [DENSITY_KEY]: isDensity(valueOf('density')) ? valueOf('density') : 'comfortable',
      [ANIMATIONS_KEY]: checkedOf('animations'),

      serverUrl,
      mode,
      email: valueOf('email'),
      defaultFillSource: valueOf('default-fill-source') === 'keepassxc' ? 'keepassxc' : 'bitwarden',
      singleSourceOnly: checkedOf('single-source-only'),
      dedupeDuplicates: checkedOf('dedupe-duplicates'),
      defaultSaveSource: valueOf('default-save-source') === 'keepassxc' ? 'keepassxc' : 'bitwarden',
      lockPolicy: {
        vaultTimeout,
        vaultTimeoutAction: valueOf('vault-timeout-action') === 'logout' ? 'logout' : 'lock',
        ...legacy,
      },
      autoFillOnLoad: checkedOf('auto-fill-on-load'),
      blockedDomains: parseDomains('blocked-domains'),
      excludedSaveDomains: parseDomains('excluded-save-domains'),
      defaultUriMatch: isUriMatch(valueOf('default-uri-match'))
        ? valueOf('default-uri-match')
        : 'domain',
    });
    await chrome.runtime.sendMessage({ type: MSG.RELOAD_SETTINGS });
    await initAppearance();
    toast(STRINGS.saved);
  } catch {
    toast('保存失败', true);
  }
}

const ALL_SITES_PATTERN = 'https://*/*';

async function isAllSitesAllowed(): Promise<boolean> {
  return chrome.permissions.contains({ origins: [ALL_SITES_PATTERN] });
}

/** 全站授权是用户显式开启的模式，按钮文字与 aria-pressed 同步 */
async function refreshAllowAll(): Promise<void> {
  const button = byId('allow-all-sites') as HTMLButtonElement;
  const status = byId('allow-all-status');
  const allowed = await isAllSitesAllowed();
  button.textContent = allowed ? '撤销所有站点授权' : '允许所有站点';
  button.classList.toggle('active', allowed);
  button.setAttribute('aria-pressed', String(allowed));
  status.textContent = allowed ? '已对所有 https 站点生效' : '默认仅对你授权的站点生效';
}

function serverOrigin(): string {
  const raw = valueOf('server-url');
  if (raw.length === 0) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

/**
 * 列出「页面内填充」已授权的站点。密码库服务端地址也会出现在可选权限里（登录需要），
 * 但撤销它会直接导致无法登录，所以从列表中排除。
 */
async function renderSites(): Promise<void> {
  const list = byId('site-list');
  const granted = await chrome.permissions.getAll();
  const vault = serverOrigin();
  const origins = (granted.origins ?? [])
    .filter((origin) => origin.startsWith('https://'))
    .map((origin) => origin.replace(/\/\*$/, ''))
    .filter((origin) => origin !== vault);

  list.replaceChildren();
  const allAllowed = await isAllSitesAllowed();
  if (allAllowed) {
    const banner = document.createElement('p');
    banner.className = 'hint';
    banner.textContent = '当前为「所有站点」模式，下面的精确授权可单独撤销。';
    list.append(banner);
  }
  if (origins.length === 0 && !allAllowed) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = '还没有启用任何站点';
    list.append(empty);
    return;
  }
  for (const origin of origins) {
    const row = document.createElement('div');
    row.className = 'site-row';
    const name = document.createElement('span');
    name.className = 'site-origin';
    name.textContent = origin;
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'ghost-btn';
    revoke.textContent = '撤销';
    revoke.addEventListener('click', () => {
      void (async () => {
        await chrome.permissions.remove({ origins: [`${origin}/*`] });
        await renderSites();
      })();
    });
    row.append(name, revoke);
    list.append(row);
  }
}

/** 设置页主动查询连接状态；已配对但掉线时才显示「重新连接」 */
async function renderAssociationStatus(): Promise<void> {
  const status = (await chrome.runtime.sendMessage({
    type: MSG.STATUS,
  })) as unknown as StatusResponse | null;
  const el = byId('association-status');
  const reconnect = byId('reconnect-keepass') as HTMLButtonElement;
  const unlock = byId('unlock-keepass') as HTMLButtonElement;
  const paired = status?.keepassConfigured === true;
  const locked = status?.keepassDatabaseLocked === true;

  reconnect.hidden = !paired || locked;
  unlock.hidden = !locked;
  if (status?.keepassReady === true) {
    el.textContent = '✓ 已连接 KeePassXC，可直接使用桌面库凭证';
    el.className = 'hint status-ok';
    return;
  }
  el.className = 'hint status-off';
  if (locked) {
    el.textContent =
      '已配对但数据库已锁定：请点「唤起 KeePassXC 解锁」或直接在桌面端输入主密码解锁';
  } else if (paired) {
    el.textContent = '已配对但当前未连接：请确认 KeePassXC 正在运行且浏览器集成已启用';
  } else {
    el.textContent = '未配对：安装 keepassxc-proxy 并允许本扩展连接后，点「配对 KeePassXC」';
  }
}

async function unlockKeepass(): Promise<void> {
  const el = byId('association-status');
  el.textContent = '已向 KeePassXC 发送解锁请求，请在桌面端输入主密码…';
  try {
    await chrome.runtime.sendMessage({ type: MSG.UNLOCK_KEEPASS });
  } catch {
    el.textContent = STRINGS.pairFailed;
  }
  await renderAssociationStatus();
}

async function renderPinStatus(): Promise<void> {
  const status = (await chrome.runtime.sendMessage({
    type: MSG.STATUS,
  })) as unknown as StatusResponse | null;
  const el = byId('pin-status');
  const clear = byId('clear-pin') as HTMLButtonElement;
  clear.hidden = status?.pinEnabled !== true;
  if (status?.pinEnabled === true) {
    el.textContent = `✓ 已启用 PIN 快速解锁（剩余 ${String(status.pinRemaining)} 次尝试）`;
    el.className = 'hint status-ok';
  } else {
    el.textContent = '未启用 PIN：需先用主密码登录并解锁 Bitwarden，再设置 PIN';
    el.className = 'hint status-off';
  }
}

async function setupPin(): Promise<void> {
  const pinNew = byId('pin-new') as HTMLInputElement;
  const pinConfirm = byId('pin-confirm') as HTMLInputElement;
  const pin = pinNew.value;
  if (!/^\d{4,8}$/.test(pin)) {
    toast('PIN 需为 4–8 位数字', true);
    return;
  }
  if (pin !== pinConfirm.value) {
    toast('两次输入的 PIN 不一致', true);
    return;
  }
  try {
    const result = (await chrome.runtime.sendMessage({ type: MSG.SETUP_PIN, pin })) as {
      ok: boolean;
    } | null;
    toast(
      result?.ok === true
        ? 'PIN 已设置，重启后可直接用 PIN 解锁'
        : '设置失败：请先解锁 Bitwarden 再点「设置 PIN」',
      result?.ok !== true,
    );
  } catch {
    toast('设置 PIN 失败', true);
  }
  pinNew.value = '';
  pinConfirm.value = '';
  await renderPinStatus();
}

async function clearPin(): Promise<void> {
  await chrome.runtime.sendMessage({ type: MSG.CLEAR_PIN });
  toast('已清除 PIN');
  await renderPinStatus();
}

async function associate(): Promise<void> {
  const statusEl = byId('association-status');
  statusEl.textContent = '正在配对…请在 KeePassXC 弹窗里点「允许」';
  try {
    const result = (await chrome.runtime.sendMessage({ type: MSG.ASSOCIATE })) as {
      ok: boolean;
      code?: string;
    } | null;
    if (result?.ok) {
      // 配对成功后后台会广播 STATUS_CHANGED，届时状态栏自动刷新
      statusEl.textContent = '✓ 配对成功，正在连接…';
      return;
    }
    statusEl.textContent =
      result?.code === 'NETWORK_ERROR'
        ? STRINGS.pairTimeout
        : result?.code === 'NATIVE_PROXY_MISSING'
          ? STRINGS.pairNoProxy
          : STRINGS.pairFailed;
  } catch {
    statusEl.textContent = STRINGS.pairFailed;
  }
  await renderAssociationStatus();
}

let copyTargetUrl = '';

const PRIVACY_PERMISSION: ChromeMessage = { permissions: ['privacy'] };

/** 读取浏览器自带密码管理器状态；只读，不改任何设置 */
let defaultManagerWatched = false;

/** 读回真实状态：只有 levelOfControl=controlled_by_this_extension 才算真正接管 */
async function readPasswordSaving(): Promise<ChromeSettingDetails | null> {
  if (chrome.privacy === undefined) return null;
  return chrome.privacy.services.passwordSavingEnabled.get({});
}

/** 设置被别处改动时自动刷新，避免界面与浏览器实际状态不一致 */
function watchDefaultManager(): void {
  if (defaultManagerWatched) return;
  const onChange = chrome.privacy?.services.passwordSavingEnabled.onChange;
  if (onChange === undefined) return;
  defaultManagerWatched = true;
  onChange.addListener(() => {
    void renderDefaultManager();
  });
}

async function renderDefaultManager(): Promise<void> {
  const toggle = byId('default-manager-toggle') as HTMLInputElement;
  const status = byId('default-manager-status');
  // 关键：未授予的可选权限会让 chrome.privacy 整个命名空间消失，
  // 所以必须先问权限，再判断 API 是否存在——否则开关会被永久禁用，永远点不动。
  const granted = await chrome.permissions.contains(PRIVACY_PERMISSION);
  if (!granted) {
    toggle.checked = false;
    toggle.disabled = false;
    status.textContent = '点击开启后会请求修改浏览器设置的权限（仅 Chrome / Chromium）';
    return;
  }
  if (chrome.privacy === undefined) {
    toggle.checked = false;
    toggle.disabled = true;
    status.textContent = '权限已授予，但此页面需要刷新后才能使用该接口：请刷新设置页';
    return;
  }
  watchDefaultManager();
  try {
    const detail = await readPasswordSaving();
    if (detail === null) return;
    const state = defaultManagerState(true, detail.value, detail.levelOfControl);
    const level = `levelOfControl=${detail.levelOfControl}`;
    toggle.checked = state === 'active';
    toggle.disabled = state === 'controlled';
    status.textContent =
      state === 'active'
        ? `已生效：浏览器自带密码保存已关闭，Vaultix 已接管（${level}）`
        : state === 'inactive'
          ? `未生效：浏览器仍在保存密码，可开启本开关（${level}）`
          : `该设置由浏览器策略或其他扩展控制（${level}），需手动处理`;
  } catch (error) {
    toggle.checked = false;
    status.textContent = `无法读取浏览器设置：${String(error)}；请按下面步骤手动处理`;
  }
}

/** 点开关时才申请 privacy 权限（必须在用户手势内），随后写入浏览器设置 */
async function setDefaultManager(enabled: boolean): Promise<void> {
  const toggle = byId('default-manager-toggle') as HTMLInputElement;
  const status = byId('default-manager-status');
  try {
    const alreadyGranted = await chrome.permissions.contains(PRIVACY_PERMISSION);
    if (enabled && !(await chrome.permissions.request(PRIVACY_PERMISSION))) {
      toggle.checked = false;
      status.textContent = '未获得授权，浏览器设置未改动';
      return;
    }
    if (chrome.privacy === undefined) {
      toggle.checked = !enabled;
      status.textContent =
        alreadyGranted || enabled
          ? '权限已授予，但此页面需要刷新后才能使用该接口：请刷新设置页再点一次'
          : '当前浏览器不支持此开关';
      return;
    }
    // value=false 即关闭浏览器自带密码保存，让本扩展接管
    await chrome.privacy.services.passwordSavingEnabled.set({ value: !enabled });
    await renderDefaultManager();
    const detail = await readPasswordSaving();
    if (detail !== null && detail.levelOfControl !== 'controlled_by_this_extension') {
      status.textContent = `已写入，但浏览器未交出控制权（levelOfControl=${detail.levelOfControl}）；浏览器不会显示「由 Vaultix 管理」`;
    }
  } catch (error) {
    toggle.checked = !enabled;
    status.textContent = `修改失败：${String(error)}；请按下面步骤手动处理`;
  }
}

/**
 * 常驻显示「接管浏览器密码填充」引导。
 * 浏览器没有给扩展设默认的 API，这必须是用户随时可找到的入口，不能被"不再提示"藏掉。
 */
const BROWSER_LABEL: Readonly<Record<BrowserKind, string>> = {
  chrome: 'Chrome / Chromium',
  edge: 'Microsoft Edge',
  firefox: 'Firefox',
};

/** 当前浏览器：优先 userAgentData.brands，退回 UA */
function currentBrowser(): BrowserKind {
  const data = (
    navigator as unknown as { userAgentData?: { brands?: readonly { brand: string }[] } }
  ).userAgentData;
  const brands = data?.brands?.map((item) => item.brand) ?? [];
  return detectBrowser(navigator.userAgent, brands);
}

function renderDefaultFiller(): void {
  const container = byId('default-filler-guide');
  container.replaceChildren();
  const browser = currentBrowser();
  const currentUrl = passwordSettingsUrl(browser);
  for (const guide of DEFAULT_FILLER_STEPS) {
    const block = document.createElement('div');
    block.className = 'filler-guide-block';
    if (guide.settingsUrl === currentUrl) block.classList.add('current');
    const title = document.createElement('strong');
    title.textContent = guide.browser;
    block.append(title);
    const list = document.createElement('ol');
    for (const step of guide.steps) {
      const item = document.createElement('li');
      item.textContent = step;
      list.append(item);
    }
    block.append(list);
    container.append(block);
  }
  // 打开 / 复制按钮必须用当前浏览器自己的地址：Edge 不认 chrome://password-manager/settings
  copyTargetUrl = currentUrl;
  byId('default-filler-status').textContent = `当前浏览器：${BROWSER_LABEL[browser]}`;
}

// ---------- Bitwarden 登录（两步：先密码，再验证码） ----------

/** 登录前先把账号配置落库：后台 handleUnlock 读的是已保存的设置 */
async function persistAccount(): Promise<boolean> {
  const mode = valueOf('mode') === 'vaultwarden' ? 'vaultwarden' : 'bitwarden.cloud';
  const email = valueOf('email').trim();
  let serverUrl = 'https://vault.bitwarden.com';
  if (mode === 'vaultwarden') {
    const normalized = normalizeServerUrl(valueOf('server-url'));
    if (normalized === null) {
      byId('server-url-hint').textContent =
        '服务地址无效：需要 https:// 开头（本机可用 http://localhost）';
      return false;
    }
    serverUrl = normalized;
    setValue('server-url', normalized);
    byId('server-url-hint').textContent = '';
  }
  if (email.length === 0) {
    byId('bw-login-status').textContent = '请先填写邮箱';
    return false;
  }
  await chrome.storage.local.set({ serverUrl, mode, email });
  await chrome.runtime.sendMessage({ type: MSG.RELOAD_SETTINGS });
  return true;
}

/** 登录即解锁；这里只做「按策略被锁了」的如实反映，避免看起来像登录没生效 */
async function pollBitwardenStatus(): Promise<void> {
  const status = (await chrome.runtime.sendMessage({
    type: MSG.STATUS,
  })) as unknown as StatusResponse | null;
  if (status === null) return;
  if (status.bitwardenReady) {
    if (bwStep === 'password' && byId('bw-login-status').textContent === '') {
      setBitwardenStep('unlocked');
      byId('bw-login-status').textContent = '✓ 已登录并解锁';
    }
    return;
  }
  if (bwStep === 'unlocked') {
    setBitwardenStep('password');
    byId('bw-login-status').textContent = status.bitwardenRemembered
      ? '会话已按锁定策略自动锁定：输入主密码即可解锁（无需两步验证）'
      : '会话已按锁定策略自动锁定，请重新输入主密码（策略见「锁定与保存」）';
    return;
  }
  if (bwStep === 'password' && byId('bw-login-status').textContent === '') {
    byId('bw-login-status').textContent = status.bitwardenRemembered
      ? '已记住登录：输入主密码即可解锁，无需两步验证'
      : '';
  }
}

async function lockBitwarden(): Promise<void> {
  await chrome.runtime.sendMessage({ type: MSG.LOCK });
  setBitwardenStep('password');
  byId('bw-login-status').textContent = '已锁定，重新登录需要主密码';
}

/**
 * 申请服务器访问权限。必须在这里做：`chrome.permissions.request` 需要用户手势，
 * 后台 service worker 里没有手势，会被 Chrome 直接拒绝——这正是之前登录失败的原因。
 */
async function requestServerPermission(): Promise<boolean> {
  const mode = valueOf('mode') === 'vaultwarden' ? 'vaultwarden' : 'bitwarden.cloud';
  let origins: string[];
  if (mode === 'vaultwarden') {
    const normalized = normalizeServerUrl(valueOf('server-url'));
    if (normalized === null) {
      byId('server-url-hint').textContent =
        '服务地址无效：需要 https:// 开头（本机可用 http://localhost）';
      return false;
    }
    origins = [`${normalized}/*`];
  } else {
    origins = [
      'https://vault.bitwarden.com/*',
      'https://api.bitwarden.com/*',
      'https://identity.bitwarden.com/*',
    ];
  }
  try {
    return await chrome.permissions.request({ origins });
  } catch {
    return false;
  }
}

type BitwardenStep = 'password' | 'totp' | 'unlocked';
let bwStep: BitwardenStep = 'password';

function setBitwardenStep(step: BitwardenStep): void {
  bwStep = step;
  byId('bw-password-row').hidden = step !== 'password';
  byId('bw-two-factor-row').hidden = step !== 'totp';
  byId('bw-login').textContent =
    step === 'unlocked' ? '锁定' : step === 'totp' ? '验证并登录' : '登录并解锁凭证库';
  if (step !== 'totp') {
    byId('bw-provider-row').hidden = true;
    byId('bw-remember-row').hidden = true;
  }
}

function renderBitwardenTwoFactorOptions(options: readonly TwoFactorOption[]): void {
  const select = byId('bw-two-factor-provider') as HTMLSelectElement;
  select.replaceChildren();
  for (const option of options) {
    const item = document.createElement('option');
    item.value = String(option.provider);
    item.textContent =
      option.hint === undefined ? option.label : `${option.label} · ${option.hint}`;
    select.append(item);
  }
  // 方式列表解析不出来时仍进入第二步：用户可手填验证码，只是没有下拉可选
  byId('bw-provider-row').hidden = options.length === 0;
  byId('bw-remember-row').hidden = options.length === 0;
}

async function bitwardenLogin(): Promise<void> {
  const status = byId('bw-login-status');
  const password = (byId('bw-master-password') as HTMLInputElement).value;
  const otp = (byId('bw-two-factor') as HTMLInputElement).value;
  if (bwStep === 'totp') {
    if (otp.length === 0) {
      status.textContent = '请输入验证码';
      return;
    }
  } else if (password.length === 0) {
    status.textContent = '请输入主密码';
    return;
  }
  if (!(await requestServerPermission())) {
    status.textContent = '未获得服务器访问权限，无法登录';
    return;
  }
  if (!(await persistAccount())) return;

  const providerRow = byId('bw-provider-row');
  const provider = providerRow.hidden
    ? undefined
    : Number((byId('bw-two-factor-provider') as HTMLSelectElement).value);
  const result = (await chrome.runtime.sendMessage({
    type: MSG.UNLOCK,
    // 第二步不重传主密码：后台在第一步已挂起（5 分钟有效）
    ...(bwStep === 'totp' ? {} : { masterPassword: password }),
    ...(otp.length > 0 ? { twoFactorCode: otp } : {}),
    ...(provider !== undefined && Number.isFinite(provider) ? { twoFactorProvider: provider } : {}),
    ...(!byId('bw-remember-row').hidden &&
    (byId('bw-two-factor-remember') as HTMLInputElement).checked
      ? { twoFactorRemember: true }
      : {}),
  })) as unknown as UnlockResponse;

  (byId('bw-master-password') as HTMLInputElement).value = '';
  if (!result.ok) {
    if (result.needAccount === true) {
      status.textContent = '请先填写邮箱与服务地址';
      return;
    }
    if (result.twoFactorOptions !== undefined) {
      renderBitwardenTwoFactorOptions(result.twoFactorOptions);
      setBitwardenStep('totp');
      status.textContent = '需要两步验证：选择方式并输入验证码';
      return;
    }
    if (result.needPassword === true) {
      setBitwardenStep('password');
      status.textContent = '验证已过期，请重新输入主密码';
      return;
    }
    const base =
      bwStep === 'totp'
        ? '验证码错误或已过期，请重试'
        : result.code === 'UNSUPPORTED_KDF'
          ? '服务端要求 Argon2 加密，当前版本暂不支持'
          : result.code === 'PRELOGIN_FAILED'
            ? '连不上服务器：拿不到 KDF 配置，请检查服务地址与网络'
            : result.code === 'TOKEN_REJECTED'
              ? '服务器拒绝了登录请求（不是密码问题），请确认服务地址是 Bitwarden / Vaultwarden'
              : result.code === 'INVALID_CREDENTIALS'
                ? '主密码错误，请重试'
                : '登录失败，请检查网络与服务地址';
    status.textContent = result.detail === undefined ? base : `${base}（${result.detail}）`;
    return;
  }
  setBitwardenStep('unlocked');
  (byId('bw-two-factor') as HTMLInputElement).value = '';
  status.textContent =
    '✓ 已登录并解锁（已记住登录：重启后只需主密码；会话会按「锁定与保存」的策略自动上锁）';
  byId('sync-status').textContent = '';
}

byId('bw-login').addEventListener('click', () => {
  if (bwStep === 'unlocked') {
    void lockBitwarden();
    return;
  }
  void bitwardenLogin();
});

// 页面开着时持续反映真实会话状态：被策略锁了就回到输入密码，而不是让用户以为登录没生效
window.setInterval(() => {
  void pollBitwardenStatus();
}, 5000);
void pollBitwardenStatus();

/** 来源与去重开关：改了立刻生效，不必等「保存设置」 */
for (const id of ['default-fill-source', 'single-source-only', 'dedupe-duplicates']) {
  byId(id).addEventListener('change', () => {
    void (async () => {
      await chrome.storage.local.set({
        defaultFillSource:
          valueOf('default-fill-source') === 'keepassxc' ? 'keepassxc' : 'bitwarden',
        singleSourceOnly: checkedOf('single-source-only'),
        dedupeDuplicates: checkedOf('dedupe-duplicates'),
      });
      await chrome.runtime.sendMessage({ type: MSG.RELOAD_SETTINGS });
      toast('已生效');
    })();
  });
}

byId('forget-login').addEventListener('click', () => {
  void (async () => {
    await chrome.runtime.sendMessage({ type: MSG.FORGET_LOGIN });
    byId('bw-login-status').textContent = '已清除记住的登录：下次需要完整登录（含两步验证）';
  })();
});

byId('server-url').addEventListener('change', () => {
  const normalized = normalizeServerUrl(valueOf('server-url'));
  byId('server-url-hint').textContent =
    normalized === null
      ? '服务地址无效：需要 https:// 开头（本机可用 http://localhost）'
      : `将使用 ${normalized}`;
});

byId('copy-password-settings').addEventListener('click', () => {
  void (async () => {
    if (copyTargetUrl.length === 0) return;
    try {
      await navigator.clipboard.writeText(copyTargetUrl);
      byId('default-filler-status').textContent = '已复制，粘贴到浏览器地址栏打开';
    } catch {
      byId('default-filler-status').textContent = `请手动打开：${copyTargetUrl}`;
    }
  })();
});

byId('sync-now').addEventListener('click', () => {
  void (async () => {
    const status = byId('sync-status');
    status.textContent = '正在同步…';
    const result = (await chrome.runtime.sendMessage({ type: MSG.SYNC_NOW })) as {
      ok: boolean;
    } | null;
    status.textContent = result?.ok === true ? '同步完成' : '未解锁 Bitwarden，无法同步';
  })();
});

byId('default-manager-toggle').addEventListener('change', (event) => {
  const checked = (event.target as HTMLInputElement).checked;
  void setDefaultManager(checked);
});

byId('open-password-settings').addEventListener('click', () => {
  void (async () => {
    if (copyTargetUrl.length === 0) return;
    try {
      await chrome.tabs.create({ url: copyTargetUrl });
      byId('default-filler-status').textContent = '已打开浏览器密码设置，请关闭自带保存与自动填充';
    } catch {
      byId('default-filler-status').textContent = `无法直接打开，请手动访问：${copyTargetUrl}`;
    }
  })();
});

byId('reconnect-keepass').addEventListener('click', () => {
  void (async () => {
    byId('association-status').textContent = '正在重新连接…';
    await chrome.runtime.sendMessage({ type: MSG.RECONNECT_KEEPASS });
    await renderAssociationStatus();
  })();
});

byId('allow-all-sites').addEventListener('click', () => {
  void (async () => {
    // 必须在用户手势内直接申请；先 await 会让 Chrome 丢失手势
    const button = byId('allow-all-sites') as HTMLButtonElement;
    const allowed = button.getAttribute('aria-pressed') === 'true';
    const next = allowed
      ? await chrome.permissions.remove({ origins: [ALL_SITES_PATTERN] })
      : await chrome.permissions.request({ origins: [ALL_SITES_PATTERN] }).catch(() => false);
    byId('allow-all-status').textContent = next
      ? allowed
        ? '已撤销所有站点授权'
        : '已允许所有 https 站点'
      : '未获得授权，可重试';
    await refreshAllowAll();
    await renderSites();
  })();
});

byId('save').addEventListener('click', () => {
  void save();
});
byId('associate').addEventListener('click', () => {
  void associate();
});
byId('unlock-keepass').addEventListener('click', () => {
  void unlockKeepass();
});
byId('setup-pin').addEventListener('click', () => {
  void setupPin();
});
byId('clear-pin').addEventListener('click', () => {
  void clearPin();
});

chrome.permissions.onAdded.addListener(() => {
  void refreshAllowAll();
  void renderSites();
});
chrome.permissions.onRemoved.addListener(() => {
  void refreshAllowAll();
  void renderSites();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === MSG.STATUS_CHANGED) {
    void renderAssociationStatus();
    void renderPinStatus();
  }
});

void load();
