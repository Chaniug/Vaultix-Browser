/**
 * Bitwarden 通行密钥的 WebAuthn 密码学核心（协议重实现，L-3）。
 *
 * 与 KeePassXC 路线不同：Bitwarden 没有外部进程替我们做密码学，扩展必须自己
 * 生成 ECDSA P-256 密钥对、构造 authenticatorData / attestationObject、签名断言，
 * 并把私钥按 Bitwarden Fido2Credential 格式加密写回 Cipher。
 *
 * 输入：content 已序列化的 WebAuthn 选项（二进制→base64url）+ 可信 origin。
 * 输出：PublicKeyCredential 形状（二进制→标准 base64，provider 能解码）。
 * 私钥 DER 与凭据元数据交给调用方加密存储，本模块不碰存储，便于单测。
 *
 * 重要：本模块只做协议构造与本地自洽验证。没有真实 Bitwarden 服务端时，
 * 无法证明站点会接受这些响应——见 docs/08 的边界说明。
 */
import { base64ToBytes, bytesToBase64, utf8ToBytes } from '../../shared/encoding.js';
import { encodeCbor } from './cbor.js';

const COSE_ALG_ES256 = -7;
const AAGUID = new Uint8Array(16); // "none" attestation：全零 AAGUID
const FLAGS_ATTESTATION = 0x41; // UP(0x01) | AT(0x40)
const FLAGS_ASSERTION = 0x01; // UP only

export interface WebAuthnCredential {
  /** base64url 凭据 ID（页面可见） */
  readonly id: string;
  /** PKCS#8 DER 私钥，标准 base64（调用方加密后存入 Cipher.keyValue） */
  readonly privateKeyPkcs8: string;
  /** COSE 公钥（字节），用于 getPublicKey()；标准 base64 */
  readonly publicKeyCose: string;
  readonly rpId: string;
  readonly userHandle: string;
  readonly userName: string;
  readonly counter: number;
  readonly creationDate: string;
}

export interface RegistrationResult {
  readonly credential: {
    readonly id: string;
    readonly response: {
      readonly clientDataJSON: string;
      readonly attestationObject: string;
      readonly authenticatorData: string;
      readonly publicKey: string;
      readonly publicKeyAlgorithm: number;
    };
  };
  readonly stored: WebAuthnCredential;
}

export interface AssertionResult {
  readonly credential: {
    readonly id: string;
    readonly response: {
      readonly clientDataJSON: string;
      readonly authenticatorData: string;
      readonly signature: string;
      readonly userHandle: string;
    };
  };
  readonly nextCounter: number;
}

function bufferSource(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bufferSource(bytes)));
}

