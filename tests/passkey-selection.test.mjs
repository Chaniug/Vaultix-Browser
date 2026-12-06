/**
 * 多凭据选择协议的自洽测试。
 * 重点：UI 视图里没有后端标识 / 密钥材料，选择只能按 opaque id 映射，过期即作废。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PASSKEY_SELECTION_TTL_MS,
  candidateViews,
  createPendingSelection,
  isPendingSelection,
  isSelectionExpired,
  selectedCandidate,
} from '../.test-build/src/core/passkey-selection.js';

const candidates = [
  {
    cipherId: 'cipher-a',
    credentialId: 'cred-a',
    name: 'Alice',
    username: 'alice@example.com',
    rpId: 'example.com',
  },
  {
    cipherId: 'cipher-b',
    credentialId: 'cred-b',
    name: 'Bob',
    username: 'bob@example.com',
    rpId: 'example.com',
  },
  {
    cipherId: 'cipher-c',
    credentialId: 'cred-c',
    name: 'Carol',
    username: 'carol@example.com',
    rpId: 'example.com',
  },
];

function pending(now = 1_000_000) {
  let counter = 0;
  return createPendingSelection(
    {
      requestId: 'req-12345678',
      tabId: 7,
      windowId: 9,
      origin: 'https://example.com',
      options: { challenge: 'abc', rpId: 'example.com' },
      candidates,
    },
    () => `opaque-${++counter}`,
    now,
  );
}

test('候选视图只有随机 id 与展示字段，不含 cipher / credential / 私钥', () => {
  const value = pending();
  const views = candidateViews(value);
  assert.equal(views.length, 3);
  assert.deepEqual(
    views.map((view) => view.id),
    ['opaque-1', 'opaque-2', 'opaque-3'],
  );
  assert.deepEqual(
    views.map((view) => view.username),
    ['alice@example.com', 'bob@example.com', 'carol@example.com'],
  );
  for (const view of views) {
    assert.deepEqual(Object.keys(view).sort(), ['id', 'name', 'rpId', 'username']);
  }
  const serialized = JSON.stringify(views);
  assert.equal(serialized.includes('cipher-'), false);
  assert.equal(serialized.includes('cred-'), false);
});

test('选择只能按 opaque id 命中，无效 id 与取消都返回 null', () => {
  const value = pending();
  assert.deepEqual(selectedCandidate(value, 'opaque-2'), candidates[1]);
  assert.equal(selectedCandidate(value, 'cipher-b'), null, '后端标识不能当作选择 id');
  assert.equal(selectedCandidate(value, 'opaque-99'), null);
  assert.equal(selectedCandidate(value, null), null);
  assert.equal(selectedCandidate(value, 2), null);
});

test('90 秒过期，storage 形状校验拒绝损坏记录', () => {
  const value = pending();
  assert.equal(isSelectionExpired(value, 1_000_000 + PASSKEY_SELECTION_TTL_MS - 1), false);
  assert.equal(isSelectionExpired(value, 1_000_000 + PASSKEY_SELECTION_TTL_MS), true);
  assert.equal(isPendingSelection(value), true);
  assert.equal(isPendingSelection({ ...value, entries: [{ id: 'x' }] }), false);
  assert.equal(isPendingSelection({ ...value, requestId: 5 }), false);
  assert.equal(isPendingSelection(null), false);
});
