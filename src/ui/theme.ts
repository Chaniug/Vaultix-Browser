/** 界面主题：亮 / 暗 / 跟随系统。只存非敏感偏好（S-1）。 */
export type Theme = 'light' | 'dark' | 'system';

export const THEME_KEY = 'theme';
export const DENSITY_KEY = 'density';
export const ANIMATIONS_KEY = 'animations';

export type Density = 'comfortable' | 'compact';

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

export function isDensity(value: unknown): value is Density {
  return value === 'comfortable' || value === 'compact';
}

export async function loadDensity(): Promise<Density> {
  const stored = await chrome.storage.local.get([DENSITY_KEY]);
  return isDensity(stored[DENSITY_KEY]) ? stored[DENSITY_KEY] : 'comfortable';
}

export async function loadAnimations(): Promise<boolean> {
  const stored = await chrome.storage.local.get([ANIMATIONS_KEY]);
  return stored[ANIMATIONS_KEY] !== false;
}

function applyDensity(density: Density): void {
  document.documentElement.dataset.density = density;
}

function applyAnimations(enabled: boolean): void {
  document.documentElement.dataset.motion = enabled ? 'on' : 'off';
}

/** UI 入口统一调用：一次性应用主题、密度与动效偏好 */
export async function initAppearance(): Promise<void> {
  const [theme, density, animations] = await Promise.all([
    loadTheme(),
    loadDensity(),
    loadAnimations(),
  ]);
  applyTheme(theme);
  applyDensity(density);
  applyAnimations(animations);
  watchSystemTheme(theme);
}

/** 跟随系统时监听系统主题变化；其它模式无需监听 */
export function watchSystemTheme(theme: Theme): void {
  if (theme !== 'system') return;
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    applyTheme('system');
  });
}
