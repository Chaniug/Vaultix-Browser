/**
 * Bitwarden 适配器：登录 → sync → 解密 → 列表/搜索；P4 起支持写回（DEC-010）。
 * 官方云与 Vaultwarden 共用本实现，仅 endpoints 不同（DEC-002 / T-2）。
 */
import type { PasskeyCandidate } from '../../core/passkey-selection.js';
import type {
  BackendAdapter,
  BackendCapabilities,
  CredentialDraft,
  CredentialItem,
  CredentialPatch,
  CredentialUri,
  CustomField,
  CustomFieldType,
  ItemLookupContext,
  SaveResult,
  SearchQuery,
  UriMatchType,
} from '../../core/types.js';
import { bytesToBase64, base64ToBytes } from '../../shared/encoding.js';
import { ERROR_CODES, VaultixError, toErrorCode } from '../../shared/errors.js';
import { logDebug, logWarn } from '../../shared/logger.js';
import { redactDomain } from '../../shared/url.js';
import { BitwardenClient, requestHostPermission } from './client-api.js';
import {
  decryptCipherString,
  decryptSymmetricKey,
  deriveMasterKey,
  hashMasterPassword,
  stretchMasterKey,
  encryptCipherString,
} from './crypto.js';
import type { PinMaterial } from './pin.js';
import type { BitwardenConfig, BitwardenRemembered, Cipher, TokenResponse } from './types.js';
import {
  registerCredential,
  createAssertion,
  rpIdMatchesOrigin,
  type RegistrationResult,
  type WebAuthnCredential,
} from './webauthn.js';
import {
  credentialsFromCipher,
  decryptCredential,
  encryptCredential,
  type EncryptedFido2Fields,
} from './passkeys.js';

const CAPABILITIES: BackendCapabilities = {
  search: true,
  listAll: true,
  totp: true,
  customFields: true,
  uriMatching: true,
  write: true,
  manage: true,
};

interface Session {
  readonly token: string;
  readonly refreshToken?: string;
  readonly symmetricKey: Uint8Array;
  /** access token 的到期时间戳；并发刷新与主动刷新都靠它 */
  readonly expiresAt: number;
}

/** 距离到期小于这个时间就主动刷新，避免请求中途 401（对齐官方的 5 分钟窗口） */
const TOKEN_REFRESH_WINDOW_MS = 5 * 60 * 1000;
/** 会话快照里没有到期时间：恢复后按一小时估算，过期时由 401 兜底刷新 */
const RESTORED_TOKEN_TTL_MS = 60 * 60 * 1000;

export interface BitwardenSessionSnapshot {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** Base64 对称密钥；仅允许写入 chrome.storage.session（S-1） */
  readonly symmetricKey: string;
}

const MATCH_TYPE_MAP: Readonly<Record<number, UriMatchType>> = {
  0: 'domain',
  1: 'host',
  2: 'exact',
  3: 'startsWith',
  4: 'regex',
  5: 'never',
};

const FIELD_TYPE_MAP: Readonly<Record<number, CustomFieldType>> = {
  0: 'text',
  1: 'hidden',
  2: 'boolean',
  3: 'linked',
};

function uriMatches(uri: string, match: UriMatchType | undefined, url: string): boolean {
  const strategy = match ?? 'domain';
  if (strategy === 'never') return false;
  try {
    const target = new URL(url);
    if (strategy === 'exact') return uri === url;
    if (strategy === 'startsWith') return url.startsWith(uri);
    if (strategy === 'regex') {
      // 用户配置的正则属于数据；限制长度并捕获语法错误，避免异常外泄（S-2）
      if (uri.length > 256) return false;
      return new RegExp(uri).test(url);
    }
    const source = new URL(uri);
    if (strategy === 'host') return source.hostname === target.hostname;
    return redactDomain(source.href) === redactDomain(target.href);
  } catch {
    return false;
  }
}

