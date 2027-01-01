/** Popup UI：只依赖 core 契约，不 import 任何适配器（E-2）。 */
import type { FillField } from '../core/fill.js';
import type { SearchView, Suggestion } from '../core/suggest.js';
import type {
  BackendSource,
  CredentialPatch,
  CredentialUri,
  ItemDetail,
  SaveResult,
} from '../core/types.js';
import {
  MSG,
  type FillItemResponse,
  type PendingSaveResponse,
  type StatusResponse,
  type TwoFactorOption,
  type UnlockResponse,
} from '../shared/messages.js';
import { generatePassword } from '../core/generator.js';
import { STRINGS } from './strings.js';
import { initAppearance } from './theme.js';

function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element: ${id}`);
  return element;
}

async function request(message: Record<string, unknown>): Promise<unknown> {
  return chrome.runtime.sendMessage(message);
}

async function send(type: string, extra: Record<string, unknown> = {}): Promise<void> {
  await chrome.runtime.sendMessage({ type, ...extra });
}

const statusEl = byId('status');
const statusDotEl = byId('status-dot');
const unlockPanel = byId('unlock-panel');
const resultsEl = byId('results');
const contextRow = byId('context-row');
const siteHostEl = byId('site-host');
const siteOptInBtn = byId('site-optin') as HTMLButtonElement;
const pinRow = byId('pin-row');
const pinInput = byId('pin-input') as HTMLInputElement;
const masterPasswordRow = byId('master-password-row');
const unlockModeToggle = byId('unlock-mode-toggle') as HTMLButtonElement;
const securityNote = byId('security-note');
const masterInput = byId('master-password') as HTMLInputElement;
const otpInput = byId('two-factor') as HTMLInputElement;
const providerRow = byId('two-factor-provider-row');
const providerSelect = byId('two-factor-provider') as HTMLSelectElement;
const rememberRow = byId('two-factor-remember-row');
const rememberInput = byId('two-factor-remember') as HTMLInputElement;
const lockBtn = byId('lock') as HTMLButtonElement;
const sourceTabs: Record<BackendSource, HTMLButtonElement> = {
  keepassxc: byId('source-keepassxc') as HTMLButtonElement,
  bitwarden: byId('source-bitwarden') as HTMLButtonElement,
};
const viewTabs = {
  site: byId('tab-site') as HTMLButtonElement,
  vault: byId('tab-vault') as HTMLButtonElement,
  generator: byId('tab-generator') as HTMLButtonElement,
};
const vaultSearch = byId('vault-search') as HTMLInputElement;
const generatorPanel = byId('generator-panel');
const generatorOutput = byId('generator-output') as HTMLOutputElement;
const generatorLength = byId('generator-length') as HTMLInputElement;
const detailView = byId('detail-view');
const popupShell = document.querySelector<HTMLElement>('.popup-shell');

let baseStatus: string = STRINGS.locked;
let flashTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前标签页地址；填充与"本站启用"都针对它 */
let pageUrl = '';
let siteGranted = false;
let activeTab: keyof typeof viewTabs = 'site';
/** 支持查看 / 编辑的来源（来自 StatusResponse.manageSources） */
let manageSources: readonly BackendSource[] = [];
/** 非 null 时显示详情 / 编辑子页；明文仅存在于这个内存态（DEC-014） */
let detailState: { readonly item: ItemDetail; readonly edit: boolean } | null = null;
let detailNotice: { readonly text: string; readonly tone: 'ok' | 'error' } | null = null;

function sourceLabel(source: BackendSource): string {
  return source === 'bitwarden' ? 'Bitwarden' : 'KeePassXC';
}

/** 来源徽章图标：Bitwarden 盾牌 / KeePassXC 钥匙，不依赖文字缩写 */
function sourceBadgeIcon(source: BackendSource): string {
  return source === 'bitwarden' ? 'i-shield' : 'i-key';
}

function makeSourceBadge(source: BackendSource): HTMLSpanElement {
  const badge = document.createElement('span');
  badge.className = `source-badge ${source}`;
  badge.title = sourceLabel(source);
  badge.setAttribute('aria-label', sourceLabel(source));
  badge.append(svgIcon(sourceBadgeIcon(source)));
  return badge;
}

/** 本地生成的站点徽章：不请求远程图标服务，也不泄露条目内容 */
function siteMonogram(item: Suggestion): string {
  const text = item.name.length > 0 ? item.name : item.username;
  return text.trim().charAt(0).toUpperCase() || '?';
}

function badgeTone(text: string): string {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return String(hash % 5);
}

/** 短暂显示操作反馈，随后恢复真实状态文字。 */
function flashStatus(text: string): void {
  if (flashTimer !== null) clearTimeout(flashTimer);
  statusEl.textContent = text;
  flashTimer = setTimeout(() => {
    statusEl.textContent = baseStatus;
    flashTimer = null;
  }, 1800);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgIcon(id: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ic');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

function iconAct(
  icon: string,
  label: string,
  onClick: (button: HTMLButtonElement) => void | Promise<void>,
  extraClass?: string,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = extraClass === undefined ? 'icon-act' : `icon-act ${extraClass}`;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(svgIcon(icon));
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    void onClick(button);
  });
  return button;
}

function closeAllRowMenus(): void {
  document.querySelectorAll<HTMLElement>('.row-menu').forEach((menu) => {
    menu.hidden = true;
    // 菜单打开时会挂到 body 顶层，关闭后立刻移除，避免孤立的隐藏节点残留
    menu.remove();
  });
  document.querySelectorAll<HTMLElement>('.icon-act.more').forEach((button) => {
    button.setAttribute('aria-expanded', 'false');
  });
  document.querySelectorAll<HTMLElement>('.cred-card.menu-open').forEach((card) => {
    card.classList.remove('menu-open');
  });
}

/**
 * 把行尾「⋯」菜单挂到 body 顶层并固定在触发按钮附近：
 * 优先向下展开；下方空间不足时向上翻转，水平方向夹在视口内，避免被 footer / 滚动容器遮挡裁剪。
 */
function placeRowMenu(menu: HTMLElement, anchor: HTMLElement): void {
  document.body.append(menu);
  menu.hidden = false;
  menu.style.left = '0px';
  menu.style.top = '0px';
  const anchorRect = anchor.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const margin = 8;
  const viewportW = document.documentElement.clientWidth || window.innerWidth;
  const viewportH = document.documentElement.clientHeight || window.innerHeight;
  const left = Math.max(
    margin,
    Math.min(anchorRect.right - menuRect.width, viewportW - menuRect.width - margin),
  );
  let top = anchorRect.bottom + 6;
  if (
    top + menuRect.height > viewportH - margin &&
    anchorRect.top - 6 - menuRect.height >= margin
  ) {
    top = anchorRect.top - 6 - menuRect.height;
  } else if (top + menuRect.height > viewportH - margin) {
    top = Math.max(margin, viewportH - margin - menuRect.height);
  }
  menu.style.left = `${String(Math.round(left))}px`;
  menu.style.top = `${String(Math.round(top))}px`;
}

/** 状态文字反映两库可用性，而非单一全局锁；Bitwarden 会话锁只描述它自己。 */
function statusText(status: StatusResponse): string {
  const bw = status.bitwardenReady;
  const kp = status.keepassReady;
  if (bw && kp) return STRINGS.bothReady;
  if (bw) return STRINGS.bitwardenReady;
  if (kp) return STRINGS.keepassReady;
  return STRINGS.noneReady;
}

function setState(status: StatusResponse): void {
  baseStatus = statusText(status);
  statusEl.textContent = baseStatus;
  statusDotEl.className = `status-dot ${status.anyReady ? 'unlocked' : 'locked'}`;

  for (const source of ['bitwarden', 'keepassxc'] as const) {
    sourceTabs[source].classList.toggle('active', status.defaultFillSource === source);
    sourceTabs[source].setAttribute('aria-pressed', String(status.defaultFillSource === source));
  }

  // 只显示默认库时把切换器收起来，并说明当前口径；去重开启时也给出提示
  const sourceNote = byId('source-note');
  const label = status.defaultFillSource === 'keepassxc' ? 'KeePassXC' : 'Bitwarden';
  byId('source-switch').hidden = status.singleSourceOnly;
  if (status.singleSourceOnly) {
    sourceNote.textContent = `只显示 ${label}（可在设置页「填充来源」里改）`;
    sourceNote.hidden = false;
  } else if (status.dedupeDuplicates) {
    sourceNote.textContent = `同一站点同一账号只保留一条，冲突时保留 ${label}`;
    sourceNote.hidden = false;
  } else {
    sourceNote.hidden = true;
  }

  // 只有 Bitwarden 需要登录；已登录或首页选的是 KeePassXC 时都收起登录框
  unlockPanel.hidden = status.bitwardenReady || status.defaultFillSource !== 'bitwarden';
  lockBtn.hidden = !status.bitwardenReady;
  manageSources = status.manageSources;
}

function stateBox(message: string, spinner = false): HTMLElement {
  const box = document.createElement('div');
  box.className = 'state-box';
  if (spinner) {
    const dot = document.createElement('div');
    dot.className = 'spinner';
    box.append(dot);
  } else {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '1.7');
    icon.setAttribute('stroke-linecap', 'round');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M4 7h16M4 12h16M4 17h10');
    icon.append(path);
    box.append(icon);
  }
  const text = document.createElement('span');
  text.textContent = message;
  box.append(text);
  return box;
}

/** 带一个主操作按钮的提示盒，用于把"引导"变成"一步到位"。 */
function actionBox(message: string, label: string, onClick: () => Promise<void>): HTMLElement {
  const box = stateBox(message);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'act primary';
  button.textContent = label;
  button.addEventListener('click', () => {
    void onClick();
  });
  box.append(button);
  return box;
}

/**
 * 所有填充都走统一填充服务：这里只报「哪条凭证 + 哪些字段」，
 * 真实的用户名 / 密码 / 即时验证码由 background 取出后写进页面。
 */
async function fillItem(
  item: Suggestion,
  fields: readonly FillField[],
  copyTotp: boolean,
  vaultMode = false,
): Promise<FillItemResponse | null> {
  return (await request({
    type: MSG.FILL_ITEM,
    source: item.source,
    id: item.id,
    fields,
    url: pageUrl,
    copyTotp,
    ...(vaultMode ? { allowAnyUrl: true } : {}),
  })) as FillItemResponse | null;
}

function actionButton(
  label: string,
  onClick: () => Promise<void>,
  primary = false,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = primary ? 'act primary' : 'act';
  button.textContent = label;
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    void onClick();
  });
  return button;
}

/** 条目行：图标按钮 + 「⋯」更多菜单（DEC-014，对齐 Bitwarden 官方交互） */
function renderItem(item: Suggestion, vaultMode = false): HTMLElement {
  const row = document.createElement('article');
  row.className = 'cred-card';
  row.setAttribute('role', 'button');
  row.tabIndex = 0;

  const head = document.createElement('div');
  head.className = 'cred-head';

  const badge = makeSourceBadge(item.source);
  head.append(badge);

  const mark = document.createElement('span');
  mark.className = 'site-mark';
  mark.textContent = siteMonogram(item);
  mark.dataset.tone = badgeTone(item.name);
  mark.setAttribute('aria-hidden', 'true');
  head.append(mark);

  const meta = document.createElement('div');
  meta.className = 'cred-meta';
  const title = document.createElement('strong');
  title.textContent = item.name;
  const subtitle = document.createElement('span');
  subtitle.textContent = item.username;
  meta.append(title, subtitle);
  head.append(meta);

  const fillAll = async (): Promise<void> => {
    // 始终尝试带上验证码：KeePassXC 的 TOTP 只能按 uuid 单独取，不能靠候选元数据判断
    const result = await fillItem(item, ['username', 'password', 'totp'], true, vaultMode);
    if (result?.ok !== true) {
      flashStatus(result?.code === 'BACKEND_NOT_READY' ? STRINGS.fillNotReady : STRINGS.fillFailed);
      return;
    }
    // 填充成功后收起面板，让用户直接看到填好的页面（验证码已由后台复制）
    window.close();
  };

  const copy = async (kind: 'username' | 'password' | 'totp'): Promise<boolean> => {
    const result = (await request({
      type: MSG.COPY_ITEM,
      source: item.source,
      id: item.id,
      kind,
      url: pageUrl,
      ...(vaultMode ? { allowAnyUrl: true } : {}),
    })) as { ok: boolean } | null;
    return result?.ok === true;
  };

  const rowActions = document.createElement('div');
  rowActions.className = 'row-actions';
  const canEdit = manageSources.includes(item.source);

  const quick = document.createElement('div');
  quick.className = 'quick-actions';
  const fillButton = iconAct('i-fill', STRINGS.fill, fillAll, 'fill');
  const fillLabel = document.createElement('span');
  fillLabel.className = 'act-label';
  fillLabel.textContent = STRINGS.fill;
  fillButton.append(fillLabel);
  quick.append(fillButton);
  if (item.username.length > 0) {
    quick.append(
      iconAct(
        'i-user',
        STRINGS.copyUsername,
        async () => {
          flashStatus((await copy('username')) ? STRINGS.usernameCopied : STRINGS.copyFailed);
        },
        'copy-user',
      ),
    );
  }
  quick.append(
    iconAct(
      'i-key',
      STRINGS.copyPassword,
      async () => {
        flashStatus((await copy('password')) ? STRINGS.copied : STRINGS.copyFailed);
      },
      'copy-pass',
    ),
  );
  if (item.hasTotp) {
    quick.append(
      iconAct(
        'i-clock',
        STRINGS.copyTotp,
        async () => {
          flashStatus((await copy('totp')) ? STRINGS.totpCopied : STRINGS.copyFailed);
        },
        'copy-totp',
      ),
    );
  }
  rowActions.append(quick);

  const menuEntries: { readonly label: string; readonly run: () => void | Promise<void> }[] = [];
  if (manageSources.includes(item.source)) {
    menuEntries.push({ label: STRINGS.viewItem, run: () => openDetail(item.source, item.id) });
    menuEntries.push({
      label: STRINGS.editItem,
      run: () => openDetail(item.source, item.id, true),
    });
  }
  if (item.hasTotp) {
    menuEntries.push({
      label: STRINGS.fillTotpAction,
      run: async () => {
        const result = await fillItem(item, ['totp'], true, vaultMode);
        flashStatus(
          result?.ok === true
            ? STRINGS.totpFilled
            : result?.code === 'BACKEND_NOT_READY'
              ? STRINGS.fillNotReady
              : STRINGS.fillFailed,
        );
      },
    });
  }
  if (item.url !== undefined && /^https:\/\//i.test(item.url)) {
    const openUrl = item.url;
    menuEntries.push({
      label: STRINGS.openSite,
      run: async () => {
        try {
          await chrome.tabs.create({ url: openUrl });
          flashStatus(STRINGS.openSiteDone);
        } catch {
          flashStatus(STRINGS.openSiteFailed);
        }
      },
    });
  }

  if (menuEntries.length > 0) {
    const menu = document.createElement('div');
    menu.className = 'row-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    for (const entry of menuEntries) {
      const menuItem = document.createElement('button');
      menuItem.type = 'button';
      menuItem.className = 'row-menu-item';
      menuItem.setAttribute('role', 'menuitem');
      menuItem.textContent = entry.label;
      menuItem.addEventListener('click', (event) => {
        event.stopPropagation();
        menu.hidden = true;
        menu.remove();
        row.classList.remove('menu-open');
        more.setAttribute('aria-expanded', 'false');
        void entry.run();
      });
      menu.append(menuItem);
    }
    const more = iconAct('i-dots', STRINGS.moreOptions, () => undefined, 'more');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      const willOpen = menu.hidden || !menu.isConnected;
      closeAllRowMenus();
      if (willOpen) {
        more.setAttribute('aria-expanded', 'true');
        row.classList.add('menu-open');
        placeRowMenu(menu, more);
      }
    });
    rowActions.append(more);
  }
  row.append(head, rowActions);

  // 点整行：Bitwarden 沿用填充；KeePassXC 直接进入编辑（写回桌面库，DEC-016）
  if (item.source === 'keepassxc' && canEdit) row.title = STRINGS.editHint;
  const activateRow = (): void => {
    if (item.source === 'keepassxc' && canEdit) {
      void openDetail(item.source, item.id, true);
      return;
    }
    void fillAll();
  };
  row.addEventListener('click', () => {
    closeAllRowMenus();
    activateRow();
  });
  row.addEventListener('keydown', (event) => {
    if (event.target !== row) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    activateRow();
  });
  return row;
}

// ---------- 条目详情 / 编辑（DEC-014，方案 A · Popup 内下钻） ----------

interface EditUriEntry {
  readonly row: HTMLElement;
  readonly input: HTMLInputElement;
  readonly match: CredentialUri['match'];
}

function enterDetailMode(): void {
  popupShell?.classList.add('detail-mode');
  detailView.hidden = false;
}

function exitDetailMode(): void {
  detailState = null;
  detailNotice = null;
  popupShell?.classList.remove('detail-mode');
  detailView.hidden = true;
  detailView.replaceChildren();
}

function closeDetail(): void {
  exitDetailMode();
  void refresh();
}

async function openDetail(source: BackendSource, id: string, edit = false): Promise<void> {
  flashStatus(STRINGS.detailLoading);
  const detail = (await request({
    type: MSG.GET_ITEM,
    source,
    id,
    ...(pageUrl.length > 0 ? { url: pageUrl } : {}),
  })) as ItemDetail | null;
  if (detail === null) {
    flashStatus(STRINGS.detailFailed);
    return;
  }
  detailState = { item: detail, edit };
  detailNotice = null;
  enterDetailMode();
  renderDetail();
}

async function openStandalone(source: BackendSource, id: string, edit: boolean): Promise<void> {
  const query = new URLSearchParams({
    source,
    id,
    ...(edit ? { edit: '1' } : {}),
    ...(pageUrl.length > 0 ? { url: pageUrl } : {}),
  });
  const url = chrome.runtime.getURL(`ui/popup.html?${query.toString()}`);
  try {
    await chrome.windows.create({ url, type: 'popup', width: 420, height: 680 });
  } catch {
    try {
      await chrome.tabs.create({ url });
    } catch {
      flashStatus(STRINGS.openSiteFailed);
    }
  }
}

async function copyItemField(
  item: ItemDetail,
  kind: 'username' | 'password' | 'totp',
): Promise<boolean> {
  const url = pageUrl.length > 0 ? pageUrl : (item.uris[0]?.uri ?? '');
  const result = (await request({
    type: MSG.COPY_ITEM,
    source: item.source,
    id: item.id,
    kind,
    url,
    // Bitwarden 支持按 id 任意取条目；KeePassXC 需要当前站点 URL 重新匹配
    ...(item.source === 'bitwarden' ? { allowAnyUrl: true } : {}),
  })) as { ok: boolean } | null;
  return result?.ok === true;
}

async function copyPlain(text: string): Promise<boolean> {
  if (text.length === 0) return false;
  const result = (await request({
    type: MSG.COPY,
    text,
    ttlMs: 30_000,
  })) as { ok?: boolean } | null;
  return result?.ok === true;
}

function setDetailNotice(text: string, ok: boolean): void {
  detailNotice = { text, tone: ok ? 'ok' : 'error' };
  renderDetail();
}

function detailField(
  labelText: string,
  build: (box: HTMLElement) => void,
  multiline = false,
): HTMLElement {
  const field = document.createElement('div');
  field.className = 'detail-field';
  const label = document.createElement('div');
  label.className = 'detail-label';
  label.textContent = labelText;
  const box = document.createElement('div');
  box.className = multiline ? 'detail-box multiline' : 'detail-box';
  build(box);
  field.append(label, box);
  return field;
}

function appendCopyAction(
  box: HTMLElement,
  label: string,
  run: () => Promise<boolean>,
  okText: string,
): void {
  box.append(
    iconAct('i-copy', label, async () => {
      const ok = await run();
      setDetailNotice(ok ? okText : STRINGS.copyFailed, ok);
    }),
  );
}

function renderDetail(): void {
  const state = detailState;
  if (state === null) return;
  const item = state.item;
  detailView.replaceChildren();

  const bar = document.createElement('div');
  bar.className = 'detail-bar';

  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'detail-back';
  back.title = STRINGS.detailBack;
  back.setAttribute('aria-label', STRINGS.detailBack);
  back.append(svgIcon('i-back'));
  back.addEventListener('click', () => {
    if (detailState === null) return;
    if (detailState.edit) {
      detailState = { item: detailState.item, edit: false };
      detailNotice = null;
      renderDetail();
    } else {
      closeDetail();
    }
  });
  bar.append(back);

  const titleWrap = document.createElement('div');
  titleWrap.className = 'detail-title';
  const title = document.createElement('strong');
  title.textContent = state.edit ? STRINGS.editItem : item.name;
  const sub = document.createElement('span');
  sub.textContent = `${sourceLabel(item.source)} · ${state.edit ? item.name : '登录条目'}`;
  titleWrap.append(title, sub);
  bar.append(titleWrap);

  const badge = makeSourceBadge(item.source);
  bar.append(badge);

  const popout = document.createElement('button');
  popout.type = 'button';
  popout.className = 'detail-popout';
  popout.title = STRINGS.popout;
  popout.setAttribute('aria-label', STRINGS.popout);
  popout.append(svgIcon('i-popout'));
  popout.addEventListener('click', () => {
    void openStandalone(item.source, item.id, state.edit);
  });
  bar.append(popout);
  detailView.append(bar);

  if (detailNotice !== null) {
    const notice = document.createElement('p');
    notice.className = `detail-notice ${detailNotice.tone}`;
    notice.textContent = detailNotice.text;
    detailView.append(notice);
  }

  if (state.edit) {
    renderEditForm(item);
  } else {
    renderDetailBody(item);
  }
}

function renderDetailBody(item: ItemDetail): void {
  const body = document.createElement('div');
  body.className = 'detail-body';

  body.append(
    detailField(STRINGS.username, (box) => {
      const value = document.createElement('span');
      value.className = 'detail-value';
      if (item.username.length > 0) {
        value.textContent = item.username;
        box.append(value);
        appendCopyAction(
          box,
          `${STRINGS.copyField}${STRINGS.username}`,
          () => copyItemField(item, 'username'),
          STRINGS.usernameCopied,
        );
      } else {
        value.classList.add('muted');
        value.textContent = STRINGS.noValue;
        box.append(value);
      }
    }),
  );

  body.append(
    detailField(STRINGS.password, (box) => {
      const hasPassword = item.password.length > 0;
      const masked = hasPassword ? '••••••••••••' : STRINGS.noValue;
      const value = document.createElement('span');
      value.className = 'detail-value mono';
      value.textContent = masked;
      if (!hasPassword) value.classList.add('muted');
      box.append(value);
      if (!hasPassword) return;
      let visible = false;
      const toggle = iconAct('i-eye', STRINGS.showPassword, (button) => {
        visible = !visible;
        value.textContent = visible ? item.password : masked;
        button.title = visible ? STRINGS.hidePassword : STRINGS.showPassword;
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-pressed', String(visible));
        button.replaceChildren(svgIcon(visible ? 'i-eye-off' : 'i-eye'));
      });
      toggle.setAttribute('aria-pressed', 'false');
      box.append(toggle);
      appendCopyAction(
        box,
        `${STRINGS.copyField}${STRINGS.password}`,
        () => copyItemField(item, 'password'),
        STRINGS.copied,
      );
    }),
  );

  if (item.uris.length === 0) {
    body.append(
      detailField(STRINGS.uris, (box) => {
        const value = document.createElement('span');
        value.className = 'detail-value muted';
        value.textContent = STRINGS.noValue;
        box.append(value);
      }),
    );
  } else {
    for (const uri of item.uris) {
      body.append(
        detailField(STRINGS.uris, (box) => {
          const value = document.createElement('span');
          value.className = 'detail-value';
          value.textContent = uri.uri;
          box.append(value);
          appendCopyAction(
            box,
            `${STRINGS.copyField}${STRINGS.uris}`,
            () => copyPlain(uri.uri),
            STRINGS.copied,
          );
        }),
      );
    }
  }

  if (item.totp !== undefined) {
    body.append(
      detailField(STRINGS.totp, (box) => {
        const value = document.createElement('span');
        value.className = 'detail-value';
        value.textContent = STRINGS.totpBound;
        box.append(value);
        const copyButton = document.createElement('button');
        copyButton.type = 'button';
        copyButton.className = 'mini-btn';
        copyButton.textContent = STRINGS.copyTotp;
        copyButton.addEventListener('click', () => {
          void (async () => {
            const ok = await copyItemField(item, 'totp');
            setDetailNotice(ok ? STRINGS.totpCopied : STRINGS.copyFailed, ok);
          })();
        });
        box.append(copyButton);
      }),
    );
  }

  if (item.notes.length > 0) {
    body.append(
      detailField(
        STRINGS.notes,
        (box) => {
          const value = document.createElement('span');
          value.className = 'detail-value';
          value.textContent = item.notes;
          box.append(value);
        },
        true,
      ),
    );
  }

  for (const field of item.customFields) {
    body.append(
      detailField(`${STRINGS.customFields} · ${field.name}`, (box) => {
        const hidden = field.type === 'hidden';
        const mask = '••••••••';
        let visible = !hidden;
        const value = document.createElement('span');
        value.className = 'detail-value';
        value.textContent = hidden ? mask : field.value;
        box.append(value);
        if (hidden) {
          const toggle = iconAct('i-eye', STRINGS.showPassword, (button) => {
            visible = !visible;
            value.textContent = visible ? field.value : mask;
            button.title = visible ? STRINGS.hidePassword : STRINGS.showPassword;
            button.setAttribute('aria-label', button.title);
            button.setAttribute('aria-pressed', String(visible));
            button.replaceChildren(svgIcon(visible ? 'i-eye-off' : 'i-eye'));
          });
          toggle.setAttribute('aria-pressed', 'false');
          box.append(toggle);
        }
        appendCopyAction(
          box,
          `${STRINGS.copyField}${field.name}`,
          () => copyPlain(field.value),
          STRINGS.copied,
        );
      }),
    );
  }

  const actions = document.createElement('div');
  actions.className = 'detail-actions';
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'detail-btn primary';
  edit.append(svgIcon('i-edit'));
  const editLabel = document.createElement('span');
  editLabel.textContent = STRINGS.editItem;
  edit.append(editLabel);
  edit.addEventListener('click', () => {
    if (detailState === null) return;
    detailState = { item: detailState.item, edit: true };
    detailNotice = null;
    renderDetail();
  });
  actions.append(edit);
  detailView.append(body, actions);
}

function makeFormField(labelText: string, control: HTMLElement): HTMLElement {
  const field = document.createElement('div');
  field.className = 'form-field';
  const label = document.createElement('label');
  label.textContent = labelText;
  field.append(label, control);
  return field;
}

function makeTextInput(
  value: string,
  type: 'text' | 'password' = 'text',
  placeholder = '',
): HTMLInputElement {
  const input = document.createElement('input');
  input.type = type;
  input.value = value;
  if (placeholder.length > 0) input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.spellcheck = false;
  return input;
}

function sameUris(a: readonly CredentialUri[], b: readonly CredentialUri[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, index) => {
    const other = b[index];
    return other !== undefined && entry.uri === other.uri && entry.match === other.match;
  });
}

function renderEditForm(item: ItemDetail): void {
  const notice = document.createElement('p');
  notice.className = 'detail-notice';
  notice.hidden = true;

  const showEditNotice = (text: string, tone: 'ok' | 'error'): void => {
    notice.className = `detail-notice ${tone}`;
    notice.textContent = text;
    notice.hidden = false;
  };

  const form = document.createElement('div');
  form.className = 'detail-form';

  if (item.source === 'keepassxc') {
    renderKeepassEditForm(item, form, notice, showEditNotice);
    return;
  }

  const nameInput = makeTextInput(item.name);
  const nameWrap = document.createElement('div');
  nameWrap.className = 'detail-input';
  nameWrap.append(nameInput);
  form.append(makeFormField(STRINGS.name, nameWrap));

  const usernameInput = makeTextInput(item.username);
  const usernameWrap = document.createElement('div');
  usernameWrap.className = 'detail-input';
  usernameWrap.append(usernameInput);
  form.append(makeFormField(STRINGS.username, usernameWrap));

  const passwordInput = makeTextInput(item.password, 'password');
  const passwordWrap = document.createElement('div');
  passwordWrap.className = 'detail-input';
  const passwordToggle = iconAct('i-eye', STRINGS.showPassword, (button) => {
    const show = passwordInput.type === 'password';
    passwordInput.type = show ? 'text' : 'password';
    button.title = show ? STRINGS.hidePassword : STRINGS.showPassword;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(show));
    button.replaceChildren(svgIcon(show ? 'i-eye-off' : 'i-eye'));
  });
  passwordToggle.setAttribute('aria-pressed', 'false');
  passwordWrap.append(passwordInput, passwordToggle);
  form.append(makeFormField(STRINGS.password, passwordWrap));

  // 网址：可增删多行；已有 URI 的 match 策略原样保留
  const uriField = document.createElement('div');
  uriField.className = 'form-field';
  const uriLabel = document.createElement('label');
  uriLabel.textContent = STRINGS.uris;
  const uriList = document.createElement('div');
  uriList.className = 'uri-list';
  const uriEntries: EditUriEntry[] = [];
  const addUriRow = (value: string, match: CredentialUri['match']): void => {
    const uriRow = document.createElement('div');
    uriRow.className = 'uri-row';
    const inputWrap = document.createElement('div');
    inputWrap.className = 'detail-input';
    const input = makeTextInput(value, 'text', 'https://example.com');
    inputWrap.append(input);
    const entry: EditUriEntry = { row: uriRow, input, match };
    const remove = iconAct('i-x', STRINGS.removeUri, () => {
      uriRow.remove();
      const index = uriEntries.indexOf(entry);
      if (index >= 0) uriEntries.splice(index, 1);
    });
    uriRow.append(inputWrap, remove);
    uriList.append(uriRow);
    uriEntries.push(entry);
  };
  for (const uri of item.uris) addUriRow(uri.uri, uri.match);
  if (item.uris.length === 0) addUriRow('', undefined);
  const addUriButton = document.createElement('button');
  addUriButton.type = 'button';
  addUriButton.className = 'add-link-btn';
  addUriButton.textContent = `＋ ${STRINGS.addUri}`;
  addUriButton.addEventListener('click', () => {
    addUriRow('', undefined);
  });
  uriField.append(uriLabel, uriList, addUriButton);
  form.append(uriField);

  const notesInput = document.createElement('textarea');
  notesInput.rows = 3;
  notesInput.value = item.notes;
  const notesWrap = document.createElement('div');
  notesWrap.className = 'detail-input multiline';
  notesWrap.append(notesInput);
  form.append(makeFormField(STRINGS.notes, notesWrap));

  const note = document.createElement('p');
  note.className = 'detail-note';
  note.textContent = '只提交改动字段；TOTP 与自定义字段由后台原样保留。';

  const actions = document.createElement('div');
  actions.className = 'detail-actions';
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'detail-btn';
  cancelButton.textContent = STRINGS.cancel;
  cancelButton.addEventListener('click', () => {
    if (detailState === null) return;
    detailState = { item: detailState.item, edit: false };
    detailNotice = null;
    renderDetail();
  });
  const saveButton = document.createElement('button');
  saveButton.type = 'button';
  saveButton.className = 'detail-btn primary';
  saveButton.textContent = STRINGS.saveItem;
  actions.append(cancelButton, saveButton);

  let saving = false;
  saveButton.addEventListener('click', () => {
    void (async () => {
      if (saving) return;
      if (nameInput.value.trim().length === 0) {
        showEditNotice(STRINGS.nameRequired, 'error');
        nameInput.focus();
        return;
      }
      const patch: { -readonly [K in keyof CredentialPatch]: CredentialPatch[K] } = {};
      if (nameInput.value !== item.name) patch.name = nameInput.value;
      if (usernameInput.value !== item.username) patch.username = usernameInput.value;
      if (passwordInput.value !== item.password) patch.password = passwordInput.value;
      if (notesInput.value !== item.notes) patch.notes = notesInput.value;
      const nextUris: CredentialUri[] = [];
      for (const entry of uriEntries) {
        const value = entry.input.value.trim();
        if (value.length === 0) continue;
        nextUris.push(
          entry.match === undefined ? { uri: value } : { uri: value, match: entry.match },
        );
      }
      if (!sameUris(nextUris, item.uris)) patch.uris = nextUris;
      if (Object.keys(patch).length === 0) {
        showEditNotice(STRINGS.noChanges, 'error');
        return;
      }
      saving = true;
      saveButton.disabled = true;
      cancelButton.disabled = true;
      saveButton.textContent = STRINGS.saving;
      const result = (await request({
        type: MSG.UPDATE_ITEM,
        source: item.source,
        id: item.id,
        patch,
      })) as SaveResult | null;
      if (result?.ok !== true) {
        saving = false;
        saveButton.disabled = false;
        cancelButton.disabled = false;
        saveButton.textContent = STRINGS.saveItem;
        showEditNotice(STRINGS.saveFailed, 'error');
        return;
      }
      const fresh = (await request({
        type: MSG.GET_ITEM,
        source: item.source,
        id: item.id,
      })) as ItemDetail | null;
      if (fresh !== null) {
        detailState = { item: fresh, edit: false };
        detailNotice = { text: STRINGS.savedDetail, tone: 'ok' };
        renderDetail();
      } else {
        exitDetailMode();
        await refresh();
        flashStatus(STRINGS.savedDetail);
      }
    })();
  });

  detailView.append(notice, form, note, actions);
}

/**
 * KeePassXC 编辑表单（DEC-016）：协议 set-login 对已有条目只支持用户名 / 密码，
 * 标题与 URL 只读展示；保存后需在 KeePassXC 桌面端确认才会写入数据库。
 */
function renderKeepassEditForm(
  item: ItemDetail,
  form: HTMLElement,
  notice: HTMLElement,
  showEditNotice: (text: string, tone: 'ok' | 'error') => void,
): void {
  const readOnlyBox = (value: string): HTMLElement => {
    const box = document.createElement('div');
    box.className = 'detail-box';
    const span = document.createElement('span');
    span.className = value.length > 0 ? 'detail-value' : 'detail-value muted';
    span.textContent = value.length > 0 ? value : STRINGS.noValue;
    box.append(span);
    return box;
  };

  form.append(makeFormField(STRINGS.name, readOnlyBox(item.name)));

  const usernameInput = makeTextInput(item.username);
  const usernameWrap = document.createElement('div');
  usernameWrap.className = 'detail-input';
  usernameWrap.append(usernameInput);
  form.append(makeFormField(STRINGS.username, usernameWrap));

  const passwordInput = makeTextInput(item.password, 'password');
  const passwordWrap = document.createElement('div');
  passwordWrap.className = 'detail-input';
  const passwordToggle = iconAct('i-eye', STRINGS.showPassword, (button) => {
    const show = passwordInput.type === 'password';
    passwordInput.type = show ? 'text' : 'password';
    button.title = show ? STRINGS.hidePassword : STRINGS.showPassword;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(show));
    button.replaceChildren(svgIcon(show ? 'i-eye-off' : 'i-eye'));
  });
  passwordToggle.setAttribute('aria-pressed', 'false');
  passwordWrap.append(passwordInput, passwordToggle);
  form.append(makeFormField(STRINGS.password, passwordWrap));

  const matchedUrl = pageUrl.length > 0 ? pageUrl : (item.uris[0]?.uri ?? '');
  form.append(makeFormField(STRINGS.uris, readOnlyBox(matchedUrl)));

  const note = document.createElement('p');
  note.className = 'detail-note';
  note.textContent = STRINGS.keepassEditNote;

  const actions = document.createElement('div');
  actions.className = 'detail-actions';
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'detail-btn';
  cancelButton.textContent = STRINGS.cancel;
  cancelButton.addEventListener('click', () => {
    if (detailState === null) return;
    detailState = { item: detailState.item, edit: false };
    detailNotice = null;
    renderDetail();
  });
  const saveButton = document.createElement('button');
  saveButton.type = 'button';
  saveButton.className = 'detail-btn primary';
  saveButton.textContent = STRINGS.saveItem;
  actions.append(cancelButton, saveButton);

  let saving = false;
  saveButton.addEventListener('click', () => {
    void (async () => {
      if (saving) return;
      const patch: { -readonly [K in keyof CredentialPatch]: CredentialPatch[K] } = {};
      if (usernameInput.value !== item.username) patch.username = usernameInput.value;
      if (passwordInput.value !== item.password) patch.password = passwordInput.value;
      if (Object.keys(patch).length === 0) {
        showEditNotice(STRINGS.noChanges, 'error');
        return;
      }
      saving = true;
      saveButton.disabled = true;
      cancelButton.disabled = true;
      saveButton.textContent = STRINGS.saving;
      const result = (await request({
        type: MSG.UPDATE_ITEM,
        source: item.source,
        id: item.id,
        patch,
        ...(matchedUrl.length > 0 ? { url: matchedUrl } : {}),
      })) as SaveResult | null;
      if (result?.ok !== true) {
        saving = false;
        saveButton.disabled = false;
        cancelButton.disabled = false;
        saveButton.textContent = STRINGS.saveItem;
        showEditNotice(STRINGS.keepassSaveFailed, 'error');
        return;
      }
      const fresh = (await request({
        type: MSG.GET_ITEM,
        source: item.source,
        id: item.id,
        ...(matchedUrl.length > 0 ? { url: matchedUrl } : {}),
      })) as ItemDetail | null;
      if (fresh !== null) {
        detailState = { item: fresh, edit: false };
        detailNotice = { text: STRINGS.savedDetail, tone: 'ok' };
        renderDetail();
      } else {
        exitDetailMode();
        await refresh();
        flashStatus(STRINGS.savedDetail);
      }
    })();
  });

  detailView.append(notice, form, note, actions);
}

async function renderSavePrompt(): Promise<void> {
  const pending = (await request({ type: MSG.PENDING_SAVE })) as PendingSaveResponse | null;
  if (pending === null || pending.decision.sources.length === 0) return;

  const container = document.createElement('section');
  container.className = 'save-prompt';

  const target = pending.decision.target;
  const update = pending.decision.action === 'update' && target !== undefined;
  const title = document.createElement('div');
  title.className = 'prompt-title';
  title.textContent = update ? `密码已更改，更新「${target.name}」？` : STRINGS.savePrompt;
  container.append(title);

  const detail = document.createElement('div');
  detail.className = 'prompt-detail';
  detail.textContent = `${pending.host} · ${pending.username}`;
  container.append(detail);

  const actions = document.createElement('div');
  actions.className = 'cred-actions';
  const updatedText = target !== undefined ? `已更新「${target.name}」` : '';
  const decide = async (source: BackendSource | null): Promise<void> => {
    const result = (await request({ type: MSG.SAVE_DECISION, source })) as { ok: boolean };
    if (source !== null) {
      flashStatus(
        result.ok ? (update ? updatedText : `已保存到 ${sourceLabel(source)}`) : '保存失败',
      );
    }
    container.remove();
  };

  for (const source of pending.decision.sources) {
    const label = `${update ? STRINGS.updateIn : STRINGS.saveTo} ${sourceLabel(source)}`;
    actions.append(actionButton(label, () => decide(source), true));
  }
  actions.append(actionButton(STRINGS.cancel, () => decide(null)));
  container.append(actions);
  resultsEl.prepend(container);
}

/** 仅 https 站点可申请授权（清单里的可选权限只覆盖 https）。 */
function originPattern(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;
    return `${parsed.protocol}//${parsed.host}/*`;
  } catch {
    return null;
  }
}

