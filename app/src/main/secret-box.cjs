'use strict';
/**
 * secret-box.cjs —— 配置密钥字段落盘加密封套(纯逻辑,不依赖 Electron,便于单测)。
 *
 * 磁盘格式: "enc:v1:<base64>"(Electron safeStorage/DPAPI 密文的 base64)。
 * · lock:  写盘前 明文 -> 密文;空值/已加密/加密不可用 原样返回(不可用时明文落盘并告警);
 * · unlock:载入后 密文 -> 明文;非密文原样返回;解密失败返回 ''(宁可置空失效,不做半解析)。
 *
 * 前缀碰撞:智谱 Key(id.secret 形式)/DeepSeek Key(sk- 开头)不可能以 enc:v1: 开头,
 * 前缀判定不会误伤真实密钥。
 */

const SECRET_PREFIX = 'enc:v1:';

function isEncryptedValue(v) {
  return typeof v === 'string' && v.startsWith(SECRET_PREFIX);
}

/**
 * @param {() => boolean} isAvailable safeStorage.isEncryptionAvailable() 的包装
 * @param {(plain: string) => string} encrypt 明文 -> base64 密文
 * @param {(b64: string) => string} decrypt base64 密文 -> 明文
 * @param {(msg: string) => void} [warn] 告警回调(降级/失败时)
 */
function createSecretBox({ isAvailable, encrypt, decrypt, warn = () => {} }) {
  /** 写盘前调用。返回值可直接写入 JSON。 */
  function lock(v) {
    if (typeof v !== 'string' || !v || isEncryptedValue(v)) return v;
    if (!isAvailable()) {
      warn('safeStorage 不可用,密钥将以明文落盘');
      return v;
    }
    try {
      return SECRET_PREFIX + encrypt(v);
    } catch (err) {
      warn(`密钥加密失败,保持明文( ${err?.message} )`);
      return v;
    }
  }

  /** 载入后调用。 */
  function unlock(v) {
    if (!isEncryptedValue(v)) return v;
    try {
      return decrypt(String(v).slice(SECRET_PREFIX.length));
    } catch (err) {
      warn(`密钥解密失败,该字段已置空( ${err?.message} )`);
      return '';
    }
  }

  return { lock, unlock, isAvailable: () => !!isAvailable() };
}

module.exports = { createSecretBox, isEncryptedValue, SECRET_PREFIX };
