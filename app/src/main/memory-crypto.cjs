'use strict';
/**
 * memory-crypto.cjs —— 记忆文件里 history 的落盘加密封套(纯逻辑,可单测)。
 *
 * 背景(隐私):
 *   语音助手会持续听到环境对话,history 里就是麦克风转写的全部对话原文。
 *   此前 companion-data.json 明文落盘,任何能读 userData 目录的进程都能看到全文。
 *   本模块把 history 用与密钥字段同一套数据密钥加密后再落盘,磁盘不再有明文。
 *
 * 磁盘格式(与 secret-box.cjs 统一):
 *   · 旧 "enc:v1:<base64>" 仍可读;
 *   · 新写入 "enc:v2:<base64>",包裹**整段 history 的 JSON**。
 *   · lock:   写盘前 history 数组 -> JSON 串 -> 加密封套;
 *   · unlock: 载入后 密文 -> 明文 JSON 串 -> 数组;
 *   · 老版本明文数组、加密不可用、解密失败这三种情况都原样返回(宁可降级明文,不丢数据)。
 *
 * 范围(按 9-20 计划 D4 口径):
 *   只加密 `history`(高频敏感)。`facts`/`reminders` 保持明文,方便老大手动编辑。
 */

const { isEncryptedValue, encryptedPrefix, PREFIX_V1 } = require('./data-key.cjs');

const SECRET_PREFIX = PREFIX_V1;

/**
 * @param {() => boolean} isAvailable 加密是否可用
 * @param {(plain: string) => string} encrypt 明文 -> base64 密文
 * @param {(b64: string, prefix?: string) => string} decrypt base64 密文 -> 明文
 * @param {(msg: string) => void} [warn] 告警回调
 * @param {string} [prefix] 新写入使用的前缀
 */
function createMemoryCrypto({ isAvailable, encrypt, decrypt, warn = () => {}, prefix = SECRET_PREFIX }) {
  /**
   * 写盘前调用:把 history 数组成密文字符串放回字段(磁盘格式)。
   * 非数组/空数组/已加密/加密不可用 -> 原样返回(不破坏结构)。
   */
  function lockHistory(history) {
    if (!Array.isArray(history)) return history;
    if (isEncryptedValue(history)) return history;
    if (!isAvailable()) {
      warn('safeStorage 不可用,记忆 history 将以明文落盘');
      return history;
    }
    try {
      return prefix + encrypt(JSON.stringify(history));
    } catch (err) {
      warn(`记忆加密失败,保持明文( ${err?.message} )`);
      return history;
    }
  }

  /**
   * 载入后调用:把磁盘上的密文字符串还原成 history 数组。
   * 明文数组原样返回;解密失败返回 null(调用方保留原始明文,降级不丢数据)。
   */
  function unlockHistory(history) {
    if (!isEncryptedValue(history)) return history;
    const used = encryptedPrefix(history);
    try {
      const plain = decrypt(String(history).slice(used.length), used);
      const arr = JSON.parse(plain);
      return Array.isArray(arr) ? arr : history;
    } catch (err) {
      warn(`记忆解密失败,回退保留原始数据( ${err?.message} )`);
      return null;
    }
  }

  return { lockHistory, unlockHistory, isAvailable: () => !!isAvailable() };
}

module.exports = { createMemoryCrypto, isEncryptedValue, SECRET_PREFIX };
