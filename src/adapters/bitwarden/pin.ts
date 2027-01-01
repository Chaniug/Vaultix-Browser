/**
 * PIN 快速解锁材料（DEC-015）：用「PIN 派生密钥」加密库对称密钥与 refresh token 后落盘。
 *
 * 与 DEC-012 的区别：加密因子是用户单独设置的 4–8 位 PIN，而不是主密码派生密钥；
 * 因此浏览器重启后无需主密码、也无需 2FA，只需 PIN 即可恢复解锁会话。
 * S-1 边界不变：主密码、主密码派生密钥、明文凭证与解密后的库密钥永不落盘。
 * PIN 熵较低，故限制连续失败次数，超限即作废本机 PIN 材料并回落主密码解锁。
 */
import { base64ToBytes, bytesToBase64, utf8ToBytes } from '../../shared/encoding.js';
import { ERROR_CODES, VaultixError } from '../../shared/errors.js';

/** PIN 派生迭代次数：PBKDF2-HMAC-SHA256 */
export const PIN_KDF_ITERATIONS = 300_000;
/** 连续输错这么多次后作废本机 PIN 材料，要求用主密码重新设置 */
export const PIN_MAX_ATTEMPTS = 5;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AAD_PREFIX = 'vaultix:pin-v1:';

export interface PinMaterial {
  /** 已解密的库对称密钥（Base64，64 字节） */
  readonly symmetricKey: string;
  /** 已解密的 refresh token */
  readonly refreshToken: string;
}

export interface PinVaultInput extends PinMaterial {
  readonly email: string;
}

/** 可落盘的 PIN 材料：所有敏感值都在 sealed 密文里 */
export interface PinVaultRecord {
  readonly version: 1;
  readonly email: string;
  /** Base64 随机盐 */
  readonly salt: string;
  readonly iterations: number;
  /** Base64(12 字节 IV || AES-256-GCM 密文与认证标签) */
  readonly sealed: string;
  readonly failedAttempts: number;
}

export function isValidPin(pin: unknown): pin is string {
  return typeof pin === 'string' && /^\d{4,8}$/.test(pin);
}

export function isPinVaultRecord(value: unknown): value is PinVaultRecord {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.email === 'string' &&
    candidate.email.length > 0 &&
    typeof candidate.salt === 'string' &&
    candidate.salt.length > 0 &&
    typeof candidate.iterations === 'number' &&
    candidate.iterations >= 100_000 &&
    candidate.iterations <= 5_000_000 &&
    typeof candidate.sealed === 'string' &&
    candidate.sealed.length > 0 &&
    typeof candidate.failedAttempts === 'number' &&
    Number.isInteger(candidate.failedAttempts) &&
    candidate.failedAttempts >= 0
  );
}

export function pinRemainingAttempts(record: PinVaultRecord): number {
  return Math.max(0, PIN_MAX_ATTEMPTS - record.failedAttempts);
}

/** 输错一次：未超限时返回递增计数后的记录；超限则返回 null（作废 PIN 材料） */
export function recordPinFailure(record: PinVaultRecord): PinVaultRecord | null {
  const failedAttempts = record.failedAttempts + 1;
  return failedAttempts >= PIN_MAX_ATTEMPTS ? null : { ...record, failedAttempts };
}

export function resetPinFailures(record: PinVaultRecord): PinVaultRecord {
  return record.failedAttempts === 0 ? record : { ...record, failedAttempts: 0 };
}

function bufferSource(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/** AAD 绑定邮箱，防止把一份 PIN 材料替换到另一个账号上 */
function associatedData(email: string): Uint8Array {
  return utf8ToBytes(`${AAD_PREFIX}${email.trim().toLowerCase()}`);
}

async function derivePinKey(pin: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    bufferSource(utf8ToBytes(pin)),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: bufferSource(salt), iterations },
    baseKey,
    256,
  );
  return globalThis.crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/** 用 PIN 封装库对称密钥与 refresh token；返回可落盘记录 */
export async function sealPinVault(
  input: PinVaultInput,
  pin: string,
  iterations = PIN_KDF_ITERATIONS,
): Promise<PinVaultRecord> {
  if (!isValidPin(pin)) throw new VaultixError(ERROR_CODES.INVALID_CREDENTIALS);
  const email = input.email.trim().toLowerCase();
  if (email.length === 0 || input.refreshToken.length === 0) {
    throw new VaultixError(ERROR_CODES.INVALID_CREDENTIALS);
  }
  const symmetricKeyBytes = base64ToBytes(input.symmetricKey);
  if (symmetricKeyBytes.length < 64) throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await derivePinKey(pin, salt, iterations);
  const plain = utf8ToBytes(
    JSON.stringify({ k: bytesToBase64(symmetricKeyBytes), t: input.refreshToken }),
  );
  const ciphertext = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: bufferSource(iv),
        additionalData: bufferSource(associatedData(email)),
      },
      key,
      bufferSource(plain),
    ),
  );
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return {
    version: 1,
    email,
    salt: bytesToBase64(salt),
    iterations,
    sealed: bytesToBase64(combined),
    failedAttempts: 0,
  };
}

/** 用 PIN 解封；PIN 错误或记录被篡改时抛 DECRYPT_FAILED（GCM 认证失败） */
export async function openPinVault(record: PinVaultRecord, pin: string): Promise<PinMaterial> {
  if (!isValidPin(pin)) throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
  if (
    !Number.isInteger(record.iterations) ||
    record.iterations < 100_000 ||
    record.iterations > 5_000_000
  ) {
    throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
  }
  try {
    const salt = base64ToBytes(record.salt);
    const combined = base64ToBytes(record.sealed);
    if (salt.length !== SALT_BYTES || combined.length <= IV_BYTES + 16) {
      throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
    }
    const iv = combined.slice(0, IV_BYTES);
    const ciphertext = combined.slice(IV_BYTES);
    const key = await derivePinKey(pin, salt, record.iterations);
    const plain = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: bufferSource(iv),
          additionalData: bufferSource(associatedData(record.email)),
        },
        key,
        bufferSource(ciphertext),
      ),
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
    if (typeof parsed !== 'object' || parsed === null) {
      throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
    }
    const data = parsed as Record<string, unknown>;
    if (typeof data.k !== 'string' || typeof data.t !== 'string' || data.t.length === 0) {
      throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
    }
    if (base64ToBytes(data.k).length < 64) throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
    return { symmetricKey: data.k, refreshToken: data.t };
  } catch (error) {
    if (error instanceof VaultixError) throw error;
    throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
  }
}