async function refreshSiteOptIn(): Promise<void> {
  const pattern = originPattern(pageUrl);
  if (pattern === null) {
    siteOptInBtn.hidden = true;
    return;
  }
  siteOptInBtn.hidden = false;
  siteGranted = await chrome.permissions.contains({ origins: [pattern] });
  siteOptInBtn.textContent = siteGranted ? STRINGS.siteOptInOn : STRINGS.siteOptInOff;
  siteOptInBtn.setAttribute('aria-pressed', String(siteGranted));
  siteOptInBtn.classList.toggle('active', siteGranted);
}

/** 对当前站点开启 / 关闭页面内填充：只申请这一个域名的访问权限（M-3）。 */
async function toggleSiteOptIn(): Promise<void> {
  const pattern = originPattern(pageUrl);
  if (pattern === null) return;
  if (siteGranted) {
    await chrome.permissions.remove({ origins: [pattern] });
    flashStatus(STRINGS.siteOptInOffDone);
  } else {
    // 必须在用户手势内调用，所以这里不做任何等待，直接申请
    const granted = await chrome.permissions.request({ origins: [pattern] }).catch(() => false);
    flashStatus(granted ? STRINGS.siteOptInOnDone : STRINGS.siteOptInDenied);
  }
  await refreshSiteOptIn();
}

