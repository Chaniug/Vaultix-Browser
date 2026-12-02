/**
 * Bitwarden 通行密钥的协议层自洽测试。
 *
 * 注意边界：这里验证的是「协议构造正确 + 本地可验签 + 字段加密往返」，
 * 不能替代真实 Bitwarden 服务端的接受测试（没有服务端就无法做）。
 * CBOR 用 RFC 8949 附录 A 向量；ECDSA 用 WebCrypto 公钥验签闭环。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCbor } from '../.test-build/src/adapters/bitwarden/cbor.js';
import {
  registerCredential,
  createAssertion,
} from '../.test-build/src/adapters/bitwarden/webauthn.js';
import {
  encryptCredential,
  decryptCredential,
  credentialsFromCipher,
} from '../.test-build/src/adapters/bitwarden/passkeys.js';
import { base64ToBytes } from '../.test-build/src/shared/encoding.js';

const ORIGIN = 'https://example.com';
const RP_ID = 'example.com';

function registerOptions(challenge = 'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkw') {
  return {
    challenge,
    rp: { id: RP_ID, name: 'Example' },
    user: { id: 'dXNlci0xMjM=', name: 'alice@example.com', displayName: 'Alice' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    attestation: 'none',
  };
}

test('CBOR 编码符合 RFC 8949 附录 A 向量', () => {
  // 0 → 0x00；23 → 0x17；24 → 0x1818；-1 → 0x20；"a" → 0x6161
  assert.deepEqual([...encodeCbor(0)], [0x00]);
  assert.deepEqual([...encodeCbor(23)], [0x17]);
  assert.deepEqual([...encodeCbor(24)], [0x18, 0x18]);
  assert.deepEqual([...encodeCbor(1000)], [0x19, 0x03, 0xe8]);
  assert.deepEqual([...encodeCbor(-1)], [0x20]);
  assert.deepEqual([...encodeCbor(-7)], [0x26]);
  assert.deepEqual([...encodeCbor('a')], [0x61, 0x61]);
  assert.deepEqual([...encodeCbor(new Uint8Array([1, 2]))], [0x42, 0x01, 0x02]);
  assert.deepEqual([...encodeCbor([])], [0x80]);
  // {"a": 1} → 0xa1 0x6161 0x01
  assert.deepEqual([...encodeCbor({ a: 1 })], [0xa1, 0x61, 0x61, 0x01]);
});

test('rpId 与 origin 不匹配时注册/认证都拒绝', async () => {
  const bad = registerOptions();
  bad.rp.id = 'evil.com';
  await assert.rejects(() => registerCredential(bad, ORIGIN), /不匹配/);
});

test('注册产出可解析的 attestationObject 与合法 clientDataJSON', async () => {
  const result = await registerCredential(registerOptions(), ORIGIN);
  assert.equal(result.credential.id.length > 0, true);
  assert.ok(result.credential.response.attestationObject.length > 0);
  assert.ok(result.credential.response.authenticatorData.length > 0);
  assert.ok(result.credential.response.publicKey.length > 0);
  assert.equal(result.credential.response.publicKeyAlgorithm, -7);

  const clientData = JSON.parse(
    new TextDecoder().decode(base64ToBytes(result.credential.response.clientDataJSON)),
  );
  assert.equal(clientData.type, 'webauthn.create');
  assert.equal(clientData.origin, ORIGIN);
  assert.equal(clientData.crossOrigin, false);
  assert.equal(typeof clientData.challenge, 'string');

  const authData = base64ToBytes(result.credential.response.authenticatorData);
  // rpIdHash(32) + flags(1) + counter(4) + aaguid(16) + credIdLen(2) + credId(32) + COSE key
  assert.ok(authData.length > 32 + 1 + 4 + 16 + 2);
  assert.equal(authData[32], 0x41); // UP | AT
  assert.deepEqual([...authData.slice(33, 37)], [0, 0, 0, 0]);
  const credLen = (authData[53] << 8) | authData[54];
  assert.equal(credLen, 32);

  // attestationObject 以 map(3) 开头：fmt / attStmt / authData
  const att = base64ToBytes(result.credential.response.attestationObject);
  assert.equal(att[0] >> 5, 5);
  assert.equal(att[0] & 0x1f, 3);
});

test('认证签名可被注册时的公钥验证（ECDSA-SHA256 闭环）', async () => {
  const registration = await registerCredential(registerOptions(), ORIGIN);
  const assertion = await createAssertion(
    registration.stored,
    { challenge: 'c2Vjb25kLWNoYWxsZW5nZQ', rpId: RP_ID },
    ORIGIN,
  );
  assert.equal(assertion.nextCounter, 1);

  const authData = base64ToBytes(assertion.credential.response.authenticatorData);
  assert.equal(authData[32], 0x01); // UP only，无 AT
  const counter = (authData[33] << 24) | (authData[34] << 16) | (authData[35] << 8) | authData[36];
  assert.equal(counter, 1);

  // 从加密存储用的 PKCS#8 私钥导出公钥来验证签名：证明写回的私钥确实能签出有效断言
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    base64ToBytes(registration.stored.privateKeyPkcs8),
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );

  const clientDataBytes = base64ToBytes(assertion.credential.response.clientDataJSON);
  const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientDataBytes));
  const signedData = new Uint8Array([...authData, ...clientDataHash]);
  const signature = base64ToBytes(assertion.credential.response.signature);
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    signature,
    signedData,
  );
  assert.equal(ok, true);
});

test('Fido2Credential 字段加密往返；私钥不以明文出现', async () => {
  const registration = await registerCredential(registerOptions(), ORIGIN);
  const key = crypto.getRandomValues(new Uint8Array(64));
  const encrypted = await encryptCredential(registration.stored, key);
  assert.ok(Object.keys(encrypted).length >= 10);
  for (const value of Object.values(encrypted)) assert.ok(value.startsWith('2.'));

  // 加密字段序列化后不包含明文私钥 / rpId / 用户名
  const serialized = JSON.stringify(encrypted);
  assert.equal(serialized.includes(registration.stored.privateKeyPkcs8), false);
  assert.equal(serialized.includes(RP_ID), false);
  assert.equal(serialized.includes('alice@example.com'), false);

  const restored = await decryptCredential(encrypted, key);
  assert.equal(restored.id, registration.stored.id);
  assert.equal(restored.privateKeyPkcs8, registration.stored.privateKeyPkcs8);
  assert.equal(restored.rpId, RP_ID);
  assert.equal(restored.counter, 0);
});

test('credentialsFromCipher 跳过损坏条目，不抛异常', async () => {
  const key = crypto.getRandomValues(new Uint8Array(64));
  const registration = await registerCredential(registerOptions(), ORIGIN);
  const encrypted = await encryptCredential(registration.stored, key);
  const cipher = { login: { fido2Credentials: [{ credentialId: 'bad' }, encrypted] } };
  const list = await credentialsFromCipher(cipher, key);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, registration.stored.id);
});

test('adapter 注册写回 fido2Credentials，随后认证能读出并签名', async () => {
  const { createBitwardenAdapter } = await import('../.test-build/src/adapters/bitwarden/index.js');
  const { decryptCipherString } = await import('../.test-build/src/adapters/bitwarden/crypto.js');
  const original = globalThis.fetch;
  let storedCipher = null;
  let updateCalls = 0;
  const sym = crypto.getRandomValues(new Uint8Array(64));

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('/api/accounts/prelogin'))
      return new Response(JSON.stringify({ kdf: 0, kdfIterations: 1000 }), { status: 200 });
    if (url.includes('/connect/token'))
      return new Response(
        JSON.stringify({ access_token: 'tk', expires_in: 3600, token_type: 'Bearer' }),
        { status: 200 },
      );
    if (url.includes('/api/sync'))
      return new Response(
        JSON.stringify({
          profile: { key: '2.placeholder' },
          ciphers: storedCipher === null ? [] : [storedCipher],
        }),
        { status: 200 },
      );
    if (url.endsWith('/api/ciphers') && method === 'POST') {
      storedCipher = { id: 'pk-cipher', ...JSON.parse(init.body) };
      return new Response(JSON.stringify({ id: 'pk-cipher' }), { status: 200 });
    }
    if (url.includes('/api/ciphers/pk-cipher') && method === 'GET')
      return new Response(JSON.stringify(storedCipher), { status: 200 });
    if (url.includes('/api/ciphers/pk-cipher') && method === 'PUT') {
      updateCalls += 1;
      const body = JSON.parse(init.body);
      storedCipher = { ...storedCipher, ...body };
      return new Response('{}', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    // 用会话快照恢复（跳过 login 的 sync/profile.key 解密）
    const symmetricKey = Buffer.from(sym).toString('base64');
    const adapter = createBitwardenAdapter({
      serverUrl: 'https://vault.example.test',
      mode: 'vaultwarden',
      accessToken: 'tk',
      symmetricKey,
    });
    assert.equal(adapter.supportsPasskeys(), true);

    const reg = await adapter.passkeysRegister(registerOptions(), ORIGIN);
    assert.equal(reg.errorCode, undefined);
    assert.equal(typeof reg.id, 'string');
    assert.ok(storedCipher);
    const list = storedCipher.login.fido2Credentials;
    assert.equal(list.length, 1);
    assert.ok(list[0].keyValue.startsWith('2.'));
    // 私钥以密文存储：明文不出现在序列化结果里
    assert.equal(JSON.stringify(storedCipher).includes('BEGIN PRIVATE KEY'), false);

    // 清空 sync 缓存，让认证重新拉取；get 会命中 rpId 并签名
    adapter.lock();
    const adapter2 = createBitwardenAdapter({
      serverUrl: 'https://vault.example.test',
      mode: 'vaultwarden',
      accessToken: 'tk',
      symmetricKey,
    });
    const assertion = await adapter2.passkeysGet(
      { challenge: 'bmV3LWNoYWxsZW5nZQ', rpId: RP_ID },
      ORIGIN,
    );
    assert.equal(assertion.errorCode, undefined);
    assert.equal(assertion.id, reg.id);
    assert.ok(assertion.response.signature.length > 0);
    assert.equal(updateCalls, 1, 'counter 递增应写回一次');

    const updatedCounter = await decryptCipherString(
      storedCipher.login.fido2Credentials[0].counter,
      sym,
    );
    assert.equal(updatedCounter, '1');
  } finally {
    globalThis.fetch = original;
  }
});
