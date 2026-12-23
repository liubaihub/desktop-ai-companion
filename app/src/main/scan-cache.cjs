'use strict';
/**
 * scan-cache.cjs —— 文件扫描结果的 TTL 内存缓存(纯逻辑,不依赖 Electron,可单测)。
 *
 * 背景(体验):
 *   「打开」每次实时 walk 桌面(用户+公共)+ 开始菜单程序目录;
 *   「删除」每次实时 deep walk 用户六目录(桌面/下载/文档/图片/视频/音乐)。
 *   文件一多(数千条目)就是可感的几十到几百毫秒延迟,而连续说同一件事时纯属重复劳动。
 *
 * 设计:
 *   · 按 key(如某扫描根)分组缓存 walk 结果,TTL 内直接命中,过期才重新扫描;
 *   · 调用方可对单次取用指定更短 TTL(删除比打开更敏感,用短 TTL);
 *   · 命中后仍建议由调用方做一次 access 复检,防"缓存里还在、磁盘上已没了"的陈旧项;
 *   · now 可注入,便于单测控制时间。
 */

function createScanCache({ ttlMs = 30_000, now = Date.now } = {}) {
  const store = new Map(); // key -> { at, value }

  /**
   * 取缓存;未命中/过期则执行 loader 并写回。
   * @param {string} key
   * @param {() => Promise<any>} loader
   * @param {{ttl?:number}} [opts]
   */
  async function get(key, loader, opts = {}) {
    const ttl = Number.isFinite(opts.ttl) ? opts.ttl : ttlMs;
    const rec = store.get(key);
    const t = now();
    if (rec && t - rec.at < ttl) return rec.value;
    const value = await loader();
    store.set(key, { at: t, value });
    return value;
  }

  /** 失效:传 key 失效单条;不传 key 清空全部。 */
  function invalidate(key) {
    if (key === undefined) store.clear();
    else store.delete(key);
  }

  function size() {
    return store.size;
  }

  return { get, invalidate, size };
}

module.exports = { createScanCache };