function refreshGenerator(): void {
  byId('generator-length-value').textContent = generatorLength.value;
  generatorOutput.textContent = generatePassword({
    length: Number(generatorLength.value),
    upper: (byId('gen-upper') as HTMLInputElement).checked,
    lower: (byId('gen-lower') as HTMLInputElement).checked,
    digits: (byId('gen-digits') as HTMLInputElement).checked,
    symbols: (byId('gen-symbols') as HTMLInputElement).checked,
  });
}

async function renderVault(): Promise<void> {
  const result = (await request({ type: MSG.LIST_ALL })) as SearchView | null;
  const query = vaultSearch.value.trim().toLowerCase();
  const items = (result?.items ?? []).filter(
    (item) =>
      item.name.toLowerCase().includes(query) || item.username.toLowerCase().includes(query),
  );
  resultsEl.replaceChildren();
  if (items.length === 0) {
    resultsEl.append(stateBox(STRINGS.noItems));
    return;
  }
  for (const item of items) resultsEl.append(renderItem(item, true));
}

async function refresh(): Promise<void> {
  const status = (await request({ type: MSG.STATUS })) as StatusResponse;
  setState(status);
  pinConfigured = status.pinEnabled;
  if (!unlockModeInitialized) {
    unlockMode = status.pinEnabled ? 'pin' : 'password';
    unlockModeInitialized = true;
  } else if (!status.pinEnabled) {
    unlockMode = 'password';
  }
  renderUnlockMode();

  // 锁定 / 来源不再支持查看编辑：退出详情并释放内存中的明文（DEC-014）
  if (detailState !== null && !manageSources.includes(detailState.item.source)) {
    exitDetailMode();
  }

  generatorPanel.hidden = activeTab !== 'generator';
  vaultSearch.hidden = activeTab !== 'vault';
  resultsEl.hidden = activeTab === 'generator';
  for (const [name, button] of Object.entries(viewTabs)) {
    button.classList.toggle('active', name === activeTab);
    button.setAttribute('aria-selected', String(name === activeTab));
  }
  if (activeTab === 'generator') {
    refreshGenerator();
    return;
  }

  if (!status.anyReady) {
    // 两库都不可用：先分辨 KeePassXC 是「已配对但锁定」「已配对但掉线」还是「未配对」，
    // 不能一律弹「配对 KeePassXC」——锁定时重新配对不会唤起桌面端解锁窗口。
    contextRow.hidden = true;
    if (status.keepassDatabaseLocked) {
      resultsEl.replaceChildren(
        actionBox(STRINGS.keepassLockedHint, STRINGS.unlockKeepass, () => unlockKeepass()),
      );
    } else if (status.keepassConfigured) {
      resultsEl.replaceChildren(
        actionBox(STRINGS.keepassOfflineHint, STRINGS.reconnectKeepass, () => reconnectKeepass()),
      );
    } else {
      resultsEl.replaceChildren(
        actionBox(
          status.defaultFillSource === 'bitwarden' ? STRINGS.loginHint : STRINGS.pairHint,
          STRINGS.associate,
          () => associate(),
        ),
      );
    }
    return;
  }

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.url) {
    contextRow.hidden = true;
    resultsEl.replaceChildren(stateBox(STRINGS.noTab));
    return;
  }
  pageUrl = tab.url;
  contextRow.hidden = false;
  try {
    siteHostEl.textContent = new URL(tab.url).hostname;
  } catch {
    siteHostEl.textContent = tab.url;
  }
  void refreshSiteOptIn();

  if (activeTab === 'vault') {
    await renderVault();
    return;
  }

  resultsEl.replaceChildren(stateBox(STRINGS.searching, true));
  const result = (await request({
    type: MSG.SEARCH,
    url: tab.url,
  })) as SearchView | null;

  resultsEl.replaceChildren();
  if (result === null) return;
  if (result.blocked === true) {
    resultsEl.append(stateBox(STRINGS.blockedSite));
    return;
  }
  if (result.ambiguous) {
    const note = document.createElement('div');
    note.className = 'notice';
    note.textContent = STRINGS.ambiguous;
    resultsEl.append(note);
  }
  if (result.deduped !== undefined && result.deduped > 0) {
    const note = document.createElement('div');
    note.className = 'notice';
    note.textContent = `已按设置收起 ${String(result.deduped)} 条重复条目`;
    resultsEl.append(note);
  }
  if (result.items.length === 0) {
    resultsEl.append(stateBox(STRINGS.noItems));
    return;
  }
  for (const item of result.items) resultsEl.append(renderItem(item));
  if (status.canWrite) await renderSavePrompt();
}

