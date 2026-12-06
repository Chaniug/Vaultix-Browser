/** 界面主题：亮 / 暗 / 跟随系统。只存非敏感偏好（S-1）。 */
export type Theme = 'light' | 'dark' | 'system';

export const THEME_KEY = 'theme';

export function isTheme(value: unknown): value is Theme {
  return value === 'light' || value === 'dark' || value === 'system';
}

export async function loadTheme(): Promise<Theme> {
  const stored = await chrome.storage.local.get([THEME_KEY]);
  return isTheme(stored[THEME_KEY]) ? stored[THEME_KEY] : 'light';
}

export async function saveTheme(theme: Theme): Promise<void> {
  await chrome.storage.local.set({ [THEME_KEY]: theme });
}

function prefersDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function applyTheme(theme: Theme): void {
  const resolved = theme === 'system' ? (prefersDark() ? 'dark' : 'light') : theme;
  document.documentElement.dataset.theme = resolved;
}

/** 跟随系统时监听系统主题变化；其它模式无需监听 */
export function watchSystemTheme(theme: Theme): void {
  if (theme !== 'system') return;
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    applyTheme('system');
  });
}
