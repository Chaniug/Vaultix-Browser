/**
 * 稳定错误码。S-2/S-7：错误上报只允许错误码，不含完整 URL、条目名、用户名。
 */
export const ERROR_CODES = {
  BACKEND_NOT_READY: 'BACKEND_NOT_READY',
  ASSOCIATION_REQUIRED: 'ASSOCIATION_REQUIRED',
  DATABASE_LOCKED: 'DATABASE_LOCKED',
  NATIVE_PROXY_MISSING: 'NATIVE_PROXY_MISSING',
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
  DECRYPT_FAILED: 'DECRYPT_FAILED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  /** prelogin 阶段就没连上 / 拿不到 KDF 配置：与密码无关，不能报「密码错误」 */
  PRELOGIN_FAILED: 'PRELOGIN_FAILED',
  /** token 端点拒绝了请求，但不是密码问题（例如端点不对、被网关拦截） */
  TOKEN_REJECTED: 'TOKEN_REJECTED',
  TWO_FACTOR_REQUIRED: 'TWO_FACTOR_REQUIRED',
  /** 服务端要求 Argon2 KDF，当前构建不含 WASM，明确告知而不是伪装成密码错误 */
  UNSUPPORTED_KDF: 'UNSUPPORTED_KDF',
  NETWORK_ERROR: 'NETWORK_ERROR',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  UNKNOWN: 'UNKNOWN',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** Bitwarden 返回的可用 2FA 方式（provider 编号 + 服务端给出的掩码提示） */
export interface TwoFactorProviderInfo {
  readonly provider: number;
  /** 服务端提示，如邮箱验证码会带掩码邮箱；只作展示，S-2：不写入日志 */
  readonly hint?: string;
}

export class VaultixError extends Error {
  readonly code: ErrorCode;
  /** 面向排查的协议级摘要（HTTP 状态码、服务端 error 标识）；不含 URL / 账号 / 条目数据 */
  readonly detail: string | undefined;

  constructor(code: ErrorCode, message?: string, detail?: string) {
    // 消息仅用于开发排查；对外只暴露 code，绝不拼入用户数据
    super(message ?? code);
    this.name = 'VaultixError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * 需要二次验证。继承 VaultixError 以便错误码收敛逻辑不变，
 * 同时把可用方式带回 UI，让用户选择 TOTP / 邮件而不是只能试一种。
 */
export class TwoFactorRequiredError extends VaultixError {
  readonly providers: readonly TwoFactorProviderInfo[];

  constructor(providers: readonly TwoFactorProviderInfo[] = [], message?: string, detail?: string) {
    super(ERROR_CODES.TWO_FACTOR_REQUIRED, message, detail);
    this.name = 'TwoFactorRequiredError';
    this.providers = providers;
  }
}

/** 把任意异常收敛成稳定错误码，避免原始 message 泄露到日志/遥测 */
export function toErrorCode(error: unknown): ErrorCode {
  if (error instanceof VaultixError) return error.code;
  return ERROR_CODES.UNKNOWN;
}
