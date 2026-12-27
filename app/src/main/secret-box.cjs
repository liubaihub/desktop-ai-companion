'use strict';
/**
 * secret-box.cjs —— 配置密钥字段落盘加密封套(纯逻辑,不依赖 Electron,便于单测)。
 *
 * 磁盘格式:
 *   · 旧: "enc:v1:<base64>"(Electron safeStorage/DPAPI 密文的 base64)
 *   · 新: "enc:v2:<base64>"(数据密钥 AES-256-GCM)
 * · lock:  写盘前 明文 -> 密文;空值/已加密/加密不可用 原样返回(不可用时明文落盘并告警);
 * · unlock:载入后 密文 -> 明文;非密文原样返回;解密失败返回 ''(宁可置空失效,不做半解析)。
 *
 * 前缀碰撞:智谱 Key(id.secret 形式)/DeepSeek Key(sk- 开头)不可能以 enc:v1: / enc:v2: 开头,
 * 前缀判定不会误伤真实密钥。
 */

const { isEncryptedValue, encryptedPrefix, PREFIX_V1 } = require('./data-key.cjs');

const SECRET_PREFIX = PREFIX_V1;

/**
 * @param {() => boolean} isAvailable 加密是否可用
 * @param {(plain: string) => string} encrypt 明文 -> base64 密文
 * @param {(b64: string, prefix?: string) => string} decrypt base64 密文 -> 明文
 * @param {(msg: string) => void} [warn] 告警回调(降级/失败时)
 * @param {string} [prefix] 新写入使用的前缀,默认保持 enc:v1 以便旧测试
 */
function createSecretBox({ isAvailable, encrypt, decrypt, warn = () => {}, prefix = SECRET_PREFIX }) {
  /** 写盘前调用。返回值可直接写入 JSON。 */
  function lock(v) {
    if (typeof v !== 'string' || !v || isEncryptedValue(v)) return v;
    if (!isAvailable()) {
      warn('safeStorage 不可用,密钥将以明文落盘');
      return v;
    }
    try {
      return prefix + encrypt(v);
    } catch (err) {
      warn(`密钥加密失败,保持明文( ${err?.message} )`);
      return v;
    }
  }

  /** 载入后调用。 */
  function unlock(v) {
    if (!isEncryptedValue(v)) return v;
    const used = encryptedPrefix(v);
    try {
      return decrypt(String(v).slice(used.length), used);
    } catch (err) {
      warn(`密钥解密失败,该字段已置空( ${err?.message} )`);
      return '';
    }
  }

  return { lock, unlock, isAvailable: () => !!isAvailable() };
}

module.exports = { createSecretBox, isEncryptedValue, SECRET_PREFIX };