/** 根据后台返回的可用方式填充下拉框；空数组时保持隐藏，用户仍可手动填验证码 */
function renderTwoFactorOptions(options: readonly TwoFactorOption[]): void {
  providerSelect.replaceChildren();
  for (const option of options) {
    const item = document.createElement('option');
    item.value = String(option.provider);
    item.textContent =
      option.hint === undefined ? option.label : `${option.label} · ${option.hint}`;
    providerSelect.append(item);
  }
  const visible = options.length > 0;
  providerRow.hidden = !visible;
  rememberRow.hidden = !visible;
  if (visible) otpInput.placeholder = '输入验证码';
}

/**
 * 两步登录的第二步标记：主密码已在后台挂起（5 分钟有效），
 * 这一步只需要验证码——不再要求用户重输主密码。
 */
let twoFactorStep = false;
let unlockMode: 'pin' | 'password' = 'password';
let pinConfigured = false;
let unlockModeInitialized = false;

function renderUnlockMode(): void {
  const usingPin = unlockMode === 'pin' && pinConfigured && !twoFactorStep;
  pinRow.hidden = !usingPin;
  masterPasswordRow.hidden = usingPin || twoFactorStep;
  unlockModeToggle.hidden = !pinConfigured || twoFactorStep;
  unlockModeToggle.textContent = usingPin ? '改用主密码解锁' : '改用 PIN 解锁';
  byId('unlock').textContent = twoFactorStep
    ? '验证并登录'
    : usingPin
      ? 'PIN 解锁凭证库'
      : '登录并解锁凭证库';
  securityNote.textContent = usingPin
    ? 'PIN 加密的会话材料仅存于本机；主密码、派生密钥与明文凭证永不落盘。'
    : '主密码与派生密钥只存在于内存，不写入磁盘；浏览器重启后需重新解锁（可设置 PIN 快速解锁）。';
}

