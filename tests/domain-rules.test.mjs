/** 屏蔽 / 排除域名规则：归一化与子域匹配。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDomainListed, normalizeDomainRule } from '../.test-build/src/core/domain-rules.js';

test('归一化：带协议、通配符、大小写与空白都能收敛为主机名', () => {
  assert.equal(normalizeDomainRule(' Example.com '), 'example.com');
  assert.equal(normalizeDomainRule('https://Example.com/path'), 'example.com');
  assert.equal(normalizeDomainRule('*.example.com'), 'example.com');
  assert.equal(normalizeDomainRule(''), null);
  assert.equal(normalizeDomainRule('*.*.com'), null);
});

test('命中：精确域名与其子域生效，其他域名不受影响', () => {
  assert.equal(isDomainListed('https://example.com/login', ['example.com']), true);
  assert.equal(isDomainListed('https://sub.example.com/login', ['example.com']), true);
  assert.equal(isDomainListed('https://notexample.com/login', ['example.com']), false);
  assert.equal(isDomainListed('https://other.test/login', ['example.com']), false);
  assert.equal(isDomainListed('not a url', ['example.com']), false);
});
