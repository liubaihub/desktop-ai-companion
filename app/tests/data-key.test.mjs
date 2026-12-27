/**
 * data-key.test.mjs —— 数据密钥与 enc:v2 封套
 * 运行:node --test tests/data-key.test.mjs(或 npm test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PREFIX_V1,
  PREFIX_V2,
  encryptAesGcm,
  decryptAesGcm,
  createDataKeyRuntime,
  collectLegacyValues,
  backupLegacyFile,
} from '../src/main/data-key.cjs';
import { createSecretBox, isEncryptedValue } from '../src/main/secret-box.cjs';
import { createMemoryCrypto } from '../src/main/memory-crypto.cjs';

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `data-key-${tag}-`));
}

function fakeSafeStorage({ available = true, rotate = false } = {}) {
  const wraps = new Map();
  let seq = 0;
  return {
    wraps,
    async isAsyncEncryptionAvailable() { return available; },
    async encryptStringAsync(plain) {
      const id = `wrap-${++seq}`;
      wraps.set(id, String(plain));
      return Buffer.from(id, 'utf8');
    },
    async decryptStringAsync(buf) {
      const id = Buffer.from(buf).toString('utf8');
      if (!wraps.has(id) && !String(id).startsWith('legacy:')) {
        throw new Error('unwrap fail');
      }
      const result = wraps.has(id) ? wraps.get(id) : String(id).slice('legacy:'.length);
      return { result, shouldReEncrypt: rotate };
    },
    seedLegacy(plain) {
      const id = `legacy:${plain}`;
      return Buffer.from(id, 'utf8').toString('base64');
    },
  };
}

test('AES-256-GCM 往返还原明文,换密钥解不开', () => {
  const key = Buffer.alloc(32, 7);
  const other = Buffer.alloc(32, 9);
  const packed = encryptAesGcm(key, 'sk-secret');
  assert.equal(decryptAesGcm(key, packed), 'sk-secret');
  assert.throws(() => decryptAesGcm(other, packed));
});

test('首次启动生成数据密钥文件,再次启动读回同一把钥匙', async () => {
  const dir = tmpDir('reuse');
  const keyFile = path.join(dir, 'data-key.json');
  const safe = fakeSafeStorage();
  const first = await createDataKeyRuntime({ keyFile, safeStorage: safe });
  assert.equal(first.available, true);
  assert.equal(fs.existsSync(keyFile), true);
  const locked = first.encrypt('hello');
  const second = await createDataKeyRuntime({ keyFile, safeStorage: safe });
  assert.equal(second.decrypt(locked, PREFIX_V2), 'hello');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('异步加密不可用时不写密钥文件,也不假装能加密', async () => {
  const dir = tmpDir('off');
  const keyFile = path.join(dir, 'data-key.json');
  const runtime = await createDataKeyRuntime({
    keyFile,
    safeStorage: fakeSafeStorage({ available: false }),
  });
  assert.equal(runtime.available, false);
  assert.equal(fs.existsSync(keyFile), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('密钥文件损坏时不覆盖,避免旧密文再也解不开', async () => {
  const dir = tmpDir('broken');
  const keyFile = path.join(dir, 'data-key.json');
  fs.writeFileSync(keyFile, '{not-json', 'utf8');
  const runtime = await createDataKeyRuntime({
    keyFile,
    safeStorage: fakeSafeStorage(),
    warn: () => {},
  });
  assert.equal(runtime.available, false);
  assert.equal(fs.readFileSync(keyFile, 'utf8'), '{not-json');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('预解密后旧 enc:v1 能解开,新写入走 enc:v2', async () => {
  const dir = tmpDir('legacy');
  const keyFile = path.join(dir, 'data-key.json');
  const safe = fakeSafeStorage();
  const runtime = await createDataKeyRuntime({ keyFile, safeStorage: safe });
  const legacyBody = safe.seedLegacy('old-secret');
  const legacyValue = PREFIX_V1 + legacyBody;
  await runtime.primeLegacy([legacyValue]);

  const box = createSecretBox({
    isAvailable: () => runtime.available,
    encrypt: runtime.encrypt,
    decrypt: runtime.decrypt,
    prefix: PREFIX_V2,
  });
  assert.equal(box.unlock(legacyValue), 'old-secret');
  const locked = box.lock('new-secret');
  assert.ok(locked.startsWith(PREFIX_V2));
  assert.equal(box.unlock(locked), 'new-secret');
  assert.equal(isEncryptedValue(legacyValue), true);
  assert.equal(isEncryptedValue(locked), true);

  const mem = createMemoryCrypto({
    isAvailable: () => runtime.available,
    encrypt: runtime.encrypt,
    decrypt: runtime.decrypt,
    prefix: PREFIX_V2,
  });
  const hist = [{ role: 'user', content: '旧对话', ts: 1 }];
  const legacyHist = PREFIX_V1 + safe.seedLegacy(JSON.stringify(hist));
  await runtime.primeLegacy([legacyHist]);
  assert.deepEqual(mem.unlockHistory(legacyHist), hist);
  const lockedHist = mem.lockHistory(hist);
  assert.ok(String(lockedHist).startsWith(PREFIX_V2));
  assert.deepEqual(mem.unlockHistory(lockedHist), hist);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('迁移前备份只写一次,原文保持不变', () => {
  const dir = tmpDir('bak');
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{"apiKey":"enc:v1:abc"}', 'utf8');
  assert.equal(backupLegacyFile(file), true);
  const bak = `${file}.pre-v2.bak`;
  assert.equal(fs.readFileSync(bak, 'utf8'), '{"apiKey":"enc:v1:abc"}');
  fs.writeFileSync(file, '{"apiKey":"enc:v2:xyz"}', 'utf8');
  assert.equal(backupLegacyFile(file), false);
  assert.equal(fs.readFileSync(bak, 'utf8'), '{"apiKey":"enc:v1:abc"}');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('collectLegacyValues 能从配置和记忆对象里找出 enc:v1', () => {
  const found = collectLegacyValues({
    bigmodel: { apiKey: 'enc:v1:aaa' },
    history: 'enc:v1:bbb',
    episodes: 'enc:v2:ccc',
    facts: [{ text: '明文' }],
  });
  assert.deepEqual(found.sort(), ['enc:v1:aaa', 'enc:v1:bbb']);
});

test('主进程不再调用已弃用的同步 safeStorage', () => {
  const src = fs.readFileSync(new URL('../src/main/main.cjs', import.meta.url), 'utf8');
  assert.equal(src.includes('safeStorage.encryptString('), false);
  assert.equal(src.includes('safeStorage.decryptString('), false);
  assert.equal(src.includes('safeStorage.isEncryptionAvailable('), false);
  assert.equal(src.includes('encryptStringAsync') || src.includes('createDataKeyRuntime'), true);
});

test('shouldReEncrypt 时重写包裹后的数据密钥', async () => {
  const dir = tmpDir('rotate');
  const keyFile = path.join(dir, 'data-key.json');
  const safe = fakeSafeStorage();
  await createDataKeyRuntime({ keyFile, safeStorage: safe });
  const before = fs.readFileSync(keyFile, 'utf8');
  safe.decryptStringAsync = async (buf) => {
    const id = Buffer.from(buf).toString('utf8');
    const result = safe.wraps.get(id);
    if (!result) throw new Error('unwrap fail');
    return { result, shouldReEncrypt: true };
  };
  const runtime = await createDataKeyRuntime({ keyFile, safeStorage: safe });
  assert.equal(runtime.available, true);
  const after = fs.readFileSync(keyFile, 'utf8');
  assert.notEqual(after, before);
  fs.rmSync(dir, { recursive: true, force: true });
});
