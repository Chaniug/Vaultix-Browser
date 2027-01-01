/**
 * T-1 KeePassRPC 协议测试向量：用内存中的模拟 KeePassXC 服务端完成真实 NaCl 加解密往返。
 * 覆盖握手、配对、get-logins、get-totp、nonce 校验与错误码容错。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import { createKeePassRpcAdapter } from '../.test-build/src/adapters/keepassrpc/index.js';
import {
  base64ToBytes,
  bytesToBase64,
  incrementNonce,
  utf8ToBytes,
  bytesToUtf8,
} from '../.test-build/src/shared/encoding.js';

const HOST_KEY = nacl.box.keyPair();
const CLIENT_ID = bytesToBase64(nacl.randomBytes(24));

class MockNativeTransport {
  constructor({
    nonceMismatch = false,
    noMatch = false,
    version = '2.8.0',
    databaseLocked = false,
  } = {}) {
    this.connected = false;
    this.clientPublicKey = null;
    this.nonceMismatch = nonceMismatch;
    this.noMatch = noMatch;
    this.version = version;
    this.databaseLocked = databaseLocked;
    this.actions = [];
    this.requests = [];
    this.triggerUnlocks = [];
    /** 设为非空时，通行密钥请求返回未加密的外层错误（实测 2.8.0 的形态） */
    this.passkeyOuterError = null;
    /** 最近一次 set-login 的内层请求 */
    this.lastSetLogin = null;
    /** 模拟桌面端取消更新 / 条目无变化：加密响应 success=true，但内层 error='error' */
    this.setLoginError = false;
  }

  async connect() {
    this.connected = true;
  }

  disconnect() {
    this.connected = false;
  }

  async send(message) {
    const action = message.action;
    if (this.passkeyOuterError !== null && action.startsWith('passkeys-')) {
      return { action, ...this.passkeyOuterError };
    }
    if (action === 'change-public-keys') {
      this.clientPublicKey = base64ToBytes(message.publicKey);
      return {
        action,
        publicKey: bytesToBase64(HOST_KEY.publicKey),
        success: 'true',
        nonce: message.nonce,
        clientID: message.clientID,
        version: this.version,
      };
    }

    const nonce = base64ToBytes(message.nonce);
    const opened = nacl.box.open(
      base64ToBytes(message.message),
      nonce,
      this.clientPublicKey,
      HOST_KEY.secretKey,
    );
    assert.ok(opened, '请求必须能被 host 私钥解开');
    const request = JSON.parse(bytesToUtf8(opened));
    this.actions.push(request.action);
    this.requests.push(request);
    if (message.triggerUnlock === 'true') this.triggerUnlocks.push(request.action);

    let payload;
    if (request.action === 'get-logins') {
      payload = this.noMatch
        ? { success: 'false', errorCode: 15, error: 'no logins found' }
        : {
            success: 'true',
            count: '2',
            entries: [
              {
                uuid: 'entry-uuid-1',
                name: 'Work Mail',
                login: 'alice',
                password: 's3cret',
                expired: 'false',
                // 空串：KeePassXC 明确表示没有内联码，必须继续按 uuid 探测
                totp: '',
              },
              {
                uuid: 'entry-uuid-2',
                name: 'Old Mail',
                login: 'bob',
                password: 'old-pass',
                expired: 'true',
                totp: '111111',
              },
            ],
            hash: 'aabbccdd',
            version: '2.7.10',
          };
    } else if (request.action === 'get-totp') {
      payload = { success: 'true', totp: '654321', version: '2.7.10' };
    } else if (request.action === 'set-login') {
      this.lastSetLogin = request;
      payload = {
        success: 'true',
        error: this.setLoginError ? 'error' : 'success',
        count: null,
        entries: null,
        hash: 'aabbccdd',
      };
    } else if (request.action === 'associate') {
      payload = { success: 'true', id: 'vaultix-client', hash: 'aabbccdd' };
    } else if (request.action === 'test-associate') {
      payload = this.databaseLocked
        ? { success: 'false', errorCode: 1, error: 'Database not opened' }
        : { success: 'true', id: request.id, hash: 'aabbccdd' };
    } else if (request.action === 'passkeys-get' || request.action === 'passkeys-register') {
      // KeePassXC 把结果放在 response 里；没有可用凭据时是 { errorCode }
      payload = { success: 'true', response: { errorCode: 15 } };
    } else {
      payload = { success: 'false', errorCode: 42 };
    }

    // 真实 KeePassXC：服务端另生成一个响应 nonce，并用它加密 message；
    // 客户端必须用响应 nonce 开箱。请求 nonce 只用于客户端封箱。
    const responseNonce = nacl.randomBytes(24);
    const nonceShadow = this.nonceMismatch ? incrementNonce(responseNonce) : responseNonce;
    const encrypted = nacl.box(
      utf8ToBytes(JSON.stringify(payload)),
      responseNonce,
      this.clientPublicKey,
      HOST_KEY.secretKey,
    );
    return {
      action: request.action,
      message: bytesToBase64(encrypted),
      nonce: bytesToBase64(nonceShadow),
      clientID: message.clientID,
      success: 'true',
    };
  }
}

