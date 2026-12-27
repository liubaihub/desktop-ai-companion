import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryCrypto, isEncryptedValue, SECRET_PREFIX } from '../src/main/memory-crypto.cjs';

// 简易对称加解密(内存里做个可逆映射,模拟 DPAPI 行为)
function makeCrypto({ available = true } = {}) {
  const store = new Map();
  let seq = 0;
  return createMemoryCrypto({
    isAvailable: () => available,
    encrypt: (plain) => {
      const b64 = Buffer.from(plain, 'utf8').toString('base64');
      store.set(b64, plain);
      seq++;
      return b64;
    },
    decrypt: (b64) => {
      const v = store.get(b64);
      return v !== undefined ? v : (() => { throw new Error('decrypt fail'); })();
    },
  });
}

const HIST = [
  { role: 'user', content: '我今天去医院了', ts: 1 },
  { role: 'assistant', content: '好的,注意身体', ts: 2 },
];

test('lockHistory 把数组成密文字符串(enc:v1 前缀)', () => {
  const c = makeCrypto();
  const locked = c.lockHistory(HIST);
  assert.equal(typeof locked, 'string');
  assert.ok(isEncryptedValue(locked));
  assert.ok(locked.startsWith(SECRET_PREFIX));
});

test('unlockHistory 把密文还原成数组,内容一致', () => {
  const c = makeCrypto();
  const locked = c.lockHistory(HIST);
  const arr = c.unlockHistory(locked);
  assert.ok(Array.isArray(arr));
  assert.deepEqual(arr, HIST);
});

test('明文数组 unlock 原样返回(兼容老版本磁盘)', () => {
  const c = makeCrypto();
  assert.deepEqual(c.unlockHistory(HIST), HIST);
  assert.equal(c.unlockHistory('不是密文'), '不是密文');
});

test('加密不可用时 lock 原样返回明文数组(降级不丢数据)', () => {
  const c = makeCrypto({ available: false });
  assert.deepEqual(c.lockHistory(HIST), HIST);
});

test('加密不可用时载入密文 unlock 解密失败返回 null(密文解不开)', () => {
  // 用加密实例生成密文,再用"不可用(无解密数据)"实例去解 -> decrypt 抛错 -> null
  const locked = makeCrypto().lockHistory(HIST);
  const c = makeCrypto({ available: false });
  assert.equal(c.unlockHistory(locked), null);
});

test('解密失败 unlock 返回 null(供调用方降级,不把密文当明文)', () => {
  const c = makeCrypto();
  const forged = SECRET_PREFIX + Buffer.from('ghost', 'utf8').toString('base64');
  assert.equal(c.unlockHistory(forged), null);
});

test('非数组输入 lock 原样返回(防御)', () => {
  const c = makeCrypto();
  assert.equal(c.lockHistory(null), null);
  assert.equal(c.lockHistory('abc'), 'abc');
  assert.equal(c.lockHistory(42), 42);
});

test('helper: isEncryptedValue 前缀判定', () => {
  assert.ok(isEncryptedValue('enc:v1:abc'));
  assert.ok(isEncryptedValue('enc:v2:abc'));
  assert.ok(!isEncryptedValue('enc:v1'));
  assert.ok(!isEncryptedValue('abc'));
  assert.ok(!isEncryptedValue(123));
});

test('指定 enc:v2 后新写入用新前缀,旧 enc:v1 仍能还原', () => {
  const c = createMemoryCrypto({
    isAvailable: () => true,
    prefix: 'enc:v2:',
    encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
    decrypt: (b64) => Buffer.from(b64, 'base64').toString('utf8'),
  });
  const locked = c.lockHistory(HIST);
  assert.ok(String(locked).startsWith('enc:v2:'));
  assert.deepEqual(c.unlockHistory(locked), HIST);
  const legacy = SECRET_PREFIX + Buffer.from(JSON.stringify(HIST), 'utf8').toString('base64');
  assert.deepEqual(c.unlockHistory(legacy), HIST);
});