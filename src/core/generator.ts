/** 密码生成器：本地 WebCrypto 随机数，不联网、不落盘。 */
export interface PasswordOptions {
  readonly length: number;
  readonly upper: boolean;
  readonly lower: boolean;
  readonly digits: boolean;
  readonly symbols: boolean;
}

export const DEFAULT_PASSWORD_OPTIONS: PasswordOptions = {
  length: 20,
  upper: true,
  lower: true,
  digits: true,
  symbols: true,
};

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*()-_=+[]{}';

/** 校验并收紧用户输入；至少选一类字符，长度限制在 8~64 */
export function normalizeOptions(value: Partial<PasswordOptions>): PasswordOptions {
  const length = Math.min(
    64,
    Math.max(8, Math.floor(value.length ?? DEFAULT_PASSWORD_OPTIONS.length)),
  );
  const options: PasswordOptions = {
    length,
    upper: value.upper ?? DEFAULT_PASSWORD_OPTIONS.upper,
    lower: value.lower ?? DEFAULT_PASSWORD_OPTIONS.lower,
    digits: value.digits ?? DEFAULT_PASSWORD_OPTIONS.digits,
    symbols: value.symbols ?? DEFAULT_PASSWORD_OPTIONS.symbols,
  };
  if (!options.upper && !options.lower && !options.digits && !options.symbols) {
    return { ...options, lower: true };
  }
  return options;
}

function pick(chars: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(1));
  const byte = bytes[0] ?? 0;
  return chars[byte % chars.length] ?? '';
}

/** 生成密码：选中的每一类至少出现一次，其余位置从全集随机取 */
export function generatePassword(value: Partial<PasswordOptions> = {}): string {
  const options = normalizeOptions(value);
  const groups = [
    options.upper ? UPPER : '',
    options.lower ? LOWER : '',
    options.digits ? DIGITS : '',
    options.symbols ? SYMBOLS : '',
  ].filter((group) => group.length > 0);
  const all = groups.join('');
  const out: string[] = [];
  for (const group of groups) out.push(pick(group));
  while (out.length < options.length) out.push(pick(all));
  // Fisher-Yates：避免"必选字符"总落在前几位
  for (let i = out.length - 1; i > 0; i -= 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(1));
    const j = (bytes[0] ?? 0) % (i + 1);
    [out[i], out[j]] = [out[j] ?? '', out[i] ?? ''];
  }
  return out.join('');
}