test('握手 → 配对 → get-logins → get-totp 全链路', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  assert.equal(adapter.isReady(), false);

  const association = await adapter.associate();
  assert.deepEqual(association, {
    id: 'vaultix-client',
    key: association.key,
  });
  assert.equal(typeof association.key, 'string');
  assert.equal(adapter.isReady(), true);

  const items = await adapter.search({
    url: 'https://mail.example.com/login',
    submitUrl: 'https://mail.example.com/session',
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].source, 'keepassxc');
  assert.equal(items[0].username, 'alice');
  assert.equal(items[0].password, 's3cret');
  assert.equal(items[0].totp, '654321', '缺少 TOTP 时应调用 get-totp 补齐');
  assert.equal(items[0].expired, false);
  assert.equal(items[1].totp, '111111', '条目自带 TOTP 时不应覆盖');
  assert.equal(items[1].expired, true);
  assert.equal(items[0].meta.version, '2.7.10');
  assert.deepEqual(transport.actions, ['associate', 'get-logins', 'get-totp']);
});

test('Native Messaging 端口断开后再次 initialize 会重新握手并恢复就绪', async () => {
  const transport = new MockNativeTransport();
  let handshakes = 0;
  const send = transport.send.bind(transport);
  transport.send = async (message) => {
    if (message.action === 'change-public-keys') handshakes += 1;
    return send(message);
  };
  const adapter = createKeePassRpcAdapter(
    {
      clientId: CLIENT_ID,
      association: { id: 'vaultix-client', key: bytesToBase64(nacl.randomBytes(32)) },
    },
    transport,
  );

  await adapter.initialize();
  assert.equal(adapter.isReady(), true);
  assert.equal(handshakes, 1);

  transport.disconnect();
  assert.equal(adapter.isReady(), false, '断连即视为未就绪，不能继续拿旧会话密钥');

  // 后台的异步预热会在下一次 STATUS 时再次调用 initialize
  await adapter.initialize();
  assert.equal(adapter.isReady(), true);
  assert.equal(handshakes, 2, '重连必须重新握手，不能沿用旧密钥');
});

test('已配对信息可在新会话中通过 test-associate 恢复', async () => {
  const firstTransport = new MockNativeTransport();
  const first = createKeePassRpcAdapter({ clientId: CLIENT_ID }, firstTransport);
  const association = await first.associate();

  const secondTransport = new MockNativeTransport();
  const second = createKeePassRpcAdapter({ clientId: CLIENT_ID, association }, secondTransport);
  await second.initialize();
  assert.equal(second.isReady(), true);
  assert.deepEqual(secondTransport.actions, ['test-associate']);
});

test('nonce 不符时 search 返回空数组而不抛异常（协议容错）', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  await adapter.associate();
  transport.nonceMismatch = true;
  const items = await adapter.search({ url: 'https://example.com' });
  assert.deepEqual(items, []);
});

test('错误码 15（无匹配）被当作空结果', async () => {
  const transport = new MockNativeTransport({ noMatch: true });
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  await adapter.associate();
  const items = await adapter.search({ url: 'https://example.com' });
  assert.deepEqual(items, []);
});

test('NaCl 封箱测试向量：固定密钥 / nonce 得到确定密文', () => {
  const alice = nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(1));
  const bob = nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(2));
  const nonce = new Uint8Array(24).fill(3);
  const boxed = nacl.box(utf8ToBytes('vaultix'), nonce, bob.publicKey, alice.secretKey);
  const opened = nacl.box.open(boxed, nonce, alice.publicKey, bob.secretKey);
  assert.equal(bytesToUtf8(opened), 'vaultix');
  assert.equal(bytesToBase64(boxed).length > 0, true);
});

test('通行密钥：请求走加密通道，内层字段符合 KeePassXC 协议', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  const association = await adapter.associate();
  assert.equal(adapter.supportsPasskeys(), true);

  const options = { challenge: 'A'.repeat(43), rpId: 'example.com' };
  const payload = await adapter.passkeysGet(options, 'https://example.com');
  assert.deepEqual(payload, { errorCode: 15 });

  const inner = transport.requests.at(-1);
  assert.equal(inner.action, 'passkeys-get');
  assert.deepEqual(inner.publicKey, options);
  assert.equal(inner.origin, 'https://example.com');
  assert.deepEqual(inner.keys, [{ id: association.id, key: association.key }]);
  assert.deepEqual(inner.relatedOrigins, []);

  await adapter.passkeysRegister(
    { challenge: 'B'.repeat(16), user: { id: 'dXNlcg' } },
    'https://example.com',
  );
  assert.equal(transport.requests.at(-1).action, 'passkeys-register');
});

