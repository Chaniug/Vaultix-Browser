/** 登录表单提交地址：action 优先，缺省用 origin + pathname。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeServerUrl, submitUrlFor } from '../.test-build/src/shared/url.js';

test('服务地址缺协议头时自动补 https://', () => {
  assert.equal(normalizeServerUrl('bit.valkjin.top'), 'https://bit.valkjin.top');
  assert.equal(normalizeServerUrl('  bit.valkjin.top  '), 'https://bit.valkjin.top');
  assert.equal(normalizeServerUrl('https://vault.example.com'), 'https://vault.example.com');
  // 只保留 origin，路径与查询串不参与登录
  assert.equal(
    normalizeServerUrl('https://vault.example.com/some/path?x=1'),
    'https://vault.example.com',
  );
});

test('服务地址非法或协议不受支持时返回 null', () => {
  assert.equal(normalizeServerUrl(''), null);
  assert.equal(normalizeServerUrl('ftp://vault.example.com'), null);
  assert.equal(normalizeServerUrl('http://vault.example.com'), null);
  assert.equal(normalizeServerUrl('not a url'), null);
});

test('本机回环地址允许 http', () => {
  assert.equal(normalizeServerUrl('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(normalizeServerUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
});

test('有 action 时绝对化，支持相对路径', () => {
  assert.equal(submitUrlFor('https://github.com/login', '/session'), 'https://github.com/session');
  assert.equal(
    submitUrlFor('https://example.com/a/login', 'https://example.com/auth'),
    'https://example.com/auth',
  );
});

test('没有 action 时退回 origin + pathname，丢掉查询串与 hash', () => {
  assert.equal(
    submitUrlFor('https://github.com/login?return_to=%2Ffoo#x'),
    'https://github.com/login',
  );
});

test('非法 URL 返回 undefined，不抛异常', () => {
  assert.equal(submitUrlFor('not a url'), undefined);
});
