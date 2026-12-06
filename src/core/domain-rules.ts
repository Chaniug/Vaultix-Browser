/**
 * 域名例外规则：屏蔽自动填充、保存提示排除。
 * 输入是用户配置的字符串列表；这里只做归一化与匹配，不碰浏览器 API，便于单测。
 */
function hostnameOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** 允许用户输入 example.com / https://example.com / *.example.com；归一化到小写主机名 */
export function normalizeDomainRule(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.includes('/')) {
    if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) return null;
  }
  let host = trimmed;
  if (host.startsWith('https://') || host.startsWith('http://')) {
    try {
      host = new URL(host).hostname;
    } catch {
      return null;
    }
  }
  if (host.startsWith('*.')) host = host.slice(2);
  if (host.length === 0 || host.includes(' ') || host.includes('*')) return null;
  return host;
}

/** 精确域名或子域名命中；example.com 覆盖 sub.example.com */
export function isDomainListed(url: string, rules: readonly string[]): boolean {
  const host = hostnameOf(url);
  if (host === null) return false;
  return rules.some((rule) => {
    const normalized = normalizeDomainRule(rule);
    if (normalized === null) return false;
    return host === normalized || host.endsWith(`.${normalized}`);
  });
}
