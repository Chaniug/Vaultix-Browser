/** 候选瘦身：逐项自动填充覆盖从 meta 收敛到显式视图字段，不泄露其它 meta。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toSuggestion } from '../.test-build/src/core/suggest.js';

const base = {
  id: 'bw-1',
  source: 'bitwarden',
  name: 'GitHub',
  username: 'alice@example.com',
  password: 'secret',
};

test('没有逐项覆盖时不写入 autoFillOnLoad，UI 跟随全局设置', () => {
  const view = toSuggestion(base);
  assert.equal('autoFillOnLoad' in view, false);
  assert.equal(JSON.stringify(view).includes('secret'), false);
});

test('服务端逐项覆盖透传为布尔值，非法类型忽略', () => {
  assert.equal(
    toSuggestion({ ...base, meta: { autofillOnPageLoad: false } }).autoFillOnLoad,
    false,
  );
  assert.equal(toSuggestion({ ...base, meta: { autofillOnPageLoad: true } }).autoFillOnLoad, true);
  assert.equal(
    'autoFillOnLoad' in toSuggestion({ ...base, meta: { autofillOnPageLoad: 'yes' } }),
    false,
  );
});
