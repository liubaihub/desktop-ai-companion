/**
 * secret-box.test.mjs —— 密钥落盘加密封套单测(注入 base64 代替 safeStorage)
 * 运行:node --test tests/secret-box.test.mjs(或 npm test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSecretBox, isEncryptedValue, SECRET_PREFIX } from '../src/main/secret-box.cjs';

// 用 base64 模拟 safeStorage 的 encrypt/decrypt
const b64 = {
  encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
  decrypt: (b) => Buffer.from(b, 'base64').toString('utf8'),
};

test('lock/unlock:明文加密落盘,读回还原', () => {
  const box = createSecretBox({ isAvailable: () => true, ...b64 });
  const locked = box.lock('sk-abc123');
  assert.ok(isEncryptedValue(locked));
  assert.ok(locked.startsWith(SECRET_PREFIX));
  assert.notEqual(locked, 'sk-abc123');
  assert.equal(box.unlock(locked), 'sk-abc123');
});

test('lock:幂等 —— 已加密的值不会被二次加密', () => {
  const box = createSecretBox({ isAvailable: () => true, ...b64 });
  const once = box.lock('secret');
  assert.equal(box.lock(once), once);
});

test('lock:空值/非字符串原样返回', () => {
  const box = createSecretBox({ isAvailable: () => true, ...b64 });
  assert.equal(box.lock(''), '');
  assert.equal(box.lock(null), null);
  assert.equal(box.lock(undefined), undefined);
});

test('lock:加密不可用时明文落盘并告警(降级不失败)', () => {
  const warnings = [];
  const box = createSecretBox({ isAvailable: () => false, ...b64, warn: (m) => warnings.push(m) });
  assert.equal(box.lock('sk-plain'), 'sk-plain');
  assert.equal(warnings.length, 1);
  // unlock 对明文原样返回,降级环路上仍可用
  assert.equal(box.unlock('sk-plain'), 'sk-plain');
});

test('unlock:非密文原样返回;密文损坏返回空串(fail closed)', () => {
  const warnings = [];
  const box = createSecretBox({
    isAvailable: () => true,
    ...b64,
    decrypt: () => { throw new Error('DPAPI 校验失败'); },
    warn: (m) => warnings.push(m),
  });
  assert.equal(box.unlock('sk-plain'), 'sk-plain');
  assert.equal(box.unlock(`${SECRET_PREFIX}not-valid-cipher`), '');
  assert.equal(warnings.length, 1);
});

test('encrypt 抛错:lock 保持明文并告警(不阻断保存)', () => {
  const warnings = [];
  const box = createSecretBox({
    isAvailable: () => true,
    encrypt: () => { throw new Error('encrypt boom'); },
    decrypt: b64.decrypt,
    warn: (m) => warnings.push(m),
  });
  assert.equal(box.lock('sk-x'), 'sk-x');
  assert.equal(warnings.length, 1);
});

test('isEncryptedValue:前缀判定边界', () => {
  assert.equal(isEncryptedValue(`${SECRET_PREFIX}abc`), true);
  assert.equal(isEncryptedValue('enc:v1:'), true);
  assert.equal(isEncryptedValue('enc:v2:abc'), true);
  assert.equal(isEncryptedValue('sk-enc:v1:'), false); // 真实 Key 格式不会误判
  assert.equal(isEncryptedValue(''), false);
  assert.equal(isEncryptedValue(null), false);
});

test('指定 enc:v2 前缀时新密文用新格式,旧 enc:v1 仍可解开', () => {
  const box = createSecretBox({
    isAvailable: () => true,
    prefix: 'enc:v2:',
    encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
    decrypt: (b, prefix) => {
      if (prefix === 'enc:v1:') return `legacy:${Buffer.from(b, 'base64').toString('utf8')}`;
      return Buffer.from(b, 'base64').toString('utf8');
    },
  });
  const locked = box.lock('sk-new');
  assert.ok(locked.startsWith('enc:v2:'));
  assert.equal(box.unlock(locked), 'sk-new');
  const legacy = `enc:v1:${Buffer.from('old', 'utf8').toString('base64')}`;
  assert.equal(box.unlock(legacy), 'legacy:old');
  assert.equal(box.lock(legacy), legacy);
});

test('返回对象必须暴露 isAvailable(main.cjs 明文密钥加密落盘分支依赖它)', () => {
  const on = createSecretBox({ isAvailable: () => true, ...b64 });
  assert.equal(typeof on.isAvailable, 'function');
  assert.equal(on.isAvailable(), true);
  const off = createSecretBox({ isAvailable: () => false, ...b64 });
  assert.equal(off.isAvailable(), false);
});

