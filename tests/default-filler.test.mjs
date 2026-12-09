/**
 * 「设为默认填充器」引导的纯数据测试。
 * 重点：不声称扩展有设为默认的 API（浏览器没有），只提供可照做的步骤。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FILLER_STEPS,
  defaultManagerState,
  detectBrowser,
  passwordSettingsUrl,
  shouldShowDefaultFillerHint,
} from '../.test-build/src/core/default-filler.js';

test('引导覆盖主流浏览器且不申请权限即可照做', () => {
  assert.ok(DEFAULT_FILLER_STEPS.length >= 3);
  const browsers = DEFAULT_FILLER_STEPS.map((entry) => entry.browser);
  assert.ok(browsers.some((name) => name.includes('Chrome')));
  assert.ok(browsers.some((name) => name.includes('Edge')));
  assert.ok(browsers.some((name) => name.includes('Firefox')));
  for (const guide of DEFAULT_FILLER_STEPS) {
    assert.ok(guide.steps.length >= 2, `${guide.browser} 步骤过少`);
    assert.ok(
      guide.settingsUrl.startsWith('chrome://') ||
        guide.settingsUrl.startsWith('edge://') ||
        guide.settingsUrl.startsWith('about:'),
      `${guide.browser} 设置地址协议不对：${guide.settingsUrl}`,
    );
    for (const step of guide.steps) assert.ok(step.length > 0);
  }
});

test('Edge 用自己的密码设置地址，不能沿用 Chrome 的', () => {
  assert.equal(passwordSettingsUrl('edge'), 'edge://settings/passwords');
  assert.equal(passwordSettingsUrl('chrome'), 'chrome://password-manager/settings');
  assert.equal(passwordSettingsUrl('firefox'), 'about:preferences#privacy');
});

test('detectBrowser：brands 优先，退回 UA，默认 Chrome', () => {
  assert.equal(detectBrowser('', ['Chromium', 'Microsoft Edge']), 'edge');
  assert.equal(detectBrowser('', ['Chromium', 'Google Chrome']), 'chrome');
  assert.equal(
    detectBrowser(
      'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0.0.0 Edg/131.0.0.0',
    ),
    'edge',
  );
  assert.equal(
    detectBrowser('Mozilla/5.0 (Windows NT 10.0; rv:133.0) Gecko/20100101 Firefox/133.0'),
    'firefox',
  );
  assert.equal(detectBrowser('Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0'), 'chrome');
  assert.equal(detectBrowser(''), 'chrome');
});

test('引导步骤明确要求关闭浏览器自带密码保存，路径指向新版密码管理器', () => {
  const allText = DEFAULT_FILLER_STEPS.flatMap((entry) => entry.steps).join(' ');
  assert.match(allText, /关闭|取消勾选/);
  assert.match(allText, /保存密码|保存登录信息/);
  assert.ok(DEFAULT_FILLER_STEPS[0].settingsUrl.includes('chrome://password-manager/settings'));
});

test('defaultManagerState：未授权 / 已接管 / 未生效 / 受策略控制', () => {
  assert.equal(defaultManagerState(false, false, 'controllable'), 'unavailable');
  assert.equal(defaultManagerState(true, undefined, undefined), 'unavailable');
  assert.equal(defaultManagerState(true, false, 'controllable'), 'active');
  assert.equal(defaultManagerState(true, true, 'controllable'), 'inactive');
  assert.equal(defaultManagerState(true, false, 'not_controllable'), 'controlled');
  assert.equal(defaultManagerState(true, true, 'controlled_by_other_extensions'), 'controlled');
});

test('shouldShowDefaultFillerHint：未关闭且未配置时显示', () => {
  assert.equal(shouldShowDefaultFillerHint(false, false), true);
  assert.equal(shouldShowDefaultFillerHint(true, false), false);
  assert.equal(shouldShowDefaultFillerHint(false, true), false);
  assert.equal(shouldShowDefaultFillerHint(true, true), false);
});
