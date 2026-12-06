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
    browser: 'Chrome / Edge',
    steps: [
      '打开浏览器密码管理器设置（地址栏输入下方地址）',
      '关闭「提供保存密码和通行密钥」和「自动登录」',
      '回到本站，用 Vaultix 的图标或快捷键填充',
    ],
    settingsUrl: 'chrome://password-manager/settings',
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
