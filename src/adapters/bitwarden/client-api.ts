/**
 * Bitwarden Client API 薄客户端：官方云与 Vaultwarden 共用同一套代码，仅 endpoints 不同（DEC-002）。
 * S-3：地址集中在此模块构造并强制 HTTPS；S-2：错误只映射为稳定码，不回显响应体。
 */
import {
  ERROR_CODES,
  TwoFactorRequiredError,
  VaultixError,
  type TwoFactorProviderInfo,
} from '../../shared/errors.js';
import { assertHttpsOrLoopback } from '../../shared/url.js';
import type {
  BitwardenEndpoints,
  BitwardenMode,
  PreloginResponse,
  SyncResponse,
  TokenResponse,
  TwoFactorToken,
} from './types.js';

export const CLOUD_ENDPOINTS: Omit<BitwardenEndpoints, 'origin'> = {
  apiBase: 'https://api.bitwarden.com',
  identityBase: 'https://identity.bitwarden.com',
};

export function resolveEndpoints(serverUrl: string, mode: BitwardenMode): BitwardenEndpoints {
  const origin = assertHttpsOrLoopback(serverUrl);
  if (mode === 'bitwarden.cloud') {
    return { ...CLOUD_ENDPOINTS, origin };
  }
  return {
    origin,
    // 路径统一由调用方拼 /api/...，因此 apiBase 只到 origin（官方云则是 api 子域）
    apiBase: origin,
    identityBase: `${origin}/identity`,
  };
}

export interface ClientApiOptions {
  readonly timeoutMs?: number;
  /** 运行时 host 权限申请；测试可注入 */
  readonly requestPermission?: (origin: string) => Promise<boolean>;
  /**
   * 稳定的设备标识。官方客户端在登录与每次刷新都复用同一个值；
   * 每次随机会让服务端不断新建设备，并可能让 refresh_token 绑定失效。
   */
  readonly deviceId?: string;
  /** Bitwarden DeviceType：2=Chrome 扩展，3=Firefox 扩展，5=Edge 扩展 */
  readonly deviceType?: string;
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT';
  readonly token?: string;
  readonly form?: Record<string, string>;
  readonly json?: Record<string, unknown>;
  /** token 端点：400 时尝试解析 2FA providers 再决定错误类型 */
  readonly twoFactorAware?: boolean;
}

/**
 * 解析 Identity 的 2FA 响应。兼容两种形态：
 *  - 新版 `two_factor_providers`: { "0": null, "1": "a***@x.com" }
 *  - 旧版 `TwoFactorProviders`: [0, 1]
 * 返回 null 表示不是 2FA 响应，按普通凭据错误处理。S-2：hint 只做展示，不进日志。
 */
function parseTwoFactorProviders(body: unknown): readonly TwoFactorProviderInfo[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const data = body as Record<string, unknown>;
  const error = data.error;
  if (error !== 'two_factor_required' && error !== 'invalid_grant') {
    // 老服务端可能不带 error 字段，但带 providers 数组
    if (data.TwoFactorProviders === undefined && data.two_factor_providers === undefined) {
      return null;
    }
  }
  const out: TwoFactorProviderInfo[] = [];
  const modern = data.two_factor_providers;
  if (typeof modern === 'object' && modern !== null && !Array.isArray(modern)) {
    for (const [key, value] of Object.entries(modern as Record<string, unknown>)) {
      const provider = Number(key);
      if (!Number.isInteger(provider) || provider < 0 || provider > 8) continue;
      const hint =
        typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
      out.push(hint === undefined ? { provider } : { provider, hint });
    }
  }
  const legacy = data.TwoFactorProviders;
  if (Array.isArray(legacy)) {
    for (const value of legacy) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 8) continue;
      if (!out.some((entry) => entry.provider === value)) out.push({ provider: value });
    }
  }
  return out.length > 0 ? out : null;
}

