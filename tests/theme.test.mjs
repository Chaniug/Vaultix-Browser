/** 主题偏好只存非敏感值；系统模式按 prefers-color-scheme 解析。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDensity, isTheme, THEME_KEY } from '../.test-build/src/ui/theme.js';

test('isTheme 只接受三个字面量，拒绝任意字符串', () => {
  assert.equal(isTheme('light'), true);
  assert.equal(isTheme('dark'), true);
  assert.equal(isTheme('system'), true);
  assert.equal(isTheme('auto'), false);
  assert.equal(isTheme(''), false);
  assert.equal(isTheme(null), false);
});

test('主题键名稳定，便于迁移旧配置', () => {
  assert.equal(THEME_KEY, 'theme');
});

test('isDensity 只接受标准与紧凑两档', () => {
  assert.equal(isDensity('comfortable'), true);
  assert.equal(isDensity('compact'), true);
  assert.equal(isDensity('dense'), false);
});
