/** popup 三视图结构：当前站点 / 全部条目 / 生成器，以及生成器的可调参数。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const html = await readFile(join(root, 'ui', 'popup.html'), 'utf8');

test('popup 提供三个视图切换按钮', () => {
  const doc = new JSDOM(html).window.document;
  for (const id of ['tab-site', 'tab-vault', 'tab-generator']) {
    assert.ok(doc.getElementById(id));
  }
  assert.ok(doc.getElementById('vault-search'));
  assert.ok(doc.getElementById('generator-panel'));
});

test('登录分两步：初始只显示主密码，验证码行默认隐藏', () => {
  const doc = new JSDOM(html).window.document;
  assert.ok(doc.getElementById('master-password'));
  const otpRow = doc.getElementById('two-factor-row');
  assert.ok(otpRow);
  assert.equal(otpRow.hasAttribute('hidden'), true);
  assert.equal(doc.getElementById('two-factor-provider-row')?.hasAttribute('hidden'), true);
});

test('生成器提供长度与四类字符开关', () => {
  const doc = new JSDOM(html).window.document;
  const length = doc.getElementById('generator-length');
  assert.equal(length?.getAttribute('min'), '8');
  assert.equal(length?.getAttribute('max'), '64');
  for (const id of ['gen-upper', 'gen-lower', 'gen-digits', 'gen-symbols']) {
    assert.ok(doc.getElementById(id));
  }
  assert.ok(doc.getElementById('generator-output'));
  assert.ok(doc.getElementById('generator-copy'));
});

test('条目详情容器与图标按钮符号（DEC-014）', () => {
  const doc = new JSDOM(html).window.document;
  assert.ok(doc.getElementById('detail-view'));
  for (const id of [
    'i-fill',
    'i-user',
    'i-key',
    'i-shield',
    'i-clock',
    'i-dots',
    'i-back',
    'i-popout',
    'i-eye',
    'i-eye-off',
    'i-copy',
    'i-edit',
    'i-x',
  ]) {
    assert.ok(doc.getElementById(id), `缺少图标符号 ${id}`);
  }
});
