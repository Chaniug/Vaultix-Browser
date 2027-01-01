/**
 * 设置页结构回归：分组导航锚点、锁定档位、全站授权入口与浅色样式表。
 * 只读 HTML，不执行脚本，避免把 chrome API 带进 jsdom。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const html = await readFile(join(root, 'ui', 'options.html'), 'utf8');

test('分组导航的每个锚点都能找到对应区块', () => {
  const doc = new JSDOM(html).window.document;
  const links = [...doc.querySelectorAll('.options-nav a')];
  assert.ok(links.length >= 6);
  for (const link of links) {
    const id = link.getAttribute('href')?.slice(1) ?? '';
    assert.ok(id.length > 0, '导航链接必须有锚点');
    assert.ok(doc.getElementById(id) !== null, `缺少区块 #${id}`);
  }
});

test('解锁时长含分钟档与「关闭浏览器 / 休眠 / 从不」，并说明重启仍需解锁', () => {
  const doc = new JSDOM(html).window.document;
  const select = doc.getElementById('vault-timeout');
  assert.ok(select, '缺少 vault-timeout');
  const values = [...select.querySelectorAll('option')].map((option) => option.value);
  for (const expected of ['0', '1', '60', '480', 'onRestart', 'onSleep', 'never']) {
    assert.ok(values.includes(expected), `缺少档位 ${expected}`);
  }
  assert.match(doc.body.textContent.replace(/\s+/g, ' '), /重启.*仍需重新解锁/);
});

test('站点范围提供独立的全站授权按钮', () => {
  const doc = new JSDOM(html).window.document;
  const button = doc.getElementById('allow-all-sites');
  assert.ok(button);
  assert.equal(button.getAttribute('type'), 'button');
  assert.ok(button.closest('#sites'));
});

test('KeePassXC 有常驻状态栏与手动重连入口', () => {
  const doc = new JSDOM(html).window.document;
  assert.ok(doc.getElementById('association-status')?.closest('#keepassxc'));
  assert.ok(doc.getElementById('reconnect-keepass')?.closest('#keepassxc'));
});

test('接管浏览器填充的引导常驻，并提供一键打开设置', () => {
  const doc = new JSDOM(html).window.document;
  const card = doc.getElementById('default-filler-card');
  assert.ok(card);
  assert.equal(card.hasAttribute('hidden'), false);
  assert.ok(doc.getElementById('open-password-settings'));
  assert.ok(doc.getElementById('default-manager-toggle')?.closest('#default-filler-card'));
  assert.equal(doc.getElementById('dismiss-default-filler'), null);
});

test('屏蔽 / 排除域名与默认 URI 匹配策略都有持久入口', () => {
  const doc = new JSDOM(html).window.document;
  assert.ok(doc.getElementById('blocked-domains')?.closest('#sites'));
  assert.ok(doc.getElementById('excluded-save-domains')?.closest('#security'));
  const match = doc.getElementById('default-uri-match');
  assert.ok(match?.closest('#filling'));
  assert.deepEqual(
    [...match.querySelectorAll('option')].map((option) => option.value),
    ['domain', 'host', 'exact', 'startsWith', 'regex', 'never'],
  );
});

test('外观卡片提供紧凑模式与动画开关', () => {
  const doc = new JSDOM(html).window.document;
  const density = doc.getElementById('density');
  assert.ok(density?.closest('#appearance'));
  assert.deepEqual(
    [...density.querySelectorAll('option')].map((option) => option.value),
    ['comfortable', 'compact'],
  );
  assert.ok(doc.getElementById('animations')?.closest('#appearance'));
});

test('Bitwarden 卡片内就有登录入口，且验证码行默认隐藏', () => {
  const doc = new JSDOM(html).window.document;
  const card = doc.getElementById('bitwarden');
  assert.ok(card?.querySelector('#bw-master-password'));
  assert.ok(card?.querySelector('#bw-login'));
  assert.equal(card?.querySelector('#bw-two-factor-row')?.hasAttribute('hidden'), true);
  assert.equal(card?.querySelector('#bw-provider-row')?.hasAttribute('hidden'), true);
  assert.ok(card?.querySelector('#server-url-hint'));
});

test('锁定卡片改用官方式「解锁时长 + 超时动作」，并提供清除记住登录的入口', () => {
  const doc = new JSDOM(html).window.document;
  const timeout = doc.getElementById('vault-timeout');
  assert.ok(timeout);
  const values = [...timeout.querySelectorAll('option')].map((option) => option.value);
  for (const expected of ['0', '15', '60', 'onRestart', 'onSleep', 'never']) {
    assert.ok(values.includes(expected), `缺少选项 ${expected}`);
  }
  assert.ok(doc.getElementById('vault-timeout-action'));
  assert.ok(doc.getElementById('forget-login'));
});

test('填充来源卡片：默认库下拉 + 去重与单库两个开关', () => {
  const doc = new JSDOM(html).window.document;
  const card = doc.getElementById('sources');
  assert.ok(card);
  assert.ok(card.querySelector('#default-fill-source'));
  assert.ok(card.querySelector('#dedupe-duplicates'));
  assert.ok(card.querySelector('#single-source-only'));
});

test('Bitwarden 卡片有手动同步入口，外观卡片提供三种主题', () => {
  const doc = new JSDOM(html).window.document;
  assert.ok(doc.getElementById('sync-now')?.closest('#bitwarden'));
  const theme = doc.getElementById('theme');
  assert.ok(theme?.closest('#appearance'));
  assert.deepEqual(
    [...theme.querySelectorAll('option')].map((option) => option.value),
    ['light', 'dark', 'system'],
  );
});

test('设置页加载方案 B 的浅色样式表', () => {
  const doc = new JSDOM(html).window.document;
  const links = [...doc.querySelectorAll('link[rel="stylesheet"]')].map((link) =>
    link.getAttribute('href'),
  );
  assert.ok(links.includes('shared.css'));
  assert.ok(links.includes('modern.css'));
});

test('每个设置卡片标题统一使用带描边的内联 SVG 图标徽章', async () => {
  const doc = new JSDOM(html).window.document;
  const cards = [...doc.querySelectorAll('section.card')];
  assert.equal(cards.length, 8);
  for (const card of cards) {
    const badge = card.querySelector('.card-head .badge');
    assert.ok(badge, `#${card.id} 缺少图标徽章`);
    assert.equal(badge.querySelectorAll('svg').length, 1, `#${card.id} 图标数量不为 1`);
    assert.equal(badge.textContent.trim(), '', `#${card.id} 徽章不应混用文字与图标`);
  }
  const css = await readFile(join(root, 'ui', 'modern.css'), 'utf8');
  assert.match(css, /\.card-head \.badge svg[\s\S]*?fill: none;[\s\S]*?stroke: currentColor;/);
});

test('设置页操作按钮统一带描边小图标', () => {
  const doc = new JSDOM(html).window.document;
  const buttons = [...doc.querySelectorAll('button.primary-btn, button.ghost-btn')];
  assert.ok(buttons.length >= 10);
  for (const button of buttons) {
    assert.equal(button.querySelectorAll('svg').length, 1, `#${button.id} 缺少图标`);
    assert.ok(button.textContent.trim().length > 0, `#${button.id} 缺少文字`);
  }
});
