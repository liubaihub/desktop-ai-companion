'use strict';
/**
 * 主进程安全边界:页面只能停在自己的界面,网络路径不能当成本机文件打开,
 * 日志里的密钥和令牌写成星号。
 */

function isUncPath(value) {
  const text = String(value || '').trim();
  return /^\\\\/.test(text) || /^\/\//.test(text) || /^\\\\\?\\/.test(text);
}

function isAllowedAppUrl(url, { dev = false } = {}) {
  const text = String(url || '');
  if (text.startsWith('app://')) return true;
  if (dev && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(text)) return true;
  return false;
}

function redactSecrets(value) {
  return String(value ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+=/]+/gi, '$1***')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|secret|password|token)["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, '$1***')
    .replace(/\bsk-[A-Za-z0-9_\-]{8,}\b/g, 'sk-***');
}

function localDayStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`;
}

function isTrustedSender(event, windows) {
  const senderId = event?.sender?.id;
  if (!senderId) return false;
  return (windows || []).some((win) => win && !win.isDestroyed?.() && win.webContents?.id === senderId);
}

module.exports = { isUncPath, isAllowedAppUrl, redactSecrets, localDayStamp, isTrustedSender };
