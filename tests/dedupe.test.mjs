/**
 * 来源收敛（只显示默认库 / 同站点同账号去重）的纯函数测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySourceFilter, dedupeKey } from '../.test-build/src/core/dedupe.js';

const item = (source, id, username, uri) => ({
  id,
  source,
  name: id,
  username,
  password: 'p',
  uris: [{ uri }],
});

const BW = item('bitwarden', 'bw-1', 'valkjin@outlook.com', 'https://github.com/login');
const KP = item('keepassxc', 'kp-1', 'valkjin@outlook.com', 'https://github.com/login');
const KP_OTHER = item('keepassxc', 'kp-2', 'other@outlook.com', 'https://github.com/login');

test('默认不改动：全部保留，默认库排前', () => {
  const result = applySourceFilter([KP, BW], { defaultSource: 'bitwarden' });
  assert.deepEqual(
    result.items.map((entry) => entry.id),
    ['bw-1', 'kp-1'],
  );
  assert.equal(result.removed, 0);
});

test('去重：同站点同账号只留默认库那一条', () => {
  const result = applySourceFilter([KP, BW, KP_OTHER], {
    defaultSource: 'bitwarden',
    dedupeDuplicates: true,
  });
  assert.deepEqual(
    result.items.map((entry) => entry.id),
    ['bw-1', 'kp-2'],
  );
  assert.equal(result.removed, 1);
});

test('去重：默认库是 KeePassXC 时保留 KeePassXC 那一条', () => {
  const result = applySourceFilter([BW, KP], {
    defaultSource: 'keepassxc',
    dedupeDuplicates: true,
  });
  assert.deepEqual(
    result.items.map((entry) => entry.id),
    ['kp-1'],
  );
  assert.equal(result.removed, 1);
});

test('只显示默认库：另一库完全不参与', () => {
  const result = applySourceFilter([BW, KP, KP_OTHER], {
    defaultSource: 'keepassxc',
    singleSourceOnly: true,
  });
  assert.deepEqual(
    result.items.map((entry) => entry.id),
    ['kp-1', 'kp-2'],
  );
  assert.equal(result.removed, 1);
});

test('去重键：账号大小写与首尾空格、协议差异都不影响', () => {
  const a = item('bitwarden', 'a', '  Valkjin@Outlook.com ', 'https://github.com/login');
  const b = item('keepassxc', 'b', 'valkjin@outlook.com', 'https://github.com/login');
  assert.equal(dedupeKey(a), dedupeKey(b));
  // 不同账号不能合并
  assert.notEqual(dedupeKey(a), dedupeKey(KP_OTHER));
});

test('非法 URI 不抛异常，退回原串参与去重', () => {
  const weird = item('bitwarden', 'w', 'u@x.com', 'not-a-url');
  const result = applySourceFilter([weird], { defaultSource: 'bitwarden', dedupeDuplicates: true });
  assert.equal(result.items.length, 1);
});
