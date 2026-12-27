'use strict';
/**
 * trash-confirm.cjs —— 删除文件前的一次性确认凭据。
 * 真实路径只留在主进程;渲染层确认后只回传 token。
 */

const crypto = require('node:crypto');

function createTrashConfirm({ ttlMs = 12000, now = () => Date.now() } = {}) {
  const pending = new Map();

  function issue(hit) {
    const token = crypto.randomBytes(8).toString('hex');
    pending.set(token, {
      path: hit.path,
      name: hit.name,
      folder: hit.folder || '',
      expires: now() + ttlMs,
    });
    return token;
  }

  function take(token) {
    const key = String(token || '');
    const hit = pending.get(key);
    pending.delete(key);
    if (!hit || hit.expires < now()) return null;
    return hit;
  }

  return { issue, take };
}

module.exports = { createTrashConfirm };