function setUnlockStep(step: 'password' | 'totp'): void {
  twoFactorStep = step === 'totp';
  byId('two-factor-row').hidden = !twoFactorStep;
  if (!twoFactorStep) {
    providerRow.hidden = true;
    rememberRow.hidden = true;
  }
  renderUnlockMode();
}

async function unlock(): Promise<void> {
  const usingPin = unlockMode === 'pin' && pinConfigured && !twoFactorStep;
  const pin = pinInput.value;
  const password = masterInput.value;
  const otp = otpInput.value;
  if (twoFactorStep) {
    if (otp.length === 0) {
      flashStatus('请输入验证码');
      otpInput.focus();
      return;
    }
  } else if (usingPin) {
    if (pin.length === 0) {
      flashStatus('请输入 PIN');
      pinInput.focus();
      return;
    }
  } else if (password.length === 0) {
    flashStatus('请输入主密码');
    masterInput.focus();
    return;
  }
  const provider = providerRow.hidden ? undefined : Number(providerSelect.value);
  const result = (await request({
    type: MSG.UNLOCK,
    // 第二步不重传主密码：后台在第一步已挂起；PIN 模式无需主密码
    ...(usingPin ? { pin } : twoFactorStep ? {} : { masterPassword: password }),
    ...(otp.length > 0 ? { twoFactorCode: otp } : {}),
    ...(provider !== undefined && Number.isFinite(provider) ? { twoFactorProvider: provider } : {}),
    ...(!rememberRow.hidden && rememberInput.checked ? { twoFactorRemember: true } : {}),
  })) as UnlockResponse;

  // 主密码 / PIN 一旦发出即从内存输入域清除；验证码保留，方便用户切换方式后重试
  masterInput.value = '';
  pinInput.value = '';
  if (!result.ok) {
    if (result.pinCleared === true) {
      pinConfigured = false;
      unlockMode = 'password';
      setUnlockStep('password');
      flashStatus('PIN 连续输错已作废，请改用主密码解锁或重新设置 PIN');
      masterInput.focus();
      return;
    }
    if (result.pinRemaining !== undefined) {
      flashStatus(`PIN 错误，还可尝试 ${String(result.pinRemaining)} 次`);
      pinInput.focus();
      return;
    }
    if (result.needAccount === true) {
      flashStatus('请先在设置页填写邮箱与服务地址');
      return;
    }
    if (result.needPermission === true) {
      flashStatus('请先在设置页登录并授予服务器访问权限');
      return;
    }
    if (result.twoFactorOptions !== undefined) {
      renderTwoFactorOptions(result.twoFactorOptions);
      setUnlockStep('totp');
      otpInput.focus();
      flashStatus('需要两步验证：选择方式并输入验证码');
      return;
    }
    if (result.needPassword === true) {
      setUnlockStep('password');
      otpInput.value = '';
      flashStatus('验证已过期，请重新输入主密码');
      masterInput.focus();
      return;
    }
    otpInput.value = '';
    const message = twoFactorStep
      ? '验证码错误或已过期，请重试'
      : result.code === 'UNSUPPORTED_KDF'
        ? '服务端要求 Argon2 加密，当前版本暂不支持，请改用 PBKDF2 配置'
        : result.code === 'PRELOGIN_FAILED'
          ? '连不上服务器：拿不到 KDF 配置，请检查服务地址与网络'
          : result.code === 'TOKEN_REJECTED'
            ? '服务器拒绝了登录请求（不是密码问题），请确认服务地址'
            : result.code === 'INVALID_CREDENTIALS'
              ? '主密码错误，请重试'
              : '登录失败，请检查网络与服务地址';
    flashStatus(result.detail === undefined ? message : `${message}（${result.detail}）`);
    return;
  }
  otpInput.value = '';
  setUnlockStep('password');
  await refresh();
}

