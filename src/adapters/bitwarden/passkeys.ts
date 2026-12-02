/**
 * Bitwarden Fido2Credential 的字段编解码。
 *
 * 官方把每个字段作为独立的 EncString 存进 `login.fido2Credentials[]`。本模块负责
 * 扩展内存中的凭据对象 ↔ 加密字段的往返。不碰网络、不碰 Chrome API，便于单测。
 *
 * 字段集对齐 bitwarden/clients 的 Fido2CredentialView（docs/08 有对照）。
 */
import { ERROR_CODES, VaultixError } from '../../shared/errors.js';
import { decryptCipherString, encryptCipherString } from './crypto.js';
import type { WebAuthnCredential } from './webauthn.js';

/** 加密后的 Fido2Credential 字段（每个都是 Bitwarden type=2 EncString） */
export type EncryptedFido2Fields = Record<string, string>;

const FIELDS = [
  'credentialId',
  'keyType',
  'keyAlgorithm',
  'keyCurve',
  'keyValue',
  'rpId',
  'userHandle',
  'userName',
  'counter',
  'rpName',
  'userDisplayName',
  'discoverable',
  'creationDate',
] as const;

/** 凭据 → 加密字段。私钥 DER 是最高敏感数据，只以 EncString 形式存在（S-1） */
export async function encryptCredential(
  stored: WebAuthnCredential,
  key: Uint8Array,
): Promise<EncryptedFido2Fields> {
  const plain: Record<string, string> = {
    credentialId: stored.id,
    keyType: 'public-key',
    keyAlgorithm: 'ES256',
    keyCurve: 'P-256',
    keyValue: stored.privateKeyPkcs8,
    rpId: stored.rpId,
    userHandle: stored.userHandle,
    userName: stored.userName,
    counter: String(stored.counter),
    rpName: stored.rpId,
    userDisplayName: stored.userName,
    discoverable: 'true',
    creationDate: stored.creationDate,
  };
  const out: EncryptedFido2Fields = {};
  for (const name of FIELDS) {
    out[name] = await encryptCipherString(plain[name] ?? '', key);
  }
  return out;
}

/** 加密字段 → 凭据。单条字段解密失败即整条作废，避免半可用的私钥状态 */
export async function decryptCredential(
  fields: EncryptedFido2Fields,
  key: Uint8Array,
): Promise<WebAuthnCredential> {
  try {
    const read = async (name: string): Promise<string> => {
      const value = fields[name];
      if (typeof value !== 'string' || value.length === 0) {
        throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
      }
      return decryptCipherString(value, key);
    };
    const counter = Number(await read('counter'));
    if (!Number.isInteger(counter) || counter < 0) {
      throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
    }
    return {
      id: await read('credentialId'),
      privateKeyPkcs8: await read('keyValue'),
      publicKeyCose: '', // 认证只需私钥；公钥在注册时随 attestation 给出
      rpId: await read('rpId'),
      userHandle: await read('userHandle'),
      userName: await read('userName'),
      counter,
      creationDate: await read('creationDate'),
    };
  } catch (error) {
    if (error instanceof VaultixError) throw error;
    throw new VaultixError(ERROR_CODES.DECRYPT_FAILED);
  }
}

/** 从 Cipher 的 login.fido2Credentials 里读出所有可解密的凭据 */
export async function credentialsFromCipher(
  cipher: Record<string, unknown>,
  key: Uint8Array,
): Promise<readonly WebAuthnCredential[]> {
  const login = cipher.login;
  if (typeof login !== 'object' || login === null) return [];
  const list = (login as Record<string, unknown>).fido2Credentials;
  if (!Array.isArray(list)) return [];
  const out: WebAuthnCredential[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue;
    try {
      out.push(await decryptCredential(entry as EncryptedFido2Fields, key));
    } catch {
      // 单条损坏不影响其他凭据
    }
  }
  return out;
}
