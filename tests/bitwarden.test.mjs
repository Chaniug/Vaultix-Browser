/**
 * T-1/T-2：Bitwarden 加密链与 Client API 测试向量。
 * 用 Node 标准库独立实现加密侧，验证 WebCrypto 解密侧；覆盖官方云 / Vaultwarden 两种端点配置。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import {
  BitwardenClient,
  createBitwardenAdapter,
  resolveEndpoints,
} from '../.test-build/src/adapters/bitwarden/index.js';
import {
  deriveMasterKey,
  hashMasterPassword,
  stretchMasterKey,
  decryptCipherString,
} from '../.test-build/src/adapters/bitwarden/crypto.js';
import { base64ToBytes } from '../.test-build/src/shared/encoding.js';

const EMAIL = 'alice@example.com';
const PASSWORD = 'correct horse battery staple';
const ITERATIONS = 1000;
const SYMMETRIC_KEY = nodeCrypto.randomBytes(64);
const MASTER_KEY = await deriveMasterKey(EMAIL, PASSWORD, ITERATIONS);

/** Bitwarden HKDF-Expand：以 masterKey 为 PRK，info 为 'enc' / 'mac'，单步 HMAC-SHA256。 */
function hkdfExpand(prk, info) {
  return nodeCrypto
    .createHmac('sha256', prk)
    .update(Buffer.concat([Buffer.from(info, 'utf8'), Buffer.from([0x01])]))
    .digest();
}

function stretched(masterKey) {
  return Buffer.concat([hkdfExpand(masterKey, 'enc'), hkdfExpand(masterKey, 'mac')]);
}

