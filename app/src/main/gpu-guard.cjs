'use strict';
/**
 * GPU 崩溃自降级:双击图标也能在受限机器上启动。
 * 从 main.cjs 原样搬出,启动时机与判定口径不变。
 */

const fs = require('node:fs');
const path = require('node:path');

function createGpuGuard({ app, companionDir }) {
  const SAFE_FLAG_FILE = () => path.join(companionDir(), 'gpu-safe-mode.flag');
  // 启动哨兵:记录"本次启动是否已稳定存活"。若上次启动写了 started 却没来得及写
  // stable(进程在窗口就绪后 6s 内崩溃 / FATAL),下次双击即可判定本机启动早期会死,
  // 自动持久化进入软件渲染兼容模式 —— 不依赖崩溃事件的派发时机。
  const RUN_SENTINEL_FILE = () => path.join(companionDir(), 'run-sentinel.json');
  const STABLE_DELAY_MS = 6000;
  let stableTimer = null;

  function readSentinel() {
    try { return JSON.parse(fs.readFileSync(RUN_SENTINEL_FILE(), 'utf8')); } catch { return null; }
  }
  function writeSentinel(obj) {
    try { fs.writeFileSync(RUN_SENTINEL_FILE(), JSON.stringify(obj), 'utf8'); } catch {}
  }
  function armStableSentinel() {
    if (stableTimer) clearTimeout(stableTimer);
    // 两种模式都标记:窗口已创建且 6s 未崩即视为本次启动健康(兼容模式是"健康的软件渲染")。
    stableTimer = setTimeout(() => writeSentinel({ startedAt: bootStartedAt, stable: true }), STABLE_DELAY_MS);
  }
  // 上一次启动在"稳定窗口"内异常消失(典型即 GPU FATAL),且是几分钟内的新鲜记录。
  function previousDiedEarly() {
    const s = readSentinel();
    if (!s || s.stable === true || !s.startedAt) return false;
    const ageMin = (Date.now() - s.startedAt) / 60000;
    return ageMin >= 0 && ageMin < 10;
  }

  const bootStartedAt = Date.now();
  let gpuSafeMode = process.env.COMPANION_SAFE_FLAGS === '1';
  const GPU_RETRY_MS = 3 * 24 * 60 * 60 * 1000;
  const GPU_WATCH_MS = 20000;
  let gpuSafeLevel = ''; // '' | 'gpu' | 'sandbox'

  function readSafeFlag() {
    try {
      const raw = fs.readFileSync(SAFE_FLAG_FILE(), 'utf8').trim();
      if (!raw) return null;
      if (raw.startsWith('{')) return JSON.parse(raw);
      return { legacy: true, auto: raw.includes('[auto]'), at: raw.split(/\r?\n/)[0], level: 'sandbox', count: 1 };
    } catch {
      return null;
    }
  }
  function writeSafeFlag(level, reason, count) {
    const body = {
      at: new Date().toISOString(),
      version: app.getVersion(),
      count: count || 1,
      level,
      reason: String(reason || ''),
    };
    try { fs.writeFileSync(SAFE_FLAG_FILE(), JSON.stringify(body), 'utf8'); } catch {}
  }
  function safeFlagExpired(flag) {
    if (!flag) return true;
    if (flag.auto) return true;
    if (flag.version && flag.version !== app.getVersion()) return true;
    const at = Date.parse(flag.at || '');
    return Number.isFinite(at) && Date.now() - at > GPU_RETRY_MS;
  }

  if (!gpuSafeMode) {
    try {
      const flag = readSafeFlag();
      if (flag && safeFlagExpired(flag)) {
        fs.unlinkSync(SAFE_FLAG_FILE());
        console.error('[gpu] 降级标记已过期或版本已变,清除后按 GPU 模式再试一次。');
      } else if (flag) {
        gpuSafeMode = true;
        gpuSafeLevel = flag.level === 'sandbox' ? 'sandbox' : 'gpu';
      }
    } catch {}
  }
  // 第二层:即便没有持久标记,上一次启动早期崩过 → 本次直接降级。
  // 若上次已经在关 GPU 的情况下仍起不来,才追加关闭沙箱。
  if (!gpuSafeMode && previousDiedEarly()) {
    const prev = readSentinel();
    gpuSafeMode = true;
    gpuSafeLevel = prev?.level === 'gpu' || prev?.level === 'sandbox' ? 'sandbox' : 'gpu';
    writeSafeFlag(gpuSafeLevel, 'previous launch died before stable', (readSafeFlag()?.count || 0) + 1);
    console.error('[gpu] 检测到上次启动在稳定前退出,本次自动切换兼容模式:', gpuSafeLevel);
  } else if (gpuSafeMode && previousDiedEarly() && gpuSafeLevel !== 'sandbox') {
    gpuSafeLevel = 'sandbox';
    writeSafeFlag('sandbox', 'gpu-off launch died before stable', (readSafeFlag()?.count || 0) + 1);
    console.error('[gpu] 关闭 GPU 后仍在稳定前退出,本次追加关闭沙箱。');
  }
  writeSentinel({ startedAt: bootStartedAt, stable: false, level: gpuSafeMode ? gpuSafeLevel || 'gpu' : 'normal' });
  // 非安全模式:监听启动窗口内的 GPU 崩溃。超过 20s 的崩溃不再自动降级。
  if (!gpuSafeMode) {
    const engageSafeModeAndRelaunch = (reason) => {
      if (globalThis.__gpuSafeEngaged) return;
      if (Date.now() - bootStartedAt > GPU_WATCH_MS) return;
      globalThis.__gpuSafeEngaged = true;
      console.error('[gpu] 启动期 GPU 不可用(', reason, '),落兼容标记并以软件渲染自重启。');
      writeSafeFlag('gpu', reason, 1);
      try { app.relaunch(); } catch {}
      try { app.exit(0); } catch { try { app.quit(); } catch {} }
    };
    const onGone = (details) => {
      const type = String((details && details.type) || '');
      const reason = String((details && details.reason) || '');
      const isGpu = /GPU/i.test(type);
      const isFatalKind = ['crashed', 'abnormal-exit', 'launch-failed', 'oom'].includes(reason);
      if (!isGpu || !isFatalKind || globalThis.__quitting) return;
      engageSafeModeAndRelaunch('child-process-gone:' + reason);
    };
    app.on('child-process-gone', (_e, details) => onGone(details));
    app.on('render-process-gone', (_e, details) => {
      if (details && /GPU/i.test(String(details.reason || ''))) {
        engageSafeModeAndRelaunch('render-gone:' + details.reason);
      }
    });
  }
  if (gpuSafeMode) {
    app.commandLine.appendSwitch('disable-gpu');
    if (gpuSafeLevel === 'sandbox' || process.env.COMPANION_SAFE_FLAGS === '1') {
      app.commandLine.appendSwitch('no-sandbox');
    }
  }

  function clearStableTimer() {
    if (stableTimer) clearTimeout(stableTimer);
  }

  return {
    bootStartedAt,
    get gpuSafeMode() { return gpuSafeMode; },
    get gpuSafeLevel() { return gpuSafeLevel; },
    armStableSentinel,
    writeSentinel,
    clearStableTimer,
    SAFE_FLAG_FILE,
    RUN_SENTINEL_FILE,
  };
}

module.exports = { createGpuGuard };
