/**
 * 「记住登录」（DEC-012）：登录后导出可落盘的密文材料，
 * 新实例只凭主密码即可解锁（免 2FA、免密码授权）；主密码不对必须失败。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { BitwardenAdapter } from '../.test-build/src/adapters/bitwarden/adapter.js';

const EMAIL = 'user@example.com';
const PASSWORD = 'correct horse battery staple';
const ITERATIONS = 100_000;

function pbkdf2(password, salt, iterations) {
  return new Uint8Array(
    nodeCrypto.pbkdf2Sync(Buffer.from(password), Buffer.from(salt), iterations, 32, 'sha256'),
  );
}

/** 与适配器一致的 HKDF-Expand 单步 */
function hkdfExpand(prk, info) {
  return new Uint8Array(
    nodeCrypto
      .createHmac('sha256', Buffer.from(prk))
      .update(Buffer.concat([Buffer.from(info), Buffer.from([1])]))
      .digest(),
  );
}

const masterKey = pbkdf2(PASSWORD, EMAIL.toLowerCase(), ITERATIONS);
const stretched = new Uint8Array([
  ...hkdfExpand(masterKey, 'enc'),
  ...hkdfExpand(masterKey, 'mac'),
]);
const SYMMETRIC_KEY = nodeCrypto.randomBytes(64);

function encString(plain, key) {
  const iv = nodeCrypto.randomBytes(16);
  const cipher = nodeCrypto.createCipheriv('aes-256-cbc', key.subarray(0, 32), iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const mac = nodeCrypto
    .createHmac('sha256', key.subarray(32, 64))
    .update(Buffer.concat([iv, ciphertext]))
    .digest();
  return `2.${iv.toString('base64')}|${ciphertext.toString('base64')}|${mac.toString('base64')}`;
}

const PROTECTED_KEY = encString(SYMMETRIC_KEY, stretched);

function installStub() {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, body: init?.body ?? null });
    if (url.includes('/accounts/prelogin')) {
      return new Response(JSON.stringify({ kdf: 0, kdfIterations: ITERATIONS }), { status: 200 });
    }
    if (url.includes('/connect/token')) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const grant = form.get('grant_type');
      return new Response(
        JSON.stringify({
          access_token: grant === 'refresh_token' ? 'access-2' : 'access-1',
          refresh_token: grant === 'refresh_token' ? 'refresh-2' : 'refresh-1',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/sync')) {
      return new Response(JSON.stringify({ profile: { key: PROTECTED_KEY }, ciphers: [] }), {
        status: 200,
      });
    }
    return new Response('not found', { status: 404 });
  };
  return {
    seen,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const config = (extra = {}) => ({
  serverUrl: 'https://vault.example.test',
  mode: 'vaultwarden',
  email: EMAIL,
  ...extra,
});

test('登录后导出密文材料，新实例凭主密码即可解锁（不重走密码授权）', async () => {
  const stub = installStub();
  try {
    const first = new BitwardenAdapter(config({ masterPassword: PASSWORD }));
    await first.login();
    const remembered = first.exportRemembered();
    assert.ok(remembered, '应导出记住登录材料');
    assert.ok(remembered.protectedKey.length > 0);
    // 落盘内容必须是密文，不能出现明文 refresh token
    assert.equal(remembered.refreshTokenEnc.includes('refresh-1'), false);

    const second = new BitwardenAdapter(config());
    await second.unlockRemembered(remembered, PASSWORD);
    assert.equal(second.isReady(), true);
    // 解锁走的是 refresh_token 授权，不是密码授权
    const tokenRequests = stub.seen.filter((entry) => entry.url.includes('/connect/token'));
    const last = new URLSearchParams(String(tokenRequests.at(-1)?.body ?? ''));
    assert.equal(last.get('grant_type'), 'refresh_token');
  } finally {
    stub.restore();
  }
});

test('主密码不对时解锁必须失败，不能退化成「当作已登录」', async () => {
  const stub = installStub();
  try {
    const first = new BitwardenAdapter(config({ masterPassword: PASSWORD }));
    await first.login();
    const remembered = first.exportRemembered();
    assert.ok(remembered);

    const second = new BitwardenAdapter(config());
    await assert.rejects(
      () => second.unlockRemembered(remembered, 'wrong-password'),
      (error) => error.code === 'DECRYPT_FAILED',
    );
    assert.equal(second.isReady(), false);
  } finally {
    stub.restore();
  }
});

test('锁定后内存里的派生材料一并清掉', async () => {
  const stub = installStub();
  try {
    const adapter = new BitwardenAdapter(config({ masterPassword: PASSWORD }));
    await adapter.login();
    assert.ok(adapter.exportRemembered());
    adapter.lock();
    assert.equal(adapter.exportRemembered(), null);
    assert.equal(adapter.isReady(), false);
  } finally {
    stub.restore();
  }
});

test('PIN 解封出的材料可恢复会话，全程无需主密码', async () => {
  const stub = installStub();
  try {
    const adapter = new BitwardenAdapter(config());
    const nextRefresh = await adapter.unlockWithPinMaterial({
      symmetricKey: SYMMETRIC_KEY.toString('base64'),
      refreshToken: 'refresh-1',
    });
    assert.equal(adapter.isReady(), true);
    assert.equal(nextRefresh, 'refresh-2');
    const tokenRequests = stub.seen.filter((entry) => entry.url.includes('/connect/token'));
    assert.equal(tokenRequests.length, 1);
    assert.equal(
      new URLSearchParams(String(tokenRequests[0].body)).get('grant_type'),
      'refresh_token',
    );
    const session = adapter.exportSession();
    assert.ok(session);
    assert.equal(session.symmetricKey, SYMMETRIC_KEY.toString('base64'));
  } finally {
    stub.restore();
  }
});

test('PIN 材料损坏时解锁必须失败', async () => {
  const stub = installStub();
  try {
    const adapter = new BitwardenAdapter(config());
    await assert.rejects(
      () => adapter.unlockWithPinMaterial({ symmetricKey: 'AAAA', refreshToken: 'refresh-1' }),
      (error) => error.code === 'DECRYPT_FAILED',
    );
    assert.equal(adapter.isReady(), false);
  } finally {
    stub.restore();
  }
});
