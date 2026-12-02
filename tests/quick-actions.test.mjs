/**
 * 快捷动作纯映射层单测：键盘命令与右键菜单共用的解析 / 字段映射。
 *
 * 重点：
 * 1. 菜单 id 必须能在 manifest.commands 中找到，避免菜单点了没反应；
 * 2. 明文不出现在菜单标题里（S-1 / S-4）；
 * 3. 非法输入一律返回 null，绝不猜测性填值。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  QUICK_ACTIONS,
  QUICK_COMMAND_PREFIX,
  QUICK_MENU_ITEMS,
  fieldsForAction,
  parseQuickAction,
} from '../.test-build/src/core/quick-actions.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

test('四个快捷动作都有定义且与 manifest.commands 一一对应', () => {
  assert.deepEqual(QUICK_ACTIONS, ['fill-login', 'fill-totp', 'copy-password', 'show-candidates']);
  const ids = Object.keys(manifest.commands);
  assert.equal(ids.length, QUICK_ACTIONS.length);
  for (const action of QUICK_ACTIONS) {
    assert.ok(ids.includes(`${QUICK_COMMAND_PREFIX}${action}`), `${action} 缺少 manifest 命令`);
  }
});

test('右键菜单 id 全部指向可解析的命令，且覆盖全部动作', () => {
  const menuIds = QUICK_MENU_ITEMS.map((item) => item.id);
  assert.equal(new Set(menuIds).size, menuIds.length, '菜单 id 不能重复');
  for (const item of QUICK_MENU_ITEMS) {
    assert.ok(
      Object.hasOwn(manifest.commands, item.id),
      `菜单 ${item.id} 不在 manifest.commands 中`,
    );
    assert.notEqual(parseQuickAction(item.id), null, `菜单 ${item.id} 无法解析为动作`);
  }
  const parsed = QUICK_MENU_ITEMS.map((item) => parseQuickAction(item.id));
  assert.deepEqual(new Set(parsed), new Set(QUICK_ACTIONS));
});

test('菜单标题是固定文案，不含任何占位符或凭证字段', () => {
  for (const item of QUICK_MENU_ITEMS) {
    assert.equal(typeof item.title, 'string');
    assert.ok(item.title.length > 0);
    assert.ok(!item.title.includes('${'), '标题不能是模板字符串');
    // 标题只描述动作，绝不包含用户名 / 密码 / 站点名
    assert.ok(!/\b(password|username|secret|凭证名|密码是)/i.test(item.title));
  }
});

test('parseQuickAction：带前缀的命令 id 与裸动作名都接受', () => {
  assert.equal(parseQuickAction('vaultix-fill-login'), 'fill-login');
  assert.equal(parseQuickAction('vaultix-fill-totp'), 'fill-totp');
  assert.equal(parseQuickAction('vaultix-copy-password'), 'copy-password');
  assert.equal(parseQuickAction('vaultix-show-candidates'), 'show-candidates');
  assert.equal(parseQuickAction('fill-login'), 'fill-login');
  assert.equal(parseQuickAction('copy-password'), 'copy-password');
});

test('parseQuickAction：非法输入返回 null，不猜测', () => {
  for (const value of [
    undefined,
    null,
    42,
    {},
    [],
    '',
    'vaultix-',
    'other-fill-login',
    'vaultix-unknown',
  ]) {
    assert.equal(parseQuickAction(value), null, `输入 ${String(value)} 应返回 null`);
  }
});

test('fieldsForAction：只有填充动作写字段，复制与展示不写', () => {
  assert.deepEqual(fieldsForAction('fill-login'), ['username', 'password']);
  assert.deepEqual(fieldsForAction('fill-totp'), ['totp']);
  assert.deepEqual(fieldsForAction('copy-password'), []);
  assert.deepEqual(fieldsForAction('show-candidates'), []);
});