function asNonEmptyString(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export class BitwardenAdapter implements BackendAdapter {
  readonly source = 'bitwarden' as const;
  readonly capabilities = CAPABILITIES;

  private readonly client: BitwardenClient;
  private session: Session | null = null;
  /** 拉伸主密钥：仅内存，用于加密「记住登录」材料与轮换 refresh token */
  private stretchedKey: Uint8Array | null = null;
  private remembered: BitwardenRemembered | null = null;
  private cache: { readonly at: number; readonly ciphers: readonly Cipher[] } | null = null;
  /** 同一时刻只发一个 refresh_token 请求；其余调用共享同一个 Promise（对齐官方 refreshTokenPromise） */
  private refreshing: Promise<Session> | null = null;

  constructor(
    private readonly config: BitwardenConfig,
    client?: BitwardenClient,
  ) {
    this.client =
      client ??
      new BitwardenClient(config.serverUrl, config.mode, {
        requestPermission: requestHostPermission,
        ...(config.deviceId !== undefined ? { deviceId: config.deviceId } : {}),
        ...(config.deviceType !== undefined ? { deviceType: config.deviceType } : {}),
      });
    const token = config.accessToken;
    const symmetric = config.symmetricKey;
    if (token !== undefined && symmetric !== undefined) {
      this.session = {
        token,
        ...(config.refreshToken !== undefined ? { refreshToken: config.refreshToken } : {}),
        symmetricKey: base64ToBytes(symmetric),
        expiresAt: Date.now() + RESTORED_TOKEN_TTL_MS,
      };
    }
  }

  /** 手动同步：丢弃本地缓存后重新拉取 cipher 列表（对齐 Bitwarden 的 Sync vault now） */
  async refresh(): Promise<void> {
    this.cache = null;
    await this.getCiphers();
  }

  isReady(): boolean {
    return this.session !== null;
  }

  /** 会话快照仅用于 chrome.storage.session，不落盘（S-1） */
  exportSession(): BitwardenSessionSnapshot | null {
    if (!this.session) return null;
    return {
      accessToken: this.session.token,
      symmetricKey: bytesToBase64(this.session.symmetricKey),
      ...(this.session.refreshToken !== undefined
        ? { refreshToken: this.session.refreshToken }
        : {}),
    };
  }

  /**
   * 可落盘的「记住登录」材料（DEC-012）：两样都由主密码派生密钥加密，
   * 磁盘被抄走也解不开；不含明文凭证与解密后的库密钥。
   */
  exportRemembered(): BitwardenRemembered | null {
    return this.remembered;
  }

  /**
   * 用主密码解锁已记住的登录：不需要 2FA，也不需要重新走密码授权。
   * 主密码不对会在 MAC 校验处失败（DECRYPT_FAILED），由调用方回落到完整登录。
   */
  async unlockRemembered(remembered: BitwardenRemembered, masterPassword: string): Promise<void> {
    const email = this.config.email;
    if (email === undefined || email.length === 0) {
      throw new VaultixError(ERROR_CODES.INVALID_CREDENTIALS);
    }
    const prelogin = await this.client.prelogin(email);
    const masterKey = await deriveMasterKey(
      email,
      masterPassword,
      prelogin.kdfIterations,
      prelogin.salt,
    );
    const stretchedKey = await stretchMasterKey(masterKey);
    const symmetricKey = await decryptSymmetricKey(remembered.protectedKey, stretchedKey);
    const refreshToken = await decryptCipherString(remembered.refreshTokenEnc, stretchedKey);
    const token = await this.client.refreshToken(refreshToken);
    const nextRefresh = token.refresh_token ?? refreshToken;
    this.session = {
      token: token.access_token,
      refreshToken: nextRefresh,
      symmetricKey,
      expiresAt: Date.now() + token.expires_in * 1000,
    };
    this.stretchedKey = stretchedKey;
    this.remembered = {
      protectedKey: remembered.protectedKey,
      refreshTokenEnc: await encryptCipherString(nextRefresh, stretchedKey),
    };
    this.cache = null;
  }

  /**
   * PIN 快速解锁（DEC-015）：只接受已由 PIN 解封出的库密钥与 refresh token，
   * 全程不接触主密码或主密码派生密钥；返回轮换后的 refresh token 供后台重新封装。
   */
  async unlockWithPinMaterial(material: PinMaterial): Promise<string> {
    const symmetricKey = base64ToBytes(material.symmetricKey);
    if (symmetricKey.length < 64 || material.refreshToken.length === 0) {
      throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
    }
    const token = await this.client.refreshToken(material.refreshToken);
    const nextRefresh = token.refresh_token ?? material.refreshToken;
    this.session = {
      token: token.access_token,
      refreshToken: nextRefresh,
      symmetricKey,
      expiresAt: Date.now() + token.expires_in * 1000,
    };
    this.stretchedKey = null;
    this.remembered = null;
    this.cache = null;
    return nextRefresh;
  }

  /** 登录 + 派生密钥。主密码只在调用期间驻留内存，绝不写盘。 */
  async login(): Promise<void> {
    const started = Date.now();
    try {
      if (this.session) return;
      const email = this.config.email;
      const masterPassword = this.config.masterPassword;
      if (!email || !masterPassword) {
        throw new VaultixError(ERROR_CODES.INVALID_CREDENTIALS);
      }

      const prelogin = await this.client.prelogin(email);
      const iterations = this.config.kdfIterations ?? prelogin.kdfIterations;
      // salt 用服务端下发的值（没有才退回邮箱）——用错会导致认证哈希对不上
      const masterKey = await deriveMasterKey(email, masterPassword, iterations, prelogin.salt);
      // 认证哈希：单轮 PBKDF2(masterKey, 主密码)；解封用户密钥：HKDF 拉伸的 enc/mac 密钥。
      const authHash = await hashMasterPassword(masterKey, masterPassword);
      const stretchedKey = await stretchMasterKey(masterKey);
      const code = this.config.twoFactorCode;
      const twoFactor =
        code !== undefined && code.length > 0
          ? {
              code,
              ...(this.config.twoFactorProvider !== undefined
                ? { provider: this.config.twoFactorProvider }
                : {}),
              ...(this.config.twoFactorRemember === true ? { remember: true } : {}),
            }
          : undefined;
      const token = await this.client.loginWithPassword(
        email.trim().toLowerCase(),
        authHash,
        twoFactor,
      );
      const sync = await this.client.sync(token.access_token);
      const protectedKey = asNonEmptyString(sync.profile?.key);
      if (protectedKey === undefined) {
        throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
      }
      const symmetricKey = await decryptSymmetricKey(protectedKey, stretchedKey);
      this.session = {
        token: token.access_token,
        ...(token.refresh_token !== undefined ? { refreshToken: token.refresh_token } : {}),
        symmetricKey,
        expiresAt: Date.now() + token.expires_in * 1000,
      };
      // 记住登录：refresh token 用拉伸主密钥加密后才允许落盘（DEC-012）
      this.stretchedKey = stretchedKey;
      this.remembered =
        token.refresh_token === undefined
          ? null
          : {
              protectedKey,
              refreshTokenEnc: await encryptCipherString(token.refresh_token, stretchedKey),
            };
      this.cache = { at: Date.now(), ciphers: sync.ciphers };
      logDebug('bitwarden.login', {
        backend: 'bitwarden',
        ok: true,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      logWarn('bitwarden.login.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      throw error;
    }
  }

  async search(query: SearchQuery): Promise<readonly CredentialItem[]> {
    try {
      if (!this.isReady()) return [];
      const items = await this.allItems();
      return items.filter((item) => {
        const uris = item.uris ?? [];
        if (uris.length === 0) return false;
        return uris.some((entry) =>
          uriMatches(entry.uri, entry.match ?? query.defaultMatch, query.url),
        );
      });
    } catch (error) {
      logWarn('bitwarden.search.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      return [];
    }
  }

  async listAll(): Promise<readonly CredentialItem[]> {
    try {
      if (!this.isReady()) return [];
      return await this.allItems();
    } catch (error) {
      logWarn('bitwarden.listAll.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      return [];
    }
  }

  /**
   * 读取单条条目详情（DEC-014）：实时 GET 服务端最新 Cipher 再解密，
   * 不读 60 秒列表缓存，保证编辑前看到的是最新值。任何失败收敛为 null。
   */
  async getItem(id: string, _context?: ItemLookupContext): Promise<CredentialItem | null> {
    if (!this.isReady() || typeof id !== 'string' || id.length === 0) return null;
    try {
      return await this.withSessionRetry(async (session) => {
        const raw = await this.client.getCipher(session.token, id);
        if (isDeletedCipher(raw)) return null;
        return this.toCredentialItem(raw as unknown as Cipher, session.symmetricKey);
      });
    } catch (error) {
      logWarn('bitwarden.getItem.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      return null;
    }
  }

  /**
   * 局部更新已有条目（DEC-014）：先 GET 服务端最新 Cipher，只重加密 patch 中出现的字段，
   * 其余字段（notes / fields / folderId / organizationId / TOTP / 其他 URI 元数据）
   * 原样透传后再 PUT；成功后清空列表缓存，保证后续搜索 / 列表读到最新值。
   */
  async updateItem(
    id: string,
    patch: CredentialPatch,
    _context?: ItemLookupContext,
  ): Promise<SaveResult> {
    const started = Date.now();
    try {
      if (!this.isReady() || typeof id !== 'string' || id.length === 0) {
        return { ok: false, source: 'bitwarden' };
      }
      await this.withSessionRetry(async (session) => {
        const original = await this.client.getCipher(session.token, id);
        if (isDeletedCipher(original)) throw new VaultixError(ERROR_CODES.UNKNOWN);
        const body = await applyCipherPatch(original, patch, session.symmetricKey);
        await this.client.updateCipher(session.token, id, body);
      });
      this.cache = null;
      logDebug('bitwarden.updateItem', {
        backend: 'bitwarden',
        ok: true,
        durationMs: Date.now() - started,
      });
      return { ok: true, source: 'bitwarden', id, created: false };
    } catch (error) {
      logWarn('bitwarden.updateItem.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      return { ok: false, source: 'bitwarden' };
    }
  }

  lock(): void {
    this.session = null;
    this.cache = null;
    // 派生材料一并从内存清掉；磁盘上那份「记住登录」仍是密文，需主密码才能解
    this.stretchedKey = null;
    this.remembered = null;
  }

  /** 写回凭证（DEC-010）：新建或更新 Cipher；失败收敛为 ok:false，不抛异常 */
  async save(draft: CredentialDraft): Promise<SaveResult> {
    const started = Date.now();
    try {
      const session = await this.ensureFreshToken();
      const key = session.symmetricKey;
      const updateId = draft.uuid !== undefined && draft.uuid.length > 0 ? draft.uuid : null;

      // 更新：先读回原条目，只替换账号/密码，其余字段（名称/TOTP/自定义字段/文件夹/组织/URI 匹配策略）
      // 原样透传。Bitwarden 的 PUT 是全量替换，直接重建 body 会静默丢失这些数据。
      let body: Record<string, unknown>;
      if (updateId !== null) {
        const original = await this.client.getCipher(session.token, updateId);
        body = await mergeCipherForSave(
          original,
          draft,
          key,
          await pickUri(original, key, draft.url),
        );
      } else {
        const hostname = safeHostname(draft.url);
        body = {
          type: 1,
          name: await encryptCipherString(draft.name ?? hostname, key),
          login: {
            uris: [{ uri: await encryptCipherString(draft.url, key), match: null }],
            username: await encryptCipherString(draft.username, key),
            password: await encryptCipherString(draft.password, key),
          },
          notes: null,
          fields: [],
          folderId: null,
          organizationId: null,
        };
      }

      if (updateId !== null) {
        body.id = updateId;
        await this.client.updateCipher(session.token, updateId, body);
      } else {
        const created = await this.client.createCipher(session.token, body);
        this.cache = null;
        return {
          ok: true,
          source: 'bitwarden',
          id: created.id,
          created: true,
        };
      }
      this.cache = null;
      logDebug('bitwarden.save', {
        backend: 'bitwarden',
        ok: true,
        durationMs: Date.now() - started,
      });
      return { ok: true, source: 'bitwarden', id: updateId, created: false };
    } catch (error) {
      logWarn('bitwarden.save.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      return { ok: false, source: 'bitwarden' };
    }
  }

  // ---------- 通行密钥（Bitwarden FIDO2） ----------

  /** 已解锁即可提供通行密钥；密码学在扩展内完成，私钥加密后写回自己的库（S-1） */
  supportsPasskeys(): boolean {
    return this.session !== null;
  }

  /**
   * 认证前的候选枚举：只返回展示元数据 + 后端内部标识，私钥不离开适配器。
   * rpId 必须能由可信 origin 派生，避免跨站索取别的站点凭据列表。
   */
  async listPasskeyCandidates(
    publicKey: Record<string, unknown>,
    origin: string,
  ): Promise<readonly PasskeyCandidate[]> {
    try {
      const rpId =
        typeof publicKey.rpId === 'string' && publicKey.rpId.length > 0 ? publicKey.rpId : '';
      if (rpId.length === 0 || !rpIdMatchesOrigin(rpId, origin)) return [];
      // 站点可用 allowCredentials 缩小范围；被排除的凭据不要展示给用户选
      const allowed = Array.isArray(publicKey.allowCredentials)
        ? publicKey.allowCredentials
            .map((entry) => asRecord(entry)?.id)
            .filter((id): id is string => typeof id === 'string')
        : [];
      const session = await this.ensureFreshToken();
      const ciphers = await this.getCiphers();
      const out: PasskeyCandidate[] = [];
      for (const cipher of ciphers) {
        if (cipher.deletedAt != null) continue;
        try {
          const credentials = await credentialsFromCipher(
            cipher as unknown as Record<string, unknown>,
            session.symmetricKey,
          );
          if (credentials.length === 0) continue;
          const name = await decryptText(cipher.name, session.symmetricKey);
          const username = await decryptText(cipher.login?.username, session.symmetricKey);
          for (const stored of credentials) {
            if (stored.rpId !== rpId) continue;
            if (allowed.length > 0 && !allowed.includes(stored.id)) continue;
            out.push({
              cipherId: cipher.id,
              credentialId: stored.id,
              name: name.length > 0 ? name : `通行密钥 · ${stored.userName || rpId}`,
              username: username.length > 0 ? username : stored.userName,
              rpId: stored.rpId,
            });
          }
        } catch {
          // 单条解密失败跳过，不影响其他候选（T-1）
        }
      }
      return out;
    } catch (error) {
      logWarn('bitwarden.passkey.candidates.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      return [];
    }
  }

  /**
   * 注册：生成 P-256 密钥对，构造 attestation 响应，并把加密凭据写回一条新的 Cipher。
   * 与官方差异：官方绑定到用户选择的已有登录项；这里因无选择 UI，新建独立条目，见 docs/08。
   */
  async passkeysRegister(
    publicKey: Record<string, unknown>,
    origin: string,
  ): Promise<Record<string, unknown>> {
    try {
      const session = await this.ensureFreshToken();
      const result: RegistrationResult = await registerCredential(publicKey, origin);
      const encrypted = await encryptCredential(result.stored, session.symmetricKey);
      const rpId = result.stored.rpId;
      const userName = result.stored.userName || rpId;
      const body: Record<string, unknown> = {
        type: 1,
        name: await encryptCipherString(`通行密钥 · ${userName}`, session.symmetricKey),
        login: {
          username: await encryptCipherString(userName, session.symmetricKey),
          password: null,
          uris: [
            {
              uri: await encryptCipherString(`https://${rpId}`, session.symmetricKey),
              match: 0,
            },
          ],
          fido2Credentials: [encrypted],
        },
        notes: null,
        fields: [],
        folderId: null,
        organizationId: null,
      };
      await this.client.createCipher(session.token, body);
      this.cache = null;
      return result.credential;
    } catch (error) {
      logWarn('bitwarden.passkey.register.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      // 31 = NotAllowedError 的 WebAuthn 码，与 KeePassXC 失败形态保持一致
      return { errorCode: 31 };
    }
  }

  /**
   * 认证：按 rpId 找凭据，用加密存储的私钥签出断言，并把 counter 写回（抗重放）。
   * selected 来自用户在扩展选择窗口里的决定；未指定时保持旧的单候选直通行为。
   */
  async passkeysGet(
    publicKey: Record<string, unknown>,
    origin: string,
    selected?: PasskeyCandidate,
  ): Promise<Record<string, unknown>> {
    try {
      const session = await this.ensureFreshToken();
      const rpId =
        typeof publicKey.rpId === 'string' && publicKey.rpId.length > 0
          ? publicKey.rpId
          : undefined;
      if (rpId === undefined || !rpIdMatchesOrigin(rpId, origin)) return { errorCode: 31 };

      const ciphers = await this.getCiphers();
      for (const cipher of ciphers) {
        if (cipher.deletedAt != null) continue;
        const credentials = await credentialsFromCipher(
          cipher as unknown as Record<string, unknown>,
          session.symmetricKey,
        );
        for (const stored of credentials) {
          if (stored.rpId !== rpId) continue;
          if (selected !== undefined) {
            if (selected.cipherId !== cipher.id || selected.credentialId !== stored.id) {
              continue;
            }
          }
          const assertion = await createAssertion(stored, publicKey, origin);
          // counter 递增后写回；失败不影响本次断言，但下次可能是旧 counter（服务端一般会拒绝）
          await this.persistCounter(cipher.id, stored, assertion.nextCounter, session);
          return assertion.credential;
        }
      }
      return { errorCode: 31 };
    } catch (error) {
      logWarn('bitwarden.passkey.get.failed', {
        backend: 'bitwarden',
        code: toErrorCode(error),
      });
      return { errorCode: 31 };
    }
  }

  /** 把递增后的 counter 重新加密写回该 Cipher 的 fido2Credentials */
  private async persistCounter(
    cipherId: string,
    stored: WebAuthnCredential,
    counter: number,
    session: Session,
  ): Promise<void> {
    const original = await this.client.getCipher(session.token, cipherId);
    const login = asRecord(original.login) ?? {};
    const list: unknown[] = [...asArray(login.fido2Credentials)];
    const updated = await encryptCredential({ ...stored, counter }, session.symmetricKey);
    // 按 credentialId 定位：同一 Cipher 可能存多条通行密钥，不能固定替换第 0 条
    let index = -1;
    for (let i = 0; i < list.length; i += 1) {
      try {
        const decoded = await decryptCredential(
          list[i] as EncryptedFido2Fields,
          session.symmetricKey,
        );
        if (decoded.id === stored.id) {
          index = i;
          break;
        }
      } catch {
        // 损坏项跳过，继续找目标凭据
      }
    }
    if (index >= 0) list[index] = updated;
    else list.push(updated);
    const body = {
      ...original,
      id: cipherId,
      login: { ...login, fido2Credentials: list },
      revisionDate: undefined,
      creationDate: undefined,
      deletedDate: undefined,
      permissions: undefined,
    };
    await this.client.updateCipher(session.token, cipherId, body);
  }

  private async allItems(): Promise<readonly CredentialItem[]> {
    const ciphers = await this.getCiphers();
    const session = this.session;
    if (!session) return [];
    const out: CredentialItem[] = [];
    for (const cipher of ciphers) {
      if (cipher.deletedAt != null) continue;
      try {
        out.push(await this.toCredentialItem(cipher, session.symmetricKey));
      } catch {
        // 单条解密失败跳过，不影响其他条目（T-1 容错）
        logWarn('bitwarden.cipher.skip', {
          backend: 'bitwarden',
          code: ERROR_CODES.DECRYPT_FAILED,
        });
      }
    }
    return out;
  }

  private async getCiphers(): Promise<readonly Cipher[]> {
    if (this.cache && Date.now() - this.cache.at < 60_000) {
      return this.cache.ciphers;
    }
    const session = await this.ensureFreshToken();
    try {
      const sync = await this.client.sync(session.token);
      this.cache = { at: Date.now(), ciphers: sync.ciphers };
      return sync.ciphers;
    } catch (error) {
      // 服务端已判定 token 失效（时钟偏差 / 提前吊销）：强制刷新后重试一次。
      if (
        error instanceof VaultixError &&
        error.code === ERROR_CODES.PERMISSION_DENIED &&
        session.refreshToken !== undefined
      ) {
        const refreshed = await this.refreshSession(session);
        const sync = await this.client.sync(refreshed.token);
        this.cache = { at: Date.now(), ciphers: sync.ciphers };
        return sync.ciphers;
      }
      throw error;
    }
  }

  /**
   * 运行一次带 token 的服务端操作：401（PERMISSION_DENIED）且有 refresh token 时
   * 强制刷新一次并重试整个操作——重试参数是 session，保证第二次请求拿到新 token。
   */
  private async withSessionRetry<T>(run: (session: Session) => Promise<T>): Promise<T> {
    const session = await this.ensureFreshToken();
    try {
      return await run(session);
    } catch (error) {
      if (
        error instanceof VaultixError &&
        error.code === ERROR_CODES.PERMISSION_DENIED &&
        session.refreshToken !== undefined
      ) {
        const refreshed = await this.refreshSession(session);
        return run(refreshed);
      }
      throw error;
    }
  }

  /**
   * 主动刷新：到期前 TOKEN_REFRESH_WINDOW_MS 内就刷新，避免请求中途 401。
   * refresh_token 请求全局去重：多个并发搜索只触发一次刷新（对齐官方 refreshTokenPromise）。
   */
  private async ensureFreshToken(): Promise<Session> {
    const session = this.session;
    if (!session) throw new VaultixError(ERROR_CODES.BACKEND_NOT_READY);
    if (
      session.refreshToken !== undefined &&
      session.expiresAt - Date.now() < TOKEN_REFRESH_WINDOW_MS
    ) {
      return this.refreshSession(session);
    }
    return session;
  }

  private refreshSession(session: Session): Promise<Session> {
    if (this.refreshing !== null) return this.refreshing;
    const refreshToken = session.refreshToken;
    if (refreshToken === undefined) return Promise.resolve(session);
    this.refreshing = this.client
      .refreshToken(refreshToken)
      .then((token: TokenResponse) => {
        const next = this.withRefreshedToken(session, token);
        this.session = next;
        void this.rotateRemembered(token);
        return next;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** refresh token 轮换后同步更新「记住登录」材料（仍用拉伸主密钥加密） */
  private async rotateRemembered(token: TokenResponse): Promise<void> {
    if (
      this.stretchedKey === null ||
      this.remembered === null ||
      token.refresh_token === undefined
    ) {
      return;
    }
    this.remembered = {
      protectedKey: this.remembered.protectedKey,
      refreshTokenEnc: await encryptCipherString(token.refresh_token, this.stretchedKey),
    };
  }

  private withRefreshedToken(session: Session, token: TokenResponse): Session {
    return {
      token: token.access_token,
      symmetricKey: session.symmetricKey,
      ...(token.refresh_token !== undefined
        ? { refreshToken: token.refresh_token }
        : session.refreshToken !== undefined
          ? { refreshToken: session.refreshToken }
          : {}),
      expiresAt: Date.now() + token.expires_in * 1000,
    };
  }

  private async toCredentialItem(cipher: Cipher, key: Uint8Array): Promise<CredentialItem> {
    const login = cipher.login;
    const name = await decryptText(cipher.name, key);
    const username = await decryptText(login?.username, key);
    const password = await decryptText(login?.password, key);
    const totp = await decryptText(login?.totp, key);
    const notes = await decryptText(cipher.notes, key);

    const uris: CredentialUri[] = [];
    for (const uri of login?.uris ?? []) {
      const value = await decryptText(uri.uri, key);
      if (value.length === 0) continue;
      const match = typeof uri.match === 'number' ? MATCH_TYPE_MAP[uri.match] : undefined;
      uris.push(match === undefined ? { uri: value } : { uri: value, match });
    }

    const customFields: CustomField[] = [];
    for (const field of cipher.fields ?? []) {
      const fieldName = await decryptText(field.name, key);
      const fieldValue = await decryptText(field.value, key);
      if (fieldName.length === 0) continue;
      const type = typeof field.type === 'number' ? FIELD_TYPE_MAP[field.type] : undefined;
      customFields.push({
        name: fieldName,
        value: fieldValue,
        type: type ?? 'text',
      });
    }

    return {
      id: cipher.id,
      source: 'bitwarden',
      name,
      username,
      password,
      ...(totp.length > 0 ? { totp } : {}),
      ...(uris.length > 0 ? { uris } : {}),
      ...(customFields.length > 0 ? { customFields } : {}),
      ...(notes.length > 0 ? { notes } : {}),
      ...(typeof cipher.login?.autofillOnPageLoad === 'boolean'
        ? { meta: { autofillOnPageLoad: cipher.login.autofillOnPageLoad } }
        : {}),
    };
  }
}

async function decryptText(value: string | null | undefined, key: Uint8Array): Promise<string> {
  const text = asNonEmptyString(value);
  if (text === undefined) return '';
  return decryptCipherString(text, key);
}

/**
 * 更新时挑选要写回的 URI：优先复用原条目中与当前站点匹配的加密 URI（保留 match 策略），
 * 否则用当前 URL 新建一个。所有 URI 值仍是密文，不在此处解密密码字段。
 */
async function pickUri(
  original: Record<string, unknown>,
  key: Uint8Array,
  url: string,
): Promise<Record<string, unknown>> {
  const login = asRecord(original.login);
  const uris = login === null ? [] : asArray(login.uris);
  let best: Record<string, unknown> | null = null;
  let bestScore = -1;
  for (const entry of uris) {
    const record = asRecord(entry);
    if (record === null) continue;
    const rawUri = record.uri;
    const encrypted = typeof rawUri === 'string' && rawUri.length > 0 ? rawUri : undefined;
    if (encrypted === undefined) continue;
    let value: string;
    try {
      value = await decryptCipherString(encrypted, key);
    } catch {
      continue; // 单条 URI 解密失败不影响其余字段
    }
    const score = uriOverlapScore(value, url);
    if (score > bestScore) {
      bestScore = score;
      best = { uri: encrypted, match: record.match ?? null };
    }
  }
  if (best !== null && bestScore > 0) return best;
  return { uri: await encryptCipherString(url, key), match: null };
}

/** URL 重叠度：完整相等 > 同 host > 同注册域 > 无关联 */
function uriOverlapScore(a: string, b: string): number {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.href === ub.href) return 3;
    if (ua.hostname === ub.hostname) return 2;
    if (redactDomain(ua.href) === redactDomain(ub.href)) return 1;
  } catch {
    return 0;
  }
  return 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 合并更新 body：原条目的密文字段原样透传，只重加密 username / password / uri。
 * 这样 notes / fields / folderId / organizationId / login.totp / reprompt 等都不会丢。
 */
async function mergeCipherForSave(
  original: Record<string, unknown>,
  draft: CredentialDraft,
  key: Uint8Array,
  uri: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const originalLogin = asRecord(original.login);
  const login: Record<string, unknown> = { ...(originalLogin ?? {}) };
  login.uris = [uri];
  login.username = await encryptCipherString(draft.username, key);
  login.password = await encryptCipherString(draft.password, key);

  // 名称：draft 显式给出时才覆盖；否则保留原名（更新场景不该把条目改名成域名）
  const name =
    draft.name !== undefined && draft.name.length > 0
      ? await encryptCipherString(draft.name, key)
      : original.name;

  return {
    ...original,
    name,
    login,
    // 不把服务端只读字段原样回传，避免 400；其余业务字段透传
    id: undefined,
    revisionDate: undefined,
    creationDate: undefined,
    deletedDate: undefined,
    permissions: undefined,
  };
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname || 'Untitled';
  } catch {
    return 'Untitled';
  }
}

/** 服务端软删除标志（不同版本字段名不同，两者都看） */
function isDeletedCipher(raw: Record<string, unknown>): boolean {
  return raw.deletedDate != null || raw.deletedAt != null;
}

const MATCH_TYPE_REVERSE: Readonly<Record<UriMatchType, number>> = {
  domain: 0,
  host: 1,
  exact: 2,
  startsWith: 3,
  regex: 4,
  never: 5,
};

/**
 * 局部更新：以服务端最新 Cipher 为底稿（避免旧页面覆盖新数据），只重加密 patch 中
 * 出现的字段，其余字段原样透传；剔除服务端只读字段，避免 PUT 返回 400。
 */
async function applyCipherPatch(
  original: Record<string, unknown>,
  patch: CredentialPatch,
  key: Uint8Array,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = { ...original };
  // 只读字段不回传（否则 Bitwarden 返回 400）
  delete body.id;
  delete body.revisionDate;
  delete body.creationDate;
  delete body.deletedDate;
  delete body.permissions;

  if (patch.name !== undefined) {
    body.name = await encryptCipherString(patch.name, key);
  }

  const touchesLogin =
    patch.username !== undefined ||
    patch.password !== undefined ||
    patch.totp !== undefined ||
    patch.uris !== undefined;
  const originalLogin = asRecord(original.login);
  if (touchesLogin || originalLogin !== null) {
    const login: Record<string, unknown> = { ...(originalLogin ?? {}) };
    if (patch.username !== undefined) {
      login.username = await encryptCipherString(patch.username, key);
    }
    if (patch.password !== undefined) {
      login.password = await encryptCipherString(patch.password, key);
    }
    if (patch.totp !== undefined) {
      login.totp =
        patch.totp === null || patch.totp.length === 0
          ? null
          : await encryptCipherString(patch.totp, key);
    }
    if (patch.uris !== undefined) {
      const uris: Record<string, unknown>[] = [];
      for (const entry of patch.uris) {
        if (entry.uri.length === 0) continue;
        uris.push({
          uri: await encryptCipherString(entry.uri, key),
          match: entry.match === undefined ? null : MATCH_TYPE_REVERSE[entry.match],
        });
      }
      login.uris = uris;
    }
    if (touchesLogin || originalLogin !== null) body.login = login;
  }

  if (patch.notes !== undefined) {
    body.notes =
      patch.notes === null || patch.notes.length === 0
        ? null
        : await encryptCipherString(patch.notes, key);
  }

  return body;
}