async function selectSource(source: BackendSource): Promise<void> {
  await send(MSG.SET_DEFAULT_SOURCE, { source });
  await refresh();
}

/** 首页直接发起配对；失败原因按错误码转成用户能照做的提示。 */
async function associate(): Promise<void> {
  const result = (await request({ type: MSG.ASSOCIATE })) as {
    ok: boolean;
    code?: string;
  } | null;
  if (!result?.ok) {
    flashStatus(pairFailureText(result?.code));
    return;
  }
  flashStatus(STRINGS.paired);
  await refresh();
}

/** 请求 KeePassXC 把解锁窗口带到前台（triggerUnlock），解锁完成后再刷新状态 */
async function unlockKeepass(): Promise<void> {
  const result = (await request({ type: MSG.UNLOCK_KEEPASS })) as
    StatusResponse | { ok: boolean; code?: string } | null;
  if (result !== null && 'keepassReady' in result) {
    if (result.keepassReady) {
      flashStatus('KeePassXC 已解锁，可直接使用桌面库凭证');
    } else {
      flashStatus('已向 KeePassXC 发送解锁请求，请在桌面端输入主密码后重试');
    }
    await refresh();
    return;
  }
  flashStatus(result?.code === 'NATIVE_PROXY_MISSING' ? STRINGS.pairNoProxy : STRINGS.pairFailed);
  await refresh();
}

