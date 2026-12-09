/**
 * 解锁时长（对齐官方 VaultTimeout 语义）的状态机测试：
 * 分钟数 / 立即 / 从不 / 关闭浏览器时 / 休眠或锁屏时。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LOCK_POLICY, LockManager } from '../.test-build/src/core/lock-manager.js';

function fakeClock(start = 0) {
  let now = start;
  return {
    now: () => now,
    set: (value) => {
      now = value;
    },
  };
}

const withTimeout = (vaultTimeout) => ({ ...DEFAULT_LOCK_POLICY, vaultTimeout });

test('解锁时长：分钟数按无操作计时锁定', () => {
  const clock = fakeClock();
  const manager = new LockManager(withTimeout(5), clock.now, clock.now);
  manager.handle('UNLOCK');
  clock.set(4 * 60_000);
  assert.equal(manager.tick(), 'unlocked');
  clock.set(5 * 60_000);
  assert.equal(manager.tick(), 'locked');
});

test('解锁时长：立即（0）在窗口失焦时立刻锁定', () => {
  const clock = fakeClock();
  const manager = new LockManager(withTimeout(0), clock.now, clock.now);
  manager.handle('UNLOCK');
  manager.enterBackground();
  assert.equal(manager.getState(), 'locked');
});

test('解锁时长：从不 / 关闭浏览器时，运行期不自动锁', () => {
  for (const timeout of ['never', 'onRestart']) {
    const clock = fakeClock();
    const manager = new LockManager(withTimeout(timeout), clock.now, clock.now);
    manager.handle('UNLOCK');
    clock.set(24 * 60 * 60_000);
    assert.equal(manager.tick(), 'unlocked', `${timeout} 不应自动锁`);
  }
});

test('解锁时长：休眠 / 锁屏只在时钟跳变时锁定', () => {
  const clock = fakeClock();
  let monotonic = 0;
  const manager = new LockManager(withTimeout('onSleep'), clock.now, () => monotonic);
  manager.handle('UNLOCK');
  // 正常空闲 10 分钟：wall 与单调时钟同步推进，不锁
  clock.set(10 * 60_000);
  monotonic = 10 * 60_000;
  assert.equal(manager.tick(), 'unlocked');
  // 休眠：wall 再跳 30 分钟，单调时钟只走 1 秒
  clock.set(40 * 60_000);
  monotonic = 10 * 60_000 + 1000;
  assert.equal(manager.tick(), 'locked');
});

test('解锁时长：活动会重置计时', () => {
  const clock = fakeClock();
  const manager = new LockManager(withTimeout(5), clock.now, clock.now);
  manager.handle('UNLOCK');
  clock.set(4 * 60_000);
  manager.handle('ACTIVITY');
  clock.set(8 * 60_000);
  assert.equal(manager.tick(), 'unlocked');
  clock.set(9 * 60_000);
  assert.equal(manager.tick(), 'locked');
});
