/**
 * T-1/T-2（DEC-014）：条目详情 / 局部更新 —— 纯校验 + Bitwarden 适配器读写保真。
 * 验证点：GET 最新条目解密、patch 局部重加密、未改字段原样透传、缓存失效、401 刷新重试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { coercePatch, toItemDetail } from '../.test-build/src/core/detail.js';
import { createBitwardenAdapter } from '../.test-build/src/adapters/bitwarden/index.js';
import { decryptCipherString } from '../.test-build/src/adapters/bitwarden/crypto.js';
import { isRuntimeMessage, MSG } from '../.test-build/src/shared/messages.js';

const SYMMETRIC_KEY = nodeCrypto.randomBytes(64);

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

function makeAdapter() {
  return createBitwardenAdapter({
    serverUrl: 'https://vault.example.test',
    mode: 'vaultwarden',
    accessToken: 'test-access-token',
    refreshToken: 'rt-1',
    symmetricKey: Buffer.from(SYMMETRIC_KEY).toString('base64'),
  });
}

function originalCipher() {
  return {
    id: 'cipher-1',
    type: 1,
    name: encString('Work Mail'),
    notes: encString('old notes'),
    folderId: 'folder-1',
    organizationId: 'org-1',
    fields: [{ id: 'field-1', name: encString('API'), value: encString('secret'), type: 1 }],
    login: {
      username: encString('old-user'),
      password: encString('old-pass'),
      totp: encString('JBSWY3DPEHPK3PXP'),
      uris: [{ uri: encString('https://mail.example.com'), match: 2 }],
      fido2Credentials: [{ credentialId: 'cred-1', key: encString('fido-key') }],
      autofillOnPageLoad: true,
    },
    revisionDate: '2026-01-01T00:00:00Z',
    creationDate: '2025-01-01T00:00:00Z',
    deletedDate: null,
    permissions: ['read'],
  };
}

test('消息协议登记 GET_ITEM / UPDATE_ITEM（DEC-014）', () => {
  assert.equal(isRuntimeMessage({ type: MSG.GET_ITEM, source: 'bitwarden', id: 'c1' }), true);
  assert.equal(
    isRuntimeMessage({ type: MSG.UPDATE_ITEM, source: 'bitwarden', id: 'c1', patch: {} }),
    true,
  );
  assert.equal(isRuntimeMessage({ type: 'vaultix:unknown' }), false);
});

test('toItemDetail 去掉 meta，并把可选集合归一化', () => {
  const detail = toItemDetail({
    id: 'c1',
    source: 'bitwarden',
    name: 'GitHub',
    username: 'u',
    password: 'p',
    meta: { autofillOnPageLoad: true },
  });
  assert.deepEqual(detail, {
    id: 'c1',
    source: 'bitwarden',
    name: 'GitHub',
    username: 'u',
    password: 'p',
    uris: [],
    customFields: [],
    notes: '',
  });
  assert.equal('meta' in detail, false);
  assert.equal('totp' in detail, false);
});

test('coercePatch 只收敛契约字段并拒绝畸形输入', () => {
  assert.deepEqual(
    coercePatch({
      name: 'N',
      password: 'P',
      totp: null,
      notes: null,
      uris: [{ uri: 'https://a.example', match: 'exact' }, { uri: 'https://b.example' }],
      unknown: 'ignored',
    }),
    {
      name: 'N',
      password: 'P',
      totp: null,
      notes: null,
      uris: [{ uri: 'https://a.example', match: 'exact' }, { uri: 'https://b.example' }],
    },
  );
  assert.deepEqual(coercePatch({ notes: '' }), { notes: '' });
  assert.deepEqual(coercePatch({ uris: [] }), { uris: [] });

  for (const invalid of [
    null,
    [],
    {},
    { unknown: 'x' },
    { name: 123 },
    { notes: 5 },
    { totp: undefined },
    { uris: 'https://a.example' },
    { uris: [{ uri: 'https://a.example', match: 'bogus' }] },
    { uris: [{}] },
  ]) {
    assert.equal(coercePatch(invalid), null, `应拒绝: ${JSON.stringify(invalid)}`);
  }
});

test('getItem 实时读取并解密完整条目（含 TOTP / URI 匹配 / 自定义字段）', async () => {
  const original = globalThis.fetch;
  let seen = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/api/ciphers/cipher-1')) {
      seen += 1;
      return new Response(JSON.stringify(originalCipher()), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const adapter = makeAdapter();
    const item = await adapter.getItem('cipher-1');
    assert.ok(item);
    assert.equal(seen, 1);
    assert.equal(item.id, 'cipher-1');
    assert.equal(item.source, 'bitwarden');
    assert.equal(item.name, 'Work Mail');
    assert.equal(item.username, 'old-user');
    assert.equal(item.password, 'old-pass');
    assert.equal(item.totp, 'JBSWY3DPEHPK3PXP');
    assert.equal(item.notes, 'old notes');
    assert.deepEqual(item.uris, [{ uri: 'https://mail.example.com', match: 'exact' }]);
    assert.deepEqual(item.customFields, [{ name: 'API', value: 'secret', type: 'hidden' }]);
    assert.deepEqual(item.meta, { autofillOnPageLoad: true });
    // 不存在的条目 / 软删除条目返回 null，不抛异常
    assert.equal(await adapter.getItem('missing'), null);
  } finally {
    globalThis.fetch = original;
  }
});

test('updateItem 先 GET 最新条目再局部合并 PUT，未改字段原样透传', async () => {
  const original = globalThis.fetch;
  const source = originalCipher();
  let putBody = null;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/ciphers/cipher-1') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify(source), { status: 200 });
    }
    if (url.includes('/api/ciphers/cipher-1') && init?.method === 'PUT') {
      putBody = JSON.parse(init.body);
      return new Response('{}', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const adapter = makeAdapter();
    const result = await adapter.updateItem('cipher-1', {
      name: 'New Name',
      username: 'new-user',
      password: 'rotated',
      notes: null,
      totp: null,
      uris: [{ uri: 'https://github.com', match: 'exact' }, { uri: 'https://gist.github.com' }],
    });
    assert.deepEqual(result, { ok: true, source: 'bitwarden', id: 'cipher-1', created: false });
    assert.ok(putBody);
    // 服务端只读字段不回传
    assert.equal(putBody.id, undefined);
    assert.equal(putBody.revisionDate, undefined);
    assert.equal(putBody.creationDate, undefined);
    assert.equal(putBody.deletedDate, undefined);
    assert.equal(putBody.permissions, undefined);
    // 未改字段原样透传（仍是原密文）
    assert.equal(putBody.folderId, 'folder-1');
    assert.equal(putBody.organizationId, 'org-1');
    assert.equal(putBody.fields[0].value, source.fields[0].value);
    assert.equal(putBody.login.autofillOnPageLoad, true);
    assert.deepEqual(putBody.login.fido2Credentials, source.login.fido2Credentials);
    // 改动字段重新加密且可解密
    assert.notEqual(putBody.name, 'New Name');
    assert.equal(await decryptCipherString(putBody.name, SYMMETRIC_KEY), 'New Name');
    assert.equal(await decryptCipherString(putBody.login.username, SYMMETRIC_KEY), 'new-user');
    assert.equal(await decryptCipherString(putBody.login.password, SYMMETRIC_KEY), 'rotated');
    // null 清空
    assert.equal(putBody.notes, null);
    assert.equal(putBody.login.totp, null);
    // URI 列表整体替换；match 映射回数字，缺省为 null
    assert.equal(putBody.login.uris.length, 2);
    assert.equal(
      await decryptCipherString(putBody.login.uris[0].uri, SYMMETRIC_KEY),
      'https://github.com',
    );
    assert.equal(putBody.login.uris[0].match, 2);
    assert.equal(
      await decryptCipherString(putBody.login.uris[1].uri, SYMMETRIC_KEY),
      'https://gist.github.com',
    );
    assert.equal(putBody.login.uris[1].match, null);
  } finally {
    globalThis.fetch = original;
  }
});

test('updateItem 只改备注时不重加密登录字段（选择性更新）', async () => {
  const original = globalThis.fetch;
  const source = originalCipher();
  let putBody = null;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/ciphers/cipher-1') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify(source), { status: 200 });
    }
    if (url.includes('/api/ciphers/cipher-1') && init?.method === 'PUT') {
      putBody = JSON.parse(init.body);
      return new Response('{}', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const adapter = makeAdapter();
    const result = await adapter.updateItem('cipher-1', { notes: 'updated notes' });
    assert.equal(result.ok, true);
    assert.ok(putBody);
    assert.equal(putBody.login.username, source.login.username);
    assert.equal(putBody.login.password, source.login.password);
    assert.equal(putBody.login.totp, source.login.totp);
    assert.deepEqual(putBody.login.uris, source.login.uris);
    assert.equal(await decryptCipherString(putBody.notes, SYMMETRIC_KEY), 'updated notes');
  } finally {
    globalThis.fetch = original;
  }
});

test('updateItem 成功后清空列表缓存，下一次列表走新 sync', async () => {
  const original = globalThis.fetch;
  const source = originalCipher();
  let syncCount = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/api/sync')) {
      syncCount += 1;
      return new Response(
        JSON.stringify({
          profile: null,
          ciphers: [
            {
              id: 'cipher-1',
              name: encString(syncCount === 1 ? 'Before Save' : 'After Save'),
              login: { username: encString('u'), password: encString('p') },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/ciphers/cipher-1') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify(source), { status: 200 });
    }
    if (url.includes('/api/ciphers/cipher-1') && init?.method === 'PUT') {
      return new Response('{}', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const adapter = makeAdapter();
    const before = await adapter.listAll();
    assert.equal(before[0].name, 'Before Save');
    assert.equal(syncCount, 1);

    const result = await adapter.updateItem('cipher-1', { name: 'After Save' });
    assert.equal(result.ok, true);

    const after = await adapter.listAll();
    assert.equal(after[0].name, 'After Save');
    assert.equal(syncCount, 2, '写回后必须清空缓存，下一次列表重新 sync');
  } finally {
    globalThis.fetch = original;
  }
});

test('updateItem 失败收敛为 ok:false（不抛异常）', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('boom', { status: 500 });
  try {
    const adapter = makeAdapter();
    const result = await adapter.updateItem('cipher-1', { name: 'Nope' });
    assert.deepEqual(result, { ok: false, source: 'bitwarden' });
  } finally {
    globalThis.fetch = original;
  }
});

test('getItem 遇到 401 时刷新 token 并重试一次', async () => {
  const original = globalThis.fetch;
  let refreshCount = 0;
  let cipherRequests = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/connect/token')) {
      refreshCount += 1;
      return new Response(
        JSON.stringify({ access_token: 'new-token', expires_in: 3600, token_type: 'Bearer' }),
        { status: 200 },
      );
    }
    if (url.includes('/api/ciphers/cipher-1')) {
      cipherRequests += 1;
      const auth = init?.headers?.Authorization ?? '';
      if (auth !== 'Bearer new-token') return new Response('unauthorized', { status: 401 });
      return new Response(JSON.stringify(originalCipher()), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const adapter = makeAdapter();
    const item = await adapter.getItem('cipher-1');
    assert.ok(item);
    assert.equal(item.name, 'Work Mail');
    assert.equal(refreshCount, 1);
    assert.equal(cipherRequests, 2);
    assert.equal(adapter.exportSession().accessToken, 'new-token');
  } finally {
    globalThis.fetch = original;
  }
});
