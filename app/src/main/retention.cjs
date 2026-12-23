'use strict';
/**
 * retention.cjs —— 目录留存治理:按「天龄 + 数量」清理截图/日志等只增不减的产物。
 *
 * 背景:
 *   · 截图固定写 图片/悬浮球截图,单张 2~5MB,永不清理会长期占盘;
 *   · 日志按天写 %APPDATA%/logs,只增不删。
 *
 * 策略(两条并存,谁先触发都删):
 *   · 超龄:早于 now - maxAgeMs 的一律清;
 *   · 超量:剩下的按修改时间从新到旧保留 maxCount 个,多出的删。
 * 纯函数 selectExpired 单独导出便于单测;pruneDir 负责落地执行(失败静默,绝不拖垮主流程)。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

/**
 * 纯函数:算出应删除的条目。
 * @param {{name:string, mtimeMs:number, size?:number}[]} entries
 * @param {{maxAgeMs?:number, maxCount?:number, now?:number}} opts
 * @returns {{name:string, mtimeMs:number, size?:number}[]}
 */
function selectExpired(entries, { maxAgeMs = Infinity, maxCount = Infinity, now = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  const doomed = new Map();

  if (Number.isFinite(maxAgeMs)) {
    for (const e of list) {
      if (now - e.mtimeMs > maxAgeMs) doomed.set(e.name, e);
    }
  }

  if (Number.isFinite(maxCount)) {
    const rest = list
      .filter((e) => !doomed.has(e.name))
      .sort((a, b) => b.mtimeMs - a.mtimeMs); // 新 -> 旧
    for (let i = Math.max(0, maxCount); i < rest.length; i++) doomed.set(rest[i].name, rest[i]);
  }

  return [...doomed.values()];
}

/**
 * 执行清理。返回 {removed, bytes}。任何异常都吞掉(清理失败不影响功能)。
 * @param {string} dir
 * @param {{maxAgeMs?:number, maxCount?:number, filter?:(name:string)=>boolean, now?:number}} opts
 */
async function pruneDir(dir, { maxAgeMs, maxCount, filter, now = Date.now() } = {}) {
  if (!dir) return { removed: 0, bytes: 0 };
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const entries = [];
  for (const name of names) {
    if (filter && !filter(name)) continue;
    try {
      const st = await fsp.stat(path.join(dir, name));
      if (st.isFile()) entries.push({ name, mtimeMs: st.mtimeMs, size: st.size });
    } catch {}
  }
  const doomed = selectExpired(entries, { maxAgeMs, maxCount, now });
  let removed = 0;
  let bytes = 0;
  for (const e of doomed) {
    try {
      await fsp.unlink(path.join(dir, e.name));
      removed += 1;
      bytes += e.size || 0;
    } catch {}
  }
  return { removed, bytes };
}

module.exports = { selectExpired, pruneDir };