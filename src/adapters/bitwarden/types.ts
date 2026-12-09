/** Bitwarden Client API 配置与数据模型（官方云 / Vaultwarden 共用，仅 endpoints 不同）。 */

export type BitwardenMode = 'bitwarden.cloud' | 'vaultwarden';

export interface BitwardenConfig {
  /** 用户填写的服务地址；官方云填 https://vault.bitwarden.com 亦可，由 mode 决定实际 endpoints */
  readonly serverUrl: string;
  readonly mode: BitwardenMode;
  /** API Key 登录（推荐） */
  readonly clientId?: string;
  readonly clientSecret?: string;
  /** 主密码登录（仅内存态，禁止持久化，S-1） */
  readonly email?: string;
  readonly masterPassword?: string;
  /** 已存在的会话 token（来自 chrome.storage.session） */
  readonly accessToken?: string;
  readonly refreshToken?: string;
  /** 已解密对称密钥的 Base64（仅会话态，禁止写入 storage.local，S-1） */
  readonly symmetricKey?: string;
  /** 覆盖 KDF 迭代次数（调试 / 兼容旧库） */
  readonly kdfIterations?: number;
  /** 一次性验证码（2FA） */
  readonly twoFactorCode?: string;
  /** 2FA 方式编号（见 TWO_FACTOR_PROVIDERS），默认 Authenticator(0) */
  readonly twoFactorProvider?: number;
  /** 是否请求「记住本机 30 天」；仅在用户明确勾选时为 true */
  readonly twoFactorRemember?: boolean;
  /** 稳定的设备标识（跨登录与刷新复用）；不敏感，可存 storage.local */
  readonly deviceId?: string;
  /** Bitwarden DeviceType 编号字符串：2=Chrome 扩展，3=Firefox 扩展，5=Edge 扩展 */
  readonly deviceType?: string;
  /** 请求超时，默认 15000ms */
  readonly timeoutMs?: number;
}

/**
 * 可落盘的「记住登录」材料（DEC-012）。
 * 两样都由主密码派生出的拉伸密钥加密，磁盘被抄走也解不开；不含明文凭证与解密后的库密钥。
 */
export interface BitwardenRemembered {
  /** 服务端下发的受保护用户密钥（本身即主密码加密的 EncString） */
  readonly protectedKey: string;
  /** refresh token，用拉伸主密钥做 AES-256-CBC + HMAC 加密后的 EncString */
  readonly refreshTokenEnc: string;
}

export interface BitwardenEndpoints {
  readonly apiBase: string;
  readonly identityBase: string;
  readonly origin: string;
}

export interface TokenResponse {
  readonly access_token: string;
  readonly expires_in: number;
  readonly refresh_token?: string;
  readonly token_type: string;
}

export interface CipherLogin {
  readonly username?: string | null;
  readonly password?: string | null;
  readonly totp?: string | null;
  readonly uris?: readonly { readonly uri?: string | null; readonly match?: number | null }[];
  /** 服务端逐项覆盖页面加载自动填充；null / undefined 表示跟随全局设置 */
  readonly autofillOnPageLoad?: boolean | null;
}

export interface Cipher {
  readonly id: string;
  readonly name: string;
  readonly login?: CipherLogin | null;
  readonly notes?: string | null;
  readonly fields?: readonly {
    readonly name?: string | null;
    readonly value?: string | null;
    readonly type?: number | null;
  }[];
  readonly deletedAt?: string | null;
}

export interface SyncResponse {
  readonly ciphers: readonly Cipher[];
  readonly profile?: {
    /** 受主密钥保护的对称密钥（Base64 AES-CBC） */
    readonly key?: string | null;
  } | null;
}

export interface PreloginResponse {
  /** 0 = PBKDF2-SHA256；1 = Argon2id（当前构建不含 WASM，不支持） */
  readonly kdf: number;
  readonly kdfIterations: number;
  readonly kdfMemory?: number;
  readonly kdfParallelism?: number;
  /**
   * 主密钥派生用的 salt。官方实现优先用服务端下发的 `Salt`，
   * 服务端没给才退回规范化后的邮箱——直接用邮箱会导致主密钥错误、认证哈希对不上。
   */
  readonly salt: string;
}

/** Bitwarden Identity 在 2FA 未完成时返回的可用方式。编号与官方 TwoFactorProviderType 一致。 */
export const TWO_FACTOR_PROVIDERS = {
  Authenticator: 0,
  Email: 1,
  Duo: 2,
  YubiKey: 3,
  U2f: 4,
  Remember: 5,
  OrganizationDuo: 6,
  WebAuthn: 7,
  RecoveryCode: 8,
} as const;

/** 二次验证提交参数；provider 缺省为 TOTP，保持既有调用兼容 */
export interface TwoFactorToken {
  readonly code: string;
  /** 见 TWO_FACTOR_PROVIDERS；默认 Authenticator(0) */
  readonly provider?: number;
  /** 是否请求「记住本机 30 天」 */
  readonly remember?: boolean;
}
