'use strict';
/**
 * data-key.cjs —— 用异步 safeStorage 保护一把数据密钥,再用 AES-256-GCM 做同步封套。
 *
 * 为什么不直接对每条密文调用 safeStorage:
 *   退出时记忆必须同步落盘。Electron 45 起同步 safeStorage 已弃用,46 会删除。
 *   启动时用 encryptStringAsync / decryptStringAsync 解开数据密钥,之后 lock/unlock
 *   走本机 AES,退出路径不用改成异步。
 *
 * 磁盘:
 *   · data-key.json 只保存被系统加密包裹的数据密钥,不保存明文;
 *   · 新密文前缀 enc:v2:;旧 enc:v1: 仍可读,启动时先预解密再改写;
 *   · 改写前留下 .pre-v2.bak,已有备份不覆盖。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PREFIX_V1 = 'enc:v1:';
const PREFIX_V2 = 'enc:v2:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function isEncryptedValue(v) {
  return typeof v === 'string' && (v.startsWith(PREFIX_V1) || v.startsWith(PREFIX_V2));
}

function encryptedPrefix(v) {
  if (typeof v !== 'string') return '';
  if (v.startsWith(PREFIX_V2)) return PREFIX_V2;
  if (v.startsWith(PREFIX_V1)) return PREFIX_V1;
  return '';
}

function encryptAesGcm(key, plain) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptAesGcm(key, packed) {
  const buf = Buffer.from(String(packed), 'base64');
  if (buf.length < IV_BYTES + TAG_BYTES) throw new Error('密文过短');
  const iv = buf.subarray(0, IV_BYTES);
  const tag = buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const data = buf.subarray(IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function writeKeyFile(keyFile, wrappedB64) {
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  const tmp = `${keyFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, wrapped: wrappedB64 }, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, keyFile);
  } catch {
    fs.copyFileSync(tmp, keyFile);
    fs.unlinkSync(tmp);
  }
}

async function decryptWrapped(safeStorage, wrappedB64) {
  const buf = Buffer.from(String(wrappedB64), 'base64');
  let out = await safeStorage.decryptStringAsync(buf);
  if (out?.shouldReEncrypt) {
    try {
      const again = await safeStorage.decryptStringAsync(buf);
      if (again && typeof again.result === 'string') out = again;
    } catch {}
  }
  if (!out || typeof out.result !== 'string') throw new Error('数据密钥解密结果无效');
  return out;
}

function keyFromPlain(plain) {
  const key = Buffer.from(String(plain), 'base64');
  if (key.length !== KEY_BYTES) throw new Error('数据密钥长度不对');
  return key;
}

function collectLegacyValues(value, out = []) {
  if (typeof value === 'string') {
    if (value.startsWith(PREFIX_V1)) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLegacyValues(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectLegacyValues(item, out);
  }
  return out;
}

function collectLegacyFromFile(file) {
  try {
    return collectLegacyValues(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}

function fileHasLegacy(file) {
  try {
    return fs.readFileSync(file, 'utf8').includes(PREFIX_V1);
  } catch {
    return false;
  }
}

/** 发现旧密文且还没有备份时复制一份。已有备份返回 false。 */
function backupLegacyFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return false;
    if (!fileHasLegacy(file)) return false;
    const bak = `${file}.pre-v2.bak`;
    if (fs.existsSync(bak)) return false;
    fs.copyFileSync(file, bak);
    return true;
  } catch {
    return false;
  }
}

function unavailableRuntime() {
  return {
    available: false,
    encrypt() { throw new Error('加密不可用'); },
    decrypt() { throw new Error('加密不可用'); },
    async primeLegacy() {},
  };
}

/**
 * @param {string} keyFile
 * @param {Electron.SafeStorage} safeStorage
 * @param {(msg: string) => void} [warn]
 */
async function createDataKeyRuntime({ keyFile, safeStorage, warn = () => {} } = {}) {
  if (!keyFile || !safeStorage) return unavailableRuntime();
  let available = false;
  try {
    available = !!(await safeStorage.isAsyncEncryptionAvailable());
  } catch (err) {
    warn(`异步加密不可用( ${err?.message || err} )`);
    return unavailableRuntime();
  }
  if (!available) return unavailableRuntime();

  let key;
  try {
    if (fs.existsSync(keyFile)) {
      const parsed = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      if (!parsed || typeof parsed.wrapped !== 'string' || !parsed.wrapped) {
        throw new Error('数据密钥文件缺少 wrapped');
      }
      const out = await decryptWrapped(safeStorage, parsed.wrapped);
      key = keyFromPlain(out.result);
      if (out.shouldReEncrypt) {
        const wrapped = await safeStorage.encryptStringAsync(out.result);
        writeKeyFile(keyFile, Buffer.from(wrapped).toString('base64'));
      }
    } else {
      key = crypto.randomBytes(KEY_BYTES);
      const plain = key.toString('base64');
      const wrapped = await safeStorage.encryptStringAsync(plain);
      writeKeyFile(keyFile, Buffer.from(wrapped).toString('base64'));
    }
  } catch (err) {
    warn(`数据密钥不可用,本次不改写已有密文( ${err?.message || err} )`);
    return unavailableRuntime();
  }

  const legacy = new Map();

  return {
    available: true,
    encrypt(plain) {
      return encryptAesGcm(key, plain);
    },
    decrypt(b64, prefix) {
      if (prefix === PREFIX_V1) {
        const full = PREFIX_V1 + b64;
        if (!legacy.has(full)) throw new Error('旧密文尚未解密');
        return legacy.get(full);
      }
      return decryptAesGcm(key, b64);
    },
    async primeLegacy(values) {
      for (const value of values || []) {
        if (typeof value !== 'string' || !value.startsWith(PREFIX_V1) || legacy.has(value)) continue;
        try {
          const body = value.slice(PREFIX_V1.length);
          const out = await decryptWrapped(safeStorage, body);
          legacy.set(value, out.result);
        } catch (err) {
          warn(`旧密文解密失败( ${err?.message || err} )`);
        }
      }
    },
  };
}

module.exports = {
  PREFIX_V1,
  PREFIX_V2,
  SECRET_PREFIX: PREFIX_V1,
  isEncryptedValue,
  encryptedPrefix,
  encryptAesGcm,
  decryptAesGcm,
  collectLegacyValues,
  collectLegacyFromFile,
  fileHasLegacy,
  backupLegacyFile,
  createDataKeyRuntime,
};
