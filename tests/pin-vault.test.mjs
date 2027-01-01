/**
 * PIN 快速解锁材料（DEC-015）：密文不泄露库密钥 / refresh token，
 * 错 PIN 与篡改记录必须失败，连续错满次数即作废本机 PIN。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import {
  isPinVaultRecord,
  isValidPin,
  openPinVault,
  pinRemainingAttempts,
  recordPinFailure,
  resetPinFailures,
  sealPinVault,
} from '../.test-build/src/adapters/bitwarden/pin.js';

const EMAIL = 'user@example.com';
const PIN = '2468';
const ITERATIONS = 100_000;
const SYMMETRIC_KEY = nodeCrypto.randomBytes(64).toString('base64');
const REFRESH_TOKEN = 'rt-secret-value-12345';

test('PIN 格式仅接受 4–8 位数字', () => {
  assert.equal(isValidPin('1234'), true);
  assert.equal(isValidPin('12345678'), true);
  assert.equal(isValidPin('123'), false);
  assert.equal(isValidPin('123456789'), false);
  assert.equal(isValidPin('12ab'), false);
  assert.equal(isValidPin(null), false);
});

test('封装后只落盘密文，凭 PIN 可还原库密钥与 refresh token', async () => {
  const record = await sealPinVault(
    { email: EMAIL, symmetricKey: SYMMETRIC_KEY, refreshToken: REFRESH_TOKEN },
    PIN,
    ITERATIONS,
  );
  assert.equal(isPinVaultRecord(record), true);
  assert.equal(record.email, EMAIL.toLowerCase());
  assert.equal(record.failedAttempts, 0);
  assert.equal(record.sealed.includes(REFRESH_TOKEN), false);
  assert.equal(record.sealed.includes(SYMMETRIC_KEY.slice(0, 32)), false);
  assert.equal(JSON.stringify(record).includes(REFRESH_TOKEN), false);

  const opened = await openPinVault(record, PIN);
  assert.equal(opened.symmetricKey, SYMMETRIC_KEY);
  assert.equal(opened.refreshToken, REFRESH_TOKEN);
});

test('PIN 错误或邮箱被替换（AAD 绑定）时解封失败', async () => {
  const record = await sealPinVault(
    { email: EMAIL, symmetricKey: SYMMETRIC_KEY, refreshToken: REFRESH_TOKEN },
    PIN,
    ITERATIONS,
  );
  await assert.rejects(
    () => openPinVault(record, '9999'),
    (error) => error.code === 'DECRYPT_FAILED',
  );
  await assert.rejects(
    () => openPinVault({ ...record, email: 'attacker@example.com' }, PIN),
    (error) => error.code === 'DECRYPT_FAILED',
  );
  await assert.rejects(
    () => openPinVault({ ...record, sealed: 'AAAA' }, PIN),
    (error) => error.code === 'DECRYPT_FAILED',
  );
  await assert.rejects(
    () => openPinVault({ ...record, iterations: 50 }, PIN),
    (error) => error.code === 'DECRYPT_FAILED',
  );
});

test('连续失败达到上限后 PIN 材料作废，成功一次即清零计数', () => {
  let record = {
    version: 1,
    email: EMAIL,
    salt: nodeCrypto.randomBytes(16).toString('base64'),
    iterations: ITERATIONS,
    sealed: 'AAAA',
    failedAttempts: 0,
  };
  assert.equal(pinRemainingAttempts(record), 5);
  for (let i = 1; i < 5; i += 1) {
    record = recordPinFailure(record);
    assert.ok(record);
    assert.equal(record.failedAttempts, i);
    assert.equal(pinRemainingAttempts(record), 5 - i);
  }
  assert.equal(recordPinFailure(record), null);
  assert.equal(resetPinFailures({ ...record, failedAttempts: 3 }).failedAttempts, 0);
});