function encString(text, key = SYMMETRIC_KEY) {
  const iv = nodeCrypto.randomBytes(16);
  const cipher = nodeCrypto.createCipheriv('aes-256-cbc', key.subarray(0, 32), iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const mac = nodeCrypto
    .createHmac('sha256', key.subarray(32, 64))
    .update(Buffer.concat([iv, ciphertext]))
    .digest();
  return `2.${iv.toString('base64')}|${ciphertext.toString('base64')}|${mac.toString('base64')}`;
}

function protectedKey(masterKey, symmetricKey) {
  const key = stretched(masterKey);
  const iv = nodeCrypto.randomBytes(16);
  const cipher = nodeCrypto.createCipheriv('aes-256-cbc', key.subarray(0, 32), iv);
  const ciphertext = Buffer.concat([cipher.update(symmetricKey), cipher.final()]);
  const mac = nodeCrypto
    .createHmac('sha256', key.subarray(32, 64))
    .update(Buffer.concat([iv, ciphertext]))
    .digest();
  return `2.${iv.toString('base64')}|${ciphertext.toString('base64')}|${mac.toString('base64')}`;
}

function installFetchStub() {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, init });
    let body = {};
    if (url.includes('/api/accounts/prelogin')) {
      body = { kdf: 0, kdfIterations: ITERATIONS };
    } else if (url.includes('/connect/token')) {
      body = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
    } else if (url.includes('/api/sync')) {
      body = {
        profile: { key: protectedKey(MASTER_KEY, SYMMETRIC_KEY) },
        ciphers: [
          {
            id: 'cipher-1',
            name: encString('Work Mail'),
            login: {
              username: encString('alice'),
              password: encString('p@ssw0rd'),
              totp: encString('123456'),
              uris: [
                {
                  uri: encString('https://mail.example.com'),
                  match: 0,
                },
              ],
            },
            fields: [
              {
                name: encString('Recovery'),
                value: encString('recovery-code'),
                type: 1,
              },
            ],
            notes: encString('primary account'),
          },
          {
            id: 'cipher-2',
            name: encString('Other Site'),
            login: {
              username: encString('bob'),
              password: encString('other-pass'),
              uris: [{ uri: encString('https://other.example.org'), match: 1 }],
            },
          },
        ],
      };
    } else {
      return new Response('not found', { status: 404 });
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return {
    seen,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('PBKDF2 向量与 Node 标准库一致', async () => {
  const expectedMaster = nodeCrypto.pbkdf2Sync(
    PASSWORD,
    EMAIL.toLowerCase(),
    ITERATIONS,
    32,
    'sha256',
  );
  const master = await deriveMasterKey(EMAIL, PASSWORD, ITERATIONS);
  assert.deepEqual([...master], [...expectedMaster]);

  // 拉伸密钥 = HKDF-Expand(masterKey,'enc') || HKDF-Expand(masterKey,'mac')
  const expectedStretched = stretched(expectedMaster);
  const actualStretched = await stretchMasterKey(master);
  assert.deepEqual([...actualStretched], [...expectedStretched]);

  // 认证哈希 = 单轮 PBKDF2(masterKey, 主密码)
  const expectedHash = nodeCrypto
    .pbkdf2Sync(expectedMaster, Buffer.from(PASSWORD, 'utf8'), 1, 32, 'sha256')
    .toString('base64');
  assert.equal(await hashMasterPassword(master, PASSWORD), expectedHash);
});

test('AES-256-CBC + HMAC 字段解密与篡改检测', async () => {
  const plain = 'vaultix-测试';
  const encrypted = encString(plain);
  assert.equal(await decryptCipherString(encrypted, SYMMETRIC_KEY), plain);

  const parts = encrypted.slice(2).split('|');
  const mac = base64ToBytes(parts[2]);
  mac[0] ^= 0xff;
  parts[2] = Buffer.from(mac).toString('base64');
  await assert.rejects(
    () => decryptCipherString(`2.${parts.join('|')}`, SYMMETRIC_KEY),
    (error) => error.code === 'DECRYPT_FAILED',
  );
});

test('登录 → sync → 解密 → URI 匹配（Vaultwarden 配置）', async () => {
  const stub = installFetchStub();
  try {
    const adapter = createBitwardenAdapter({
      serverUrl: 'https://vault.example.test',
      mode: 'vaultwarden',
      email: EMAIL,
      masterPassword: PASSWORD,
      kdfIterations: ITERATIONS,
    });
    assert.equal(adapter.isReady(), false);
    await adapter.login();
    assert.equal(adapter.isReady(), true);

    const items = await adapter.search({
      url: 'https://mail.example.com/login',
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].source, 'bitwarden');
    assert.equal(items[0].name, 'Work Mail');
    assert.equal(items[0].username, 'alice');
    assert.equal(items[0].password, 'p@ssw0rd');
    assert.equal(items[0].totp, '123456');
    assert.equal(items[0].notes, 'primary account');
    assert.equal(items[0].customFields?.[0]?.name, 'Recovery');
    assert.equal(items[0].customFields?.[0]?.type, 'hidden');

    const snapshot = adapter.exportSession();
    assert.ok(snapshot);
    assert.equal(snapshot.accessToken, 'test-access-token');
    assert.equal(base64ToBytes(snapshot.symmetricKey).length, 64);

    const tokenCall = stub.seen.find((entry) => entry.url.includes('/connect/token'));
    const form = new URLSearchParams(tokenCall.init.body);
    assert.equal(form.get('grant_type'), 'password');
    assert.equal(form.get('username'), EMAIL);
    assert.equal(
      form.get('password'),
      nodeCrypto
        .pbkdf2Sync(MASTER_KEY, Buffer.from(PASSWORD, 'utf8'), 1, 32, 'sha256')
        .toString('base64'),
    );

    const syncCall = stub.seen.find((entry) => entry.url.includes('/api/sync'));
    assert.equal(syncCall.url, 'https://vault.example.test/api/sync?excludeDomains=true');
    assert.equal(syncCall.init.headers.Authorization, 'Bearer test-access-token');
  } finally {
    stub.restore();
  }
});

test('TOTP 登录请求使用官方字段名 twoFactorToken / twoFactorProvider', async () => {
  const stub = installFetchStub();
  try {
    const client = new BitwardenClient('https://vault.example.test', 'vaultwarden');
    await client.loginWithPassword(EMAIL, 'auth-hash', '123456');
    const call = stub.seen.find((entry) => entry.url.includes('/connect/token'));
    const form = new URLSearchParams(call.init.body);
    assert.equal(form.get('twoFactorToken'), '123456');
    assert.equal(form.get('twoFactorProvider'), '0');
    assert.equal(form.get('twoFactorRemember'), '0');
    assert.equal(form.has('twoFactorCode'), false);
    assert.equal(form.has('twoFactorMethod'), false);
  } finally {
    stub.restore();
  }
});

test('官方云 / Vaultwarden 端点配置在同一套代码下切换', () => {
  assert.deepEqual(resolveEndpoints('https://vault.bitwarden.com', 'bitwarden.cloud'), {
    apiBase: 'https://api.bitwarden.com',
    identityBase: 'https://identity.bitwarden.com',
    origin: 'https://vault.bitwarden.com',
  });
  assert.deepEqual(resolveEndpoints('https://vault.example.test', 'vaultwarden'), {
    apiBase: 'https://vault.example.test',
    identityBase: 'https://vault.example.test/identity',
    origin: 'https://vault.example.test',
  });
  assert.throws(
    () => resolveEndpoints('http://vault.example.test', 'vaultwarden'),
    (error) => error.code === 'PERMISSION_DENIED',
  );
});

test('会话快照可恢复为就绪适配器（密钥仅内存态）', async () => {
  const stub = installFetchStub();
  try {
    const symmetricKey = Buffer.from(SYMMETRIC_KEY).toString('base64');
    const adapter = createBitwardenAdapter({
      serverUrl: 'https://vault.example.test',
      mode: 'vaultwarden',
      accessToken: 'test-access-token',
      symmetricKey,
    });
    assert.equal(adapter.isReady(), true);
    const items = await adapter.listAll();
    assert.equal(items.length, 2);
  } finally {
    stub.restore();
  }
});

/** 自定义 token 响应的 fetch stub：可模拟 2FA / 错误 / 刷新计数 */
function installTokenStub(tokenResponder) {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, init });
    if (url.includes('/api/accounts/prelogin')) {
      return new Response(JSON.stringify({ kdf: 0, kdfIterations: ITERATIONS }), { status: 200 });
    }
    if (url.includes('/connect/token')) return tokenResponder(new URLSearchParams(init.body), seen);
    return new Response('not found', { status: 404 });
  };
  return { seen, restore: () => (globalThis.fetch = original) };
}

