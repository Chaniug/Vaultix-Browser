/**
 * 「设为默认填充器」引导的纯数据层。
 *
 * 技术事实：Chrome / Firefox 都没有给扩展提供「把自己设为系统默认密码管理器」的 API。
 * Bitwarden 的做法是引导用户到浏览器设置里关闭内置密码保存，再靠扩展自己的自动填充兜底。
 * 本项目在此之上提供真开关：点击时才申请可选的 privacy 权限，然后写
 * chrome.privacy.services.passwordSavingEnabled（仅 Chrome / Chromium 有效）。
 *
 * 注意：未授予的可选权限会让 chrome.privacy 整个命名空间消失，
 * 任何"先判 API 存在再禁用开关"的写法都会把开关永久锁死。
 */
export interface FillerStep {
  readonly browser: string;
  readonly steps: readonly string[];
  /** 让用户自行粘贴到地址栏的浏览器设置地址 */
  readonly settingsUrl: string;
}

export const DEFAULT_FILLER_STEPS: readonly FillerStep[] = [
  {
    browser: 'Chrome / Chromium',
    steps: [
      '打开浏览器密码管理器设置（地址栏输入下方地址）',
      '关闭「提供保存密码和通行密钥」和「自动登录」',
      '回到本站，用 Vaultix 的图标或快捷键填充',
    ],
    settingsUrl: 'chrome://password-manager/settings',
  },
  {
    browser: 'Microsoft Edge',
    steps: [
      '打开 Edge 密码设置（地址栏输入下方地址）',
      '关闭「提供保存密码」与「自动填充密码」',
      '回到本站，用 Vaultix 的图标或快捷键填充',
    ],
    // Edge 不认 chrome://password-manager/settings，会直接报「网页似乎有问题」
    settingsUrl: 'edge://settings/passwords',
  },
  {
    browser: 'Firefox',
    steps: [
      '打开设置 → 隐私与安全 → 表单与密码',
      '取消勾选「保存登录信息」和「自动填充登录信息」',
      '回到本站，用 Vaultix 的图标或快捷键填充',
    ],
    settingsUrl: 'about:preferences#privacy',
  },
];

export type BrowserKind = 'chrome' | 'edge' | 'firefox';

/** 各浏览器自己的密码设置地址；写死 Chrome 的地址在 Edge 上会直接报错页 */
export const PASSWORD_SETTINGS_URL: Readonly<Record<BrowserKind, string>> = {
  chrome: 'chrome://password-manager/settings',
  edge: 'edge://settings/passwords',
  firefox: 'about:preferences#privacy',
};

/**
 * 识别当前浏览器。优先看 userAgentData.brands（Chromium 系更可靠），
 * 退回 UA 字符串；无法判断时按 Chrome 处理（与旧行为一致）。
 */
export function detectBrowser(userAgent: string, brands: readonly string[] = []): BrowserKind {
  const brandText = brands.join(' ');
  if (/Microsoft Edge/i.test(brandText) || /\b(Edg|EdgA|EdgiOS)\//.test(userAgent)) return 'edge';
  if (/Firefox/i.test(brandText) || /\b(Firefox|FxiOS)\//.test(userAgent)) return 'firefox';
  return 'chrome';
}

export function passwordSettingsUrl(browser: BrowserKind): string {
  return PASSWORD_SETTINGS_URL[browser];
}

/** 只有用户未主动关闭提示、且尚未记录「已设置」时才展示引导 */
export function shouldShowDefaultFillerHint(dismissed: boolean, configured: boolean): boolean {
  return !dismissed && !configured;
}

/**
 * 浏览器自带密码管理器是否已让位给 Vaultix。
 * passwordSavingEnabled = false 表示浏览器不再保存密码，即本扩展可接管（active）。
 */
export type DefaultManagerState = 'active' | 'inactive' | 'controlled' | 'unavailable';

export function defaultManagerState(
  granted: boolean,
  value: boolean | undefined,
  levelOfControl: string | undefined,
): DefaultManagerState {
  if (!granted || value === undefined) return 'unavailable';
  if (
    levelOfControl === 'not_controllable' ||
    levelOfControl === 'controlled_by_other_extensions'
  ) {
    return 'controlled';
  }
  return value ? 'inactive' : 'active';
}