test('通行密钥：KeePassXC 低于 2.7.7 时视为不可用', async () => {
  const transport = new MockNativeTransport({ version: '2.7.6' });
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  await adapter.associate();
  assert.equal(adapter.supportsPasskeys(), false);
});

test('通行密钥：未配对时直接拒绝，不发请求', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  await assert.rejects(() => adapter.passkeysGet({}, 'https://example.com'));
  assert.deepEqual(transport.requests, []);
});

test('通行密钥：未加密的外层错误码会被保留（实测 KeePassXC 2.8.0 的返回形态）', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  await adapter.associate();
  transport.passkeyOuterError = { error: '空的公钥', errorCode: '24' };
  const payload = await adapter.passkeysGet({}, 'https://example.com');
  assert.deepEqual(payload, { errorCode: 24 });
});

test('数据库锁定时报告锁定态，并以 triggerUnlock 请求唤起桌面端解锁窗口', async () => {
  const transport = new MockNativeTransport({ databaseLocked: true });
  const association = {
    id: 'vaultix-client',
    key: bytesToBase64(nacl.randomBytes(32)),
  };
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID, association }, transport);

  await adapter.initialize();
  assert.equal(adapter.isReady(), false);
  assert.equal(adapter.isDatabaseLocked(), true);

  // 仍锁定时 requestUnlock 不抛异常，请求必须带 triggerUnlock='true'
  await adapter.requestUnlock();
  assert.equal(adapter.isDatabaseLocked(), true);
  assert.deepEqual(transport.triggerUnlocks, ['test-associate']);

  // 用户在桌面端解锁后，重新请求即可恢复就绪
  transport.databaseLocked = false;
  await adapter.requestUnlock();
  assert.equal(adapter.isReady(), true);
  assert.equal(adapter.isDatabaseLocked(), false);
});

test('KeePassXC 条目查看（DEC-016）：search 后可取详情，缓存缺失时按 URL 重新 get-logins', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  const association = await adapter.associate();
  assert.equal(adapter.capabilities.manage, true);

  const items = await adapter.search({ url: 'https://example.com' });
  assert.equal(items.length, 2);
  assert.equal(items[0].uris?.[0]?.uri, 'https://example.com');

  const detail = await adapter.getItem('entry-uuid-1');
  assert.equal(detail?.username, 'alice');
  assert.equal(detail?.password, 's3cret');

  // service worker 被回收后缓存为空：带上页面 URL 应重新 get-logins 找回该条目
  const secondTransport = new MockNativeTransport();
  const second = createKeePassRpcAdapter({ clientId: CLIENT_ID, association }, secondTransport);
  await second.initialize();
  const fromUrl = await second.getItem('entry-uuid-1', { url: 'https://example.com' });
  assert.equal(fromUrl?.username, 'alice');
  assert.equal(secondTransport.actions.includes('get-logins'), true);
  assert.equal(await second.getItem('missing', { url: 'https://example.com' }), null);
});

test('KeePassXC 条目编辑（DEC-016）：updateItem 走 set-login 写回 uuid，仅改用户名时保留密码', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  await adapter.associate();
  await adapter.search({ url: 'https://example.com' });

  const result = await adapter.updateItem(
    'entry-uuid-1',
    { username: 'alice-new' },
    { url: 'https://example.com' },
  );
  assert.equal(result.ok, true);
  assert.equal(result.id, 'entry-uuid-1');
  assert.equal(transport.lastSetLogin.action, 'set-login');
  assert.equal(transport.lastSetLogin.uuid, 'entry-uuid-1');
  assert.equal(transport.lastSetLogin.login, 'alice-new');
  assert.equal(transport.lastSetLogin.password, 's3cret');
  assert.equal(transport.lastSetLogin.url, 'https://example.com');

  const cached = await adapter.getItem('entry-uuid-1');
  assert.equal(cached?.username, 'alice-new');
  assert.equal(cached?.password, 's3cret');
});

test('KeePassXC 编辑拒绝不支持的字段，桌面端取消时返回 ok:false', async () => {
  const transport = new MockNativeTransport();
  const adapter = createKeePassRpcAdapter({ clientId: CLIENT_ID }, transport);
  await adapter.associate();
  await adapter.search({ url: 'https://example.com' });

  const unsupported = await adapter.updateItem(
    'entry-uuid-1',
    { name: '不能从浏览器改标题' },
    { url: 'https://example.com' },
  );
  assert.equal(unsupported.ok, false);
  assert.equal(
    transport.requests.some((request) => request.action === 'set-login'),
    false,
  );

  transport.setLoginError = true;
  const cancelled = await adapter.updateItem(
    'entry-uuid-1',
    { password: 'new-pass' },
    { url: 'https://example.com' },
  );
  assert.equal(cancelled.ok, false);
  // 缓存保持旧值，避免桌面端取消后 UI 误以为已更新
  assert.equal((await adapter.getItem('entry-uuid-1'))?.password, 's3cret');
});
