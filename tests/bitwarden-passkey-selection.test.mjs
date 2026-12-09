/**
 * 多凭据场景的适配器测试：候选枚举脱敏、按选择签名、counter 写回选中的那条。
 * 仍是协议层自洽测试，不替代真实 Bitwarden 服务端验证（见 docs/08）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerCredential } from '../.test-build/src/adapters/bitwarden/webauthn.js';
import {
  encryptCredential,
  decryptCredential,
} from '../.test-build/src/adapters/bitwarden/passkeys.js';
import {
  encryptCipherString,
  decryptCipherString,
} from '../.test-build/src/adapters/bitwarden/crypto.js';
import { createBitwardenAdapter } from '../.test-build/src/adapters/bitwarden/index.js';

const ORIGIN = 'https://example.com';
const RP_ID = 'example.com';
const CHALLENGE = 'bmV3LWNoYWxsZW5nZQ';

function options(name) {
  return {
    challenge: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkw',
    rp: { id: RP_ID, name: 'Example' },
    user: { id: 'dXNlci0xMjM=', name, displayName: name },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    attestation: 'none',
  };
}

test('枚举多个候选后按 opaque 选择签名，counter 只写在被选中的 Cipher', async () => {
  const sym = crypto.getRandomValues(new Uint8Array(64));
  const symmetricKey = Buffer.from(sym).toString('base64');
  const alice = await registerCredential(options('alice@example.com'), ORIGIN);
  const bob = await registerCredential(options('bob@example.com'), ORIGIN);

  const ciphers = new Map();
  for (const [id, label, stored, username] of [
    ['cipher-a', 'Alice 的登录', alice.stored, 'alice@example.com'],
    ['cipher-b', 'Bob 的登录', bob.stored, 'bob@example.com'],
  ]) {
    ciphers.set(id, {
      id,
      name: await encryptCipherString(label, sym),
      login: {
        username: await encryptCipherString(username, sym),
        fido2Credentials: [await encryptCredential(stored, sym)],
      },
    });
  }

  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('/api/sync')) {
      return new Response(
        JSON.stringify({ profile: { key: '2.placeholder' }, ciphers: [...ciphers.values()] }),
        { status: 200 },
      );
    }
    const match = url.match(/\/api\/ciphers\/([^/?]+)/);
    if (match !== null && method === 'GET') {
      return new Response(JSON.stringify(ciphers.get(match[1])), { status: 200 });
    }
    if (match !== null && method === 'PUT') {
      const body = JSON.parse(init.body);
      ciphers.set(match[1], { ...ciphers.get(match[1]), ...body });
      return new Response('{}', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const adapter = createBitwardenAdapter({
      serverUrl: 'https://vault.example.test',
      mode: 'vaultwarden',
      accessToken: 'tk',
      symmetricKey,
    });
    const found = await adapter.listPasskeyCandidates(
      { rpId: RP_ID, challenge: CHALLENGE },
      ORIGIN,
    );
    assert.equal(found.length, 2);
    assert.deepEqual(
      found.map((entry) => entry.username),
      ['alice@example.com', 'bob@example.com'],
    );
    assert.deepEqual(
      found.map((entry) => entry.name),
      ['Alice 的登录', 'Bob 的登录'],
    );
    assert.equal(JSON.stringify(found).includes(alice.stored.privateKeyPkcs8), false);

    // allowCredentials 限定时只展示站点允许的凭据
    const narrowed = await adapter.listPasskeyCandidates(
      {
        rpId: RP_ID,
        challenge: CHALLENGE,
        allowCredentials: [{ type: 'public-key', id: bob.stored.id }],
      },
      ORIGIN,
    );
    assert.equal(narrowed.length, 1);
    assert.equal(narrowed[0].credentialId, bob.stored.id);

    // rpId 与 origin 不匹配时不枚举任何候选，避免跨站索取
    assert.deepEqual(
      await adapter.listPasskeyCandidates({ rpId: 'evil.com', challenge: CHALLENGE }, ORIGIN),
      [],
    );

    const selected = found[1];
    const assertion = await adapter.passkeysGet(
      { rpId: RP_ID, challenge: CHALLENGE },
      ORIGIN,
      selected,
    );
    assert.equal(assertion.errorCode, undefined);
    assert.equal(assertion.id, bob.stored.id, '必须签出被选中的凭据');

    const aliceStored = await decryptCredential(
      ciphers.get('cipher-a').login.fido2Credentials[0],
      sym,
    );
    const bobStored = await decryptCredential(
      ciphers.get('cipher-b').login.fido2Credentials[0],
      sym,
    );
    assert.equal(aliceStored.counter, 0, '未选中的凭据 counter 不应变化');
    assert.equal(bobStored.counter, 1);
    assert.equal(
      await decryptCipherString(ciphers.get('cipher-b').login.fido2Credentials[0].counter, sym),
      '1',
    );

    // 伪造的候选（后端标识不存在）不能签出任何凭据
    const bogus = await adapter.passkeysGet({ rpId: RP_ID, challenge: CHALLENGE }, ORIGIN, {
      ...selected,
      credentialId: 'not-exist',
    });
    assert.deepEqual(bogus, { errorCode: 31 });
  } finally {
    globalThis.fetch = original;
  }
});