test('2FA 响应解析：新版 two_factor_providers 与旧版数组都能带出方式列表', async () => {
  const { TwoFactorRequiredError } = await import('../.test-build/src/shared/errors.js');
  const stub = installTokenStub(
    () =>
      new Response(
        JSON.stringify({
          error: 'two_factor_required',
          two_factor_providers: { 0: null, 1: 'a***@example.com' },
        }),
        { status: 400 },
      ),
  );
  try {
    const client = new BitwardenClient('https://vault.example.test', 'vaultwarden');
    await assert.rejects(
      () => client.loginWithPassword(EMAIL, 'auth-hash'),
      (error) => {
        assert.ok(error instanceof TwoFactorRequiredError);
        assert.equal(error.code, 'TWO_FACTOR_REQUIRED');
        assert.deepEqual(
          error.providers.map((p) => p.provider),
          [0, 1],
        );
        assert.equal(error.providers[1].hint, 'a***@example.com');
        return true;
      },
    );
  } finally {
    stub.restore();
  }

  const stub2 = installTokenStub(
    () =>
      new Response(JSON.stringify({ error: 'two_factor_required', TwoFactorProviders: [0, 8] }), {
        status: 400,
      }),
  );
  try {
    const client = new BitwardenClient('https://vault.example.test', 'vaultwarden');
    await assert.rejects(
      () => client.loginWithPassword(EMAIL, 'auth-hash'),
      (error) => error.providers?.[1]?.provider === 8,
    );
  } finally {
    stub2.restore();
  }
});

test('服务端明确说用户名或密码错误 → INVALID_CREDENTIALS', async () => {
  const stub = installTokenStub(
    () =>
      new Response(
        JSON.stringify({
          error: 'invalid_grant',
          error_description: 'invalid_username_or_password',
        }),
        { status: 400 },
      ),
  );
  try {
    const client = new BitwardenClient('https://vault.example.test', 'vaultwarden');
    await assert.rejects(
      () => client.loginWithPassword(EMAIL, 'bad-hash'),
      (error) => error.code === 'INVALID_CREDENTIALS',
    );
  } finally {
    stub.restore();
  }
});

test('说不清原因的 400 → TOKEN_REJECTED，不再误报密码错误', async () => {
  const stub = installTokenStub(
    () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
  );
  try {
    const client = new BitwardenClient('https://vault.example.test', 'vaultwarden');
    await assert.rejects(
      () => client.loginWithPassword(EMAIL, 'bad-hash'),
      (error) => error.code === 'TOKEN_REJECTED',
    );
  } finally {
    stub.restore();
  }
});

test('指定 2FA provider 与记住本机时字段正确', async () => {
  const stub = installTokenStub(
    () =>
      new Response(JSON.stringify({ access_token: 't', expires_in: 3600, token_type: 'Bearer' }), {
        status: 200,
      }),
  );
  try {
    const client = new BitwardenClient('https://vault.example.test', 'vaultwarden');
    await client.loginWithPassword(EMAIL, 'auth-hash', {
      code: '999999',
      provider: 1,
      remember: true,
    });
    const call = stub.seen.find((entry) => entry.url.includes('/connect/token'));
    const form = new URLSearchParams(call.init.body);
    assert.equal(form.get('twoFactorProvider'), '1');
    assert.equal(form.get('twoFactorRemember'), '1');
    assert.equal(form.get('twoFactorToken'), '999999');
  } finally {
    stub.restore();
  }
});