async function reconnectKeepass(): Promise<void> {
  await send(MSG.RECONNECT_KEEPASS);
  await refresh();
}

function pairFailureText(code: string | undefined): string {
  if (code === 'NETWORK_ERROR') return STRINGS.pairTimeout;
  if (code === 'NATIVE_PROXY_MISSING') return STRINGS.pairNoProxy;
  return STRINGS.pairFailed;
}

async function lock(): Promise<void> {
  await send(MSG.LOCK);
  await refresh();
}

viewTabs.site.addEventListener('click', () => {
  activeTab = 'site';
  void refresh();
});
viewTabs.vault.addEventListener('click', () => {
  activeTab = 'vault';
  void refresh();
});
viewTabs.generator.addEventListener('click', () => {
  activeTab = 'generator';
  void refresh();
});
vaultSearch.addEventListener('input', () => {
  void renderVault();
});
generatorLength.addEventListener('input', refreshGenerator);
for (const id of ['gen-upper', 'gen-lower', 'gen-digits', 'gen-symbols']) {
  byId(id).addEventListener('change', refreshGenerator);
}
byId('generator-refresh').addEventListener('click', () => {
  refreshGenerator();
  flashStatus('已重新生成');
});
byId('generator-copy').addEventListener('click', () => {
  void send(MSG.COPY, { text: generatorOutput.textContent, ttlMs: 30_000 });
  flashStatus(STRINGS.copied);
});
refreshGenerator();

