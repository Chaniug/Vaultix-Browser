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