test('Argon2 KDF 明确报 UNSUPPORTED_KDF', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ kdf: 1, kdfIterations: 3, kdfMemory: 64 }), { status: 200 });
  try {
    const client = new BitwardenClient('https://vault.example.test', 'vaultwarden');
    await assert.rejects(
      () => client.prelogin(EMAIL),
      (error) => error.code === 'UNSUPPORTED_KDF',
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('sync 收到 401（token 提前失效）时刷新一次并重试成功', async () => {
  const original = globalThis.fetch;
  let syncCount = 0;
  let refreshCount = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const form = init?.body ? new URLSearchParams(init.body) : null;
    if (url.includes('/api/accounts/prelogin'))
      return new Response(JSON.stringify({ kdf: 0, kdfIterations: ITERATIONS }), { status: 200 });
    if (url.includes('/connect/token') && form?.get('grant_type') === 'password')
      return new Response(
        JSON.stringify({
          access_token: 'old-token',
          refresh_token: 'rt-1',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
        { status: 200 },
      );
    if (url.includes('/connect/token') && form?.get('grant_type') === 'refresh_token') {
      refreshCount += 1;
      return new Response(
        JSON.stringify({ access_token: 'new-token', expires_in: 3600, token_type: 'Bearer' }),
        { status: 200 },
      );
    }
    if (url.includes('/api/sync')) {
      syncCount += 1;
      if (syncCount === 1) return new Response('unauthorized', { status: 401 });
      return new Response(
        JSON.stringify({
          profile: { key: protectedKey(MASTER_KEY, SYMMETRIC_KEY) },
          ciphers: [
            {
              id: 'c1',
              name: encString('After Refresh'),
              login: {
                username: encString('u'),
                password: encString('p'),
                uris: [{ uri: encString('https://a.example.com'), match: 0 }],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };
  try {
    // 从会话快照恢复：跳过 login 内部的 sync，让第一次 sync 就命中 401 的场景可控
    const adapter = createBitwardenAdapter({
      serverUrl: 'https://vault.example.test',
      mode: 'vaultwarden',
      accessToken: 'old-token',
      refreshToken: 'rt-1',
      symmetricKey: Buffer.from(SYMMETRIC_KEY).toString('base64'),
    });
    const items = await adapter.search({ url: 'https://a.example.com' });
    assert.equal(items.length, 1);
    assert.equal(items[0].name, 'After Refresh');
    assert.equal(refreshCount, 1);
    assert.equal(syncCount, 2);
    assert.equal(adapter.exportSession().accessToken, 'new-token');
  } finally {
    globalThis.fetch = original;
  }
});

test('更新 Cipher 时保留 TOTP / 自定义字段 / 文件夹 / 组织 / URI 匹配策略', async () => {
  const original = globalThis.fetch;
  let putBody = null;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/ciphers/cipher-1') && (init?.method ?? 'GET') === 'GET') {
      return new Response(
        JSON.stringify({
          id: 'cipher-1',
          type: 1,
          name: encString('Work Mail'),
          notes: encString('keep me'),
          folderId: 'folder-1',
          organizationId: 'org-1',
          fields: [{ name: encString('API'), value: encString('secret'), type: 1 }],
          login: {
            username: encString('old-user'),
            password: encString('old-pass'),
            totp: encString('JBSWY3DPEHPK3PXP'),
            uris: [{ uri: encString('https://mail.example.com'), match: 2 }],
          },
          revisionDate: '2026-01-01T00:00:00Z',
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/ciphers/cipher-1') && init?.method === 'PUT') {
      putBody = JSON.parse(init.body);
      return new Response('{}', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const adapter = createBitwardenAdapter({
      serverUrl: 'https://vault.example.test',
      mode: 'vaultwarden',
      accessToken: 'test-access-token',
      symmetricKey: Buffer.from(SYMMETRIC_KEY).toString('base64'),
    });
    const result = await adapter.save({
      url: 'https://mail.example.com/login',
      username: 'new-user',
      password: 'rotated',
      uuid: 'cipher-1',
    });
    assert.equal(result.ok, true);
    assert.equal(result.created, false);
    assert.ok(putBody);
    assert.equal(putBody.id, 'cipher-1');
    assert.equal(putBody.folderId, 'folder-1');
    assert.equal(putBody.organizationId, 'org-1');
    assert.equal(putBody.fields.length, 1);
    assert.equal(putBody.login.uris[0].match, 2);
    assert.equal(putBody.revisionDate, undefined);
    // 新用户名/密码确实是重新加密后的密文（不再是原文）
    assert.notEqual(putBody.login.username, 'new-user');
    assert.notEqual(putBody.login.password, 'rotated');
    assert.equal(await decryptCipherString(putBody.login.username, SYMMETRIC_KEY), 'new-user');
    assert.equal(await decryptCipherString(putBody.login.password, SYMMETRIC_KEY), 'rotated');
    // 保留的字段仍是有效密文
    assert.equal(await decryptCipherString(putBody.notes, SYMMETRIC_KEY), 'keep me');
    assert.equal(await decryptCipherString(putBody.login.totp, SYMMETRIC_KEY), 'JBSWY3DPEHPK3PXP');
  } finally {
    globalThis.fetch = original;
  }
});