byId('unlock').addEventListener('click', () => {
  void unlock();
});
sourceTabs.bitwarden.addEventListener('click', () => {
  void selectSource('bitwarden');
});
sourceTabs.keepassxc.addEventListener('click', () => {
  void selectSource('keepassxc');
});
lockBtn.addEventListener('click', () => {
  void lock();
});
siteOptInBtn.addEventListener('click', () => {
  void toggleSiteOptIn();
});
byId('open-options').addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
});
masterInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') void unlock();
});
pinInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') void unlock();
});
unlockModeToggle.addEventListener('click', () => {
  unlockMode = unlockMode === 'pin' ? 'password' : 'pin';
  pinInput.value = '';
  masterInput.value = '';
  renderUnlockMode();
  (unlockMode === 'pin' ? pinInput : masterInput).focus();
});
otpInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') void unlock();
});

// 后台的 KeePassXC 握手是异步的：完成后再刷一次，避免首屏一直显示"未连接"
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === MSG.STATUS_CHANGED) void refresh();
});

document.addEventListener('click', () => {
  closeAllRowMenus();
});
// 滚动 / 缩放后按钮位置变了，菜单坐标会过期，直接收起避免错位
document.addEventListener(
  'scroll',
  (event) => {
    if (event.target instanceof HTMLElement && event.target.closest('.row-menu') !== null) return;
    closeAllRowMenus();
  },
  true,
);
window.addEventListener('resize', () => {
  closeAllRowMenus();
});

void initAppearance();
void (async () => {
  const launch = new URLSearchParams(window.location.search);
  const launchSource = launch.get('source');
  const launchId = launch.get('id');
  const launchUrl = launch.get('url');
  if (launchUrl !== null && /^https?:\/\//i.test(launchUrl)) pageUrl = launchUrl;
  const validSource: BackendSource | null =
    launchSource === 'bitwarden' || launchSource === 'keepassxc' ? launchSource : null;
  // 弹出独立窗口时直接落在「全部条目」；带条目参数则打开详情 / 编辑（DEC-014）
  if (validSource !== null) activeTab = 'vault';
  await refresh();
  if (validSource !== null && launchId !== null && manageSources.includes(validSource)) {
    await openDetail(validSource, launchId, launch.get('edit') === '1');
  }
})();
