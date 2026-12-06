/** 登录表单提交地址：action 优先，缺省用 origin + pathname。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submitUrlFor } from '../.test-build/src/shared/url.js';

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
