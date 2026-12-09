/** 密码生成器：长度边界、字符类覆盖与随机性。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PASSWORD_OPTIONS,
  generatePassword,
  normalizeOptions,
} from '../.test-build/src/core/generator.js';

test('normalizeOptions 收紧长度与空字符集', () => {
  assert.equal(normalizeOptions({ length: 2 }).length, 8);
  assert.equal(normalizeOptions({ length: 999 }).length, 64);
  const empty = normalizeOptions({ upper: false, lower: false, digits: false, symbols: false });
  assert.equal(empty.lower, true);
});

test('生成的密码满足长度与字符类要求', () => {
  const password = generatePassword({ length: 24 });
  assert.equal(password.length, 24);
  assert.match(password, /[A-Z]/);
  assert.match(password, /[a-z]/);
  assert.match(password, /[0-9]/);
  assert.match(password, /[^A-Za-z0-9]/);
});

test('只选数字时不含字母，且默认值可用', () => {
  const digits = generatePassword({ length: 16, upper: false, lower: false, symbols: false });
  assert.match(digits, /^[0-9]+$/);
  assert.equal(generatePassword().length, DEFAULT_PASSWORD_OPTIONS.length);
});

test('两次生成结果不应恒定相同', () => {
  const a = generatePassword({ length: 32 });
  const b = generatePassword({ length: 32 });
  assert.notEqual(a, b);
});