function pickNumber(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * 解析 prelogin 响应，兼容两种形态：
 *  - 官方现行：`{ KdfSettings: { KdfType, Iterations, Memory, Parallelism }, Salt }`
 *  - 旧服务端：`{ kdf, kdfIterations, kdfMemory, kdfParallelism }`
 * salt 优先用服务端下发的值，没有才退回规范化邮箱（官方同款兜底）。
 */
function parsePrelogin(data: Record<string, unknown>, fallbackSalt: string): PreloginResponse {
  const settings =
    typeof data.KdfSettings === 'object' && data.KdfSettings !== null
      ? (data.KdfSettings as Record<string, unknown>)
      : data;
  const kdf = pickNumber(settings.KdfType, settings.kdf, data.kdf) ?? 0;
  const iterations = pickNumber(settings.Iterations, settings.kdfIterations, data.kdfIterations);
  if (iterations === undefined || iterations <= 0 || iterations > 10_000_000) {
    throw new VaultixError(ERROR_CODES.PRELOGIN_FAILED);
  }
  // Argon2id 需要 WASM 实现，当前轻量构建不包含。明确报 UNSUPPORTED_KDF，
  // 而不是伪装成密码错误让用户反复重输。
  if (kdf === 1) throw new VaultixError(ERROR_CODES.UNSUPPORTED_KDF);
  if (kdf !== 0) throw new VaultixError(ERROR_CODES.PRELOGIN_FAILED);
  const memory = pickNumber(settings.Memory, settings.kdfMemory, data.kdfMemory);
  const parallelism = pickNumber(
    settings.Parallelism,
    settings.kdfParallelism,
    data.kdfParallelism,
  );
  const saltRaw = data.Salt ?? data.salt;
  const salt = typeof saltRaw === 'string' && saltRaw.length > 0 ? saltRaw : fallbackSalt;
  return {
    kdf,
    kdfIterations: iterations,
    ...(memory !== undefined ? { kdfMemory: memory } : {}),
    ...(parallelism !== undefined ? { kdfParallelism: parallelism } : {}),
    salt,
  };
}

export class BitwardenClient {
  readonly endpoints: BitwardenEndpoints;

  constructor(
    serverUrl: string,
    mode: BitwardenMode,
    private readonly options: ClientApiOptions = {},
  ) {
    this.endpoints = resolveEndpoints(serverUrl, mode);
  }

  async prelogin(email: string): Promise<PreloginResponse> {
    const normalized = email.trim().toLowerCase();
    // 端点按官方优先级依次尝试：现行 → 旧 Identity → 更旧的自建别名
    const attempts: readonly (() => Promise<Record<string, unknown>>)[] = [
      () =>
        this.requestJson<Record<string, unknown>>(
          `${this.endpoints.identityBase}/accounts/prelogin/password`,
          { method: 'POST', json: { email: normalized } },
        ),
      () =>
        this.requestJson<Record<string, unknown>>(
          `${this.endpoints.identityBase}/accounts/prelogin`,
          { method: 'POST', json: { email: normalized } },
        ),
      () =>
        this.requestJson<Record<string, unknown>>(
          `${this.endpoints.apiBase}/api/accounts/prelogin?email=${encodeURIComponent(normalized)}`,
        ),
    ];
    let data: Record<string, unknown> | null = null;
    let lastDetail = 'network';
    for (const attempt of attempts) {
      try {
        data = await attempt();
        break;
      } catch (error) {
        lastDetail =
          error instanceof VaultixError && error.detail !== undefined ? error.detail : 'network';
      }
    }
    if (data === null) {
      throw new VaultixError(
        ERROR_CODES.PRELOGIN_FAILED,
        `prelogin failed: ${lastDetail}`,
        lastDetail,
      );
    }
    return parsePrelogin(data, normalized);
  }

  async loginWithApiKey(clientId: string, clientSecret: string): Promise<TokenResponse> {
    return this.tokenRequest({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'api',
      ...this.deviceFields(),
    });
  }

  async loginWithPassword(
    email: string,
    stretchedKeyBase64: string,
    twoFactor?: TwoFactorToken | string,
  ): Promise<TokenResponse> {
    const form: Record<string, string> = {
      grant_type: 'password',
      scope: 'api offline_access',
      client_id: 'browser',
      ...this.deviceFields(),
      username: email,
      password: stretchedKeyBase64,
    };
    // 兼容旧的字符串调用：等价于 TOTP + 不记住本机
    const token: TwoFactorToken | undefined =
      typeof twoFactor === 'string' ? { code: twoFactor } : twoFactor;
    if (token !== undefined && token.code.length > 0) {
      // 字段名与 bitwarden/clients 的 TokenRequest.toIdentityToken() 一致。
      form.twoFactorToken = token.code;
      form.twoFactorProvider = String(token.provider ?? 0);
      form.twoFactorRemember = token.remember === true ? '1' : '0';
    }
    return this.tokenRequest(form);
  }

  async refreshToken(refreshToken: string): Promise<TokenResponse> {
    return this.tokenRequest({
      grant_type: 'refresh_token',
      client_id: 'browser',
      refresh_token: refreshToken,
      ...this.deviceFields(),
    });
  }

  async sync(token: string): Promise<SyncResponse> {
    const url = `${this.endpoints.apiBase}/api/sync?excludeDomains=true`;
    const data = await this.requestJson<Record<string, unknown>>(url, {
      token,
    });
    const profile = data.profile;
    const protectedKey =
      typeof profile === 'object' && profile !== null
        ? (profile as Record<string, unknown>).key
        : undefined;
    return {
      ciphers: Array.isArray(data.ciphers) ? data.ciphers : [],
      profile:
        typeof protectedKey === 'string' && protectedKey.length > 0 ? { key: protectedKey } : null,
    };
  }

  /** 新建 Cipher。body 为已加密字段的 JSON 对象 */
  async createCipher(token: string, body: Record<string, unknown>): Promise<{ id: string }> {
    const data = await this.requestJson<Record<string, unknown>>(
      `${this.endpoints.apiBase}/api/ciphers`,
      { method: 'POST', token, json: body },
    );
    if (typeof data.id !== 'string') {
      throw new VaultixError(ERROR_CODES.UNKNOWN);
    }
    return { id: data.id };
  }

  /** 读取单条 Cipher（更新前合并用，避免 PUT 全量替换丢失字段） */
  async getCipher(token: string, id: string): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(
      `${this.endpoints.apiBase}/api/ciphers/${encodeURIComponent(id)}`,
      { token },
    );
  }

  /** 更新已有 Cipher（PUT 全量替换；调用方须先 getCipher 合并） */
  async updateCipher(token: string, id: string, body: Record<string, unknown>): Promise<void> {
    await this.requestJson<Record<string, unknown>>(
      `${this.endpoints.apiBase}/api/ciphers/${encodeURIComponent(id)}`,
      { method: 'PUT', token, json: body },
    );
  }

  private deviceFields(): Record<string, string> {
    return {
      // 默认按 Chrome 扩展上报；Edge / Firefox 由调用方传入对应编号
      deviceType: this.options.deviceType ?? '2',
      deviceName: 'Vaultix Browser',
      deviceIdentifier:
        this.options.deviceId ??
        (typeof globalThis.crypto.randomUUID === 'function'
          ? globalThis.crypto.randomUUID()
          : '00000000-0000-0000-0000-000000000000'),
    };
  }

  private async tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
    const url = `${this.endpoints.identityBase}/connect/token`;
    const data = await this.requestJson<Record<string, unknown>>(url, {
      method: 'POST',
      form,
      twoFactorAware: true,
    });
    const token = data.access_token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new VaultixError(ERROR_CODES.INVALID_CREDENTIALS);
    }
    const refresh = data.refresh_token;
    return {
      access_token: token,
      expires_in: typeof data.expires_in === 'number' ? data.expires_in : 3600,
      token_type: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
      ...(typeof refresh === 'string' ? { refresh_token: refresh } : {}),
    };
  }

  private async requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
    await this.ensurePermission(new URL(url).origin);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.options.timeoutMs ?? 15_000);
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (options.token !== undefined) {
        headers.Authorization = `Bearer ${options.token}`;
      }
      let body: string | null = null;
      if (options.form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(options.form).toString();
      } else if (options.json) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(options.json);
      }
      const response = await fetch(url, {
        method: options.method ?? 'GET',
        headers,
        body,
        signal: controller.signal,
      });
      if (!response.ok) {
        if (options.twoFactorAware) {
          let body: unknown = null;
          if (response.status === 400) {
            // 2FA / 错误体必须在这里读：一旦抛出，Response 就被消费掉了。
            try {
              body = await response.json();
            } catch {
              body = null;
            }
          }
          const providers = parseTwoFactorProviders(body);
          if (providers !== null) throw new TwoFactorRequiredError(providers);
          throw this.classifyTokenFailure(response.status, body);
        }
        throw this.mapHttpError(response.status, options.method);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof VaultixError) throw error;
      throw new VaultixError(ERROR_CODES.NETWORK_ERROR);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * token 端点失败分类：只有服务端明确说「用户名或密码错误」才算密码错。
   * 其余（端点不对、网关拦截、参数被拒）一律 TOKEN_REJECTED，避免误导用户重输密码。
   */
  private classifyTokenFailure(status: number, body: unknown): VaultixError {
    const data = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    const error = typeof data.error === 'string' ? data.error : '';
    const description = typeof data.error_description === 'string' ? data.error_description : '';
    const detail = `HTTP ${String(status)}${error.length > 0 ? ` · ${error}` : ''}${
      description.length > 0 ? ` · ${description.slice(0, 80)}` : ''
    }`;
    // 服务端说「需要两步验证」但方式列表没解析出来：仍要让用户走第二步，而不是判成拒绝
    if (/two.?factor/i.test(description) || /two.?factor/i.test(error)) {
      return new TwoFactorRequiredError([], `token needs 2FA: ${detail}`, detail);
    }
    if (
      status === 400 &&
      error === 'invalid_grant' &&
      /password|username|credential/i.test(description)
    ) {
      return new VaultixError(ERROR_CODES.INVALID_CREDENTIALS, detail, detail);
    }
    return new VaultixError(ERROR_CODES.TOKEN_REJECTED, `token rejected: ${detail}`, detail);
  }

  private mapHttpError(status: number, method?: string): VaultixError {
    const detail = `HTTP ${String(status)}`;
    if (status === 401) {
      return new VaultixError(
        method === 'POST' ? ERROR_CODES.INVALID_CREDENTIALS : ERROR_CODES.PERMISSION_DENIED,
        detail,
        detail,
      );
    }
    // 400 可能是 2FA、密码错误、字段校验失败。2FA 已在 requestJson 里按响应体识别；
    // 这里不再一律猜成 TWO_FACTOR_REQUIRED——那会让真正的密码错误也提示验证码。
    if (status === 400 && method === 'POST') {
      return new VaultixError(ERROR_CODES.INVALID_CREDENTIALS, detail, detail);
    }
    return new VaultixError(ERROR_CODES.NETWORK_ERROR, detail, detail);
  }

  private async ensurePermission(origin: string): Promise<void> {
    const requested = this.options.requestPermission;
    if (!requested) return;
    const granted = await requested(origin);
    if (!granted) throw new VaultixError(ERROR_CODES.PERMISSION_DENIED);
  }
}

/** 默认权限申请：M-3 运行时 optional host permission，不写死域名 */
export async function requestHostPermission(origin: string): Promise<boolean> {
  const api = (globalThis as { chrome?: ChromeApi }).chrome;
  if (!api?.permissions) return true;
  const pattern = `${origin}/*`;
  try {
    if (await api.permissions.contains({ origins: [pattern] })) return true;
    return await api.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}