function uint32be(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

/** rpId 必须能由 origin 派生（eTLD+1 的简化：rpId 是 origin.hostname 或其父域） */
export function rpIdMatchesOrigin(rpId: string, origin: string): boolean {
  if (rpId.length === 0) return false;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    const id = rpId.toLowerCase();
    return host === id || host.endsWith(`.${id}`);
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** clientDataJSON：challenge 原样使用（content 已转 base64url），origin 来自可信 sender */
function buildClientDataJson(
  type: 'webauthn.create' | 'webauthn.get',
  challenge: string,
  origin: string,
): string {
  return JSON.stringify({ type, challenge, origin, crossOrigin: false });
}

/**
 * authenticatorData = rpIdHash(32) || flags(1) || signCount(4) [|| attestedCredentialData]
 * attestedCredentialData = aaguid(16) || credIdLen(2) || credId || COSE public key
 */
async function buildAuthenticatorData(
  rpId: string,
  flags: number,
  counter: number,
  attested?: { readonly id: Uint8Array; readonly cose: Uint8Array },
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [
    await sha256(utf8ToBytes(rpId)),
    new Uint8Array([flags]),
    uint32be(counter),
  ];
  if (attested !== undefined) {
    parts.push(
      AAGUID,
      new Uint8Array([(attested.id.length >> 8) & 0xff, attested.id.length & 0xff]),
      attested.id,
      attested.cose,
    );
  }
  return concat(parts);
}

/** COSE_Key(EC2, ES256, P-256)：{1:2, 3:-7, -1:1, -2:x, -3:y} */
function coseKey(publicKeyJwk: JsonWebKey, kty: number, alg: number, crv: number): Uint8Array {
  if (typeof publicKeyJwk.x !== 'string' || typeof publicKeyJwk.y !== 'string') {
    throw new Error('WebAuthn: JWK 缺少 x/y');
  }
  const map = new Map<number, number | Uint8Array>([
    [1, kty],
    [3, alg],
    [-1, crv],
    [-2, base64ToBytes(publicKeyJwk.x)],
    [-3, base64ToBytes(publicKeyJwk.y)],
  ]);
  return encodeCbor(map);
}

function generateCredentialId(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 注册：生成 P-256 密钥对，构造带 attestation 的凭据响应，并给出待加密存储的私钥。
 */
export async function registerCredential(
  publicKeyOptions: Record<string, unknown>,
  origin: string,
): Promise<RegistrationResult> {
  const rp = asRecord(publicKeyOptions.rp);
  const rpId = rp === null ? undefined : readString(rp, 'id');
  const challenge = readString(publicKeyOptions, 'challenge');
  if (rpId === undefined || challenge === undefined)
    throw new Error('WebAuthn: register 缺少 rp.id / challenge');
  if (!rpIdMatchesOrigin(rpId, origin)) throw new Error('WebAuthn: rpId 与 origin 不匹配');

  const keyPair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await globalThis.crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const pkcs8 = await globalThis.crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
  const credentialId = generateCredentialId();
  const cose = coseKey(jwk, 2, COSE_ALG_ES256, 1);

  const authData = await buildAuthenticatorData(rpId, FLAGS_ATTESTATION, 0, {
    id: credentialId,
    cose,
  });
  // fmt="none"：attStmt 为空 map，attestationObject 不含签名
  const attestationObject = encodeCbor({
    fmt: 'none',
    attStmt: new Map(),
    authData,
  });
  const clientDataJSON = buildClientDataJson('webauthn.create', challenge, origin);
  const user = asRecord(publicKeyOptions.user);
  const userHandle = user === null ? undefined : readString(user, 'id');

  return {
    credential: {
      id: bytesToBase64Url(credentialId),
      response: {
        clientDataJSON: bytesToBase64(utf8ToBytes(clientDataJSON)),
        attestationObject: bytesToBase64(attestationObject),
        authenticatorData: bytesToBase64(authData),
        publicKey: bytesToBase64(cose),
        publicKeyAlgorithm: COSE_ALG_ES256,
      },
    },
    stored: {
      id: bytesToBase64Url(credentialId),
      privateKeyPkcs8: bytesToBase64(new Uint8Array(pkcs8)),
      publicKeyCose: bytesToBase64(cose),
      rpId,
      userHandle: userHandle ?? '',
      userName: user === null ? '' : (readString(user, 'name') ?? ''),
      counter: 0,
      creationDate: new Date().toISOString(),
    },
  };
}

/**
 * 认证：用加密存储的 PKCS#8 私钥对 authenticatorData || SHA256(clientDataJSON) 签名。
 * signature 是 ECDSA-SHA256 的 DER 编码（与 WebAuthn 要求一致）。
 */
export async function createAssertion(
  stored: WebAuthnCredential,
  publicKeyOptions: Record<string, unknown>,
  origin: string,
): Promise<AssertionResult> {
  const challenge = readString(publicKeyOptions, 'challenge');
  if (challenge === undefined) throw new Error('WebAuthn: get 缺少 challenge');
  if (!rpIdMatchesOrigin(stored.rpId, origin)) throw new Error('WebAuthn: rpId 与 origin 不匹配');

  const nextCounter = stored.counter + 1;
  const authData = await buildAuthenticatorData(stored.rpId, FLAGS_ASSERTION, nextCounter);
  const clientDataJSON = buildClientDataJson('webauthn.get', challenge, origin);
  const clientDataHash = await sha256(utf8ToBytes(clientDataJSON));
  const signedData = concat([authData, clientDataHash]);

  const privateKey = await globalThis.crypto.subtle.importKey(
    'pkcs8',
    bufferSource(base64ToBytes(stored.privateKeyPkcs8)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await globalThis.crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      bufferSource(signedData),
    ),
  );

  return {
    credential: {
      id: stored.id,
      response: {
        clientDataJSON: bytesToBase64(utf8ToBytes(clientDataJSON)),
        authenticatorData: bytesToBase64(authData),
        signature: bytesToBase64(signature),
        userHandle:
          stored.userHandle.length > 0 ? bytesToBase64(utf8ToBytes(stored.userHandle)) : '',
      },
    },
    nextCounter,
  };
}
